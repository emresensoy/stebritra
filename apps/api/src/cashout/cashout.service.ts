import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Asset, Keypair, rpc, type Account, type Transaction, xdr } from '@stellar/stellar-sdk';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config.js';
import type { CashoutOrder } from '../generated/prisma/client.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { networkPassphrase, STELLAR_RPC, txStateOnce, waitForTx, type StellarRpc, type TxState } from '../stellar/soroban.js';
import { CashoutAuth, CashoutAuthError } from './cashout-auth.js';
import { buildTrustlineTx, checkGaianPayment, checkSignedCashoutTx, InvalidCashoutTxError, toBaseUnits } from './cashout-tx.js';
import { GAIAN_CLIENT, GAIAN_TERMINAL, GaianError, type GaianApi, type GaianMarket, type GaianUser } from './gaian.client.js';

/** Gaian quotes live 120 s; one is remembered a little longer for its order. */
const QUOTE_MEMORY_MS = 5 * 60_000;
/** A Gaian payment may stay valid at most this long after the order is placed. */
const MAX_PAYMENT_VALIDITY_S = 24 * 3600;

/** Timing settings; tests shorten them. */
@Injectable()
export class CashoutSettings {
  /** Wait for a submitted transaction (≤ 30 s). */
  pollTimeoutMs = 30_000;
  pollIntervalMs = 1_000;
  /** Time the owner has to sign the trustline in Freighter. */
  txTimeoutSeconds = 300;
  /** Gaian's verify answers "pending" until it sees the transaction; asked this often, this far apart. */
  verifyAttempts = 6;
  verifyIntervalMs = 2_000;
  /** Orders listed for an owner. */
  listLimit = 20;
}

export interface CashoutAccount {
  address: string;
  /** False when Gaian keys are not configured (the trustline still works). */
  enabled: boolean;
  usdc: { accountExists: boolean; trustline: boolean; balance: string | null };
  gaian: { linked: false } | { linked: true; kycStatus: string; markets: Record<string, GaianMarket> } | null;
}

export interface OrderView {
  orderId: string;
  amount: string;
  fiatAmount: string;
  fiatCurrency: string;
  country: string;
  status: number;
  statusLabel: string;
  txHash: string | null;
  expiresAt: string;
  createdAt: string;
}

