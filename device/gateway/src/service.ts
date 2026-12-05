// HTTP client for the SteBriTra data service (docs/protocol/gateway-api.md).
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { FleetView } from "./fleet.ts";
import { isResultCode, Result, type ResultCode } from "./payload.ts";

export type FetchFn = typeof fetch;

export interface Quote {
  invoiceId: string;
  payTo: string;
  token: string;
  /** USDC base units (7 decimals). */
  amount: bigint;
  expiresAt: Date;
}

export type QuoteResult = { ok: true; quote: Quote } | { ok: false; status: number; error: string };

export interface RelayRecord {
  ttnDeviceId: string;
  counter: number;
  lat: number;
  lon: number;
  fix: boolean;
  receivedAt: string;
  /** Gateways that received the uplink, best first (shown in the owner panel). */
  reception?: { gatewayId: string; rssi?: number; snr?: number }[];
}

export interface RelayRequest {
  /** base64 XDR SorobanAuthorizationEntry, signed by the device. */
  authEntry: string;
  invoiceId?: string | undefined;
  record?: RelayRecord | undefined;
}

export type RelayResult =
  | { ok: true; status: number; result: 0; txHash: string; ledger: number }
  | { ok: false; status: number; result: ResultCode; reason: string; txHash?: string | undefined; detail?: string };

/** Report of a payment the gateway's preflight refused (`POST /v1/data/declined`). */
export interface DeclinedReport {
  /** The quote's invoice id, as received (lowercase UUID). */
  invoiceId: string;
  /** The sensor's press counter. */
  counter: number;
  /** Hex of the device's 64-byte signature over `declinedDigest(invoiceId, counter)`. */
  signature: string;
}

export type DeclinedResult = { ok: true; status: number; result: ResultCode; reason: string } | { ok: false; status: number; error: string };

export const DECLINED_PREFIX = "stebritra/declined/v1:";

/**
 * Digest the device signs to report a declined payment: SHA-256 of the UTF-8 bytes
 * `"stebritra/declined/v1:" + invoiceId + ":" + counter` (counter in decimal, no padding).
 *
 * Domain separation: a Soroban authorization payload is SHA-256 of an XDR `HashIdPreimage`, which
 * starts with a 4-byte big-endian envelope type (a small integer, so `00 00 00 xx`). This preimage
 * starts with the ASCII bytes "steb", so the two can never be equal, and signing this digest can
 * never authorize a payment.
 */
export function declinedDigest(invoiceId: string, counter: number): Buffer {
  return createHash("sha256").update(`${DECLINED_PREFIX}${invoiceId}:${counter}`, "utf8").digest();
}

export const QUOTE_PREFIX = "stebritra/quote/v1:";

/**
 * Digest the device signs to ask for a quote (D-027): SHA-256 of the UTF-8 bytes
 * `"stebritra/quote/v1:" + wallet + ":" + kind + ":" + bytes + ":" + issuedAt` (integers in
 * decimal, `issuedAt` in Unix milliseconds). Only the device can open invoices for its wallet, so
 * nobody else can push its open invoices out. Domain separated from payments as `declinedDigest`.
 */
export function quoteDigest(wallet: string, kind: string, bytes: number, issuedAt: number): Buffer {
  return createHash("sha256").update(`${QUOTE_PREFIX}${wallet}:${kind}:${bytes}:${issuedAt}`, "utf8").digest();
}

/** The device's proof for a quote request: when it was made and the signature over `quoteDigest`. */
export interface QuoteAuth {
  issuedAt: number;
  /** Hex of the 64-byte signature. */
  signature: string;
}

const QuoteBody = z.object({
  invoiceId: z.string().min(1).max(128),
  payTo: z.string().refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "payTo must be a G… or C… address"),
  token: z.string().refine((s) => StrKey.isValidContract(s), "token must be a C… address"),
  amount: z.string().regex(/^[0-9]{1,30}$/),
  expiresAt: z.iso.datetime({ offset: true }),
});

const RelayOk = z.object({
  ok: z.literal(true),
  txHash: z.string().regex(/^[0-9a-fA-F]{64}$/),
  ledger: z.number().int(),
  result: z.literal(0).optional(),
});
const RelayRejected = z.object({
  ok: z.literal(false),
  result: z.number().int(),
  reason: z.string().optional(),
  txHash: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
});
const DeclinedOk = z.object({ result: z.number().int(), reason: z.string().max(64) });
const TxHashBody = z.object({ txHash: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(), ledger: z.number().int().optional() }).loose();
const ErrorBody = z.object({ error: z.string().optional(), message: z.unknown().optional() }).loose();
const DetailBody = z.object({ detail: z.string().max(200) }).loose();
const TtnId = z.string().regex(/^(?=.{3,36}$)[a-z0-9](?:-?[a-z0-9])+$/);
const FleetBody = z.object({ self: TtnId.nullable(), sensors: z.record(z.string(), z.array(TtnId).max(64)) });

export interface ServiceOptions {
  baseUrl: string;
  timeoutMs: number;
  relayTimeoutMs: number;
  fetch?: FetchFn;
}

export class ServiceClient {
  readonly #opts: ServiceOptions;
  readonly #fetch: FetchFn;

