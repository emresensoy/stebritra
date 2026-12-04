import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { p256 } from "@noble/curves/nist.js";
import {
  ChipSigner,
  isLowS,
  normalizeLowS,
  P256_N,
  SerialQueue,
  SignerError,
  SoftwareSigner,
  verifyDigest,
  type ExecFn,
  type ExecResult,
} from "../src/signer.ts";

const secret = randomBytes(32);
const pub = Buffer.from(p256.getPublicKey(secret, false));
const pubHex = pub.toString("hex");

/** A chip CLI fake that signs with `secret` and returns a high-S signature when asked. */
function chipOutput(digestHex: string, opts: { highS?: boolean; digest?: string; publicKey?: string } = {}): string {
  const sig = Buffer.from(p256.sign(Buffer.from(digestHex, "hex"), secret, { prehash: false, lowS: true }));
  let s = BigInt(`0x${sig.subarray(32).toString("hex")}`);
  if (opts.highS) s = P256_N - s;
  const raw = Buffer.concat([sig.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, "0"), "hex")]);
  return JSON.stringify({
    ok: true,
    command: "sign-digest",
    slot: 0,
    digest: (opts.digest ?? digestHex).toUpperCase(),
    signature: raw.toString("hex").toUpperCase(),
    publicKey: (opts.publicKey ?? pubHex).toUpperCase(),
    selfVerified: true,
  });
}

function fakeExec(handler: (args: string[], call: number) => ExecResult | Promise<ExecResult>): { exec: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    exec: async (_file, args) => {
      calls.push(args);
      return handler(args, calls.length);
    },
  };
}

test("low-S normalization", () => {
  const r = Buffer.alloc(32, 1);
  const high = Buffer.concat([r, Buffer.from((P256_N - 5n).toString(16).padStart(64, "0"), "hex")]);
  assert.equal(isLowS(high), false);
  const n = normalizeLowS(high);
  assert.equal(isLowS(n), true);
  assert.equal(BigInt(`0x${n.subarray(32).toString("hex")}`), 5n);
  const low = Buffer.concat([r, Buffer.from((5n).toString(16).padStart(64, "0"), "hex")]);
  assert.deepEqual(normalizeLowS(low), low);
  assert.throws(() => normalizeLowS(Buffer.alloc(64)), SignerError);
  assert.throws(() => normalizeLowS(Buffer.alloc(63, 1)), SignerError);
});

test("SoftwareSigner: low-S signature that verifies; key file round trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stb-gw-"));
  writeFileSync(join(dir, "k.hex"), `${secret.toString("hex")}\n`);
  const s = SoftwareSigner.fromFile(join(dir, "k.hex"));
  assert.deepEqual(s.publicKey, pub);
  for (let i = 0; i < 20; i++) {
    const d = randomBytes(32);
    const sig = await s.sign(d);
    assert.equal(sig.length, 64);
    assert.ok(isLowS(sig));
    assert.ok(verifyDigest(pub, d, sig));
  }
  await assert.rejects(s.sign(Buffer.alloc(31)), /32 bytes/);
  writeFileSync(join(dir, "bad.hex"), "zz");
  assert.throws(() => SoftwareSigner.fromFile(join(dir, "bad.hex")), /64 hex/);
});

test("ChipSigner: parses CLI JSON, case-insensitive digest, normalizes high-S", async () => {
  const f = fakeExec((args) => ({ code: 0, stdout: chipOutput(args.at(-1)!, { highS: true }), timedOut: false }));
  const chip = new ChipSigner({ binary: "/bin/hw", timeoutMs: 1000, publicKeyHex: pubHex.toUpperCase(), exec: f.exec });
  const d = randomBytes(32);
  const sig = await chip.sign(d);
  assert.ok(isLowS(sig));
  assert.ok(verifyDigest(pub, d, sig));
  assert.deepEqual(f.calls[0], ["sign-digest", d.toString("hex")]);
});

test("ChipSigner: passes --slot when configured", async () => {
  const f = fakeExec((args) => ({ code: 0, stdout: chipOutput(args.at(-1)!), timedOut: false }));
  const chip = new ChipSigner({ binary: "/bin/hw", slot: 1, timeoutMs: 1000, publicKeyHex: pubHex, exec: f.exec });
  const d = randomBytes(32);
  await chip.sign(d);
  assert.deepEqual(f.calls[0], ["sign-digest", "--slot", "1", d.toString("hex")]);
});

