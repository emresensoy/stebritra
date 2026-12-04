// Per-uplink flow (docs/protocol/gateway-api.md, "Gateway flow").
import type { Logger } from "pino";
import type { xdr } from "@stellar/stellar-sdk";
import { ChainError, type PreflightOk, type PreflightRejected } from "./chain.ts";
import {
  baseToMilli,
  decodeUplink,
  encodeDownlink,
  milliToBase,
  PayloadError,
  Result,
  RESULT_NAMES,
  UPLINK_FPORT,
  type HackedUplink,
  type ResultCode,
  type TelemetryUplink,
} from "./payload.ts";
import type { QuoteResult, RelayRecord, RelayRequest, RelayResult } from "./service.ts";
import { SerialQueue, type Signer } from "./signer.ts";
import type { TtnUplink } from "./ttn.ts";

export interface ChainLike {
  preflight(to: string, amount: bigint): Promise<PreflightOk | PreflightRejected>;
  simulatedEntry(to: string, amount: bigint): Promise<xdr.SorobanAuthorizationEntry>;
  localEntry(to: string, amount: bigint): xdr.SorobanAuthorizationEntry;
  latestLedger(): Promise<number>;
  signEntry(entry: xdr.SorobanAuthorizationEntry, signer: Signer, validUntilLedger: number): Promise<{ entry: xdr.SorobanAuthorizationEntry; digest: Buffer }>;
}

export interface ServiceLike {
  quote(wallet: string, kind: "telemetry", bytes: number): Promise<QuoteResult>;
  relay(req: RelayRequest): Promise<RelayResult>;
}

export interface GatewaySettings {
  ttnDeviceId: string;
  wallet: string;
  token: string;
  attacker: string;
  expirationLedgers: number;
  maxQuoteAmount: bigint;
  /** Window in which the same (type, counter) counts as a duplicate press. */
  dedupWindowMs: number;
  dryRun: boolean;
}

export interface GatewayDeps {
  settings: GatewaySettings;
  chain: ChainLike;
  signer: Signer;
  service: ServiceLike;
  /** Publishes a port 11 downlink (replace semantics). */
  publish: (payload: Buffer) => Promise<void>;
  log: Logger;
  now?: () => number;
}

export interface Outcome {
  type: 1 | 2;
  counter: number;
  result: ResultCode;
  amountMilli: number;
  reason: string;
  txHash?: string | undefined;
  /** Hex of the 11-byte downlink (also set in dry-run, where it is not published). */
  downlink: string;
  dryRun: boolean;
}

interface CounterState {
  at: number;
  downlink?: Buffer;
}

const TELEMETRY_BYTES = 12;

/** Rounds to 6 decimals (the payload's precision) without float noise. */
const e6 = (v: number) => Number((v / 1_000_000).toFixed(6));

export class Gateway {
  readonly #d: GatewayDeps;
  readonly #now: () => number;
  readonly #queue = new SerialQueue();
  /** Uplinks already seen (TTN uplink ID, else fCnt + payload): exact re-deliveries are dropped. */
  readonly #frames = new Map<string, number>();
  /** (type, counter) of presses handled or in progress within the window: never paid twice. */
  readonly #presses = new Map<string, CounterState>();

