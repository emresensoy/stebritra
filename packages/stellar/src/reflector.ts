// Reflector (SEP-40) price reads for the checkout price lock (D-017). Reads use Soroban RPC
// `simulateTransaction` only: random source account, nothing is signed or submitted.

import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { SETTLEMENT_CURRENCY, USDC_DECIMALS, isFiat, minorUnits, type PriceCurrency } from "@stebritra/shared";
import { REFLECTOR_MAINNET } from "./constants.js";

/** One oracle price: USD per unit of `asset`, `raw / 10^decimals`. */
export interface OraclePrice {
  oracleId: string;
  asset: string;
  raw: bigint;
  decimals: number;
  /** Oracle timestamp, unix seconds. */
  timestamp: number;
}

export interface UsdcQuote {
  currency: PriceCurrency;
  /** Listing amount in minor units of `currency`. */
  amountMinor: bigint;
  /** USDC base units (7 decimals), floor. */
  usdcBaseUnits: bigint;
  /** Null for a USDC-priced listing. */
  fx: OraclePrice | null;
  /** Null for a USDC-priced listing. */
  usdc: OraclePrice | null;
}

export type PriceErrorKind = "unsupported_currency" | "invalid_amount" | "missing" | "stale" | "rpc" | "invalid_response";

export interface PriceError {
  kind: PriceErrorKind;
  message: string;
}

export type QuoteResult = { ok: true; quote: UsdcQuote } | { ok: false; error: PriceError };
export type PriceResult = { ok: true; price: OraclePrice } | { ok: false; error: PriceError };

/** Reads a contract function and returns the native value (`scValToNative`). Throws `ContractReadError`. */
export interface ContractReader {
  read(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown>;
}

export class ContractReadError extends Error {
  constructor(
    readonly kind: "rpc" | "invalid_response",
    message: string,
  ) {
    super(message);
    this.name = "ContractReadError";
  }
}

/** The part of `rpc.Server` the reader uses (lets tests pass a fake). */
export interface SimulationServer {
  simulateTransaction(tx: Transaction): Promise<unknown>;
}

export interface SimulationReaderOptions {
  rpcUrl?: string;
  networkPassphrase?: string;
  server?: SimulationServer;
  /** Minimum gap between RPC calls; the public mainnet RPC rate-limits. Default 700 ms. */
  minIntervalMs?: number;
  /** Retries after HTTP 429. Default 5. */
  maxRetries?: number;
  /** First 429 backoff; doubles each retry. Default 2000 ms. */
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}

/** `ContractReader` over Soroban RPC simulation. Calls are serialized and spaced. */
export class SorobanSimulationReader implements ContractReader {
  readonly #server: SimulationServer;
  readonly #passphrase: string;
  readonly #minInterval: number;
  readonly #maxRetries: number;
  readonly #retryBase: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #queue: Promise<unknown> = Promise.resolve();
  #lastCallAt = Number.NEGATIVE_INFINITY;

  constructor(options: SimulationReaderOptions = {}) {
    this.#server = options.server ?? new rpc.Server(options.rpcUrl ?? REFLECTOR_MAINNET.rpcUrl);
    this.#passphrase = options.networkPassphrase ?? REFLECTOR_MAINNET.networkPassphrase;
    this.#minInterval = options.minIntervalMs ?? 700;
    this.#maxRetries = options.maxRetries ?? 5;
    this.#retryBase = options.retryBaseMs ?? 2000;
    this.#sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#now = options.nowMs ?? Date.now;
  }

