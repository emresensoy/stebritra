import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { Chain, ChainError, maxLedgerAdvance, contractErrorCode, mapPreflightError, mapTransferSimError, type RpcLike } from "../src/chain.ts";
import { Result } from "../src/payload.ts";
import { SoftwareSigner, verifyDigest } from "../src/signer.ts";

const contract = () => StrKey.encodeContract(randomBytes(32));
const account = () => Keypair.random().publicKey();

const cfg = {
  rpcUrl: "http://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  wallet: contract(),
  token: contract(),
  simSource: account(),
  expirationLedgers: 60,
};
const payee = account();

type Sim = Awaited<ReturnType<RpcLike["simulateTransaction"]>>;
function fakeRpc(respond: (fn: string) => unknown, ledger = 1000) {
  const calls: string[] = [];
  const rpc: RpcLike = {
    async simulateTransaction(tx) {
      const op = (tx as unknown as { operations: { func: { value: { functionName: { toString(): string } } } }[] }).operations[0]!;
      const fn = op.func.value.functionName.toString();
      calls.push(fn);
      const r = respond(fn);
      if (r instanceof Error) throw r;
      return r as Sim;
    },
    async getLatestLedger() {
      return { sequence: ledger };
    },
  };
  return { rpc, calls };
}

test("contract error parsing and mapping", () => {
  assert.equal(contractErrorCode("HostError: Error(Contract, #5)\n\nEvent log..."), 5);
  assert.equal(contractErrorCode("Error(Auth, InvalidAction)"), undefined);
  assert.deepEqual(mapPreflightError("Error(Contract, #4)"), { result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" });
  assert.deepEqual(mapPreflightError("Error(Contract, #5)"), { result: Result.OverPerTxLimit, reason: "OverPerTxLimit" });
  assert.deepEqual(mapPreflightError("Error(Contract, #6)"), { result: Result.OverDailyLimit, reason: "OverDailyLimit" });
  assert.deepEqual(mapPreflightError("Error(Contract, #8)"), { result: Result.KeyRevoked, reason: "KeyRevoked" });
  assert.deepEqual(mapPreflightError("Error(Contract, #3)"), { result: Result.Error, reason: "AmountNotPositive" });
  assert.deepEqual(mapPreflightError("Error(Contract, #99)"), { result: Result.Error, reason: "ContractError99" });
  assert.deepEqual(mapPreflightError("timeout"), { result: Result.Error, reason: "simulation_failed" });
  assert.deepEqual(mapTransferSimError("Error(Contract, #10)"), { result: Result.NoFunds, reason: "InsufficientBalance" });
  assert.deepEqual(mapTransferSimError("Error(Contract, #13)"), { result: Result.Error, reason: "simulation_failed" });
});

test("preflight: ok with the remaining budget, mapped rejection, RPC failure", async () => {
  const ok = fakeRpc(() => ({ result: { auth: [], retval: nativeToScVal(4_500_000n, { type: "i128" }) } }));
  assert.deepEqual(await new Chain(cfg, ok.rpc).preflight(payee, 500_000n), { ok: true, remaining: 4_500_000n });
  assert.deepEqual(ok.calls, ["preflight"]);

  const rej = fakeRpc(() => ({ error: "HostError: Error(Contract, #6)" }));
  assert.deepEqual(await new Chain(cfg, rej.rpc).preflight(payee, 500_000n), { ok: false, result: Result.OverDailyLimit, reason: "OverDailyLimit" });

  const down = fakeRpc(() => new Error("ECONNREFUSED"));
  await assert.rejects(new Chain(cfg, down.rpc).preflight(payee, 1n), (e: unknown) => e instanceof ChainError && e.reason === "rpc_unavailable" && e.result === Result.Error);
});

test("simulatedEntry: accepts exactly the expected transfer entry", async () => {
  const chain = new Chain(cfg, fakeRpc(() => ({ result: { auth: [chain.localEntry(payee, 500_000n)] } })).rpc);
  const entry = await chain.simulatedEntry(payee, 500_000n);
  assert.equal(entry.credentials.type, "sorobanCredentialsAddressV2");
});

test("simulatedEntry: accepts AddressV2 credentials (current testnet simulation) and signs them", async () => {
  const chain: Chain = new Chain(cfg, fakeRpc(() => ({ result: { auth: [chain.localEntry(payee, 500_000n, undefined, true)] } })).rpc);
  const entry = await chain.simulatedEntry(payee, 500_000n);
  assert.equal(entry.credentials.type, "sorobanCredentialsAddressV2");
  const signer = new SoftwareSigner(randomBytes(32));
  const { entry: signed, digest } = await chain.signEntry(entry, signer, 1100);
  assert.equal(signed.credentials.type, "sorobanCredentialsAddressV2");
  if (signed.credentials.type !== "sorobanCredentialsAddressV2") return;
  assert.equal(signed.credentials.addressV2.signatureExpirationLedger, 1100);
  assert.ok(verifyDigest(signer.publicKey, digest, scValToNative(signed.credentials.addressV2.signature) as Uint8Array));
});

test("simulatedEntry: rejects a substituted payee, amount, token, extra entries or sub-invocations", async () => {
  const other = new Chain({ ...cfg, token: contract() });
  const sub = new Chain(cfg).localEntry(payee, 500_000n);
  const withSub = new xdr.SorobanAuthorizationEntry({
    credentials: sub.credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: sub.rootInvocation.function, subInvocations: [sub.rootInvocation] }),
  });
  const variants: [string, (c: Chain) => unknown][] = [
    ["payee", (c) => ({ result: { auth: [c.localEntry(account(), 500_000n)] } })],
    ["amount", (c) => ({ result: { auth: [c.localEntry(payee, 500_001n)] } })],
    ["token", () => ({ result: { auth: [other.localEntry(payee, 500_000n)] } })],
    ["two entries", (c) => ({ result: { auth: [c.localEntry(payee, 500_000n), c.localEntry(payee, 500_000n)] } })],
    ["none", () => ({ result: { auth: [] } })],
    ["sub-invocation", () => ({ result: { auth: [withSub] } })],
    ["source account credentials", (c) => ({ result: { auth: [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: c.localEntry(payee, 500_000n).rootInvocation })] } })],
  ];
  for (const [name, make] of variants) {
    const chain: Chain = new Chain(cfg, fakeRpc(() => make(chain)).rpc);
    await assert.rejects(chain.simulatedEntry(payee, 500_000n), (e: unknown) => e instanceof ChainError && e.reason === "unexpected_auth", name);
  }
});