  constructor(deps: GatewayDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Accepts one TTN uplink. Returns the outcome of a payment press (after it finished), or
   * undefined when the uplink was ignored (other port, poll, duplicate, undecodable).
   */
  handle(up: TtnUplink): Promise<Outcome | undefined> {
    const log = this.#d.log;
    this.#prune();
    if (up.fPort !== UPLINK_FPORT) {
      log.debug({ fPort: up.fPort, fCnt: up.fCnt }, "uplink on another port ignored");
      return Promise.resolve(undefined);
    }
    let msg;
    try {
      msg = decodeUplink(up.payload);
    } catch (err) {
      log.warn({ fCnt: up.fCnt, payload: up.payload.toString("hex"), err: err instanceof PayloadError ? err.message : String(err) }, "undecodable uplink");
      return Promise.resolve(undefined);
    }
    const frameKey = up.uplinkId ?? `${up.devAddr ?? "-"}/${up.fCnt}/${up.payload.toString("hex")}`;
    if (this.#frames.has(frameKey)) {
      log.info({ fCnt: up.fCnt, counter: msg.counter }, "duplicate uplink dropped");
      return Promise.resolve(undefined);
    }
    this.#frames.set(frameKey, this.#now());

    if (msg.type === 3) {
      log.debug({ fCnt: up.fCnt, counter: msg.counter }, "poll ignored");
      return Promise.resolve(undefined);
    }

    // The firmware counter restarts at 1 after a reboot, so a (type, counter) pair is only a
    // duplicate within the window.
    const pressKey = `${msg.type}/${msg.counter}`;
    const seen = this.#presses.get(pressKey);
    if (seen) {
      // Same press again within the window. Never pay twice; repeat the answer if there is one.
      log.warn({ fCnt: up.fCnt, counter: msg.counter, type: msg.type, answered: Boolean(seen.downlink) }, "press already handled, not paying again");
      if (seen.downlink && !this.#d.settings.dryRun) this.#publish(seen.downlink, msg.counter);
      return Promise.resolve(undefined);
    }
    const state: CounterState = { at: this.#now() };
    this.#presses.set(pressKey, state); // set synchronously: a concurrent duplicate sees it

    log.info({ fCnt: up.fCnt, counter: msg.counter, type: msg.type, simulated: up.simulated }, msg.type === 1 ? "telemetry press" : "hacked-firmware press");
    return this.#queue.run(async () => {
      const outcome = msg.type === 1 ? await this.#telemetry(msg, up) : await this.#hacked(msg);
      const downlink = Buffer.from(outcome.downlink, "hex");
      state.downlink = downlink;
      const logFields = { counter: outcome.counter, type: outcome.type, result: outcome.result, text: RESULT_NAMES[outcome.result], reason: outcome.reason, amountMilli: outcome.amountMilli, txHash: outcome.txHash, downlink: outcome.downlink };
      if (this.#d.settings.dryRun) {
        log.info(logFields, "dry run: downlink not published");
      } else {
        log.info(logFields, "press handled");
        await this.#publish(downlink, outcome.counter);
      }
      return outcome;
    });
  }

  async #publish(downlink: Buffer, counter: number): Promise<void> {
    try {
      await this.#d.publish(downlink);
      this.#d.log.info({ counter, downlink: downlink.toString("hex") }, "downlink queued");
    } catch (err) {
      this.#d.log.error({ counter, err: err instanceof Error ? err.message : String(err) }, "downlink publish failed");
    }
  }

  #prune(): void {
    const cutoff = this.#now() - this.#d.settings.dedupWindowMs;
    for (const [k, at] of this.#frames) if (at <= cutoff) this.#frames.delete(k);
    // A press still in progress is kept whatever its age.
    for (const [k, s] of this.#presses) if (s.at <= cutoff && s.downlink) this.#presses.delete(k);
  }

  #outcome(type: 1 | 2, counter: number, result: ResultCode, amountMilli: number, reason: string, txHash?: string): Outcome {
    const downlink = encodeDownlink({ result, counter, amountMilli, txHash }).toString("hex");
    return { type, counter, result, amountMilli, reason, txHash, downlink, dryRun: this.#d.settings.dryRun };
  }

  async #sign(entry: xdr.SorobanAuthorizationEntry): Promise<string> {
    const ledger = await this.#d.chain.latestLedger();
    const t0 = this.#now();
    const signed = await this.#d.chain.signEntry(entry, this.#d.signer, ledger + this.#d.settings.expirationLedgers);
    this.#d.log.info({ signer: this.#d.signer.kind, digest: signed.digest.toString("hex"), signMs: this.#now() - t0, validUntil: ledger + this.#d.settings.expirationLedgers }, "authorization signed");
    return signed.entry.toXDR("base64");
  }

