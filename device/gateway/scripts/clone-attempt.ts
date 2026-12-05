// Demo of the "cloned gateway" scene (decision D-020): an attacker copied the gateway's SD card
// (software and /etc/stebritra/gateway.env) to another machine. The device key lives only in the
// ATECC608A, so the clone signs with the only key it can make, a fresh software P-256 key.
//
//   A. Through the SteBriTra service: quote → recording simulation → sign → POST /v1/relay.
//      Expected: 400 invalid_entry / bad_signature (the service checks the device signature).
//   B. Without the service: the clone builds the transfer itself, with its own friendbot-funded
//      fee account, and runs the enforcing simulation (the wallet's __check_auth runs).
//      Expected: an auth failure. Nothing is submitted: no valid transaction can be assembled.
//
//   node scripts/clone-attempt.ts --env <copied gateway.env> [--service-url URL] [--json]
//
// Exit 0 when both attempts were rejected as expected, 1 otherwise. The TTN connection is never
// used, and no secret (TTN key, fee account secret, clone key) is printed.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs, parseEnv } from "node:util";
import { Keypair, Operation, rpc, TransactionBuilder, type Account, xdr } from "@stellar/stellar-sdk";
import { Chain } from "../src/chain.ts";
import { loadConfig, rpcHeaders } from "../src/config.ts";
import { quoteDigest, ServiceClient, type RelayRecord } from "../src/service.ts";
import { SoftwareSigner, type Signer } from "../src/signer.ts";

/** The RPC calls attempt B needs (a subset of rpc.Server). */
export interface FeeRpc {
  getAccount(publicKey: string): Promise<Account>;
  simulateTransaction(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): Promise<rpc.Api.SimulateTransactionResponse>;
}

export interface CloneDeps {
  wallet: string;
  /** DEVICE_PUBLIC_KEY from the copied file (public; the matching secret key is in the chip). */
  devicePublicKey: string;
  ttnDeviceId: string;
  networkPassphrase: string;
  expirationLedgers: number;
  chain: Pick<Chain, "walletKey" | "preflight" | "simulatedEntry" | "localEntry" | "latestLedger" | "signEntry">;
  service: Pick<ServiceClient, "quote" | "relay">;
  feeRpc: FeeRpc;
  /** Funds a new account (friendbot on testnet). */
  fund(publicKey: string): Promise<void>;
  /** The clone's key; default: a fresh software P-256 key. */
  cloneSigner?: Signer;
  /** The clone's own fee account for B; default: a fresh random keypair. */
  feeAccount?: Keypair;
  now?: () => Date;
}

export type Outcome = "rejected" | "accepted" | "inconclusive";

export interface AttemptReport {
  id: "A" | "B";
  title: string;
  steps: string[];
  outcome: Outcome;
  /** True only when the attempt was rejected for the expected reason. */
  asExpected: boolean;
  result: string;
  reason: string;
}

export interface CloneReport {
  wallet: string;
  /** Key the wallet contract accepts (from key()), hex; null when revoked. */
  walletKey: string | null;
  devicePublicKey: string;
  cloneKey: string;
  attempts: AttemptReport[];
  ok: boolean;
}

const short = (hex: string) => `${hex.slice(0, 10)}…${hex.slice(-6)}`;
const usdc = (base: bigint) => `${(Number(base) / 1e7).toFixed(3)} USDC`;
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 200);

/** The distinct `Error(Type, Code)` values of a simulation error, in order, e.g. ["Error(Auth, InvalidAction)"]. */
export function hostErrors(simError: string): string[] {
  return [...new Set(simError.match(/Error\([A-Za-z]+, [^)]{1,40}\)/g) ?? [])];
}

/** An enforcing simulation rejected the signature: an auth or crypto host error. */
export function isAuthFailure(simError: string): boolean {
  return hostErrors(simError).some((e) => e.startsWith("Error(Auth,") || e.startsWith("Error(Crypto,"));
}

async function signWithClone(deps: CloneDeps, signer: Signer, entry: xdr.SorobanAuthorizationEntry): Promise<xdr.SorobanAuthorizationEntry> {
  const ledger = await deps.chain.latestLedger();
  return (await deps.chain.signEntry(entry, signer, ledger + deps.expirationLedgers)).entry;
}

