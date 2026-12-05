// Per-uplink flow (docs/protocol/gateway-api.md, "Gateway flow").
import type { Logger } from "pino";
import type { xdr } from "@stellar/stellar-sdk";
import { ChainError, type PreflightOk, type PreflightRejected } from "./chain.ts";
import { arbitrate, compareRx, type FleetMembership } from "./fleet.ts";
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
import { declinedDigest, quoteDigest, type QuoteAuth, type DeclinedReport, type DeclinedResult, type QuoteResult, type RelayRecord, type RelayRequest, type RelayResult } from "./service.ts";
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
  quote(wallet: string, kind: "telemetry", bytes: number, auth: QuoteAuth): Promise<QuoteResult>;
  relay(req: RelayRequest): Promise<RelayResult>;
  declined(report: DeclinedReport): Promise<DeclinedResult>;
}

export interface GatewaySettings {
  wallet: string;
  token: string;
  attacker: string;
  expirationLedgers: number;
  maxQuoteAmount: bigint;
  /** Window in which the same (device, type, counter) counts as a duplicate press. */
  dedupWindowMs: number;
  /** A press that has not finished by then is answered with ERROR, so the queue never blocks. */
  pressDeadlineMs: number;
  /** Handle uplinks injected with TTN's simulate API (end-to-end tests). */
  acceptSimulated: boolean;
  dryRun: boolean;
  /**
   * Fleet mode: only the fleet gateway with the strongest reception handles a press
   * (`arbitrate`). Asked per press (the service's view can change); undefined, or a lookup that
   * answers undefined: every press is handled.
   */
  fleet?: ((deviceId: string) => FleetMembership | undefined) | undefined;
}

export interface GatewayDeps {
  settings: GatewaySettings;
  chain: ChainLike;
  signer: Signer;
  service: ServiceLike;
  /** Publishes a port 11 downlink to the device that sent the press (replace semantics). */
  publish: (payload: Buffer, deviceId: string) => Promise<void>;
  log: Logger;
  now?: () => number;
}

export interface Outcome {
  /** TTN end device that sent the press. */
  deviceId: string;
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

interface PressState {
  at: number;
  downlink?: Buffer;
  /** Fleet mode: another gateway handles this press (decision `other` or `not_received`). */
  other?: true;
}

/** A press that is finished here: answered, or left to another fleet gateway. */
const settled = (st: PressState) => Boolean(st.downlink || st.other);

/** Per-press context: the deadline flag and the amount known so far (for the deadline answer). */
interface PressCtx {
  expired: boolean;
  amountMilli: number;
  /** Set when the wallet's preflight refused a quoted payment: reported after the downlink. */
  declined?: { invoiceId: string };
}

class DeadlineError extends Error {}

const TELEMETRY_BYTES = 12;
/** Relay refusal: another wallet already pays or paid this press (D-026). */
const DUPLICATE_PRESS = "duplicate_press";
/** At most this many receivers are reported with a record (the service accepts 16). */
const MAX_RECEPTION = 16;

/** Rounds to 6 decimals (the payload's precision) without float noise. */
const e6 = (v: number) => Number((v / 1_000_000).toFixed(6));

/** Receivers of the uplink, best entry per gateway, best first (for the owner panel). */
function reception(up: TtnUplink): NonNullable<RelayRecord["reception"]> {
  const best = new Map<string, TtnUplink["rxMetadata"][number]>();
  for (const e of up.rxMetadata) {
    const prev = best.get(e.gatewayId);
    if (!prev || compareRx(e, prev) < 0) best.set(e.gatewayId, e);
  }
  return [...best.values()]
    .sort(compareRx)
    .slice(0, MAX_RECEPTION)
    .map((e) => ({ gatewayId: e.gatewayId, ...(e.rssi !== undefined ? { rssi: e.rssi } : {}), ...(e.snr !== undefined ? { snr: e.snr } : {}) }));
}

export class Gateway {
  readonly #d: GatewayDeps;
  readonly #now: () => number;
  readonly #queue = new SerialQueue();
  /** Uplinks already seen (TTN uplink ID, else fCnt + payload): exact re-deliveries are dropped. */
  readonly #frames = new Map<string, number>();
  /** (device, type, counter) of presses handled or in progress within the window: never paid twice. */
  readonly #presses = new Map<string, PressState>();
  /**
   * Last session per device. A smaller fCnt or another devAddr means a new session (rejoin/reboot):
   * the press counter restarted.
   */
  readonly #session = new Map<string, { fCnt: number; devAddr: string | undefined }>();