  #failure(type: 1 | 2, counter: number, amountMilli: number, err: unknown): Outcome {
    if (err instanceof ChainError) {
      this.#d.log.warn({ counter, reason: err.reason, err: err.message }, "chain step failed");
      return this.#outcome(type, counter, err.result, amountMilli, err.reason);
    }
    const e = err as { code?: unknown; message?: unknown };
    const reason = typeof e?.code === "string" ? e.code : "internal_error";
    this.#d.log.error({ counter, reason, err: typeof e?.message === "string" ? e.message : String(err) }, "press failed");
    return this.#outcome(type, counter, Result.Error, amountMilli, reason);
  }

  async #relay(type: 1 | 2, counter: number, amountMilli: number, req: RelayRequest): Promise<Outcome> {
    if (this.#d.settings.dryRun) {
      this.#d.log.info({ counter, invoiceId: req.invoiceId, record: req.record, authEntry: req.authEntry }, "dry run: relay skipped");
      return this.#outcome(type, counter, Result.Error, amountMilli, "dry_run");
    }
    const t0 = this.#now();
    const r = await this.#d.service.relay(req);
    this.#d.log.info({ counter, status: r.status, ok: r.ok, result: r.result, reason: r.ok ? undefined : r.reason, txHash: r.txHash, relayMs: this.#now() - t0 }, "relay answered");
    return r.ok
      ? this.#outcome(type, counter, Result.Paid, amountMilli, "paid", r.txHash)
      : this.#outcome(type, counter, r.result, amountMilli, r.reason, r.txHash);
  }

  /** Type 1: quote → preflight → recording simulation → sign → relay with invoice and record. */
  async #telemetry(msg: TelemetryUplink, up: TtnUplink): Promise<Outcome> {
    const s = this.#d.settings;
    const log = this.#d.log;
    let amountMilli = 0;
    try {
      const q = await this.#d.service.quote(s.wallet, "telemetry", TELEMETRY_BYTES);
      if (!q.ok) {
        log.warn({ counter: msg.counter, status: q.status, error: q.error }, "quote failed");
        return this.#outcome(1, msg.counter, Result.Error, 0, `quote_${q.error}`);
      }
      const quote = q.quote;
      amountMilli = baseToMilli(quote.amount);
      log.info({ counter: msg.counter, invoiceId: quote.invoiceId, payTo: quote.payTo, amount: quote.amount.toString(), expiresAt: quote.expiresAt.toISOString() }, "quote received");
      const bad =
        quote.token !== s.token ? "quote_wrong_token"
        : quote.amount <= 0n ? "quote_bad_amount"
        : quote.amount > s.maxQuoteAmount ? "quote_over_gateway_max"
        : quote.payTo === s.wallet ? "quote_bad_payee"
        : quote.expiresAt.getTime() <= this.#now() ? "quote_expired"
        : undefined;
      if (bad) {
        log.warn({ counter: msg.counter, reason: bad }, "quote refused");
        return this.#outcome(1, msg.counter, Result.Error, amountMilli, bad);
      }

      const pre = await this.#d.chain.preflight(quote.payTo, quote.amount);
      if (!pre.ok) {
        log.warn({ counter: msg.counter, result: pre.result, reason: pre.reason }, "preflight rejected, not signing");
        return this.#outcome(1, msg.counter, pre.result, amountMilli, pre.reason);
      }
      log.info({ counter: msg.counter, dailyLeft: pre.remaining.toString() }, "preflight ok");

      const entry = await this.#d.chain.simulatedEntry(quote.payTo, quote.amount);
      const authEntry = await this.#sign(entry);
      const record: RelayRecord = {
        ttnDeviceId: s.ttnDeviceId,
        counter: msg.counter,
        lat: e6(msg.latE6),
        lon: e6(msg.lonE6),
        fix: msg.fix,
        receivedAt: up.receivedAt,
      };
      return await this.#relay(1, msg.counter, amountMilli, { authEntry, invoiceId: quote.invoiceId, record });
    } catch (err) {
      return this.#failure(1, msg.counter, amountMilli, err);
    }
  }

  /**
   * Type 2, simulated compromised firmware: sign a transfer of amount × 10^4 base units to the
   * attacker without preflight or simulation, relay without invoice. Only the chain stops it.
   */
  async #hacked(msg: HackedUplink): Promise<Outcome> {
    const s = this.#d.settings;
    try {
      const amount = milliToBase(msg.amountMilli);
      this.#d.log.warn({ counter: msg.counter, to: s.attacker, amount: amount.toString() }, "hacked-firmware demo: signing a payment to a non-allowed payee");
      const entry = this.#d.chain.localEntry(s.attacker, amount);
      const authEntry = await this.#sign(entry);
      return await this.#relay(2, msg.counter, msg.amountMilli, { authEntry });
    } catch (err) {
      return this.#failure(2, msg.counter, msg.amountMilli, err);
    }
  }
}
