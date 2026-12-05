import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Account, Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { Chain, type RpcLike } from "../src/chain.ts";
import { Result } from "../src/payload.ts";
import type { QuoteResult, RelayRequest, RelayResult } from "../src/service.ts";
import { SoftwareSigner, verifyDigest } from "../src/signer.ts";
import { formatReport, hostErrors, isAuthFailure, runCloneAttempt, type CloneDeps, type FeeRpc } from "../scripts/clone-attempt.ts";

const PASSPHRASE = "Test SDF Network ; September 2015";
const wallet = StrKey.encodeContract(randomBytes(32));
const token = StrKey.encodeContract(randomBytes(32));
const payTo = Keypair.random().publicKey();
const device = new SoftwareSigner(randomBytes(32)); // stands in for the chip key
const AUTH_ERROR = "HostError: Error(Auth, InvalidAction)\n\nEvent log (newest first): ...";

type Sim = Awaited<ReturnType<RpcLike["simulateTransaction"]>>;
const fnName = (tx: unknown) => (tx as { operations: { func: { value: { functionName: { toString(): string } } } }[] }).operations[0]!.func.value.functionName.toString();

/** Real Chain over a fake RPC: key() = the device key, preflight ok, recording simulation of the transfer. */
function makeChain(): Chain {
  const rpc: RpcLike = {
    async simulateTransaction(tx) {
      const fn = fnName(tx);
      if (fn === "key") return { result: { auth: [], retval: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("P256"), xdr.ScVal.scvBytes(device.publicKey)]) } } as unknown as Sim;
      if (fn === "preflight") return { result: { auth: [], retval: nativeToScVal(45_000_000n, { type: "i128" }) } } as unknown as Sim;
      return { result: { auth: [chain.localEntry(payTo, 500_000n)] } } as unknown as Sim;
    },
    async getLatestLedger() {
      return { sequence: 5000 };
    },
  };
  const chain = new Chain({ rpcUrl: "http://rpc.invalid", networkPassphrase: PASSPHRASE, wallet, token, simSource: Keypair.random().publicKey(), expirationLedgers: 60 }, rpc);
  return chain;
}

interface Opts {
  quote?: QuoteResult;
  relay?: RelayResult;
  sim?: Sim;
}
function setup(o: Opts = {}) {
  const relays: RelayRequest[] = [];
  const sims: unknown[] = [];
  const funded: string[] = [];
  const clone = new SoftwareSigner(randomBytes(32));
  const fee = Keypair.random();
  const feeRpc: FeeRpc = {
    async getAccount(pub) {
      return new Account(pub, "1");
    },
    async simulateTransaction(tx) {
      sims.push(tx);
      return o.sim ?? ({ error: AUTH_ERROR } as unknown as Sim);
    },
  };
  const deps: CloneDeps = {
    wallet,
    devicePublicKey: device.publicKey.toString("hex"),
    ttnDeviceId: "heltec-ab02s",
    networkPassphrase: PASSPHRASE,
    expirationLedgers: 60,
    chain: makeChain(),
    service: {
      quote: async () => o.quote ?? { ok: true, quote: { invoiceId: "11111111-2222-3333-4444-555555555555", payTo, token, amount: 500_000n, expiresAt: new Date(Date.now() + 300_000) } },
      relay: async (req) => {
        relays.push(req);
        return o.relay ?? { ok: false, status: 400, result: Result.Error, reason: "invalid_entry", detail: "bad_signature" };
      },
    },
    feeRpc,
    fund: async (pub) => void funded.push(pub),
    cloneSigner: clone,
    feeAccount: fee,
    now: () => new Date("2026-12-04T12:00:00Z"),
  };
  return { deps, relays, sims, funded, clone, fee };
}

/** The entry's signature verifies against `key` (P-256 over the authorization payload). */
async function signedBy(entry: xdr.SorobanAuthorizationEntry, key: Buffer, chain: Chain): Promise<boolean> {
  assert.equal(entry.credentials.type, "sorobanCredentialsAddressV2");
  const creds = (entry.credentials as Extract<xdr.SorobanCredentials, { type: "sorobanCredentialsAddressV2" }>).addressV2;
  const sig = Buffer.from(scValToNative(creds.signature) as Uint8Array);
  // Re-sign the same entry with a recording signer to get the payload digest.
  let digest = Buffer.alloc(0);
  const recorder = { kind: "software" as const, publicKey: key, sign: async (d: Uint8Array) => ((digest = Buffer.from(d)), Buffer.alloc(64, 1)) };
  const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
  await chain.signEntry(unsigned, recorder, creds.signatureExpirationLedger);
  return verifyDigest(key, digest, sig);
}

const transferTo = (e: xdr.SorobanAuthorizationEntry) => scValToNative((e.rootInvocation.function.value as xdr.InvokeContractArgs).args[1]!) as string;

test("hostErrors / isAuthFailure", () => {
  assert.deepEqual(hostErrors(AUTH_ERROR), ["Error(Auth, InvalidAction)"]);
  assert.deepEqual(hostErrors("Error(Crypto, InvalidInput) ... Error(Auth, InvalidAction) Error(Auth, InvalidAction)"), ["Error(Crypto, InvalidInput)", "Error(Auth, InvalidAction)"]);
  assert.ok(isAuthFailure(AUTH_ERROR));
  assert.ok(isAuthFailure("Error(Crypto, InvalidInput)"));
  assert.ok(!isAuthFailure("HostError: Error(Contract, #4)"));
  assert.ok(!isAuthFailure("timeout"));
});

