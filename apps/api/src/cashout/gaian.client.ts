import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';

/**
 * Gaian API v2 client (sandbox, D-024): users, KYC link, market access, QR quote, order, verify
 * and order status. Requests are HMAC-signed as `@gaian-network/sdk` 2.0.0 does
 * (docs/research/2026-12-03-ecosystem-research.md §9). Responses are parsed into the few fields
 * SteBriTra uses: Gaian's user records carry KYC personal data, which is dropped here and never
 * stored, logged or sent to the browser.
 */

export const GAIAN_CLIENT = Symbol('GAIAN_CLIENT');
/** Stellar in Gaian's `chainId` list. */
export const GAIAN_STELLAR_CHAIN_ID = 148;
/** Terminal order states (`status`): completed, failed, cancelled, expired. */
export const GAIAN_TERMINAL = new Set([10, 20, 21, 22]);

export type MarketStatus = 'APPROVED' | 'PENDING' | 'NOT_STARTED' | 'REJECTED';
export interface GaianMarket {
  status: MarketStatus;
  rejectReason?: string;
  action?: string;
}
export interface GaianUser {
  userId: string;
  /** Identity KYC status, e.g. NOT_STARTED, PENDING, APPROVED, REJECTED. */
  kycStatus: string;
}
export interface GaianQuote {
  quoteId: string;
  fiatAmount: number;
  fiatCurrency: string;
  country: string;
  /** USDC to send, 7 decimals, fees included. */
  settlementAmount: string;
  exchangeRate: string;
  protocolFeeUsd: string;
  minimumFeeUsd: string;
  beneficiary: { name: string | null; bank: string | null; account: string | null };
  expiresAt: string;
}
export interface GaianOrder {
  orderId: string;
  depositAddress: string;
  /** Classic asset `USDC:G…`. */
  tokenAddress: string;
  settlementAmountBaseUnits: bigint;
  memo: string;
  /** Unsigned Stellar transaction (base64 envelope) that the payer signs. */
  encodedTransaction: string;
  expiresAt: string;
}
export interface GaianOrderStatus {
  orderId: string;
  status: number;
  statusLabel: string;
  transactionHash: string | null;
}
export interface GaianVerify {
  /** 0 pending (tx not seen yet), 1 verified, 2 failed. */
  status: number;
  statusLabel: string;
  reasonCode: string | null;
}

export interface GaianApi {
  userByWallet(address: string): Promise<GaianUser | null>;
  user(userId: string): Promise<GaianUser>;
  createUser(): Promise<string>;
  addWallet(userId: string, address: string): Promise<void>;
  kycUrl(userId: string, callbackUrl: string): Promise<string>;
  markets(userId: string): Promise<Record<string, GaianMarket>>;
  quote(q: { userId: string; fromAddress: string; qrString: string; amount: number; country?: string }): Promise<GaianQuote>;
  placeOrder(quoteId: string): Promise<GaianOrder>;
  verify(orderId: string, transactionHash: string): Promise<GaianVerify>;
  order(orderId: string): Promise<GaianOrderStatus>;
}

/** A non-2xx answer from Gaian. `code` is the payment API's `error.code` when there is one. */
export class GaianError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly detail: string,
  ) {
    super(`gaian ${status}${code ? ` ${code}` : ''}: ${detail}`);
  }
}

/** Gaian's signature: HMAC-SHA256, base64url alphabet with `=` padding kept (as the SDK does). */
export function gaianSignature(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

/** Body as signed and sent: top-level keys sorted, empty body = "". */
export function canonicalBody(body: Record<string, unknown> | undefined): string {
  if (!body || Object.keys(body).length === 0) return '';
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(body).sort()) if (body[k] !== undefined) sorted[k] = body[k];
  return JSON.stringify(sorted);
}

const str = z.string().min(1);
const Envelope = z.object({ data: z.unknown() });
const UserRow = z.object({ id: str.optional(), userId: str.optional(), kycStatus: z.string().optional() });
const Market = z.object({ status: z.enum(['APPROVED', 'PENDING', 'NOT_STARTED', 'REJECTED']), rejectReason: z.string().optional(), action: z.string().optional() });
const Quote = z.object({
  quoteId: str,
  fiatAmount: z.number(),
  fiatCurrency: str,
  settlementAmount: str,
  exchangeRate: z.string(),
  protocolFeeUsd: z.string(),
  minimumFeeUsd: z.string(),
  expiresAt: str,
  qrInfo: z
    .object({
      country: z.string().optional(),
      beneficiaryName: z.string().nullish(),
      accountNumber: z.string().nullish(),
      detailedQrInfo: z.object({ bankName: z.string().nullish(), recipientName: z.string().nullish() }).partial().nullish(),
    })
    .partial()
    .nullish(),
});
const Order = z.object({
  orderId: str,
  depositAddress: str,
  tokenAddress: str,
  settlementAmountBaseUnits: z.string().regex(/^[0-9]{1,30}$/),
  memo: str,
  encodedTransaction: str,
  expiresAt: str,
});
const OrderStatus = z.object({ orderId: str, status: z.number().int(), statusLabel: z.string().default(''), transactionHash: z.string().nullish() });
const Verify = z.object({ status: z.number().int(), statusLabel: z.string().default(''), reasonCode: z.string().nullish() });

/** Shows only the last 4 characters of an account number. */
function maskAccount(v: string | null | undefined): string | null {
  if (!v) return null;
  return v.length <= 4 ? v : `…${v.slice(-4)}`;
}