function httpError(status: HttpStatus, error: string, extra: Record<string, unknown> = {}): HttpException {
  return new HttpException({ error, ...extra }, status);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function view(o: CashoutOrder): OrderView {
  return {
    orderId: o.gaianOrderId,
    amount: o.amount.toString(),
    fiatAmount: o.fiatAmount,
    fiatCurrency: o.fiatCurrency,
    country: o.country,
    status: o.status,
    statusLabel: o.statusLabel,
    txHash: o.submittedAt ? o.txHash : null,
    expiresAt: o.expiresAt.toISOString(),
    createdAt: o.createdAt.toISOString(),
  };
}

/**
 * Cash-out with Gaian (D-024, docs/protocol/cashout-api.md). The owner pays USDC from their own
 * Stellar account (after withdrawing it from a device wallet) and Gaian pays local currency to the
 * beneficiary of a payment QR. The owner signs every transaction in Freighter; Gaian's API keys
 * stay on the server; no personal data is stored.
 */
@Injectable()
export class CashoutService {
  private readonly log = new Logger(CashoutService.name);
  private readonly passphrase: string;
  private readonly usdc: Asset;
  private readonly kycCallbackUrl: string;
  /** Quotes given out in the last minutes, by id: an order may only use a quote of the same account. */
  private readonly quotes = new Map<
    string,
    { address: string; at: number; fiatAmount: string; fiatCurrency: string; country: string; settlement: string }
  >();

  constructor(
    @Inject(ENV) env: Env,
    @Inject(STELLAR_RPC) private readonly rpcServer: StellarRpc,
    @Inject(GAIAN_CLIENT) private readonly gaian: GaianApi | null,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly auth: CashoutAuth,
    private readonly settings: CashoutSettings,
  ) {
    this.passphrase = networkPassphrase(env);
    this.usdc = new Asset('USDC', env.USDC_ISSUER);
    this.kycCallbackUrl = `${env.APP_BASE_URL}/panel?cashout=kyc`;
  }

  // ── session ──

  challenge(address: string) {
    return this.auth.challenge(address);
  }

  session(address: string, msg: string, signature: string) {
    try {
      return this.auth.session(address, msg, signature);
    } catch (e) {
      if (e instanceof CashoutAuthError) throw httpError(HttpStatus.UNAUTHORIZED, 'bad_signature', { detail: e.message });
      throw e;
    }
  }

  /** The account of a bearer token; 401 `session_required` otherwise. */
  requireSession(authorization: string | undefined): string {
    const m = /^Bearer (\S+)$/.exec(authorization ?? '');
    const address = m ? this.auth.verifyToken(m[1]!) : null;
    if (!address) throw httpError(HttpStatus.UNAUTHORIZED, 'session_required');
    return address;
  }

  // ── account ──

  async account(address: string): Promise<CashoutAccount> {
    const [usdc, gaian] = await Promise.all([this.usdcState(address), this.gaianState(address)]);
    return { address, enabled: this.gaian !== null, usdc, gaian };
  }

  /** Finds the Gaian user of this account or creates one and links the account as its Stellar wallet. */
  async link(address: string): Promise<CashoutAccount> {
    const g = this.requireGaian();
    const existing = await this.gaianCall(() => g.userByWallet(address));
    if (!existing) {
      const userId = await this.gaianCall(() => g.createUser());
      await this.gaianCall(() => g.addWallet(userId, address));
      await this.audit.record({ actorKind: 'system', action: 'cashout.gaian_linked', entityType: 'stellar_account', entityId: address, data: { userId } });
    }
    return this.account(address);
  }

  /** Gaian's hosted KYC page (Didit) for the account's Gaian user. */
  async kycLink(address: string): Promise<{ url: string }> {
    const g = this.requireGaian();
    const user = await this.requireUser(address);
    try {
      return { url: await g.kycUrl(user.userId, this.kycCallbackUrl) };
    } catch (e) {
      if (e instanceof GaianError && e.status === 409) throw httpError(HttpStatus.CONFLICT, 'kyc_already_submitted');
      throw this.mapGaian(e);
    }
  }

  // ── trustline ──

  /** An unsigned USDC trustline for the owner's account (409 `trustline_exists` if there is one). */
  async trustlineTx(address: string) {
    const account = await this.loadAccount(address);
    if ((await this.trustline(address)) !== null) throw httpError(HttpStatus.CONFLICT, 'trustline_exists');
    const tx = buildTrustlineTx(account, this.usdc, this.passphrase, this.settings.txTimeoutSeconds);
    return {
      xdr: tx.toEnvelope().toXDR('base64'),
      networkPassphrase: this.passphrase,
      validUntil: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
    };
  }

  // ── quote and order ──

  async quote(address: string, q: { qrString: string; amount: number; country?: string }) {
    const g = this.requireGaian();
    const user = await this.requireUser(address);
    const quote = await this.gaianCall(() => g.quote({ ...q, userId: user.userId, fromAddress: address }));
    const now = Date.now();
    for (const [id, v] of this.quotes) if (now - v.at > QUOTE_MEMORY_MS) this.quotes.delete(id);
    this.quotes.set(quote.quoteId, {
      address,
      at: now,
      fiatAmount: String(quote.fiatAmount),
      fiatCurrency: quote.fiatCurrency,
      country: quote.country,
      settlement: quote.settlementAmount,
    });
    return quote;
  }

  /**
   * Places the order of a quote and checks Gaian's unsigned payment before the owner sees it.
   * The order is stored with the payment's hash, so only that transaction can be submitted for it.
   */
  async order(address: string, quoteId: string) {
    const g = this.requireGaian();
    const quoted = this.quotes.get(quoteId);
    if (!quoted || quoted.address !== address || Date.now() - quoted.at > QUOTE_MEMORY_MS) throw httpError(HttpStatus.CONFLICT, 'quote_expired');
    this.quotes.delete(quoteId);
    const order = await this.gaianCall(() => g.placeOrder(quoteId));
    if (order.tokenAddress !== `USDC:${this.usdc.getIssuer()}`) {
      throw httpError(HttpStatus.BAD_GATEWAY, 'gaian_bad_order', { detail: 'the order is not in our USDC' });
    }
    let txHash: string;
    try {
      // The owner accepted the quote's amount; the order must ask for exactly that.
      if (toBaseUnits(quoted.settlement) !== order.settlementAmountBaseUnits) {
        throw new InvalidCashoutTxError('the order amount differs from the quote');
      }
      txHash = checkGaianPayment(order.encodedTransaction, this.passphrase, {
        source: address,
        depositAddress: order.depositAddress,
        asset: this.usdc,
        amount: order.settlementAmountBaseUnits,
        memo: order.memo,
        notAfter: Math.floor(Date.now() / 1000) + MAX_PAYMENT_VALIDITY_S,
      });
    } catch (e) {
      if (e instanceof InvalidCashoutTxError) {
        this.log.warn(`gaian order ${order.orderId} refused: ${e.detail}`);
        throw httpError(HttpStatus.BAD_GATEWAY, 'gaian_bad_order', { detail: e.detail });
      }
      throw e;
    }
    const row = await this.prisma.cashoutOrder
      .create({
        data: {
          gaianOrderId: order.orderId,
          owner: address,
          amount: order.settlementAmountBaseUnits,
          fiatAmount: quoted.fiatAmount,
          fiatCurrency: quoted.fiatCurrency,
          country: quoted.country,
          txHash,
          expiresAt: new Date(order.expiresAt),
          status: 1,
          statusLabel: 'awaiting_deposit',
        },
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) throw httpError(HttpStatus.BAD_GATEWAY, 'gaian_bad_order', { detail: 'Gaian reused an order id' });
        throw e;
      });
    return {
      order: view(row),
      xdr: order.encodedTransaction,
      networkPassphrase: this.passphrase,
      memo: order.memo,
      depositAddress: order.depositAddress,
    };
  }

  // ── submit ──

  /** Submits a signed trustline or order payment from the owner, waits for it, then has Gaian verify a payment. */
  async submit(address: string, body: { kind: 'trustline' | 'payment'; signedXdr: string; orderId?: string }) {
    let row: CashoutOrder | null = null;
    if (body.kind === 'payment') {
      row = await this.ownOrder(address, body.orderId ?? '');
      if (row.expiresAt.getTime() < Date.now()) throw httpError(HttpStatus.CONFLICT, 'order_expired');
      // Gaian ended the order (completed, failed, cancelled): a payment now would not be paid out.
      if (GAIAN_TERMINAL.has(row.status)) throw httpError(HttpStatus.CONFLICT, 'order_closed', { detail: row.statusLabel });
    }
    let checked;
    try {
      checked = checkSignedCashoutTx(
        body.signedXdr,
        this.passphrase,
        row ? { kind: 'payment', source: address, asset: this.usdc, hash: row.txHash } : { kind: 'trustline', source: address, asset: this.usdc },
      );
    } catch (e) {
      if (e instanceof InvalidCashoutTxError) throw httpError(HttpStatus.BAD_REQUEST, 'invalid_tx', { detail: e.detail });
      throw e;
    }

    const state = await this.send(checked.tx, checked.hash);
    await this.audit.record({
      actorKind: 'system',
      action: body.kind === 'payment' ? 'cashout.payment_submitted' : 'cashout.trustline_submitted',
      entityType: 'stellar_account',
      entityId: address,
      data: { txHash: checked.hash, status: state.status, ...(row ? { orderId: row.gaianOrderId } : {}) },
    });
    const out: Record<string, unknown> = { txHash: checked.hash, status: state.status };
    if (state.status === 'SUCCESS') out.ledger = state.ledger;
    if (row && state.status !== 'FAILED') {
      row = await this.prisma.cashoutOrder.update({ where: { id: row.id }, data: { submittedAt: new Date() } });
      if (state.status === 'SUCCESS') row = await this.verify(row);
      out.order = view(row);
    }
    const status = state.status === 'SUCCESS' ? 200 : state.status === 'PENDING' ? 202 : 422;
    if (state.status === 'FAILED') out.error = 'tx_failed';
    return { status, body: out };
  }

  // ── orders ──

  async orders(address: string): Promise<{ orders: OrderView[] }> {
    const rows = await this.prisma.cashoutOrder.findMany({ where: { owner: address }, orderBy: { createdAt: 'desc' }, take: this.settings.listLimit });
    return { orders: rows.map(view) };
  }

  /** One order with Gaian's current status; a paid order Gaian has not verified yet is verified again. */
  async orderStatus(address: string, orderId: string): Promise<{ order: OrderView }> {
    const g = this.requireGaian();
    let row = await this.ownOrder(address, orderId);
    if (!GAIAN_TERMINAL.has(row.status)) {
      if (row.submittedAt && row.status <= 1) row = await this.verify(row, 1);
      const s = await this.gaianCall(() => g.order(row.gaianOrderId));
      row = await this.prisma.cashoutOrder.update({ where: { id: row.id }, data: { status: s.status, statusLabel: s.statusLabel } });
    }
    return { order: view(row) };
  }

  // ── internals ──

  private requireGaian(): GaianApi {
    if (!this.gaian) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'cashout_disabled');
    return this.gaian;
  }

  private async requireUser(address: string): Promise<GaianUser> {
    const user = await this.gaianCall(() => this.requireGaian().userByWallet(address));
    if (!user) throw httpError(HttpStatus.CONFLICT, 'not_linked');
    return user;
  }

  private async ownOrder(address: string, orderId: string): Promise<CashoutOrder> {
    const row = orderId ? await this.prisma.cashoutOrder.findUnique({ where: { gaianOrderId: orderId } }) : null;
    // Another account's order looks the same as a missing one.
    if (!row || row.owner !== address) throw httpError(HttpStatus.NOT_FOUND, 'unknown_order');
    return row;
  }

  /** Asks Gaian to verify the order's payment until it is no longer pending (at most `attempts` times). */
  private async verify(row: CashoutOrder, attempts = this.settings.verifyAttempts): Promise<CashoutOrder> {
    const g = this.requireGaian();
    for (let i = 0; i < attempts; i++) {
      let v;
      try {
        v = await g.verify(row.gaianOrderId, row.txHash);
      } catch (e) {
        this.log.warn(`gaian verify ${row.gaianOrderId}: ${message(e)}`);
        break;
      }
      if (v.status === 1) break;
      if (v.status === 2) {
        this.log.warn(`gaian verify ${row.gaianOrderId} failed: ${v.reasonCode ?? v.statusLabel}`);
        break;
      }
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, this.settings.verifyIntervalMs));
    }
    try {
      const s = await g.order(row.gaianOrderId);
      return await this.prisma.cashoutOrder.update({ where: { id: row.id }, data: { status: s.status, statusLabel: s.statusLabel } });
    } catch (e) {
      this.log.warn(`gaian order ${row.gaianOrderId}: ${message(e)}`);
      return row;
    }
  }

  private async send(tx: Transaction, hash: string): Promise<TxState> {
    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.rpcServer.sendTransaction(tx);
    } catch (e) {
      this.log.warn(`sendTransaction: ${message(e)}`);
      throw httpError(HttpStatus.BAD_GATEWAY, 'network', { txHash: hash });
    }
    if (sent.status === 'TRY_AGAIN_LATER') throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'try_again_later');
    if (sent.status === 'ERROR') {
      throw httpError(HttpStatus.UNPROCESSABLE_ENTITY, 'tx_rejected', {
        txHash: hash,
        detail: JSON.stringify(sent.errorResult?.toJSON() ?? null).slice(0, 300),
      });
    }
    const onError = (e: unknown) => this.log.warn(`getTransaction ${hash}: ${message(e)}`);
    if (sent.status === 'DUPLICATE') return txStateOnce(this.rpcServer, hash, this.settings.pollTimeoutMs, onError);
    return waitForTx(this.rpcServer, hash, { timeoutMs: this.settings.pollTimeoutMs, intervalMs: this.settings.pollIntervalMs, onError });
  }

  private async loadAccount(address: string): Promise<Account> {
    try {
      return await this.rpcServer.getAccount(address);
    } catch (e) {
      if (/not found/i.test(message(e))) throw httpError(HttpStatus.BAD_REQUEST, 'source_account_missing');
      this.log.warn(`getAccount: ${message(e)}`);
      throw httpError(HttpStatus.BAD_GATEWAY, 'network');
    }
  }

  /** The account's USDC trustline balance (base units), or null without a trustline. */
  private async trustline(address: string): Promise<bigint | null> {
    const key = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(address).xdrAccountId(), asset: this.usdc.toTrustLineXDRObject() }),
    );
    const res = await this.rpcServer.getLedgerEntries(key);
    const data = res.entries[0]?.val;
    if (!data) return null;
    if (data.type !== 'trustline') throw new Error('not a trustline entry');
    return data.trustLine.balance;
  }

  private async usdcState(address: string): Promise<CashoutAccount['usdc']> {
    try {
      const [exists, balance] = await Promise.all([
        this.rpcServer.getAccount(address).then(
          () => true,
          (e: unknown) => (/not found/i.test(message(e)) ? false : Promise.reject(e)),
        ),
        this.trustline(address),
      ]);
      return { accountExists: exists, trustline: balance !== null, balance: balance === null ? null : balance.toString() };
    } catch (e) {
      this.log.warn(`usdc state of ${address}: ${message(e)}`);
      throw httpError(HttpStatus.BAD_GATEWAY, 'network');
    }
  }

  private async gaianState(address: string): Promise<CashoutAccount['gaian']> {
    if (!this.gaian) return null;
    const g = this.gaian;
    const user = await this.gaianCall(() => g.userByWallet(address));
    if (!user) return { linked: false };
    const markets = await this.gaianCall(() => g.markets(user.userId));
    return { linked: true, kycStatus: user.kycStatus, markets };
  }

  private async gaianCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw this.mapGaian(e);
    }
  }

  /** Gaian errors as API errors; the owner sees Gaian's short message where it helps. */
  private mapGaian(e: unknown): HttpException {
    if (e instanceof HttpException) return e;
    if (!(e instanceof GaianError)) {
      this.log.warn(`gaian: ${message(e)}`);
      return httpError(HttpStatus.BAD_GATEWAY, 'gaian_unavailable');
    }
    const detail = e.detail || undefined;
    const code = e.code ?? '';
    if (code === 'USER_NOT_ELIGIBLE' || code === 'NATIONALITY_REQUIRED') return httpError(HttpStatus.FORBIDDEN, 'kyc_required', { detail });
    if (code.startsWith('QR_') || code === 'COUNTRY_INVALID') return httpError(HttpStatus.BAD_REQUEST, 'bad_qr', { code, detail });
    if (code === 'CONFLICT') return httpError(HttpStatus.CONFLICT, 'quote_expired', { detail });
    if (code === 'DESTINATION_NOT_AVAILABLE' || code.startsWith('ERR_')) return httpError(HttpStatus.UNPROCESSABLE_ENTITY, 'not_available', { code, detail });
    if (e.status === 400) return httpError(HttpStatus.BAD_REQUEST, 'invalid_request', { code: code || undefined, detail });
    if (e.status === 429) return httpError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited');
    this.log.warn(`gaian: ${e.message}`);
    return httpError(HttpStatus.BAD_GATEWAY, 'gaian_unavailable');
  }
}