test("simulatedEntry: insufficient balance maps to NO FUNDS", async () => {
  const chain = new Chain(cfg, fakeRpc(() => ({ error: "HostError: Error(Contract, #10)" })).rpc);
  await assert.rejects(chain.simulatedEntry(payee, 500_000n), (e: unknown) => e instanceof ChainError && e.result === Result.NoFunds);
});

test("localEntry: random nonce, unsigned, transfer(wallet, to, amount) with no sub-invocations", () => {
  const chain = new Chain(cfg);
  const a = chain.localEntry(payee, 500_000_000n);
  const b = chain.localEntry(payee, 500_000_000n);
  assert.notEqual(a.toXDR("base64"), b.toXDR("base64"));
  chain.assertTransferEntry(a, payee, 500_000_000n);
  assert.throws(() => chain.assertTransferEntry(a, payee, 1n), ChainError);
  assert.equal(a.rootInvocation.subInvocations.length, 0);
});

test("signEntry: wallet signature is the signer's raw 64-byte low-S r||s over the payload", async () => {
  const signer = new SoftwareSigner(randomBytes(32));
  const chain = new Chain(cfg);
  const entry = chain.localEntry(payee, 500_000n, undefined, false); // V1 credentials
  const { entry: signed, digest } = await chain.signEntry(entry, signer, 1060);
  assert.equal(digest.length, 32);
  assert.equal(signed.credentials.type, "sorobanCredentialsAddress");
  if (signed.credentials.type !== "sorobanCredentialsAddress") return;
  const c = signed.credentials.address;
  assert.equal(c.signatureExpirationLedger, 1060);
  assert.equal(c.signature.type, "scvBytes");
  const sig = Buffer.from(scValToNative(c.signature) as Uint8Array);
  assert.equal(sig.length, 64);
  assert.ok(verifyDigest(signer.publicKey, digest, sig));
  // The signed entry round-trips through base64 XDR (what the relay receives).
  const back = xdr.SorobanAuthorizationEntry.fromXDR(signed.toXDR("base64"), "base64");
  assert.equal(back.toXDR("base64"), signed.toXDR("base64"));
  // A different expiration gives a different payload.
  const again = await chain.signEntry(entry, signer, 1061);
  assert.notDeepEqual(again.digest, digest);
});

test("walletKey: P256 key, revoked (None), RPC error", async () => {
  const pub = new SoftwareSigner(randomBytes(32)).publicKey;
  const some = fakeRpc(() => ({ result: { retval: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("P256"), xdr.ScVal.scvBytes(pub)]) } }));
  assert.deepEqual(await new Chain(cfg, some.rpc).walletKey(), pub);
  const none = fakeRpc(() => ({ result: { retval: xdr.ScVal.scvVoid() } }));
  assert.equal(await new Chain(cfg, none.rpc).walletKey(), null);
  const err = fakeRpc(() => ({ error: "boom" }));
  await assert.rejects(new Chain(cfg, err.rpc).walletKey(), ChainError);
});

test("latestLedger wraps RPC errors", async () => {
  const rpc: RpcLike = { simulateTransaction: async () => ({}) as Sim, getLatestLedger: async () => { throw new Error("down"); } };
  await assert.rejects(new Chain(cfg, rpc).latestLedger(), (e: unknown) => e instanceof ChainError && e.reason === "rpc_unavailable");
});


test("latestLedger: rejects a backward move or an implausible jump", async () => {
  let seq = 1000;
  let now = 0;
  const rpc: RpcLike = { simulateTransaction: async () => ({}) as Sim, getLatestLedger: async () => ({ sequence: seq }) };
  const chain = new Chain(cfg, rpc, () => now);
  assert.equal(await chain.latestLedger(), 1000);
  seq = 999;
  await assert.rejects(chain.latestLedger(), (e: unknown) => e instanceof ChainError && e.reason === "rpc_bad_ledger");
  seq = 1000 + 1001;
  await assert.rejects(chain.latestLedger(), /not plausible/);
  seq = 1000 + 1000;
  assert.equal(await chain.latestLedger(), 2000);
  now += 86_400_000; // a quiet day: ~17k ledgers later is fine
  seq = 2000 + 17_280;
  assert.equal(await chain.latestLedger(), 19_280);
  seq = 0;
  await assert.rejects(chain.latestLedger(), /invalid ledger/);
  assert.equal(maxLedgerAdvance(-5), 1000);
});
