import { test } from "node:test";
import assert from "node:assert/strict";
import pino from "pino";
import { arbitrate, compareRx, FleetSource, type FleetView } from "../src/fleet.ts";
import type { RxMetadata } from "../src/ttn.ts";

const ONE = "emre-gateway-one";
const THREE = "emre-gateway-ucuncu";
const fleet = [ONE, THREE];
const rx = (gatewayId: string, rssi?: number, snr?: number): RxMetadata => ({ gatewayId, rssi, snr });

test("arbitrate: highest rssi wins; both daemons reach the same decision", () => {
  const meta = [rx(ONE, -80, 9), rx(THREE, -60, 2)];
  const a = arbitrate(meta, fleet, ONE);
  assert.equal(a.decision, "other");
  assert.equal(a.winner, THREE);
  assert.deepEqual(a.entries, [rx(THREE, -60, 2), rx(ONE, -80, 9)]);
  const b = arbitrate(meta, fleet, THREE);
  assert.equal(b.decision, "mine");
  assert.equal(b.winner, THREE);
});

test("arbitrate: rssi tie → highest snr; snr tie → smallest gateway id", () => {
  assert.equal(arbitrate([rx(ONE, -70, 3), rx(THREE, -70, 7.5)], fleet, THREE).decision, "mine");
  assert.equal(arbitrate([rx(ONE, -70, 3), rx(THREE, -70, 7.5)], fleet, ONE).decision, "other");
  // "emre-gateway-one" < "emre-gateway-ucuncu"
  assert.equal(arbitrate([rx(THREE, -70, 5), rx(ONE, -70, 5)], fleet, ONE).decision, "mine");
  assert.equal(arbitrate([rx(THREE, -70, 5), rx(ONE, -70, 5)], fleet, THREE).decision, "other");
  // Both snr missing: the id decides.
  assert.equal(arbitrate([rx(THREE, -70), rx(ONE, -70)], fleet, ONE).winner, ONE);
});

test("arbitrate: a missing rssi ranks below any rssi; a missing snr below any snr", () => {
  assert.equal(arbitrate([rx(ONE, undefined, 12), rx(THREE, -120, -15)], fleet, ONE).winner, THREE);
  assert.equal(arbitrate([rx(ONE, -70), rx(THREE, -70, -15)], fleet, ONE).winner, THREE);
  // Neither has rssi: snr, then id decide.
  assert.equal(arbitrate([rx(ONE, undefined, 1), rx(THREE, undefined, 2)], fleet, ONE).winner, THREE);
  assert.equal(arbitrate([rx(THREE), rx(ONE)], fleet, THREE).winner, ONE);
});

test("arbitrate: the order of rx_metadata does not matter (total order)", () => {
  const meta = [rx(ONE, -70, 5), rx(THREE, -70), rx("emre-gateway-iki", -70, 10)];
  const members = [...fleet, "emre-gateway-iki"];
  const winners = new Set<string | undefined>();
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    winners.add(arbitrate(order.map((i) => meta[i]!), members, ONE).winner);
  }
  assert.deepEqual([...winners], ["emre-gateway-iki"]);
  assert.ok(compareRx(rx(ONE, -70, 5), rx(THREE, -70)) < 0);
  assert.equal(compareRx(rx(ONE, -70, 5), rx(ONE, -70, 5)), 0);
});

test("arbitrate: a gateway listed more than once counts with its best entry", () => {
  const meta = [rx(ONE, -90, 1), rx(THREE, -70, 4), rx(ONE, -60, 2), rx(ONE, -95)];
  const a = arbitrate(meta, fleet, ONE);
  assert.equal(a.decision, "mine");
  assert.deepEqual(a.entries, [rx(ONE, -60, 2), rx(THREE, -70, 4)]);
});

test("arbitrate: gateways outside the fleet are ignored, even when stronger", () => {
  const meta = [rx("someone-elses-gw", -30, 12), rx("packetbroker", -20, 10), rx(ONE, -100, -5)];
  const a = arbitrate(meta, fleet, ONE);
  assert.equal(a.decision, "mine");
  assert.equal(a.winner, ONE);
  assert.deepEqual(a.entries, [rx(ONE, -100, -5)]);
});

test("arbitrate: own gateway absent → not_received; no fleet gateway → not_received without winner", () => {
  const a = arbitrate([rx(THREE, -110, -10)], fleet, ONE);
  assert.equal(a.decision, "not_received");
  assert.equal(a.winner, THREE);
  const b = arbitrate([rx("someone-elses-gw", -40, 9)], fleet, ONE);
  assert.deepEqual(b, { decision: "not_received", winner: undefined, entries: [] });
  assert.deepEqual(arbitrate([], fleet, ONE), { decision: "not_received", winner: undefined, entries: [] });
});

test("arbitrate: a fleet of one handles every press it received", () => {
  assert.equal(arbitrate([rx(ONE, -120), rx("other-gw", -40)], [ONE], ONE).decision, "mine");
  assert.equal(arbitrate([rx("other-gw", -40)], [ONE], ONE).decision, "not_received");
});

test("FleetSource: per-sensor members, off when self is null, keeps the last view on a failed refresh", async () => {
  const lines: string[] = [];
  const log = pino({ level: "info" }, { write: (l: string) => void lines.push(l) });
  let next: Promise<FleetView> = Promise.resolve({ self: ONE, sensors: { "heltec-ab02s": [ONE, THREE] } });
  const src = new FleetSource({ self: null, sensors: {} }, () => next, log);
  assert.equal(src.forDevice("heltec-ab02s"), undefined);
  await src.refresh();
  assert.deepEqual(src.forDevice("heltec-ab02s"), { self: ONE, members: [ONE, THREE] });
  // A sensor the view does not list: alone in its fleet (handled when this gateway receives it).
  assert.deepEqual(src.forDevice("other-sensor"), { self: ONE, members: [ONE] });
  assert.ok(lines.some((l) => l.includes("fleet changed")));
  next = Promise.reject(new Error("fleet: timeout"));
  await src.refresh();
  assert.deepEqual(src.forDevice("heltec-ab02s"), { self: ONE, members: [ONE, THREE] });
  assert.ok(lines.some((l) => l.includes("fleet refresh failed")));
});