export interface GaianHttpOptions {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class GaianHttpClient implements GaianApi {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly o: GaianHttpOptions) {
    this.fetchImpl = o.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  async userByWallet(address: string): Promise<GaianUser | null> {
    try {
      return this.parseUser(await this.call('GET', `/api/v2/users/wallet/${encodeURIComponent(address)}`));
    } catch (e) {
      if (e instanceof GaianError && e.status === 404) return null;
      throw e;
    }
  }

  async user(userId: string): Promise<GaianUser> {
    return this.parseUser(await this.call('GET', `/api/v2/users/${encodeURIComponent(userId)}`), userId);
  }

  async createUser(): Promise<string> {
    const d = z.object({ userId: str }).parse(await this.call('POST', '/api/v2/users'));
    return d.userId;
  }

  async addWallet(userId: string, address: string): Promise<void> {
    await this.call('POST', `/api/v2/users/${encodeURIComponent(userId)}/wallets`, { address, chain: 'stellar' });
  }

  async kycUrl(userId: string, callbackUrl: string): Promise<string> {
    const d = z.object({ url: z.url({ protocol: /^https$/ }) }).parse(await this.call('POST', `/api/v2/users/${encodeURIComponent(userId)}/kyc-url`, { callbackUrl }));
    return d.url;
  }

  async markets(userId: string): Promise<Record<string, GaianMarket>> {
    const d = z.object({ markets: z.record(z.string(), Market) }).parse(await this.call('GET', `/api/v2/users/${encodeURIComponent(userId)}/markets`));
    return d.markets;
  }

  async quote(q: { userId: string; fromAddress: string; qrString: string; amount: number; country?: string }): Promise<GaianQuote> {
    const d = Quote.parse(
      await this.call('POST', '/api/v2/quote', {
        qrString: q.qrString,
        amount: q.amount,
        country: q.country,
        chainId: GAIAN_STELLAR_CHAIN_ID,
        settlementCurrency: 'USDC',
        userId: q.userId,
        fromAddress: q.fromAddress,
      }),
    );
    const qr = d.qrInfo ?? {};
    return {
      quoteId: d.quoteId,
      fiatAmount: d.fiatAmount,
      fiatCurrency: d.fiatCurrency,
      country: qr.country ?? q.country ?? '',
      settlementAmount: d.settlementAmount,
      exchangeRate: d.exchangeRate,
      protocolFeeUsd: d.protocolFeeUsd,
      minimumFeeUsd: d.minimumFeeUsd,
      beneficiary: {
        name: qr.beneficiaryName ?? qr.detailedQrInfo?.recipientName ?? null,
        bank: qr.detailedQrInfo?.bankName ?? null,
        account: maskAccount(qr.accountNumber),
      },
      expiresAt: d.expiresAt,
    };
  }

  async placeOrder(quoteId: string): Promise<GaianOrder> {
    const d = Order.parse(await this.call('POST', '/api/v2/orders', { quoteId }));
    return { ...d, settlementAmountBaseUnits: BigInt(d.settlementAmountBaseUnits) };
  }

  async verify(orderId: string, transactionHash: string): Promise<GaianVerify> {
    const d = Verify.parse(await this.call('POST', `/api/v2/orders/${encodeURIComponent(orderId)}/verify`, { transactionHash }));
    return { status: d.status, statusLabel: d.statusLabel, reasonCode: d.reasonCode ?? null };
  }

  async order(orderId: string): Promise<GaianOrderStatus> {
    const d = OrderStatus.parse(await this.call('GET', `/api/v2/orders/${encodeURIComponent(orderId)}`));
    return { orderId: d.orderId, status: d.status, statusLabel: d.statusLabel, transactionHash: d.transactionHash ?? null };
  }

  /** Keeps only the id and KYC status; the rest of Gaian's user record is personal data. */
  private parseUser(data: unknown, fallbackId?: string): GaianUser {
    const u = UserRow.parse(data);
    const userId = u.userId ?? u.id ?? fallbackId;
    if (!userId) throw new GaianError(502, null, 'user record without id');
    return { userId, kycStatus: u.kycStatus ?? 'UNKNOWN' };
  }

  /**
   * One signed request; answers the envelope's `data`. A 401 is retried once with a fresh
   * timestamp: the sandbox has refused an otherwise identical, valid signature once (PoC note).
   */
  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, retried = false): Promise<unknown> {
    const bodyString = canonicalBody(body);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = gaianSignature(this.o.apiSecret, this.o.apiKey + method + path + bodyString + timestamp);
    let res: Response;
    try {
      res = await this.fetchImpl(this.o.baseUrl.replace(/\/+$/, '') + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Request-ID': randomUUID(),
          'X-Gaian-Key': this.o.apiKey,
          'X-Gaian-Signature': signature,
          'X-Gaian-Timestamp': timestamp,
        },
        body: bodyString || undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new GaianError(0, 'NETWORK_ERROR', e instanceof Error ? e.message : String(e));
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 401 && !retried) return this.call(method, path, body, true);
    if (!res.ok) {
      const err = z
        .object({ message: z.string().optional(), error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional() })
        .safeParse(json);
      const code = err.success ? (err.data.error?.code ?? null) : null;
      const detail = err.success ? (err.data.error?.message ?? err.data.message ?? '') : '';
      throw new GaianError(res.status, code, detail.slice(0, 200));
    }
    const env = Envelope.safeParse(json);
    if (!env.success) throw new GaianError(502, null, 'unexpected response shape');
    return env.data.data;
  }
}