/** A: the gateway's own type 1 flow, with the clone's key instead of the chip. */
async function attemptA(deps: CloneDeps, signer: Signer): Promise<{ report: AttemptReport; payTo?: string; amount?: bigint }> {
  const report: AttemptReport = { id: "A", title: "Pay through the SteBriTra service", steps: [], outcome: "inconclusive", asExpected: false, result: "", reason: "" };
  try {
    // Quote requests are signed by the device (D-027); the clone can only sign with its own key.
    const issuedAt = (deps.now?.() ?? new Date()).getTime();
    const quoteSig = await signer.sign(quoteDigest(deps.wallet, "telemetry", 12, issuedAt));
    const q = await deps.service.quote(deps.wallet, "telemetry", 12, { issuedAt, signature: quoteSig.toString("hex") });
    report.steps.push("POST /v1/data/quote signed with the clone's key");
    if (!q.ok && q.status === 400 && q.error === "bad_signature") {
      report.outcome = "rejected";
      report.asExpected = true;
      report.result = "HTTP 400 bad_signature";
      report.reason = "the quote request's signature does not verify against the device key registered for this wallet; no invoice was opened";
      return { report };
    }
    if (!q.ok) {
      report.result = "no quote";
      report.reason = `quote failed: HTTP ${q.status} ${q.error}`;
      return { report };
    }
    const { invoiceId, payTo, amount } = q.quote;
    report.steps.push(`quote: ${usdc(amount)} to the data hub ${payTo.slice(0, 8)}… (invoice ${invoiceId.slice(0, 8)}…)`);
    const pre = await deps.chain.preflight(payTo, amount);
    report.steps.push(pre.ok ? "wallet preflight: within the owner's limits, payee allowed" : `wallet preflight: rejected (${pre.reason})`);
    const entry = await deps.chain.simulatedEntry(payTo, amount);
    const signed = await signWithClone(deps, signer, entry);
    report.steps.push("signed the transfer authorization with the clone's key (no chip on this machine)");
    const record: RelayRecord = { ttnDeviceId: deps.ttnDeviceId, counter: 0, lat: 0, lon: 0, fix: false, receivedAt: (deps.now?.() ?? new Date()).toISOString() };
    const r = await deps.service.relay({ authEntry: signed.toXDR("base64"), invoiceId, record });
    report.steps.push("POST /v1/relay with the invoice and a record");
    if (r.ok) {
      report.outcome = "accepted";
      report.result = `PAID tx ${r.txHash}`;
      report.reason = "the service relayed a payment signed by the clone";
    } else if (r.status === 400 || r.status === 422) {
      report.outcome = "rejected";
      report.result = `HTTP ${r.status} ${r.reason}${r.detail ? ` / ${r.detail}` : ""}`;
      report.asExpected = r.status === 400 && r.reason === "invalid_entry" && r.detail === "bad_signature";
      report.reason = report.asExpected
        ? "the signature does not verify against the device key registered for this wallet; refused before any simulation"
        : "rejected, but not by the signature check";
    } else {
      report.result = `HTTP ${r.status || "-"} ${r.reason}`;
      report.reason = "the service did not decide (network, rate limit or outage)";
    }
    return { report, payTo, amount };
  } catch (err) {
    report.result = "error";
    report.reason = msg(err);
    return { report };
  }
}

/** B: the clone builds, funds and simulates the transaction itself, bypassing the service. */
async function attemptB(deps: CloneDeps, signer: Signer, payTo: string | undefined, amount: bigint): Promise<AttemptReport> {
  const report: AttemptReport = { id: "B", title: "Submit to Stellar directly (no service)", steps: [], outcome: "inconclusive", asExpected: false, result: "", reason: "" };
  try {
    const fee = deps.feeAccount ?? Keypair.random();
    await deps.fund(fee.publicKey());
    report.steps.push(`funded its own fee account ${fee.publicKey().slice(0, 8)}… with friendbot`);
    const to = payTo ?? fee.publicKey();
    const entry = await signWithClone(deps, signer, deps.chain.localEntry(to, amount));
    report.steps.push(`built transfer(wallet → ${to.slice(0, 8)}…, ${usdc(amount)}) and signed it with the clone's key`);
    const fn = entry.rootInvocation.function.value as xdr.InvokeContractArgs;
    const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(fn), auth: [entry] });
    const account = await deps.feeRpc.getAccount(fee.publicKey());
    const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: deps.networkPassphrase }).addOperation(op).setTimeout(60).build();
    const sim = await deps.feeRpc.simulateTransaction(tx);
    report.steps.push("simulated the transaction (enforcing: the wallet's __check_auth runs)");
    const error = (sim as { error?: unknown }).error;
    if (typeof error !== "string") {
      report.outcome = "accepted";
      report.result = "simulation succeeded";
      report.reason = "the wallet accepted the clone's signature (not submitted)";
      return report;
    }
    const codes = hostErrors(error);
    report.outcome = "rejected";
    report.result = `simulation failed: ${codes.join(" ← ") || error.split("\n")[0]!.slice(0, 120)}`;
    report.asExpected = isAuthFailure(error);
    report.reason = report.asExpected
      ? "the wallet's __check_auth rejects the signature (secp256r1_verify against the chip key); no valid transaction can be built, nothing submitted"
      : "rejected, but not by the signature check";
    return report;
  } catch (err) {
    report.result = "error";
    report.reason = msg(err);
    return report;
  }
}

