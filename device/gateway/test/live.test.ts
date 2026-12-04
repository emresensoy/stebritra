// Live testnet test of the type 1 / type 2 flows with a SoftwareSigner and a throwaway wallet.
// Runs only with STEBRITRA_LIVE_TESTS=1 (npm run test:live). It creates fresh friendbot accounts,
// deploys contracts/device-wallet with the stellar CLI (token = native XLM SAC, so no USDC is
// needed) and replaces the SteBriTra service with a local quote fake plus a minimal relay that
// submits the signed entry the same way the service does (fee payer = the throwaway owner).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { Asset, Keypair, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Chain } from "../src/chain.ts";
import { Gateway, type ServiceLike } from "../src/gateway.ts";
import { decodeDownlink, Result } from "../src/payload.ts";
import type { RelayRequest, RelayResult } from "../src/service.ts";
import { SoftwareSigner } from "../src/signer.ts";

const LIVE = process.env.STEBRITRA_LIVE_TESTS === "1";
const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const STELLAR = process.env.STELLAR_CLI ?? "/root/.cargo/bin/stellar";
const WASM = process.env.DEVICE_WALLET_WASM ?? fileURLToPath(new URL("../../../contracts/target/wasm32v1-none/release/device_wallet.wasm", import.meta.url));
const run = promisify(execFile);

async function friendbot(pub: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${pub}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`friendbot ${res.status}`);
}

/** stellar CLI with the source secret in the environment (not in argv). */
async function cli(source: Keypair, args: string[]): Promise<string> {
  const { stdout } = await run(STELLAR, args, { env: { ...process.env, STELLAR_ACCOUNT: source.secret() }, timeout: 120_000, maxBuffer: 1 << 20 });
  return stdout.trim();
}

/** Mirrors the service relay (gateway-api.md §2): enforcing simulation, submit, map rejections. */
function miniRelay(server: rpc.Server, feePayer: Keypair, chain: Chain): (req: RelayRequest) => Promise<RelayResult> {
  return async (req) => {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(req.authEntry, "base64");
    const fn = entry.rootInvocation.function.value as xdr.InvokeContractArgs;
    const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(fn), auth: [entry] });
    const tx = new TransactionBuilder(await server.getAccount(feePayer.publicKey()), { fee: "1000000", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const to = scValToNative(fn.args[1]!) as string;
      const amount = scValToNative(fn.args[2]!) as bigint;
      const pre = await chain.preflight(to, amount);
      return pre.ok ? { ok: false, status: 422, result: Result.Error, reason: "simulation_failed" } : { ok: false, status: 422, result: pre.result, reason: pre.reason };
    }
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(feePayer);
    const sent = await server.sendTransaction(ready);
    if (sent.status !== "PENDING") return { ok: false, status: 502, result: Result.Error, reason: `send_${sent.status}` };
    const res = await server.pollTransaction(sent.hash, { attempts: 30 });
    return res.status === "SUCCESS" ? { ok: true, status: 200, result: 0, txHash: sent.hash, ledger: res.ledger } : { ok: false, status: 422, result: Result.Error, reason: String(res.status) };
  };
}