  constructor(opts: ServiceOptions) {
    this.#opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/+$/, "") };
    this.#fetch = opts.fetch ?? fetch;
  }

  async #post(path: string, body: unknown, timeoutMs: number): Promise<{ fail: false; status: number; json: unknown } | { fail: true; error: string }> {
    try {
      const res = await this.#fetch(`${this.#opts.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json: unknown = undefined;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      return { fail: false, status: res.status, json };
    } catch (err) {
      const e = err as Error;
      return { fail: true, error: e.name === "TimeoutError" || e.name === "AbortError" ? "timeout" : "network" };
    }
  }

  static errorOf(json: unknown, status: number): string {
    const p = ErrorBody.safeParse(json);
    return p.success && p.data.error ? p.data.error : `http_${status}`;
  }

  /** The wallet's fleet (`GET /v1/fleet`). Throws on any failure: the caller decides what to keep. */
  async fleet(wallet: string): Promise<FleetView> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#opts.baseUrl}/v1/fleet?wallet=${encodeURIComponent(wallet)}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.#opts.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      throw new Error(`fleet: ${e.name === "TimeoutError" || e.name === "AbortError" ? "timeout" : "network"}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
    if (res.status !== 200) throw new Error(`fleet: ${ServiceClient.errorOf(json, res.status)}`);
    const p = FleetBody.safeParse(json);
    if (!p.success) throw new Error("fleet: bad_fleet_response");
    if (p.data.self !== null) {
      for (const [sensor, ids] of Object.entries(p.data.sensors)) {
        if (!ids.includes(p.data.self)) throw new Error(`fleet: bad_fleet_response (${sensor} does not list this gateway)`);
      }
    }
    return p.data;
  }

  async quote(wallet: string, kind: "telemetry", bytes: number, auth: QuoteAuth): Promise<QuoteResult> {
    const r = await this.#post("/v1/data/quote", { wallet, kind, bytes, ...auth }, this.#opts.timeoutMs);
    if (r.fail) return { ok: false, status: 0, error: r.error };
    if (r.status !== 200 && r.status !== 201) return { ok: false, status: r.status, error: ServiceClient.errorOf(r.json, r.status) };
    const p = QuoteBody.safeParse(r.json);
    if (!p.success) return { ok: false, status: r.status, error: "bad_quote" };
    return { ok: true, quote: { ...p.data, amount: BigInt(p.data.amount), expiresAt: new Date(p.data.expiresAt) } };
  }

  /** Reports a payment the preflight refused, so the owner panel can show it. Never throws. */
  async declined(report: DeclinedReport): Promise<DeclinedResult> {
    const r = await this.#post("/v1/data/declined", report, this.#opts.timeoutMs);
    if (r.fail) return { ok: false, status: 0, error: r.error };
    if (r.status !== 200 && r.status !== 201) return { ok: false, status: r.status, error: ServiceClient.errorOf(r.json, r.status) };
    const p = DeclinedOk.safeParse(r.json);
    if (!p.success || !isResultCode(p.data.result)) return { ok: false, status: r.status, error: "bad_declined_response" };
    return { ok: true, status: r.status, result: p.data.result, reason: p.data.reason };
  }

  async relay(req: RelayRequest): Promise<RelayResult> {
    const r = await this.#post("/v1/relay", req, this.#opts.relayTimeoutMs);
    if (r.fail) return { ok: false, status: 0, result: Result.Error, reason: r.error };
    if (r.status === 200 || r.status === 201) {
      const p = RelayOk.safeParse(r.json);
      if (p.success) return { ok: true, status: r.status, result: 0, txHash: p.data.txHash.toLowerCase(), ledger: p.data.ledger };
      return { ok: false, status: r.status, result: Result.Error, reason: "bad_relay_response" };
    }
    if (r.status === 422) {
      const p = RelayRejected.safeParse(r.json);
      if (p.success && isResultCode(p.data.result) && p.data.result !== Result.Paid) {
        return { ok: false, status: 422, result: p.data.result, reason: p.data.reason ?? "rejected", txHash: p.data.txHash?.toLowerCase() };
      }
      return { ok: false, status: 422, result: Result.Error, reason: "bad_relay_response" };
    }
    // Other errors (400 invalid_entry, 404 unknown_wallet/unknown_invoice, 409 invoice_*, 429,
    // 502 network, 503 relay_disabled) → ERROR, except 409 invoice_paid with a tx hash: that
    // invoice was already paid on-chain, so the press counts as paid. 409 duplicate_press: another
    // fleet gateway pays this press; the reason tells the gateway to stay silent.
    const reason = ServiceClient.errorOf(r.json, r.status);
    const tx = TxHashBody.safeParse(r.json);
    const txHash = tx.success ? tx.data.txHash?.toLowerCase() : undefined;
    if (r.status === 409 && reason === "invoice_paid" && txHash) {
      return { ok: true, status: r.status, result: 0, txHash, ledger: tx.success ? (tx.data.ledger ?? 0) : 0 };
    }
    // `detail` explains a 400 invalid_entry (e.g. "bad_signature"); kept only when present.
    const d = DetailBody.safeParse(r.json);
    return { ok: false, status: r.status, result: Result.Error, reason, txHash, ...(d.success ? { detail: d.data.detail } : {}) };
  }
}