test("both attacks rejected as expected → ok; the clone signs, the service and the chain refuse", async () => {
  const s = setup();
  const r = await runCloneAttempt(s.deps);
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts.map((a) => [a.id, a.outcome, a.asExpected]), [["A", "rejected", true], ["B", "rejected", true]]);
  assert.equal(r.walletKey, device.publicKey.toString("hex"));
  assert.equal(r.cloneKey, s.clone.publicKey.toString("hex"));
  assert.match(r.attempts[0]!.result, /HTTP 400 invalid_entry \/ bad_signature/);
  assert.match(r.attempts[1]!.result, /Error\(Auth, InvalidAction\)/);

  // A: one relay with the invoice and a record for the copied TTN device id, signed by the clone.
  assert.equal(s.relays.length, 1);
  const req = s.relays[0]!;
  assert.equal(req.invoiceId, "11111111-2222-3333-4444-555555555555");
  assert.equal(req.record?.ttnDeviceId, "heltec-ab02s");
  const chain = s.deps.chain as Chain;
  const entryA = xdr.SorobanAuthorizationEntry.fromXDR(req.authEntry, "base64");
  assert.ok(await signedBy(entryA, s.clone.publicKey, chain));
  assert.ok(!(await signedBy(entryA, device.publicKey, chain)));

  // B: own fee account funded, transaction from it with the clone-signed transfer to the quoted payee.
  assert.deepEqual(s.funded, [s.fee.publicKey()]);
  assert.equal(s.sims.length, 1);
  const tx = s.sims[0] as { source: string; operations: { auth: xdr.SorobanAuthorizationEntry[]; func: xdr.HostFunction }[] };
  assert.equal(tx.source, s.fee.publicKey());
  const entryB = tx.operations[0]!.auth[0]!;
  assert.ok(await signedBy(entryB, s.clone.publicKey, chain));
  assert.equal(transferTo(entryB), payTo);

  const text = formatReport(r);
  assert.match(text, /A\. Pay through the SteBriTra service: REJECTED as expected/);
  assert.match(text, /B\. Submit to Stellar directly \(no service\): REJECTED as expected/);
  assert.match(text, /cannot spend from the wallet/);
});

test("no secret appears in the report (clone secret key, fee account secret)", async () => {
  const secret = randomBytes(32);
  const s = setup();
  s.deps.cloneSigner = new SoftwareSigner(secret);
  const r = await runCloneAttempt(s.deps);
  for (const out of [formatReport(r), JSON.stringify(r)]) {
    assert.ok(!out.includes(secret.toString("hex")));
    assert.ok(!out.includes(s.fee.secret()));
  }
});

test("a relayed payment or a passing simulation is reported as a security failure", async () => {
  const paid = await runCloneAttempt(setup({ relay: { ok: true, status: 200, result: 0, txHash: "ab".repeat(32), ledger: 1 } }).deps);
  assert.equal(paid.ok, false);
  assert.equal(paid.attempts[0]!.outcome, "accepted");
  assert.match(formatReport(paid), /ACCEPTED \(security failure\)/);

  const simOk = await runCloneAttempt(setup({ sim: { result: { auth: [] } } as unknown as Sim }).deps);
  assert.equal(simOk.ok, false);
  assert.equal(simOk.attempts[1]!.outcome, "accepted");
});

test("rejections for another reason, and undecided answers, do not count", async () => {
  const policy = await runCloneAttempt(setup({ relay: { ok: false, status: 422, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" }, sim: { error: "HostError: Error(Contract, #4)" } as unknown as Sim }).deps);
  assert.equal(policy.ok, false);
  assert.deepEqual(policy.attempts.map((a) => [a.outcome, a.asExpected]), [["rejected", false], ["rejected", false]]);

  const limited = await runCloneAttempt(setup({ relay: { ok: false, status: 429, result: Result.Error, reason: "rate_limited" } }).deps);
  assert.equal(limited.ok, false);
  assert.equal(limited.attempts[0]!.outcome, "inconclusive");
  assert.equal(limited.attempts[1]!.asExpected, true);
});

test("a quote request signed by the clone is refused: A is rejected as expected, B still runs", async () => {
  const s = setup({ quote: { ok: false, status: 400, error: "bad_signature" } });
  const r = await runCloneAttempt(s.deps);
  const a = r.attempts.find((x) => x.id === "A")!;
  assert.equal(a.outcome, "rejected");
  assert.equal(a.asExpected, true);
  assert.equal(a.result, "HTTP 400 bad_signature");
  assert.ok(r.attempts.some((x) => x.id === "B"));
});

test("without a quote, A is inconclusive and B still runs (payee = the clone's own account)", async () => {
  const s = setup({ quote: { ok: false, status: 429, error: "rate_limited" } });
  const r = await runCloneAttempt(s.deps);
  assert.equal(r.ok, false);
  assert.equal(r.attempts[0]!.outcome, "inconclusive");
  assert.match(r.attempts[0]!.reason, /HTTP 429 rate_limited/);
  assert.equal(s.relays.length, 0);
  assert.equal(r.attempts[1]!.outcome, "rejected");
  const tx = s.sims[0] as { operations: { auth: xdr.SorobanAuthorizationEntry[] }[] };
  assert.equal(transferTo(tx.operations[0]!.auth[0]!), s.fee.publicKey());
});

test("an RPC failure makes the attempt inconclusive instead of throwing", async () => {
  const s = setup();
  s.deps.fund = async () => {
    throw new Error("friendbot HTTP 502");
  };
  const r = await runCloneAttempt(s.deps);
  assert.equal(r.attempts[1]!.outcome, "inconclusive");
  assert.match(r.attempts[1]!.reason, /friendbot HTTP 502/);
  assert.equal(r.ok, false);
});