  read(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    const run = this.#queue.then(() => this.#readNow(contractId, method, args));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #readNow(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    const source = new Account(Keypair.random().publicKey(), "0");
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    for (let attempt = 0; ; attempt++) {
      const wait = this.#lastCallAt + this.#minInterval - this.#now();
      if (wait > 0) await this.#sleep(wait);
      this.#lastCallAt = this.#now();
      let sim: unknown;
      try {
        sim = await this.#server.simulateTransaction(tx);
      } catch (e) {
        if (isRateLimited(e) && attempt < this.#maxRetries) {
          await this.#sleep(this.#retryBase * 2 ** attempt);
          continue;
        }
        throw new ContractReadError("rpc", `${method}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      }
      const s = sim as { error?: unknown; result?: { retval?: xdr.ScVal } };
      if (typeof s?.error === "string") throw new ContractReadError("rpc", `${method}: ${s.error.slice(0, 300)}`);
      if (!s?.result?.retval) throw new ContractReadError("invalid_response", `${method}: simulation returned no value`);
      try {
        return scValToNative(s.result.retval);
      } catch (e) {
        throw new ContractReadError("invalid_response", `${method}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

function isRateLimited(e: unknown): boolean {
  const status = (e as { response?: { status?: unknown }; status?: unknown })?.response?.status ?? (e as { status?: unknown })?.status;
  return status === 429 || /\b429\b/.test(e instanceof Error ? e.message : String(e));
}

export interface ReflectorPriceClientOptions {
  /** Default: a `SorobanSimulationReader` on the mainnet RPC. */
  reader?: ContractReader;
  forexOracleId?: string;
  usdcOracleId?: string;
  /** Refuse prices older than this. Default 900 s (three 5-minute updates). */
  maxAgeSeconds?: number;
  /** In-memory price cache. Default 60 s. */
  cacheTtlMs?: number;
  /** Clock in ms (cache and staleness). Default `Date.now`. */
  nowMs?: () => number;
}

/** Accept oracle timestamps at most this far ahead of our clock. */
const FUTURE_SKEW_SECONDS = 300;
const MAX_ORACLE_DECIMALS = 38;

/** Quotes listing prices in USDC from the Reflector Forex and CEX & DEX Pulse oracles. */
export class ReflectorPriceClient {
  readonly #reader: ContractReader;
  readonly #forexId: string;
  readonly #usdcId: string;
  readonly #maxAge: number;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #decimals = new Map<string, Promise<number>>();
  readonly #prices = new Map<string, { at: number; value: Promise<OraclePrice | null> }>();

  constructor(options: ReflectorPriceClientOptions = {}) {
    this.#reader = options.reader ?? new SorobanSimulationReader();
    this.#forexId = options.forexOracleId ?? REFLECTOR_MAINNET.forexOracleId;
    this.#usdcId = options.usdcOracleId ?? REFLECTOR_MAINNET.usdcOracleId;
    this.#maxAge = options.maxAgeSeconds ?? 900;
    this.#ttl = options.cacheTtlMs ?? 60_000;
    this.#now = options.nowMs ?? Date.now;
  }

  /** Any listing currency: USDC passes through unchanged; fiat goes through `fiatToUsdc`. */
  async quote(currency: string, amountMinor: bigint): Promise<QuoteResult> {
    if (currency === SETTLEMENT_CURRENCY) {
      if (typeof amountMinor !== "bigint" || amountMinor < 0n) return err("invalid_amount", "amount must be a non-negative bigint");
      return { ok: true, quote: { currency: SETTLEMENT_CURRENCY, amountMinor, usdcBaseUnits: amountMinor, fx: null, usdc: null } };
    }
    return this.fiatToUsdc(currency, amountMinor);
  }

  /**
   * usdc = floor(fiatMinor * fxRaw * 10^usdcDec * 10^7 / (10^fiatDec * 10^fxDec * usdcRaw)).
   * With both oracles at 14 decimals this is floor(fiatMinor * fxRaw * 10^7 / (10^fiatDec * usdcRaw)).
   */
  async fiatToUsdc(fiatCode: string, fiatMinor: bigint): Promise<QuoteResult> {
    if (!isFiat(fiatCode)) return err("unsupported_currency", `unsupported currency ${fiatCode}`);
    if (typeof fiatMinor !== "bigint" || fiatMinor < 0n) return err("invalid_amount", "amount must be a non-negative bigint");
    const fx = await this.freshPrice(this.#forexId, fiatCode);
    if (!fx.ok) return fx;
    const usdc = await this.freshPrice(this.#usdcId, SETTLEMENT_CURRENCY);
    if (!usdc.ok) return usdc;
    const fiatDecimals = minorUnits(fiatCode);
    const num = fiatMinor * fx.price.raw * 10n ** BigInt(usdc.price.decimals) * 10n ** BigInt(USDC_DECIMALS);
    const den = 10n ** BigInt(fiatDecimals) * 10n ** BigInt(fx.price.decimals) * usdc.price.raw;
    return {
      ok: true,
      quote: { currency: fiatCode, amountMinor: fiatMinor, usdcBaseUnits: num / den, fx: fx.price, usdc: usdc.price },
    };
  }

  /** `lastprice(Other(code))` with the 60 s cache, refused when missing or older than `maxAgeSeconds`. */
  async freshPrice(oracleId: string, code: string): Promise<PriceResult> {
    let price: OraclePrice | null;
    try {
      price = await this.#cachedPrice(oracleId, code);
    } catch (e) {
      return readErr(e);
    }
    if (!price) return err("missing", `no price for ${code} on ${oracleId}`);
    const nowSec = Math.floor(this.#now() / 1000);
    const age = nowSec - price.timestamp;
    if (age > this.#maxAge) return err("stale", `${code} price is ${age} s old (limit ${this.#maxAge} s)`);
    if (-age > FUTURE_SKEW_SECONDS) return err("invalid_response", `${code} price timestamp is in the future`);
    return { ok: true, price };
  }

  #cachedPrice(oracleId: string, code: string): Promise<OraclePrice | null> {
    const key = `${oracleId}:${code}`;
    const now = this.#now();
    const hit = this.#prices.get(key);
    if (hit && now - hit.at < this.#ttl) return hit.value;
    const value = this.#readPrice(oracleId, code);
    this.#prices.set(key, { at: now, value });
    value.catch(() => {
      if (this.#prices.get(key)?.value === value) this.#prices.delete(key);
    });
    return value;
  }

  async #readPrice(oracleId: string, code: string): Promise<OraclePrice | null> {
    const decimals = await this.#oracleDecimals(oracleId);
    const v = await this.#reader.read(oracleId, "lastprice", [assetOther(code)]);
    if (v === null || v === undefined) return null;
    const rec = v as { price?: unknown; timestamp?: unknown };
    if (typeof rec.price !== "bigint" || rec.price <= 0n) throw new ContractReadError("invalid_response", `bad price for ${code}`);
    if (typeof rec.timestamp !== "bigint" && typeof rec.timestamp !== "number") {
      throw new ContractReadError("invalid_response", `bad timestamp for ${code}`);
    }
    let ts = Number(rec.timestamp);
    if (ts > 1e12) ts = Math.floor(ts / 1000); // tolerate millisecond timestamps
    return { oracleId, asset: code, raw: rec.price, decimals, timestamp: ts };
  }

  #oracleDecimals(oracleId: string): Promise<number> {
    let p = this.#decimals.get(oracleId);
    if (!p) {
      p = this.#reader.read(oracleId, "decimals", []).then((v) => {
        const n = typeof v === "bigint" ? Number(v) : v;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_ORACLE_DECIMALS) {
          throw new ContractReadError("invalid_response", `bad decimals ${String(v)} for ${oracleId}`);
        }
        return n;
      });
      this.#decimals.set(oracleId, p);
      p.catch(() => this.#decimals.delete(oracleId));
    }
    return p;
  }
}

/** SEP-40 `Asset::Other(Symbol)`. */
function assetOther(code: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(code)]);
}

function err(kind: PriceErrorKind, message: string): { ok: false; error: PriceError } {
  return { ok: false, error: { kind, message } };
}

function readErr(e: unknown): { ok: false; error: PriceError } {
  if (e instanceof ContractReadError) return err(e.kind, e.message);
  return err("rpc", e instanceof Error ? e.message : String(e));
}
