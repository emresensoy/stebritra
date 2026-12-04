import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import pino from "pino";
import type { PreflightOk, PreflightRejected } from "../src/chain.ts";
import { startupChecks } from "../src/main.ts";
import { Result } from "../src/payload.ts";
import { SoftwareSigner } from "../src/signer.ts";

const signer = new SoftwareSigner(randomBytes(32));
const pubHex = signer.publicKey.toString("hex");
const attacker = Keypair.random().publicKey();

function run(key: Buffer | null, pre: PreflightOk | PreflightRejected) {
  const calls: string[] = [];
  const chain = {
    walletKey: async () => key,
    preflight: async (to: string, amount: bigint) => {
      calls.push(`${to} ${amount}`);
      return pre;
    },
  };
  return { calls, p: startupChecks({ chain, signer, devicePublicKey: pubHex, attacker, wallet: "C", log: pino({ level: "silent" }) }) };
}

test("startup: passes when the wallet key matches and the attacker is not an allowed payee", async () => {
  const r = run(signer.publicKey, { ok: false, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" });
  await r.p;
  assert.deepEqual(r.calls, [`${attacker} 1`]);
});

test("startup: refuses a different wallet key or an attacker the wallet would pay", async () => {
  await assert.rejects(run(new SoftwareSigner(randomBytes(32)).publicKey, { ok: false, result: 3, reason: "PayeeNotAllowed" }).p, /differs/);
  await assert.rejects(run(signer.publicKey, { ok: true, remaining: 1n }).p, /ATTACKER_ACCOUNT must be rejected/);
  await assert.rejects(run(signer.publicKey, { ok: false, result: Result.Error, reason: "simulation_failed" }).p, /simulation_failed/);
});

test("startup: a revoked key is allowed with a warning", async () => {
  await run(null, { ok: false, result: Result.KeyRevoked, reason: "KeyRevoked" }).p;
});
