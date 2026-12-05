// The Things Network v3 MQTT: uplinks in, port 11 downlinks out.
import mqtt from "mqtt";
import type { Logger } from "pino";
import { z } from "zod";
import { DOWNLINK_FPORT } from "./payload.ts";

/** The part of a TTN uplink message the gateway uses. */
export interface TtnUplink {
  deviceId: string;
  devAddr: string | undefined;
  /** TTN's `as:up:…` correlation ID: the same for every re-delivery of one uplink. */
  uplinkId: string | undefined;
  fPort: number;
  fCnt: number;
  payload: Buffer;
  receivedAt: string;
  simulated: boolean;
  /** One entry per receiving gateway (`uplink_message.rx_metadata`); empty when TTN sent none. */
  rxMetadata: RxMetadata[];
}

/** Reception of one uplink by one gateway. */
export interface RxMetadata {
  /** TTN gateway id (`gateway_ids.gateway_id`). */
  gatewayId: string;
  /** dBm. Undefined when missing or not a finite number. */
  rssi: number | undefined;
  /** dB. Undefined when missing or not a finite number (proto3 JSON also omits 0). */
  snr: number | undefined;
}

const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * Reads `uplink_message.rx_metadata` defensively. An entry without a non-empty string
 * `gateway_ids.gateway_id` is skipped; a garbage rssi/snr is treated as missing. Never throws.
 *
 * Packet Broker: an uplink received on another cluster or network arrives as an entry with
 * `gateway_ids.gateway_id: "packetbroker"` and the real gateway in `packet_broker.forwarder_gateway_id`.
 * It is kept as gateway `packetbroker`; the forwarder id is deliberately not read, so traffic via
 * Packet Broker never counts as a fleet receiver (fleet gateways must be on the device's cluster).
 */
export function parseRxMetadata(raw: unknown): RxMetadata[] {
  if (!Array.isArray(raw)) return [];
  const out: RxMetadata[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const ids = (e as { gateway_ids?: unknown }).gateway_ids;
    const gatewayId = typeof ids === "object" && ids !== null ? (ids as { gateway_id?: unknown }).gateway_id : undefined;
    if (typeof gatewayId !== "string" || gatewayId === "") continue;
    out.push({ gatewayId, rssi: finite((e as { rssi?: unknown }).rssi), snr: finite((e as { snr?: unknown }).snr) });
  }
  return out;
}

// Proto3 JSON omits zero values, so f_cnt 0 or an empty payload arrive as missing fields.
const UplinkMessage = z.object({
  end_device_ids: z.object({ device_id: z.string(), dev_addr: z.string().optional() }).loose(),
  correlation_ids: z.array(z.string()).optional(),
  received_at: z.string().optional(),
  simulated: z.boolean().optional(),
  uplink_message: z
    .object({
      f_port: z.number().int().optional(),
      f_cnt: z.number().int().optional(),
      frm_payload: z.base64().optional(),
      received_at: z.string().optional(),
      // Parsed by parseRxMetadata: a malformed entry must not reject the whole uplink.
      rx_metadata: z.unknown().optional(),
    })
    .loose(),
}).loose();

/** Parses a TTN `…/up` message. Returns undefined for messages that are not data uplinks. */
export function parseUplink(raw: Buffer | string): TtnUplink | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    return undefined;
  }
  const p = UplinkMessage.safeParse(json);
  if (!p.success) return undefined;
  const m = p.data;
  const up = m.uplink_message;
  return {
    deviceId: m.end_device_ids.device_id,
    devAddr: m.end_device_ids.dev_addr,
    uplinkId: m.correlation_ids?.find((id) => id.startsWith("as:up:")),
    fPort: up.f_port ?? 0,
    fCnt: up.f_cnt ?? 0,
    payload: Buffer.from(up.frm_payload ?? "", "base64"),
    receivedAt: m.received_at ?? up.received_at ?? new Date().toISOString(),
    simulated: m.simulated ?? false,
    rxMetadata: parseRxMetadata(up.rx_metadata),
  };
}

/** TTN downlink queue message: one unconfirmed, high-priority FPort 11 downlink. */
export function downlinkMessage(payload: Buffer): string {
  return JSON.stringify({
    downlinks: [{ f_port: DOWNLINK_FPORT, frm_payload: payload.toString("base64"), priority: "HIGH", confirmed: false }],
  });
}

