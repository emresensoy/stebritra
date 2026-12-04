// LoRa payload codec for the Heltec demo device (docs/protocol/lora-payload.md).
// All integers are big-endian; signed values are two's complement.

export const UPLINK_FPORT = 10;
export const DOWNLINK_FPORT = 11;
export const DOWNLINK_LENGTH = 11;

export interface TelemetryUplink {
  type: 1;
  counter: number;
  /** Degrees × 1,000,000 as sent by the device (0 if no fix). */
  latE6: number;
  lonE6: number;
  /** Bit 0 of the flags byte. */
  fix: boolean;
}

export interface HackedUplink {
  type: 2;
  counter: number;
  /** Requested payment in milli-USDC. */
  amountMilli: number;
}

export interface PollUplink {
  type: 3;
  counter: number;
}

export type Uplink = TelemetryUplink | HackedUplink | PollUplink;

export class PayloadError extends Error {
  override name = "PayloadError";
}

const LENGTHS: Record<number, number> = { 1: 12, 2: 7, 3: 3 };

/** Decodes an FPort 10 uplink. Throws PayloadError on an unknown type or a wrong length. */
export function decodeUplink(bytes: Uint8Array): Uplink {
  if (bytes.length === 0) throw new PayloadError("empty payload");
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = buf.readUInt8(0);
  const expected = LENGTHS[type];
  if (expected === undefined) throw new PayloadError(`unknown uplink type ${type}`);
  if (buf.length !== expected) throw new PayloadError(`uplink type ${type} must be ${expected} bytes, got ${buf.length}`);
  const counter = buf.readUInt16BE(1);
  switch (type) {
    case 1: {
      // Bits 1–7 are reserved (sent as 0) and ignored here, so a newer firmware does not break payments.
      const flags = buf.readUInt8(11);
      return { type: 1, counter, latE6: buf.readInt32BE(3), lonE6: buf.readInt32BE(7), fix: (flags & 1) === 1 };
    }
    case 2:
      return { type: 2, counter, amountMilli: buf.readUInt32BE(3) };
    default:
      return { type: 3, counter };
  }
}

/** Downlink result codes; the same numbers as the relay's `result` (gateway-api.md). */
export const Result = {
  Paid: 0,
  OverPerTxLimit: 1,
  OverDailyLimit: 2,
  PayeeNotAllowed: 3,
  KeyRevoked: 4,
  NoFunds: 5,
  Error: 6,
} as const;
export type ResultCode = (typeof Result)[keyof typeof Result];

export const RESULT_NAMES: Record<ResultCode, string> = {
  0: "PAID",
  1: "REJECTED: OVER TX LIMIT",
  2: "REJECTED: OVER DAILY LIMIT",
  3: "REJECTED: PAYEE NOT ALLOWED",
  4: "REJECTED: KEY REVOKED",
  5: "NO FUNDS",
  6: "ERROR",
};

export function isResultCode(n: unknown): n is ResultCode {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 6;
}

export interface Downlink {
  result: ResultCode;
  counter: number;
  /** Milli-USDC paid or attempted (u32). */
  amountMilli: number;
  /** Stellar transaction hash (hex, 64 chars) or undefined; only the first 4 bytes are sent. */
  txHash?: string | undefined;
}

/** Encodes the 11-byte FPort 11 downlink. */
export function encodeDownlink(d: Downlink): Buffer {
  if (!isResultCode(d.result)) throw new PayloadError(`invalid result code ${String(d.result)}`);
  if (!Number.isInteger(d.counter) || d.counter < 0 || d.counter > 0xffff) throw new PayloadError(`counter out of range: ${d.counter}`);
  if (!Number.isInteger(d.amountMilli) || d.amountMilli < 0 || d.amountMilli > 0xffffffff) {
    throw new PayloadError(`amount out of range: ${d.amountMilli}`);
  }
  const out = Buffer.alloc(DOWNLINK_LENGTH);
  out.writeUInt8(d.result, 0);
  out.writeUInt16BE(d.counter, 1);
  out.writeUInt32BE(d.amountMilli, 3);
  if (d.txHash !== undefined) {
    if (!/^[0-9a-fA-F]{8,}$/.test(d.txHash)) throw new PayloadError("tx hash must be hex");
    Buffer.from(d.txHash.slice(0, 8), "hex").copy(out, 7);
  }
  return out;
}

/** Inverse of encodeDownlink (for tests and logs). `txPrefix` is 8 hex chars. */
export function decodeDownlink(bytes: Uint8Array): { result: number; counter: number; amountMilli: number; txPrefix: string } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length !== DOWNLINK_LENGTH) throw new PayloadError(`downlink must be ${DOWNLINK_LENGTH} bytes, got ${buf.length}`);
  return { result: buf.readUInt8(0), counter: buf.readUInt16BE(1), amountMilli: buf.readUInt32BE(3), txPrefix: buf.subarray(7).toString("hex") };
}

/** USDC has 7 decimals; milli-USDC = base units / 10^4. */
export const BASE_UNITS_PER_MILLI = 10_000n;

/** Base units (decimal string or bigint) → milli-USDC, rounded down and clamped to u32. */
export function baseToMilli(base: string | bigint): number {
  const v = typeof base === "bigint" ? base : BigInt(base);
  if (v <= 0n) return 0;
  const m = v / BASE_UNITS_PER_MILLI;
  return m > 0xffffffffn ? 0xffffffff : Number(m);
}

export function milliToBase(milli: number): bigint {
  return BigInt(milli) * BASE_UNITS_PER_MILLI;
}
