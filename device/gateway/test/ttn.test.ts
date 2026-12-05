import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import pino from "pino";
import { downlinkMessage, parseRxMetadata, parseUplink, topics, TtnClient, type ConnectFn, type MqttClientLike, type TtnUplink } from "../src/ttn.ts";

const fixture = readFileSync(new URL("./fixtures/ttn-uplink.json", import.meta.url), "utf8");
const log = pino({ level: "silent" });

class FakeMqtt extends EventEmitter implements MqttClientLike {
  options: { reconnectPeriod?: number } = {};
  subscribed: string[] = [];
  published: { topic: string; message: string }[] = [];
  ended = false;
  failPublish = false;
  subscribe(topic: string, _o: unknown, cb: (err?: Error | null) => void) {
    this.subscribed.push(topic);
    cb(null);
    return this;
  }
  publish(topic: string, message: string, _o: unknown, cb: (err?: Error) => void) {
    if (this.failPublish) return cb(new Error("offline")), this;
    this.published.push({ topic, message });
    cb();
    return this;
  }
  end(_f?: boolean, cb?: () => void) {
    this.ended = true;
    cb?.();
    return this;
  }
}

function setup() {
  const fake = new FakeMqtt();
  let url = "";
  let opts: Record<string, unknown> = {};
  const connect: ConnectFn = (u, o) => {
    url = u;
    opts = o as Record<string, unknown>;
    fake.options.reconnectPeriod = o.reconnectPeriod;
    return fake;
  };
  const ttn = new TtnClient({ host: "eu1.cloud.thethings.network", port: 8883, appId: "wl55-buton@ttn", deviceIds: ["heltec-ab02s", "nucleo-wl55-b3"], apiKey: "NNSXS.secret", minBackoffMs: 1000, maxBackoffMs: 8000 }, log, connect);
  return { fake, ttn, url: () => url, opts: () => opts };
}

test("topics: only this device's up topic; downlinks replace the queue", () => {
  assert.deepEqual(topics({ appId: "wl55-buton@ttn", deviceId: "heltec-ab02s" }), {
    up: "v3/wl55-buton@ttn/devices/heltec-ab02s/up",
    down: "v3/wl55-buton@ttn/devices/heltec-ab02s/down/replace",
  });
});

test("parseUplink: recorded TTN message shape", () => {
  const up = parseUplink(fixture)!;
  assert.equal(up.deviceId, "heltec-ab02s");
  assert.equal(up.fPort, 10);
  assert.equal(up.fCnt, 1);
  assert.equal(up.payload.toString("hex"), "010011000000000000000000");
  assert.equal(up.receivedAt, "2026-12-04T11:40:54.528602986Z");
  assert.equal(up.uplinkId, "as:up:01JEXAMPLE0000000000000000");
  assert.equal(up.simulated, false);
  assert.deepEqual(up.rxMetadata, [
    { gatewayId: "example-gateway", rssi: -34, snr: 12 },
    // Received on another cluster and forwarded by Packet Broker: the forwarder id is not used.
    { gatewayId: "packetbroker", rssi: -97, snr: 4.5 },
  ]);
});

test("parseUplink: rx_metadata of several gateways; malformed entries skipped, garbage values missing", () => {
  const m = JSON.parse(fixture);
  m.uplink_message.rx_metadata = [
    { gateway_ids: { gateway_id: "emre-gateway-one", eui: "AA" }, rssi: -71, channel_rssi: -71, snr: 7.25 },
    { gateway_ids: { gateway_id: "emre-gateway-ucuncu" }, rssi: -88.5 }, // snr 0 omitted (proto3)
    // Packet Broker (TTS shape): kept as "packetbroker", never as its forwarder gateway.
    { gateway_ids: { gateway_id: "packetbroker" }, packet_broker: { forwarder_net_id: "000013", forwarder_gateway_id: "emre-gateway-one" }, rssi: -50, snr: 9 },
    { gateway_ids: { eui: "BB" }, rssi: -50, snr: 9 }, // no gateway_id
    { gateway_ids: { gateway_id: 42 }, rssi: -40 },
    { gateway_ids: { gateway_id: "" }, rssi: -40 },
    { gateway_ids: "emre-gateway-one", rssi: -40 },
    { rssi: -40, snr: 1 },
    null,
    "garbage",
    7,
    { gateway_ids: { gateway_id: "noisy-gateway" }, rssi: "-60", snr: null },
    { gateway_ids: { gateway_id: "inf-gateway" }, rssi: Infinity, snr: Number.NaN }, // JSON turns these into null
  ];
  const up = parseUplink(JSON.stringify(m))!;
  assert.deepEqual(up.rxMetadata, [
    { gatewayId: "emre-gateway-one", rssi: -71, snr: 7.25 },
    { gatewayId: "emre-gateway-ucuncu", rssi: -88.5, snr: undefined },
    { gatewayId: "packetbroker", rssi: -50, snr: 9 },
    { gatewayId: "noisy-gateway", rssi: undefined, snr: undefined },
    { gatewayId: "inf-gateway", rssi: undefined, snr: undefined },
  ]);
  assert.deepEqual(parseRxMetadata([{ gateway_ids: { gateway_id: "gw1" }, rssi: Infinity, snr: -3 }]), [{ gatewayId: "gw1", rssi: undefined, snr: -3 }]);
});

