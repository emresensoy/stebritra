// Fleet arbitration: several SteBriTra gateways receive the same sensor; exactly one pays per press.
// Every daemon of the fleet sees the same TTN uplink (same rx_metadata), so each one reaches the same
// decision on its own, without talking to the others.
import type { Logger } from "pino";
import type { RxMetadata } from "./ttn.ts";

/** The fleet one press is arbitrated in: this gateway and every fleet gateway serving the sensor. */
export interface FleetMembership {
  self: string;
  members: readonly string[];
}

/** The wallet's fleet as the service answers it (`GET /v1/fleet`, D-026). */
export interface FleetView {
  /** This board's TTN gateway id; null: not in a fleet, every press is handled. */
  self: string | null;
  /** Sensor → fleet gateway ids (this one included). */
  sensors: Record<string, string[]>;
}

/**
 * Fleet membership from the service (D-026): fetched at start, refreshed periodically. A failed
 * refresh keeps the last view, so a short service outage does not change who pays. Every daemon
 * reads the same registry; while one has refreshed and another not (≤ one interval), the service's
 * one-payment-per-press rule still stops a double payment.
 */
export class FleetSource {
  #view: FleetView;
  readonly #fetch: () => Promise<FleetView>;
  readonly #log: Logger;

  constructor(initial: FleetView, fetchView: () => Promise<FleetView>, log: Logger) {
    this.#view = initial;
    this.#fetch = fetchView;
    this.#log = log;
  }

  get view(): FleetView {
    return this.#view;
  }

  /** The fleet a press of `deviceId` is arbitrated in; undefined: not in a fleet, handle every press. */
  forDevice(deviceId: string): FleetMembership | undefined {
    const self = this.#view.self;
    if (self === null) return undefined;
    return { self, members: this.#view.sensors[deviceId] ?? [self] };
  }

  /** Fetches the view again; on failure keeps the last one. Never throws. */
  async refresh(): Promise<void> {
    try {
      const next = await this.#fetch();
      if (JSON.stringify(next) !== JSON.stringify(this.#view)) this.#log.info({ fleet: next }, "fleet changed");
      this.#view = next;
    } catch (err) {
      this.#log.warn({ err: err instanceof Error ? err.message : String(err) }, "fleet refresh failed, keeping the last view");
    }
  }
}

/**
 * `mine`: this gateway received the press best, so it handles it. `other`: another fleet gateway
 * received it better. `not_received`: this gateway is not in the uplink's metadata (or no fleet
 * gateway is), so another one or none handles it.
 */
export type FleetDecision = "mine" | "other" | "not_received";

export interface Arbitration {
  decision: FleetDecision;
  /** Best fleet gateway, if any fleet gateway received the press. */
  winner: string | undefined;
  /** Fleet gateways that received the press (best entry of each), best first. */
  entries: RxMetadata[];
}

/** Higher is better; a missing value ranks below any present value. */
function byValue(a: number | undefined, b: number | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return b - a;
}

/**
 * Total order, best first: highest rssi, then highest snr, then the lexicographically smallest
 * gateway id. A missing rssi or snr ranks below a present one. (Proto3 JSON omits zero values, so
 * a missing snr can mean 0 dB; that only matters on an exact rssi tie, and every daemon decides the
 * same way, which is what counts.)
 */
export function compareRx(a: RxMetadata, b: RxMetadata): number {
  return byValue(a.rssi, b.rssi) || byValue(a.snr, b.snr) || (a.gatewayId < b.gatewayId ? -1 : a.gatewayId > b.gatewayId ? 1 : 0);
}

/**
 * Decides whether this gateway (`self`) handles a press. Only entries of fleet gateways count; a
 * gateway listed more than once counts with its best entry. Pure: no I/O, no clock.
 */
export function arbitrate(rx: readonly RxMetadata[], fleet: Iterable<string>, self: string): Arbitration {
  const members = new Set(fleet);
  const best = new Map<string, RxMetadata>();
  for (const e of rx) {
    if (!members.has(e.gatewayId)) continue;
    const prev = best.get(e.gatewayId);
    if (!prev || compareRx(e, prev) < 0) best.set(e.gatewayId, e);
  }
  const entries = [...best.values()].sort(compareRx);
  const winner = entries[0]?.gatewayId;
  const decision: FleetDecision = !best.has(self) ? "not_received" : winner === self ? "mine" : "other";
  return { decision, winner, entries };
}