  constructor(deps: GatewayDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Accepts one TTN uplink. Returns the outcome of a payment press (after it finished), or
   * undefined when the uplink was ignored (other port, poll, duplicate, undecodable, simulated,
   * left to another fleet gateway).
   */
  handle(up: TtnUplink): Promise<Outcome | undefined> {
    const log = this.#d.log;
    const s = this.#d.settings;
    this.#prune();
    if (up.fPort !== UPLINK_FPORT) {
      log.debug({ fPort: up.fPort, fCnt: up.fCnt }, "uplink on another port ignored");
      return Promise.resolve(undefined);
    }
    if (up.simulated && !s.acceptSimulated) {
      log.warn({ fCnt: up.fCnt }, "simulated uplink ignored (ACCEPT_SIMULATED is off)");
      return Promise.resolve(undefined);
    }
    let msg;
    try {
      msg = decodeUplink(up.payload);
    } catch (err) {
      log.warn({ fCnt: up.fCnt, payload: up.payload.toString("hex"), err: err instanceof PayloadError ? err.message : String(err) }, "undecodable uplink");
      return Promise.resolve(undefined);
    }
    // Several sensors share one gateway: every key, counter and answer is per TTN end device.
    const dev = up.deviceId;
    // TTN does not always send an `as:up:` id. Without devAddr, the first frames after a rejoin
    // (fCnt and payload as in the old session) would be taken for re-deliveries.
    const frameKey = up.uplinkId ?? `${dev}/${up.devAddr ?? "-"}/${up.fCnt}/${up.payload.toString("hex")}`;
    if (this.#frames.has(frameKey)) {
      log.info({ device: dev, fCnt: up.fCnt, counter: msg.counter }, "duplicate uplink dropped");
      return Promise.resolve(undefined);
    }
    this.#frames.set(frameKey, this.#now());

    const last = this.#session.get(dev);
    const newAddr = last?.devAddr !== undefined && up.devAddr !== undefined && up.devAddr !== last.devAddr;
    if (last !== undefined && (up.fCnt < last.fCnt || newAddr)) {
      // New LoRaWAN session: the device rebooted or rejoined, so its press counter restarted.
      log.warn({ device: dev, fCnt: up.fCnt, lastFCnt: last.fCnt, devAddr: up.devAddr, lastDevAddr: last.devAddr }, "new session, forgetting answered presses");
      for (const [k, st] of this.#presses) if (k.startsWith(`${dev}/`) && settled(st)) this.#presses.delete(k);
    }
    this.#session.set(dev, { fCnt: up.fCnt, devAddr: up.devAddr ?? last?.devAddr });

    if (msg.type === 3) {
      // The poll opens a receive window; re-queue the stored answer for that press, if any.
      const answered = [this.#presses.get(`${dev}/1/${msg.counter}`), this.#presses.get(`${dev}/2/${msg.counter}`)]
        .filter((p): p is PressState & { downlink: Buffer } => Boolean(p?.downlink))
        .sort((a, b) => b.at - a.at)[0];
      log.debug({ device: dev, fCnt: up.fCnt, counter: msg.counter, answered: Boolean(answered) }, "poll");
      if (answered && !s.dryRun) return this.#publish(answered.downlink, dev, msg.counter).then(() => undefined);
      return Promise.resolve(undefined);
    }

    const pressKey = `${dev}/${msg.type}/${msg.counter}`;
    const seen = this.#presses.get(pressKey);
    if (seen?.other) {
      // Arbitrated once: a later frame of the same press is never re-arbitrated (it could differ).
      log.info({ device: dev, fCnt: up.fCnt, counter: msg.counter, type: msg.type }, "press left to another fleet gateway, ignored again");
      return Promise.resolve(undefined);
    }
    if (seen) {
      // Same press again within the window. Never pay twice; repeat the answer if there is one.
      log.warn({ device: dev, fCnt: up.fCnt, counter: msg.counter, type: msg.type, answered: Boolean(seen.downlink) }, "press already handled, not paying again");
      if (seen.downlink && !s.dryRun) void this.#publish(seen.downlink, dev, msg.counter);
      return Promise.resolve(undefined);
    }
    const fleet = s.fleet?.(dev);
    if (fleet) {
      if (up.simulated) {
        // TTN's simulate API sends no real rx_metadata: every fleet daemon with ACCEPT_SIMULATED handles it.
        log.info({ device: dev, fCnt: up.fCnt, counter: msg.counter, type: msg.type }, "simulated press bypasses fleet arbitration");
      } else {
        const a = arbitrate(up.rxMetadata, fleet.members, fleet.self);
        log.info(
          { device: dev, fCnt: up.fCnt, counter: msg.counter, type: msg.type, decision: a.decision, winner: a.winner, self: fleet.self, fleet: a.entries },
          "fleet arbitration",
        );
        if (a.decision !== "mine") {
          // Recorded like a handled press, so a later frame of it is neither re-arbitrated nor paid.
          this.#presses.set(pressKey, { at: this.#now(), other: true });
          return Promise.resolve(undefined);
        }
      }
    }
    const state: PressState = { at: this.#now() };
    this.#presses.set(pressKey, state); // set synchronously: a concurrent duplicate sees it

    log.info({ device: dev, fCnt: up.fCnt, counter: msg.counter, type: msg.type, simulated: up.simulated }, msg.type === 1 ? "telemetry press" : "hacked-firmware press");
    return this.#queue.run(async () => {
      const ctx: PressCtx = { expired: false, amountMilli: 0 };
      const outcome = await this.#withDeadline(dev, msg.type, msg.counter, ctx, () => (msg.type === 1 ? this.#telemetry(msg, up, ctx) : this.#hacked(msg, dev, ctx)));
      if (outcome.reason === DUPLICATE_PRESS) {
        // Another fleet gateway pays this press (the service refused a second payment). Its answer
        // is the sensor's; a downlink from here would replace it in TTN's queue.
        state.other = true;
        log.warn({ device: dev, counter: outcome.counter, type: outcome.type, txHash: outcome.txHash }, "press paid by another gateway, no answer sent");
        return outcome;
      }
      const downlink = Buffer.from(outcome.downlink, "hex");
      state.downlink = downlink;
      const logFields = { device: dev, counter: outcome.counter, type: outcome.type, result: outcome.result, text: RESULT_NAMES[outcome.result], reason: outcome.reason, amountMilli: outcome.amountMilli, txHash: outcome.txHash, downlink: outcome.downlink };
      if (s.dryRun) {
        log.info(logFields, "dry run: downlink not published");
        if (ctx.declined) log.info({ counter: outcome.counter, invoiceId: ctx.declined.invoiceId }, "dry run: declined report skipped");
      } else {
        log.info(logFields, "press handled");
        await this.#publish(downlink, dev, outcome.counter);
        // After the downlink is queued, so the report never delays or changes it; signed inside the
        // press task, so it never slips in front of the next press's payment signature on the chip.
        // A press answered by the deadline is not reported (its late result is discarded).
        if (ctx.declined && !ctx.expired) await this.#reportDeclined(ctx.declined.invoiceId, outcome.counter);
      }
      return outcome;
    });
  }

  /**
   * Runs one press with a deadline. On expiry the press is answered with ERROR at once; the late
   * work checks `ctx.expired` before signing and before relaying, and its result is discarded.
   */
  async #withDeadline(deviceId: string, type: 1 | 2, counter: number, ctx: PressCtx, work: () => Promise<Outcome>): Promise<Outcome> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<Outcome>((resolve) => {
      timer = setTimeout(() => {
        ctx.expired = true;
        this.#d.log.error({ device: deviceId, counter, deadlineMs: this.#d.settings.pressDeadlineMs }, "press deadline reached");
        resolve(this.#outcome(deviceId, type, counter, Result.Error, ctx.amountMilli, "deadline"));
      }, this.#d.settings.pressDeadlineMs);
    });
    try {
      return await Promise.race([work(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  #publish(downlink: Buffer, deviceId: string, counter: number): Promise<void> {
    return this.#d.publish(downlink, deviceId).then(
      () => void this.#d.log.info({ device: deviceId, counter, downlink: downlink.toString("hex") }, "downlink queued"),
      (err) => void this.#d.log.error({ device: deviceId, counter, err: err instanceof Error ? err.message : String(err) }, "downlink publish failed"),
    );
  }

  /**
   * Tells the service that the wallet's preflight refused this invoice, so the owner panel shows
   * it as blocked (the service re-checks the preflight itself). The device signs
   * `declinedDigest(invoiceId, counter)` with the same signer as payments; that digest can never be
   * a Soroban authorization payload (see `declinedDigest`). Resolves once signed (or signing
   * failed); the HTTP request is fire-and-forget. Never throws: failures are logged.
   */
  async #reportDeclined(invoiceId: string, counter: number): Promise<void> {
    const log = this.#d.log;
    const failed = (err: unknown) => log.warn({ counter, invoiceId, err: err instanceof Error ? err.message : String(err) }, "declined payment report failed");
    let signature: string;
    try {
      signature = (await this.#d.signer.sign(declinedDigest(invoiceId, counter))).toString("hex");
    } catch (err) {
      failed(err);
      return;
    }
    void (async () => {
      try {
        const r = await this.#d.service.declined({ invoiceId, counter, signature });
        if (r.ok) log.info({ counter, invoiceId, result: r.result, reason: r.reason }, "declined payment reported");
        else log.warn({ counter, invoiceId, status: r.status, error: r.error }, "declined payment report failed");
      } catch (err) {
        failed(err);
      }
    })();
  }

  #prune(): void {
    const cutoff = this.#now() - this.#d.settings.dedupWindowMs;
    for (const [k, at] of this.#frames) if (at <= cutoff) this.#frames.delete(k);
    // A press still in progress is kept whatever its age.
    for (const [k, st] of this.#presses) if (st.at <= cutoff && settled(st)) this.#presses.delete(k);
  }

  #outcome(deviceId: string, type: 1 | 2, counter: number, result: ResultCode, amountMilli: number, reason: string, txHash?: string): Outcome {
    const downlink = encodeDownlink({ result, counter, amountMilli, txHash }).toString("hex");
    return { deviceId, type, counter, result, amountMilli, reason, txHash, downlink, dryRun: this.#d.settings.dryRun };
  }

  async #sign(entry: xdr.SorobanAuthorizationEntry, ctx: PressCtx): Promise<string> {
    const ledger = await this.#d.chain.latestLedger();
    if (ctx.expired) throw new DeadlineError();
    const t0 = this.#now();
    const validUntil = ledger + this.#d.settings.expirationLedgers;
    const signed = await this.#d.chain.signEntry(entry, this.#d.signer, validUntil);
    this.#d.log.info({ signer: this.#d.signer.kind, digest: signed.digest.toString("hex"), signMs: this.#now() - t0, validUntil }, "authorization signed");
    return signed.entry.toXDR("base64");
  }

  #failure(deviceId: string, type: 1 | 2, counter: number, amountMilli: number, err: unknown): Outcome {
    if (err instanceof DeadlineError) return this.#outcome(deviceId, type, counter, Result.Error, amountMilli, "deadline");
    if (err instanceof ChainError) {
      this.#d.log.warn({ counter, reason: err.reason, err: err.message }, "chain step failed");
      return this.#outcome(deviceId, type, counter, err.result, amountMilli, err.reason);
    }
    const e = err as { code?: unknown; message?: unknown };
    const reason = typeof e?.code === "string" ? e.code : "internal_error";
    this.#d.log.error({ counter, reason, err: typeof e?.message === "string" ? e.message : String(err) }, "press failed");
    return this.#outcome(deviceId, type, counter, Result.Error, amountMilli, reason);
  }

  async #relay(deviceId: string, type: 1 | 2, counter: number, amountMilli: number, req: RelayRequest, ctx: PressCtx): Promise<Outcome> {
    if (ctx.expired) throw new DeadlineError();
    if (this.#d.settings.dryRun) {
      // The signed entry itself is not logged (the digest was logged at signing).
      this.#d.log.info({ counter, invoiceId: req.invoiceId, fix: req.record?.fix }, "dry run: relay skipped");
      return this.#outcome(deviceId, type, counter, Result.Error, amountMilli, "dry_run");
    }
    const t0 = this.#now();
    const r = await this.#d.service.relay(req);
    this.#d.log.info({ counter, status: r.status, ok: r.ok, result: r.result, reason: r.ok ? undefined : r.reason, detail: r.ok ? undefined : r.detail, txHash: r.txHash, relayMs: this.#now() - t0 }, "relay answered");
    return r.ok
      ? this.#outcome(deviceId, type, counter, Result.Paid, amountMilli, "paid", r.txHash)
      : this.#outcome(deviceId, type, counter, r.result, amountMilli, r.reason, r.txHash);
  }

  /** Record for the service. Coordinates outside ±90° / ±180° are sent as "no fix". */
  #record(msg: TelemetryUplink, up: TtnUplink): RelayRecord {
    const valid = Math.abs(msg.latE6) <= 90_000_000 && Math.abs(msg.lonE6) <= 180_000_000;
    if (!valid) this.#d.log.warn({ counter: msg.counter }, "coordinates out of range, sent as no fix");
    const rx = reception(up);
    return {
      ttnDeviceId: up.deviceId,
      counter: msg.counter,
      lat: valid ? e6(msg.latE6) : 0,
      lon: valid ? e6(msg.lonE6) : 0,
      fix: valid && msg.fix,
      receivedAt: up.receivedAt,
      ...(rx.length > 0 ? { reception: rx } : {}),
    };
  }

  /** Type 1: quote → preflight → recording simulation → sign → relay with invoice and record. */
  async #telemetry(msg: TelemetryUplink, up: TtnUplink, ctx: PressCtx): Promise<Outcome> {
    const s = this.#d.settings;
    const log = this.#d.log;
    try {
      // The quote request is signed by the device (D-027): only it can open invoices for the wallet.
      const issuedAt = this.#now();
      const quoteSig = await this.#d.signer.sign(quoteDigest(s.wallet, "telemetry", TELEMETRY_BYTES, issuedAt));
      const q = await this.#d.service.quote(s.wallet, "telemetry", TELEMETRY_BYTES, { issuedAt, signature: quoteSig.toString("hex") });
      if (!q.ok) {
        log.warn({ counter: msg.counter, status: q.status, error: q.error }, "quote failed");
        return this.#outcome(up.deviceId, 1, msg.counter, Result.Error, 0, `quote_${q.error}`);
      }
      const quote = q.quote;
      ctx.amountMilli = baseToMilli(quote.amount);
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
        return this.#outcome(up.deviceId, 1, msg.counter, Result.Error, ctx.amountMilli, bad);
      }

      // The preflight and the recording simulation are both read-only: run them together to answer
      // sooner (the downlink must reach the sensor's receive window). Nothing is signed unless the
      // preflight passed; a simulation error counts only then.
      const simulated = this.#d.chain.simulatedEntry(quote.payTo, quote.amount).then(
        (entry) => ({ entry }),
        (err: unknown) => ({ err }),
      );
      const pre = await this.#d.chain.preflight(quote.payTo, quote.amount);
      if (!pre.ok) {
        log.warn({ counter: msg.counter, result: pre.result, reason: pre.reason }, "preflight rejected, not signing");
        ctx.declined = { invoiceId: quote.invoiceId };
        return this.#outcome(up.deviceId, 1, msg.counter, pre.result, ctx.amountMilli, pre.reason);
      }
      log.info({ counter: msg.counter, dailyLeft: pre.remaining.toString() }, "preflight ok");