test("ChipSigner: rejects a different digest, a different key, bad JSON, a bad signature", async () => {
  const d = randomBytes(32);
  const other = randomBytes(32).toString("hex");
  const otherKey = Buffer.from(p256.getPublicKey(randomBytes(32), false)).toString("hex");
  const cases: [string, ExecResult, RegExp][] = [
    ["digest", { code: 0, stdout: chipOutput(d.toString("hex"), { digest: other }), timedOut: false }, /different digest/],
    ["key", { code: 0, stdout: chipOutput(d.toString("hex"), { publicKey: otherKey }), timedOut: false }, /DEVICE_PUBLIC_KEY/],
    ["json", { code: 0, stdout: "garbage", timedOut: false }, /unparseable/],
    ["failed", { code: 2, stdout: JSON.stringify({ ok: false, error: "bad_digest" }), timedOut: false }, /exit 2, bad_digest/],
    ["timeout", { code: -1, stdout: "", timedOut: true }, /timed out/],
  ];
  for (const [name, out, re] of cases) {
    const f = fakeExec(() => out);
    const chip = new ChipSigner({ binary: "/bin/hw", timeoutMs: 1000, publicKeyHex: pubHex, exec: f.exec, retryDelayMs: 1 });
    await assert.rejects(chip.sign(d), re, name);
    assert.equal(f.calls.length, 1, `${name}: no retry`);
  }
  // A signature by another key (claims the right key) fails software verification.
  const wrong = JSON.parse(chipOutput(d.toString("hex")));
  wrong.signature = Buffer.from(p256.sign(d, randomBytes(32), { prehash: false })).toString("hex");
  const f = fakeExec(() => ({ code: 0, stdout: JSON.stringify(wrong), timedOut: false }));
  await assert.rejects(new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: f.exec }).sign(d), /software verification/);
});

test("ChipSigner: one delayed retry on a transient device error (exit 4), never more", async () => {
  const d = randomBytes(32);
  const ok = fakeExec((args, n) => (n === 1 ? { code: 4, stdout: '{"ok":false,"error":"sign_failed"}', timedOut: false } : { code: 0, stdout: chipOutput(args.at(-1)!), timedOut: false }));
  const t0 = Date.now();
  await new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: ok.exec, retryDelayMs: 50 }).sign(d);
  assert.equal(ok.calls.length, 2);
  assert.ok(Date.now() - t0 >= 45, "waits before retrying");
  const bad = fakeExec(() => ({ code: 3, stdout: '{"ok":false,"error":"init_failed"}', timedOut: false }));
  await assert.rejects(new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: bad.exec, retryDelayMs: 1 }).sign(d), /exit 3/);
  assert.equal(bad.calls.length, 2);
});

test("ChipSigner: calls are serialized (one signing at a time)", async () => {
  let active = 0;
  let maxActive = 0;
  const f = fakeExec(async (args) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return { code: 0, stdout: chipOutput(args.at(-1)!), timedOut: false };
  });
  const chip = new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: f.exec });
  const digests = Array.from({ length: 5 }, () => randomBytes(32));
  const sigs = await Promise.all(digests.map((d) => chip.sign(d)));
  assert.equal(maxActive, 1);
  sigs.forEach((s, i) => assert.ok(verifyDigest(pub, digests[i]!, s)));
  assert.deepEqual(f.calls.map((c) => c.at(-1)), digests.map((d) => d.toString("hex")));
});

test("ChipSigner: a failure does not block later calls", async () => {
  const f = fakeExec((args, n) => (n === 1 ? { code: 2, stdout: "{}", timedOut: false } : { code: 0, stdout: chipOutput(args.at(-1)!), timedOut: false }));
  const chip = new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: f.exec });
  await assert.rejects(chip.sign(randomBytes(32)));
  await chip.sign(randomBytes(32));
});

test("ChipSigner: rejects a malformed configured key", () => {
  assert.throws(() => new ChipSigner({ binary: "x", timeoutMs: 1, publicKeyHex: "02abcd" }), /SEC1/);
});

test("SerialQueue runs in order", async () => {
  const q = new SerialQueue();
  const order: number[] = [];
  await Promise.all([3, 1, 2].map((ms, i) => q.run(async () => {
    await new Promise((r) => setTimeout(r, ms));
    order.push(i);
  })));
  assert.deepEqual(order, [0, 1, 2]);
});


test("ChipSigner.checkPublicKey: runs `pubkey` and requires the configured key", async () => {
  const ok = fakeExec(() => ({ code: 0, stdout: JSON.stringify({ ok: true, command: "pubkey", slot: 1, publicKey: pubHex.toUpperCase() }), timedOut: false }));
  await new ChipSigner({ binary: "x", slot: 1, timeoutMs: 1000, publicKeyHex: pubHex, exec: ok.exec }).checkPublicKey();
  assert.deepEqual(ok.calls[0], ["pubkey", "--slot", "1"]);
  const other = Buffer.from(p256.getPublicKey(randomBytes(32), false)).toString("hex");
  const bad = fakeExec(() => ({ code: 0, stdout: JSON.stringify({ ok: true, publicKey: other }), timedOut: false }));
  await assert.rejects(new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: bad.exec }).checkPublicKey(), /differs/);
  const fail = fakeExec(() => ({ code: 3, stdout: '{"ok":false}', timedOut: false }));
  await assert.rejects(new ChipSigner({ binary: "x", timeoutMs: 1000, publicKeyHex: pubHex, exec: fail.exec }).checkPublicKey(), /exit 3/);
});