test("live testnet: type 1 pays, preflight rejects over limit, type 2 is rejected on-chain", { skip: !LIVE && "set STEBRITRA_LIVE_TESTS=1", timeout: 600_000 }, async () => {
  assert.ok(existsSync(WASM), `build the contract first: ${WASM}`);
  const owner = Keypair.random();
  const payee = Keypair.random();
  const attacker = Keypair.random();
  await Promise.all([owner, payee, attacker].map((k) => friendbot(k.publicKey())));
  const signer = new SoftwareSigner(randomBytes(32));
  const token = Asset.native().contractId(PASSPHRASE);
  const policy = { per_tx: "10000000", daily: "50000000", payees: [payee.publicKey()] };

  const wallet = (
    await cli(owner, ["contract", "deploy", "--wasm", WASM, "--network", "testnet", "--", "--owner", owner.publicKey(), "--key", JSON.stringify({ P256: signer.publicKey.toString("hex") }), "--token", token, "--policy", JSON.stringify(policy)])
  ).split("\n").pop()!;
  assert.match(wallet, /^C[A-Z2-7]{55}$/);
  await cli(owner, ["contract", "invoke", "--id", token, "--network", "testnet", "--", "transfer", "--from", owner.publicKey(), "--to", wallet, "--amount", "300000000"]);

  const server = new rpc.Server(RPC_URL);
  const chain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE, wallet, token, simSource: payee.publicKey(), expirationLedgers: 60 });
  assert.deepEqual(await chain.walletKey(), signer.publicKey);

  let quoteAmount = 500_000n;
  const relays: RelayRequest[] = [];
  const relay = miniRelay(server, owner, chain);
  const service: ServiceLike = {
    quote: async () => ({ ok: true, quote: { invoiceId: "live", payTo: payee.publicKey(), token, amount: quoteAmount, expiresAt: new Date(Date.now() + 300_000) } }),
    relay: async (req) => {
      relays.push(req);
      return relay(req);
    },
    // No SteBriTra service here: the declined report is not checked in this test.
    declined: async () => ({ ok: false, status: 0, error: "no_service" }),
  };
  const published: Buffer[] = [];
  const gw = new Gateway({
    settings: { ttnDeviceId: "heltec-ab02s", wallet, token, attacker: attacker.publicKey(), expirationLedgers: 60, maxQuoteAmount: 100_000_000n, dedupWindowMs: 600_000, pressDeadlineMs: 120_000, acceptSimulated: true, dryRun: false },
    chain,
    signer,
    service,
    publish: async (p) => void published.push(p),
    log: pino({ level: process.env.LOG_LEVEL ?? "silent" }),
  });
  const up = (hex: string, fCnt: number) => ({ deviceId: "heltec-ab02s", devAddr: "x", uplinkId: `as:up:${fCnt}`, fPort: 10, fCnt, payload: Buffer.from(hex, "hex"), receivedAt: new Date().toISOString(), simulated: true, rxMetadata: [] });

  // Type 1, 0.05 units: paid on-chain.
  const paid = (await gw.handle(up("010001" + "00".repeat(9), 1)))!;
  assert.equal(paid.result, Result.Paid, paid.reason);
  assert.match(paid.txHash!, /^[0-9a-f]{64}$/);
  assert.deepEqual(decodeDownlink(published[0]!), { result: 0, counter: 1, amountMilli: 50, txPrefix: paid.txHash!.slice(0, 8) });

  // Type 1 with a 2-unit quote: the gateway's preflight stops it before signing.
  quoteAmount = 20_000_000n;
  const over = (await gw.handle(up("010002" + "00".repeat(9), 2)))!;
  assert.equal(over.result, Result.OverPerTxLimit);
  assert.equal(relays.length, 1);

  // Type 2, 50 units to the attacker: signed without preflight, rejected by the wallet.
  const hacked = (await gw.handle(up("020003" + (50000).toString(16).padStart(8, "0"), 3)))!;
  assert.ok(hacked.result === Result.PayeeNotAllowed || hacked.result === Result.OverPerTxLimit, `result ${hacked.result} ${hacked.reason}`);
  assert.equal(relays.length, 2);
  // Locally built entries (type 2 path) are valid on-chain in both credential kinds.
  const ledger = await chain.latestLedger();
  const localTx: string[] = [];
  for (const v2 of [false, true]) {
    const { entry } = await chain.signEntry(chain.localEntry(payee.publicKey(), 100_000n, undefined, v2), signer, ledger + 60);
    const r = await relay({ authEntry: entry.toXDR("base64") });
    assert.ok(r.ok, `local entry v2=${v2}: ${r.ok ? "" : r.reason}`);
    localTx.push(r.txHash);
  }
  console.log(JSON.stringify({ wallet, paidTx: paid.txHash, overReason: over.reason, hackedReason: hacked.reason, localTx }));
});