      const sim = await simulated;
      if ("err" in sim) throw sim.err;
      const authEntry = await this.#sign(sim.entry, ctx);
      return await this.#relay(up.deviceId, 1, msg.counter, ctx.amountMilli, { authEntry, invoiceId: quote.invoiceId, record: this.#record(msg, up) }, ctx);
    } catch (err) {
      return this.#failure(up.deviceId, 1, msg.counter, ctx.amountMilli, err);
    }
  }

  /**
   * Type 2, simulated compromised firmware: sign a transfer of amount × 10^4 base units to the
   * attacker without preflight or simulation, relay without invoice. Only the chain stops it.
   */
  async #hacked(msg: HackedUplink, deviceId: string, ctx: PressCtx): Promise<Outcome> {
    const s = this.#d.settings;
    ctx.amountMilli = msg.amountMilli;
    try {
      const amount = milliToBase(msg.amountMilli);
      this.#d.log.warn({ counter: msg.counter, to: s.attacker, amount: amount.toString() }, "hacked-firmware demo: signing a payment to a non-allowed payee");
      const entry = this.#d.chain.localEntry(s.attacker, amount);
      const authEntry = await this.#sign(entry, ctx);
      return await this.#relay(deviceId, 2, msg.counter, msg.amountMilli, { authEntry }, ctx);
    } catch (err) {
      return this.#failure(deviceId, 2, msg.counter, msg.amountMilli, err);
    }
  }
}
