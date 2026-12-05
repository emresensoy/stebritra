import { HttpException, HttpStatus, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { ENV, type Env } from '../config.js';
import { DevicesService } from '../devices/devices.service.js';
import { Prisma, type Invoice } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { networkPassphrase } from '../stellar/soroban.js';
import { checkExpiration, InvalidEntryError, parseAuthEntry, verifyDeviceSignature, verifyEntrySignature, type ValidEntry } from './entry-validation.js';
import { checkInvoiceForPayment, INVOICE_TTL_MS, resolvePending, SETTLEABLE, type InvoiceCheck } from './invoice-state.js';
import { DatahubRateLimits } from './rate-limits.js';
import { RelayAttemptsService } from './relay-attempts.js';
import { NetworkError, RelayerService, RelayerSettings, type PaymentOutcome } from './relayer.service.js';
import type { RelayReason } from './results.js';

/** At most this many open invoices per wallet; creating one more expires the oldest. */
export const MAX_OPEN_INVOICES = 20;
/** Unpaid invoices are deleted this long after they expired. */
export const UNPAID_INVOICE_RETENTION_MS = 24 * 3600_000;
/** A signed quote request must be this close to the service clock. */
export const QUOTE_SKEW_MS = 60_000;
export const QUOTE_PREFIX = 'stebritra/quote/v1:';

/**
 * What the device signs to ask for a quote (D-027): the UTF-8 bytes
 * `"stebritra/quote/v1:" + wallet + ":" + kind + ":" + bytes + ":" + issuedAt` (integers in decimal,
 * `issuedAt` in Unix ms; the digest is their SHA-256). Domain separated from Soroban payloads like
 * the declined report. Only the device can open invoices for its wallet, so nobody else can push
 * its open invoices out (MAX_OPEN_INVOICES).
 */
export function quotePreimage(wallet: string, kind: string, bytes: number, issuedAt: number): Buffer {
  return Buffer.from(`${QUOTE_PREFIX}${wallet}:${kind}:${bytes}:${issuedAt}`, 'utf8');
}

export interface QuoteInput {
  wallet: string;
  kind: string;
  bytes: number;
  /** Unix ms when the device signed the request. */
  issuedAt: number;
  /** Hex of the device's 64-byte signature over `quotePreimage`. */
  signature: string;
}

/** One gateway's reception of the uplink (TTN rx_metadata), as the paying gateway saw it. */
export interface ReceptionInput {
  gatewayId: string;
  rssi?: number | null;
  snr?: number | null;
}

export interface RecordInput {
  ttnDeviceId: string;
  counter: number;
  lat?: number | null;
  lon?: number | null;
  fix: boolean;
  receivedAt: string;
  reception?: ReceptionInput[];
}

/**
 * Identity of one press across gateways (D-026). Every fleet daemon gets the same TTN message, so
 * the same sensor, counter and TTN receive time; a reboot restarts the counter but not the time.
 */
export function pressKey(r: Pick<RecordInput, 'ttnDeviceId' | 'counter' | 'receivedAt'>): string {
  return `${r.ttnDeviceId}|${r.counter}|${new Date(r.receivedAt).toISOString()}`;
}

export interface RelayInput {
  authEntry: string;
  invoiceId?: string;
  record?: RecordInput;
}

export type RelayResponse =
  | { status: 200; body: { ok: true; txHash: string; ledger: number; result: 0 } }
  | { status: 422; body: { ok: false; result: number; reason: RelayReason; txHash?: string } };

interface Settlement {
  wallet: string;
  to: string;
  amount: bigint;
  txHash: string;
  invoice: Invoice | null;
  record: RecordInput | null | undefined;
}

function httpError(status: HttpStatus, error: string, extra: Record<string, unknown> = {}): HttpException {
  return new HttpException({ error, ...extra }, status);
}

const round2 = (x: number | null) => (x === null ? null : Math.round(x * 100) / 100);

function toResponse(o: PaymentOutcome): RelayResponse {
  if (o.ok) return { status: 200, body: { ok: true, txHash: o.txHash, ledger: o.ledger, result: 0 } };
  return { status: 422, body: { ok: false, result: o.result, reason: o.reason, ...(o.txHash ? { txHash: o.txHash } : {}) } };
}

/**
 * Data hub: quotes, relayed device payments, paid records (docs/protocol/gateway-api.md).
 *
 * Relay order: static entry checks, device, per-wallet limit, invoice (resolving a pending one),
 * expiration against the latest ledger, enforcing simulation (`precheck`, outside the queue),
 * then the exclusive section: re-check the invoice, mark it pending with the signed transaction's
 * hash, send, wait, settle.
 */
@Injectable()
export class DatahubService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(DatahubService.name);
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesService,
    private readonly relayer: RelayerService,
    private readonly audit: AuditService,
    private readonly limits: DatahubRateLimits,
    private readonly settings: RelayerSettings,
    private readonly attempts: RelayAttemptsService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  onModuleInit() {
    if (this.settings.sweepIntervalMs > 0 && this.relayer.enabled) {
      this.sweepTimer = setInterval(() => void this.sweepPending(), this.settings.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  async quote(q: QuoteInput) {
    const payTo = this.requirePayTo();
    const device = await this.devices.findByWallet(q.wallet);
    if (!device) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    if (Math.abs(Date.now() - q.issuedAt) > QUOTE_SKEW_MS) {
      throw httpError(HttpStatus.BAD_REQUEST, 'invalid_quote', { detail: `issuedAt is more than ${QUOTE_SKEW_MS / 1000} s from the service clock` });
    }
    if (!verifyDeviceSignature(device.publicKey, quotePreimage(q.wallet, q.kind, q.bytes, q.issuedAt), Buffer.from(q.signature, 'hex'))) {
      throw httpError(HttpStatus.BAD_REQUEST, 'bad_signature');
    }
    // One invoice per signed request: a resent request opens nothing.
    if (!this.limits.useQuoteRequest(q.wallet, q.issuedAt)) throw httpError(HttpStatus.CONFLICT, 'quote_replayed');
    await this.capOpenInvoices(q.wallet);
    // Invoices that were never paid are kept a day (for the owner's activity), then deleted.
    await this.prisma.invoice.deleteMany({
      where: { walletId: q.wallet, status: { in: ['open', 'expired'] }, txHash: null, expiresAt: { lt: new Date(Date.now() - UNPAID_INVOICE_RETENTION_MS) } },
    });
    const inv = await this.prisma.invoice.create({
      data: {
        walletId: q.wallet,
        payTo,
        token: this.env.USDC_CONTRACT_ID,
        amount: this.env.DATA_PRICE_STROOPS,
        kind: q.kind,
        expiresAt: new Date(Date.now() + INVOICE_TTL_MS),
      },
    });
    return { invoiceId: inv.id, payTo: inv.payTo, token: inv.token, amount: inv.amount.toString(), expiresAt: inv.expiresAt.toISOString() };
  }

  async relay(input: RelayInput): Promise<RelayResponse> {
    this.requirePayTo();
    if (!this.relayer.enabled) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'relay_disabled');

    const p = this.parse(() => parseAuthEntry(input.authEntry, { token: this.env.USDC_CONTRACT_ID }));
    const device = await this.devices.findByWallet(p.wallet);
    if (!device) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    if (input.record && !device.ttnDeviceIds.includes(input.record.ttnDeviceId)) {
      throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: 'record.ttnDeviceId is not one of this wallet’s sensors' });
    }
    // Forged entries end here: no simulation, no per-wallet quota used, nothing recorded.
    this.parse(() => verifyEntrySignature(p, device.publicKey, networkPassphrase(this.env)));

    if (input.invoiceId) {
      const early = await this.network(() => this.invoiceGate(input.invoiceId!, p));
      if (early) return early;
      // Cheap early answer; the unique pressKey in markPending is what makes it race-free.
      if (input.record) await this.refuseDuplicatePress(input.invoiceId, pressKey(input.record));
    }

    const latestLedger = await this.network(() => this.relayer.latestLedger());
    this.parse(() => checkExpiration(p, latestLedger));

    // The per-wallet quota comes after every check a resent genuine entry fails (an old one is
    // expired; a paid invoice answers above), and counts each distinct entry once: a replay of a
    // public signed entry can never use up the device's quota.
    const resent = this.limits.isCountedEntry(p.wallet, p.entryHash);
    if (!this.limits.consumeWalletEntry(p.wallet, p.entryHash)) throw httpError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited');

    // Failing entries (bad signature, limits, balance) end here, without entering the queue.
    const rejected = await this.network(() => this.relayer.precheck(p));
    // A resent entry's refusal is not recorded again: anyone can resend a public entry, and its rows
    // would fill the owner's activity cap with refusals (and invoice ids) the device never caused.
    if (rejected) return resent ? toResponse(rejected) : this.answer(p, input, rejected);
    // Without an invoice only a refusal is useful (the "hacked firmware" check). A payment that would
    // pass is not sponsored: nothing would record it, and the relayer would pay its fee.
    if (!input.invoiceId) {
      throw httpError(HttpStatus.BAD_REQUEST, 'invoice_required', { detail: 'this payment passes the wallet checks; quote an invoice to pay' });
    }

    if (this.relayer.busy) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'busy');
    return this.answer(p, input, await this.network(() => this.relayer.exclusive(() => this.payExclusive(p, input))));
  }

  /** The relay's answer; a rejection (422) is also recorded for the owner panel's activity list. */
  private async answer(p: ValidEntry, input: RelayInput, o: PaymentOutcome): Promise<RelayResponse> {
    if (!o.ok) {
      await this.attempts.record({
        walletId: p.wallet,
        to: p.to,
        amount: p.amount,
        result: o.result,
        reason: o.reason,
        invoiceId: input.invoiceId ?? null,
        counter: input.record?.counter ?? null,
        txHash: o.txHash ?? null,
      });
    }
    return toResponse(o);
  }

  async records(wallet: string, limit: number) {
    const rows = await this.prisma.dataRecord.findMany({
      where: { walletId: wallet },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { invoice: { select: { amount: true, token: true, kind: true } } },
    });
    return {
      records: rows.map((r) => ({
        id: r.id,
        wallet: r.walletId,
        ttnDeviceId: r.ttnDeviceId,
        counter: r.counter,
        lat: round2(r.lat),
        lon: round2(r.lon),
        fix: r.fix,
        receivedAt: r.receivedAt.toISOString(),
        invoiceId: r.invoiceId,
        kind: r.invoice.kind,
        amount: r.invoice.amount.toString(),
        token: r.invoice.token,
        txHash: r.txHash,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /**
   * Resolves pending invoices without waiting for a retry (periodic; also callable directly):
   * landed → paid with the stored record, failed or dead → open, else left pending.
   */
  async sweepPending(): Promise<{ paid: number; reopened: number; waiting: number; errors: number }> {
    const counts = { paid: 0, reopened: 0, waiting: 0, errors: 0 };
    if (this.sweeping) return counts;
    this.sweeping = true;
    try {
      const pending = await this.prisma.invoice.findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, take: 50 });
      for (const inv of pending) {
        try {
          const d = await this.resolvePendingInvoice(inv);
          if (d === 'paid') counts.paid++;
          else if (d === 'reopen') counts.reopened++;
          else counts.waiting++;
        } catch (e) {
          counts.errors++;
          this.log.warn(`sweep of invoice ${inv.id} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
    return counts;
  }

  private requirePayTo(): string {
    if (!this.env.DATAHUB_ACCOUNT) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'datahub_disabled');
    return this.env.DATAHUB_ACCOUNT;
  }

  private parse<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof InvalidEntryError) throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: e.detail });
      throw e;
    }
  }

  /** Expires time-expired open invoices and keeps at most MAX_OPEN_INVOICES - 1 open (oldest go). */
  private async capOpenInvoices(walletId: string) {
    await this.prisma.invoice.updateMany({ where: { walletId, status: 'open', expiresAt: { lte: new Date() } }, data: { status: 'expired' } });
    const surplus = await this.prisma.invoice.findMany({
      where: { walletId, status: 'open' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: MAX_OPEN_INVOICES - 1,
      select: { id: true },
    });
    if (surplus.length > 0) {
      await this.prisma.invoice.updateMany({ where: { id: { in: surplus.map((s) => s.id) }, status: 'open' }, data: { status: 'expired' } });
    }
  }

  private check(inv: Invoice, p: ValidEntry, now: Date): InvoiceCheck {
    return checkInvoiceForPayment(inv, { wallet: p.wallet, to: p.to, amount: p.amount, token: this.env.USDC_CONTRACT_ID }, now);
  }

  private async load(id: string): Promise<Invoice> {
    const inv = await this.prisma.invoice.findUnique({ where: { id } });
    if (!inv) throw httpError(HttpStatus.NOT_FOUND, 'unknown_invoice');
    return inv;
  }

  /** HTTP error for a failed invoice check; marks lazily expired invoices. */
  private async refuse(inv: Invoice, check: Exclude<InvoiceCheck, { ok: true }>): Promise<never> {
    if (check.error === 'invalid_entry') throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: check.detail });
    if (check.error === 'invoice_expired' && inv.status === 'open') {
      await this.prisma.invoice.updateMany({ where: { id: inv.id, status: 'open' }, data: { status: 'expired' } });
    }
    if (check.error === 'invoice_pending') throw httpError(HttpStatus.CONFLICT, 'invoice_pending', { txHash: inv.txHash });
    if (check.error === 'invoice_paid' && inv.txHash) throw httpError(HttpStatus.CONFLICT, 'invoice_paid', { txHash: inv.txHash });
    throw httpError(HttpStatus.CONFLICT, check.error);
  }

  /**
   * Invoice checks before any simulation. Returns a response to answer now, or null to go on.
   * - pending: its stored transaction is resolved first (paid / reopened / still `invoice_pending`);
   * - paid by this exact entry (a retry after 502): 200 with the stored hash; else `invoice_paid`.
   */
  private async invoiceGate(id: string, p: ValidEntry): Promise<RelayResponse | null> {
    let inv = await this.load(id);
    for (let round = 0; ; round++) {
      const check = this.check(inv, p, new Date());
      if (check.ok) return null;
      if (check.error === 'invoice_paid' && inv.txHash && inv.entryHash === p.entryHash) {
        const tx = await this.relayer.transactionStatus(inv.txHash);
        if (tx.status === 'SUCCESS') return { status: 200, body: { ok: true, txHash: inv.txHash, ledger: tx.ledger, result: 0 } };
      }
      if (check.error !== 'invoice_pending' || round > 0) return this.refuse(inv, check);
      if ((await this.resolvePendingInvoice(inv)) === 'wait') return this.refuse(inv, check);
      inv = await this.load(id);
    }
  }

  private async payExclusive(p: ValidEntry, input: RelayInput): Promise<PaymentOutcome> {
    let invoice: Invoice | null = null;
    if (input.invoiceId) {
      invoice = await this.load(input.invoiceId);
      const check = this.check(invoice, p, new Date());
      if (!check.ok) await this.refuse(invoice, check);
    }
    let marked: string | null = null;
    const inv = invoice;
    const hooks = inv
      ? {
          // Pending (with the hash) before sending: a confirmed payment can never leave it open.
          beforeSend: async (txHash: string, txExpiresAt: Date) => {
            await this.markPending(inv.id, txHash, txExpiresAt, p.entryHash, input.record);
            marked = txHash;
          },
        }
      : undefined;

    let res: PaymentOutcome;
    try {
      res = await this.relayer.pay(p, hooks);
    } catch (e) {
      // Sent with unknown outcome (NetworkError with hash): stays pending. Otherwise it was not sent.
      if (inv && marked && !(e instanceof NetworkError && e.txHash)) await this.reopen(inv.id, marked);
      throw e;
    }
    if (res.ok) {
      const recorded = await this.settle({ wallet: p.wallet, to: p.to, amount: p.amount, txHash: res.txHash, invoice: inv, record: input.record });
      if (!recorded) throw httpError(HttpStatus.INTERNAL_SERVER_ERROR, 'not_recorded', { txHash: res.txHash });
    } else if (inv && marked) {
      await this.reopen(inv.id, marked);
    }
    return res;
  }

  /** Claims the press with the invoice before anything is sent: a second claim fails on the unique pressKey. */
  private async markPending(id: string, txHash: string, txExpiresAt: Date, entryHash: string, record: RecordInput | undefined) {
    const key = record ? pressKey(record) : null;
    let count: number;
    try {
      ({ count } = await this.prisma.invoice.updateMany({
        where: { id, status: { in: ['open', 'expired', 'pending'] } },
        data: {
          status: 'pending',
          txHash,
          txExpiresAt,
          entryHash,
          pendingRecord: record ? (record as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
          pressKey: key,
        },
      }));
    } catch (e) {
      if (key && isUniqueViolation(e)) {
        await this.refuseDuplicatePress(id, key);
        throw httpError(HttpStatus.CONFLICT, 'duplicate_press');
      }
      throw e;
    }
    if (count !== 1) throw new Error(`invoice ${id} could not be marked pending`);
  }

  private async reopen(id: string, txHash: string) {
    await this.prisma.invoice.updateMany({
      where: { id, status: 'pending', txHash },
      data: { status: 'open', txHash: null, txExpiresAt: null, entryHash: null, pendingRecord: Prisma.DbNull, pressKey: null },
    });
  }

  /**
   * 409 `duplicate_press` when another invoice (another gateway of the fleet) is already paying or
   * has paid this press. Carries that payment's hash; the caller sends no answer to the sensor.
   */
  private async refuseDuplicatePress(invoiceId: string, key: string): Promise<void> {
    const other = await this.prisma.invoice.findFirst({ where: { pressKey: key, id: { not: invoiceId } }, select: { txHash: true } });
    if (other) throw httpError(HttpStatus.CONFLICT, 'duplicate_press', other.txHash ? { txHash: other.txHash } : {});
  }

  /**
   * A pending invoice's stored transaction decides (invoice-state.ts `resolvePending`): landed →
   * paid with the stored record; failed or dead → open again; else it stays pending (`wait`).
   */
  private async resolvePendingInvoice(inv: Invoice): Promise<'paid' | 'reopen' | 'wait'> {
    const txHash = inv.txHash;
    if (!txHash) throw new Error(`pending invoice ${inv.id} has no txHash`);
    const tx = await this.relayer.transactionStatus(txHash);
    const decision = resolvePending(tx, inv.txExpiresAt, new Date());
    if (decision === 'paid') {
      const record = inv.pendingRecord as RecordInput | null;
      const ok = await this.settle({ wallet: inv.walletId, to: inv.payTo, amount: inv.amount, txHash, invoice: inv, record });
      if (!ok) throw httpError(HttpStatus.INTERNAL_SERVER_ERROR, 'not_recorded', { txHash });
    } else if (decision === 'reopen') {
      this.log.log(`invoice ${inv.id}: pending ${txHash} ${tx.status === 'FAILED' ? 'failed' : 'expired unseen'}; reopened`);
      await this.reopen(inv.id, txHash);
    }
    return decision;
  }

  /**
   * After a confirmed payment: invoice → paid and the record (if not stored yet), in one DB
   * transaction. Returns false (and logs) if that failed: the money moved, so the caller must not
   * answer as if all was well; a pending invoice is settled later by the sweep.
   *
   * Idempotent: a relay, a retry and the sweep may settle the same confirmed transaction at the same
   * time. The conditional update lets exactly one of them write (the others wait for its row lock
   * and then match no row); an invoice already paid by this same transaction counts as settled.
   */
  private async settle(s: Settlement): Promise<boolean> {
    try {
      return await this.settleOnce(s);
    } catch (e) {
      // A concurrent settlement may also win the unique record (P2002) before this one's update.
      if (s.invoice && isUniqueViolation(e) && (await this.paidWith(s.invoice.id, s.txHash))) return true;
      this.log.error(`payment ${s.txHash} confirmed but not recorded: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private async paidWith(invoiceId: string, txHash: string): Promise<boolean> {
    const cur = await this.prisma.invoice.findUnique({ where: { id: invoiceId }, select: { status: true, txHash: true } });
    return cur?.status === 'paid' && cur.txHash === txHash;
  }

  /**
   * One settlement attempt in a DB transaction. Throws on failure. Returns without writing when the
   * invoice is already paid by this same transaction (the audit entry is written only once).
   */
  private async settleOnce(s: Settlement): Promise<true> {
    await this.prisma.$transaction(async (db) => {
      if (s.invoice) {
        const { count } = await db.invoice.updateMany({
          where: { id: s.invoice.id, status: { in: SETTLEABLE } },
          data: { status: 'paid', txHash: s.txHash, paidAt: new Date(), pendingRecord: Prisma.DbNull },
        });
        if (count !== 1) {
          const cur = await db.invoice.findUnique({ where: { id: s.invoice.id }, select: { status: true, txHash: true } });
          if (cur?.status === 'paid' && cur.txHash === s.txHash) return; // settled concurrently
          throw new Error(`invoice ${s.invoice.id} was not payable at settlement`);
        }
        if (s.record && !(await db.dataRecord.findUnique({ where: { invoiceId: s.invoice.id } }))) {
          await db.dataRecord.create({
            data: {
              walletId: s.wallet,
              ttnDeviceId: s.record.ttnDeviceId,
              counter: s.record.counter,
              lat: s.record.lat ?? null,
              lon: s.record.lon ?? null,
              fix: s.record.fix,
              receivedAt: new Date(s.record.receivedAt),
              reception: s.record.reception?.length ? (s.record.reception as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
              invoiceId: s.invoice.id,
              txHash: s.txHash,
            },
          });
        }
      }
      await this.audit.record(
        {
          actorKind: 'system',
          action: 'datahub.relay_paid',
          entityType: 'device_wallet',
          entityId: s.wallet,
          data: { txHash: s.txHash, to: s.to, amount: s.amount.toString(), invoiceId: s.invoice?.id ?? null },
        },
        db,
      );
    });
    return true;
  }

  private async network<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NetworkError) {
        this.log.warn(`relay network error: ${e.message}`);
        throw httpError(HttpStatus.BAD_GATEWAY, 'network', e.txHash ? { txHash: e.txHash } : {});
      }
      throw e;
    }
  }
}
