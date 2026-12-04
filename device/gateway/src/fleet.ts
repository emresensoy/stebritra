// Fleet arbitration: several SteBriTra gateways receive the same sensor; exactly one pays per press.
// Every daemon of the fleet sees the same TTN uplink (same rx_metadata), so each one reaches the same
// decision on its own, without talking to the others.
import type { RxMetadata } from "./ttn.ts";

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
