import { test } from "node:test";
import assert from "node:assert/strict";
import {
  baseToMilli,
  decodeDownlink,
  decodeUplink,
  encodeDownlink,
  milliToBase,
  PayloadError,
  Result,
} from "../src/payload.ts";

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ""), "hex");

test("type 1: positive coordinates with fix", () => {
  // counter 17, lat 12.345678, lon 98.765432 (synthetic), flags 1
  const b = Buffer.alloc(12);
  b.writeUInt8(1, 0);
  b.writeUInt16BE(17, 1);
  b.writeInt32BE(12_345_678, 3);
  b.writeInt32BE(98_765_432, 7);
  b.writeUInt8(1, 11);
  assert.deepEqual(decodeUplink(b), { type: 1, counter: 17, latE6: 12_345_678, lonE6: 98_765_432, fix: true });
});

test("type 1: negative latitude and longitude (two's complement)", () => {
  // Raw bytes: 0xFDFB3C6C = -33_866_644, 0xF6FC4F06 = -151_236_858.
  assert.deepEqual(decodeUplink(hex("01 0001 FDFB3C6C F6FC4F06 01")), { type: 1, counter: 1, latE6: -33_866_644, lonE6: -151_236_858, fix: true });
  // Extremes of the field.
  const ext = hex("01 FFFF 80000000 7FFFFFFF 00");
  assert.deepEqual(decodeUplink(ext), { type: 1, counter: 65535, latE6: -2147483648, lonE6: 2147483647, fix: false });
  // -1 µdeg
  assert.equal((decodeUplink(hex("01 0000 FFFFFFFF FFFFFFFF 01")) as { latE6: number }).latE6, -1);
});

test("type 1: no fix → zeros, reserved flag bits ignored", () => {
  assert.deepEqual(decodeUplink(hex("01 0005 00000000 00000000 00")), { type: 1, counter: 5, latE6: 0, lonE6: 0, fix: false });
  assert.deepEqual(decodeUplink(hex("01 0005 00000000 00000000 FE")), { type: 1, counter: 5, latE6: 0, lonE6: 0, fix: false });
  assert.equal((decodeUplink(hex("01 0005 00000000 00000000 FF")) as { fix: boolean }).fix, true);
});

test("type 2: amount u32 big-endian", () => {
  assert.deepEqual(decodeUplink(hex("02 0102 0000C350")), { type: 2, counter: 0x0102, amountMilli: 50000 });
  assert.deepEqual(decodeUplink(hex("02 FFFF FFFFFFFF")), { type: 2, counter: 65535, amountMilli: 4294967295 });
});

test("type 3: poll", () => {
  assert.deepEqual(decodeUplink(hex("03 0011")), { type: 3, counter: 17 });
});

test("counter wrap values decode as u16", () => {
  assert.equal(decodeUplink(hex("03 FFFF")).counter, 65535);
  assert.equal(decodeUplink(hex("03 0000")).counter, 0);
});

test("bad lengths and unknown types are rejected", () => {
  assert.throws(() => decodeUplink(Buffer.alloc(0)), PayloadError);
  assert.throws(() => decodeUplink(hex("01 0001 00000000 00000000")), /12 bytes, got 11/);
  assert.throws(() => decodeUplink(hex("01 0001 00000000 00000000 00 00")), /12 bytes, got 13/);
  assert.throws(() => decodeUplink(hex("02 0001 0000C3")), /7 bytes/);
  assert.throws(() => decodeUplink(hex("02 0001 0000C35000")), /7 bytes/);
  assert.throws(() => decodeUplink(hex("03 00")), /3 bytes/);
  assert.throws(() => decodeUplink(hex("03 0000 00")), /3 bytes/);
  assert.throws(() => decodeUplink(hex("00 0000")), /unknown uplink type 0/);
  assert.throws(() => decodeUplink(hex("04 0000")), /unknown uplink type 4/);
  assert.throws(() => decodeUplink(hex("FF")), /unknown uplink type 255/);
});

test("decodes from a Uint8Array view with an offset", () => {
  const big = new Uint8Array([9, 9, 3, 0, 7, 9]);
  assert.deepEqual(decodeUplink(big.subarray(2, 5)), { type: 3, counter: 7 });
});

test("downlink: 11 bytes, layout and tx prefix", () => {
  const d = encodeDownlink({ result: Result.Paid, counter: 17, amountMilli: 50, txHash: "1a2b3c4d" + "e".repeat(56) });
  assert.equal(d.length, 11);
  assert.equal(d.toString("hex"), "00" + "0011" + "00000032" + "1a2b3c4d");
  assert.deepEqual(decodeDownlink(d), { result: 0, counter: 17, amountMilli: 50, txPrefix: "1a2b3c4d" });
});

test("downlink: no tx → zeros; all result codes", () => {
  for (let r = 0; r <= 6; r++) {
    const d = encodeDownlink({ result: r as 0, counter: 65535, amountMilli: 50000 });
    assert.equal(d.toString("hex"), `0${r}ffff0000c35000000000`);
  }
  assert.equal(encodeDownlink({ result: 6, counter: 0, amountMilli: 0xffffffff, txHash: "ABCDEF01" }).toString("hex"), "060000ffffffffabcdef01");
});

test("downlink: invalid input is rejected", () => {
  assert.throws(() => encodeDownlink({ result: 7 as 0, counter: 0, amountMilli: 0 }), PayloadError);
  assert.throws(() => encodeDownlink({ result: 0, counter: 65536, amountMilli: 0 }), /counter/);
  assert.throws(() => encodeDownlink({ result: 0, counter: -1, amountMilli: 0 }), /counter/);
  assert.throws(() => encodeDownlink({ result: 0, counter: 1, amountMilli: 2 ** 32 }), /amount/);
  assert.throws(() => encodeDownlink({ result: 0, counter: 1, amountMilli: 1.5 }), /amount/);
  assert.throws(() => encodeDownlink({ result: 0, counter: 1, amountMilli: 1, txHash: "xyz" }), /hex/);
  assert.throws(() => decodeDownlink(Buffer.alloc(10)), /11 bytes/);
});

test("amount conversions: base units (7 decimals) ↔ milli-USDC", () => {
  assert.equal(baseToMilli("500000"), 50); // 0.05 USDC
  assert.equal(baseToMilli(10_000_000n), 1000); // 1 USDC
  assert.equal(baseToMilli("9999"), 0);
  assert.equal(baseToMilli("0"), 0);
  assert.equal(baseToMilli(-5n), 0);
  assert.equal(baseToMilli(10n ** 30n), 0xffffffff);
  assert.equal(milliToBase(50000), 500_000_000n); // 50 USDC
  assert.equal(milliToBase(0), 0n);
});