test("parseUplink: missing or non-array rx_metadata → empty list, the uplink is still accepted", () => {
  const m = JSON.parse(fixture);
  delete m.uplink_message.rx_metadata;
  assert.deepEqual(parseUplink(JSON.stringify(m))!.rxMetadata, []);
  for (const bad of [null, {}, "x", 3, { gateway_ids: { gateway_id: "gw1" } }]) {
    m.uplink_message.rx_metadata = bad;
    const up = parseUplink(JSON.stringify(m));
    assert.ok(up, JSON.stringify(bad));
    assert.deepEqual(up.rxMetadata, []);
  }
});

test("parseUplink: proto3 zero values omitted, non-uplink messages rejected", () => {
  const m = JSON.parse(fixture);
  delete m.uplink_message.f_cnt;
  delete m.correlation_ids;
  const up = parseUplink(JSON.stringify(m))!;
  assert.equal(up.fCnt, 0);
  assert.equal(up.uplinkId, undefined);
  assert.equal(parseUplink("not json"), undefined);
  assert.equal(parseUplink(JSON.stringify({ end_device_ids: { device_id: "x" } })), undefined);
  assert.equal(parseUplink(JSON.stringify({ ...m, uplink_message: { ...m.uplink_message, frm_payload: "!!" } })), undefined);
});

test("downlinkMessage: FPort 11, HIGH priority, unconfirmed, base64", () => {
  const d = Buffer.from("000011000000321a2b3c4d", "hex");
  assert.deepEqual(JSON.parse(downlinkMessage(d)), { downlinks: [{ f_port: 11, frm_payload: d.toString("base64"), priority: "HIGH", confirmed: false }] });
});

test("TtnClient: connects with the app as username, subscribes on every connect", () => {
  const { fake, url, opts } = setup();
  assert.equal(url(), "mqtts://eu1.cloud.thethings.network:8883");
  assert.equal(opts().username, "wl55-buton@ttn");
  assert.equal(opts().password, "NNSXS.secret");
  assert.equal(opts().clean, true);
  fake.emit("connect");
  fake.emit("connect");
  const both = ["v3/wl55-buton@ttn/devices/heltec-ab02s/up", "v3/wl55-buton@ttn/devices/nucleo-wl55-b3/up"];
  assert.deepEqual(fake.subscribed, [...both, ...both]);
});

test("TtnClient: reconnect backoff doubles up to the max and resets on connect", () => {
  const { fake, ttn } = setup();
  const periods: number[] = [];
  for (let i = 0; i < 6; i++) {
    fake.emit("reconnect");
    periods.push(fake.options.reconnectPeriod!);
  }
  assert.deepEqual(periods, [2000, 4000, 8000, 8000, 8000, 8000]);
  fake.emit("connect");
  assert.equal(fake.options.reconnectPeriod, 1000);
  assert.equal(ttn.backoffMs, 1000);
});

test("TtnClient: subscribes to every served device and delivers their uplinks only", () => {
  const { fake, ttn } = setup();
  fake.emit("connect");
  assert.deepEqual(fake.subscribed, ["v3/wl55-buton@ttn/devices/heltec-ab02s/up", "v3/wl55-buton@ttn/devices/nucleo-wl55-b3/up"]);
  const got: TtnUplink[] = [];
  ttn.onUplink((u) => got.push(u));
  const t = "v3/wl55-buton@ttn/devices/heltec-ab02s/up";
  fake.emit("message", t, Buffer.from(fixture));
  const second = JSON.parse(fixture);
  second.end_device_ids.device_id = "nucleo-wl55-b3";
  fake.emit("message", "v3/wl55-buton@ttn/devices/nucleo-wl55-b3/up", Buffer.from(JSON.stringify(second)));
  // A message whose device does not match its topic, an unserved device, garbage: dropped.
  fake.emit("message", t, Buffer.from(JSON.stringify(second)));
  const other = JSON.parse(fixture);
  other.end_device_ids.device_id = "other-device";
  fake.emit("message", "v3/wl55-buton@ttn/devices/other-device/up", Buffer.from(JSON.stringify(other)));
  fake.emit("message", t, Buffer.from("garbage"));
  assert.deepEqual(got.map((u) => u.deviceId), ["heltec-ab02s", "nucleo-wl55-b3"]);
});

test("TtnClient: publishes downlinks on down/replace; errors propagate; close ends the client", async () => {
  const { fake, ttn } = setup();
  await ttn.publishDownlink("heltec-ab02s", Buffer.alloc(11));
  await ttn.publishDownlink("nucleo-wl55-b3", Buffer.alloc(11));
  assert.deepEqual(fake.published.map((p) => p.topic), ["v3/wl55-buton@ttn/devices/heltec-ab02s/down/replace", "v3/wl55-buton@ttn/devices/nucleo-wl55-b3/down/replace"]);
  await assert.rejects(ttn.publishDownlink("other-device", Buffer.alloc(11)), /not a served device/);
  fake.failPublish = true;
  await assert.rejects(ttn.publishDownlink("heltec-ab02s", Buffer.alloc(11)), /offline/);
  await ttn.close();
  assert.ok(fake.ended);
});