export async function runCloneAttempt(deps: CloneDeps): Promise<CloneReport> {
  const signer = deps.cloneSigner ?? new SoftwareSigner(randomBytes(32));
  const key = await deps.chain.walletKey();
  const a = await attemptA(deps, signer);
  // B pays what A was quoted (an allowed payee within the limits), so only the signature can fail.
  const b = await attemptB(deps, signer, a.payTo, a.amount ?? 500_000n);
  const attempts = [a.report, b];
  return {
    wallet: deps.wallet,
    walletKey: key ? key.toString("hex") : null,
    devicePublicKey: deps.devicePublicKey,
    cloneKey: signer.publicKey.toString("hex"),
    attempts,
    ok: attempts.every((x) => x.outcome === "rejected" && x.asExpected),
  };
}

export function formatReport(r: CloneReport): string {
  const lines = [
    "Cloned gateway: copied SD card, no secure element",
    `  wallet            ${r.wallet}`,
    `  wallet key        ${r.walletKey ? short(r.walletKey) : "revoked"} (ATECC608A, not on the SD card${r.walletKey && r.walletKey !== r.devicePublicKey ? "; differs from the copied DEVICE_PUBLIC_KEY" : ""})`,
    `  clone key         ${short(r.cloneKey)} (fresh software P-256 key)`,
  ];
  for (const a of r.attempts) {
    const verdict = a.outcome === "rejected" ? (a.asExpected ? "REJECTED as expected" : "REJECTED (unexpected reason)") : a.outcome === "accepted" ? "ACCEPTED (security failure)" : "INCONCLUSIVE";
    lines.push("", `${a.id}. ${a.title}: ${verdict}`);
    for (const s of a.steps) lines.push(`   - ${s}`);
    lines.push(`   result: ${a.result}`, `   reason: ${a.reason}`);
  }
  lines.push("", r.ok ? "Both attempts failed: the copied SD card cannot spend from the wallet." : "Check the attempts above: not every attempt was rejected as expected.");
  return lines.join("\n");
}

async function friendbot(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`friendbot HTTP ${res.status}`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { env: { type: "string" }, "service-url": { type: "string" }, json: { type: "boolean", default: false } } });
  if (!values.env) {
    console.error("usage: node scripts/clone-attempt.ts --env <copied gateway.env> [--service-url URL] [--json]");
    return 2;
  }
  // The copied file is read as data only; nothing is exported to the process environment.
  const env = parseEnv(readFileSync(values.env, "utf8"));
  if (values["service-url"]) env.SERVICE_URL = values["service-url"];
  const cfg = loadConfig(env);
  if (!/^Test SDF Network/.test(cfg.NETWORK_PASSPHRASE)) throw new Error("testnet only");
  const chain = new Chain({
    rpcUrl: cfg.STELLAR_RPC_URL,
    rpcHeaders: rpcHeaders(cfg),
    networkPassphrase: cfg.NETWORK_PASSPHRASE,
    wallet: cfg.WALLET_ID,
    token: cfg.USDC_SAC,
    simSource: cfg.simSource,
    expirationLedgers: cfg.AUTH_EXPIRATION_LEDGERS,
    rpcTimeoutMs: cfg.RPC_TIMEOUT_MS,
  });
  const report = await runCloneAttempt({
    wallet: cfg.WALLET_ID,
    devicePublicKey: cfg.DEVICE_PUBLIC_KEY,
    ttnDeviceId: cfg.ttnDeviceIds[0]!,
    networkPassphrase: cfg.NETWORK_PASSPHRASE,
    expirationLedgers: cfg.AUTH_EXPIRATION_LEDGERS,
    chain,
    service: new ServiceClient({ baseUrl: cfg.SERVICE_URL, timeoutMs: cfg.SERVICE_TIMEOUT_MS, relayTimeoutMs: cfg.RELAY_TIMEOUT_MS }),
    feeRpc: new rpc.Server(cfg.STELLAR_RPC_URL, { allowHttp: cfg.STELLAR_RPC_URL.startsWith("http://"), timeout: cfg.RPC_TIMEOUT_MS, headers: rpcHeaders(cfg) }),
    fund: friendbot,
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`clone attempt failed: ${msg(err)}`);
      process.exit(1);
    },
  );
}