export interface TtnOptions {
  host: string;
  port: number;
  /** `<app>@<tenant>`, e.g. `wl55-buton@ttn`. */
  appId: string;
  /** End devices to serve: one uplink subscription each; uplinks of other devices are dropped. */
  deviceIds: readonly string[];
  apiKey: string;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export function topics(o: { appId: string; deviceId: string }) {
  const base = `v3/${o.appId}/devices/${o.deviceId}`;
  // `down/replace` replaces the device's downlink queue, so only the latest answer waits there.
  return { up: `${base}/up`, down: `${base}/down/replace` };
}

/** The mqtt.js client surface used here (tests pass a fake). */
export interface MqttClientLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  subscribe(topic: string, opts: { qos: 0 | 1 }, cb: (err?: Error | null) => void): unknown;
  publish(topic: string, message: string, opts: { qos: 0 | 1 }, cb: (err?: Error) => void): unknown;
  end(force?: boolean, cb?: () => void): unknown;
  options: { reconnectPeriod?: number | undefined };
}
export type ConnectFn = (url: string, opts: mqtt.IClientOptions) => MqttClientLike;

/**
 * MQTT connection with reconnect backoff (doubling from minBackoffMs to maxBackoffMs, reset on
 * connect). Subscribes again after every connect (clean sessions).
 */
export class TtnClient {
  readonly #opts: Required<TtnOptions>;
  readonly #log: Logger;
  readonly #client: MqttClientLike;
  /** Uplink topic → device id. */
  readonly #up: Map<string, string>;
  #handler: ((up: TtnUplink) => void) | undefined;
  #backoff: number;

  constructor(opts: TtnOptions, log: Logger, connect: ConnectFn = mqtt.connect as unknown as ConnectFn) {
    this.#opts = { minBackoffMs: 2000, maxBackoffMs: 60_000, ...opts };
    this.#log = log;
    this.#up = new Map(opts.deviceIds.map((deviceId) => [topics({ appId: opts.appId, deviceId }).up, deviceId]));
    this.#backoff = this.#opts.minBackoffMs;
    this.#client = connect(`mqtts://${opts.host}:${opts.port}`, {
      username: opts.appId,
      password: opts.apiKey,
      clean: true,
      keepalive: 60,
      connectTimeout: 20_000,
      reconnectPeriod: this.#backoff,
      protocolVersion: 4,
    });
    this.#client.on("connect", () => {
      this.#backoff = this.#opts.minBackoffMs;
      this.#client.options.reconnectPeriod = this.#backoff;
      this.#log.info({ host: opts.host, topics: [...this.#up.keys()] }, "ttn connected");
      for (const topic of this.#up.keys()) {
        this.#client.subscribe(topic, { qos: 0 }, (err) => {
          if (err) this.#log.error({ topic, err: err.message }, "ttn subscribe failed");
        });
      }
    });
    this.#client.on("reconnect", () => {
      this.#log.warn({ nextRetryMs: this.#backoff }, "ttn reconnecting");
      this.#backoff = Math.min(this.#backoff * 2, this.#opts.maxBackoffMs);
      this.#client.options.reconnectPeriod = this.#backoff;
    });
    this.#client.on("offline", () => this.#log.warn("ttn offline"));
    // Never log the error object itself: some mqtt errors echo connect options.
    this.#client.on("error", (err: Error) => this.#log.error({ err: err.message }, "ttn error"));
    this.#client.on("message", (topic: string, msg: Buffer) => {
      const deviceId = this.#up.get(topic);
      if (deviceId === undefined) return;
      const up = parseUplink(msg);
      if (!up) {
        this.#log.warn({ topic, bytes: msg.length }, "ttn message is not a data uplink");
        return;
      }
      if (up.deviceId !== deviceId) return;
      this.#handler?.(up);
    });
  }

  get backoffMs(): number {
    return this.#backoff;
  }

  onUplink(handler: (up: TtnUplink) => void): void {
    this.#handler = handler;
  }

  /** Queues the downlink for a served device (replace semantics). Resolves when the broker accepted it. */
  publishDownlink(deviceId: string, payload: Buffer): Promise<void> {
    if (!this.#opts.deviceIds.includes(deviceId)) return Promise.reject(new Error(`not a served device: ${deviceId}`));
    const topic = topics({ appId: this.#opts.appId, deviceId }).down;
    return new Promise((resolve, reject) => {
      this.#client.publish(topic, downlinkMessage(payload), { qos: 0 }, (err) => (err ? reject(err) : resolve()));
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#client.end(false, () => resolve()));
  }
}
