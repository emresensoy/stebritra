// Never sign blindly (architecture §9.2): decode an unsigned third-party transaction and compare it
// with what we asked for. Every mismatch becomes a reason; nothing here throws on a mismatch.

import { createHash } from "node:crypto";
import {
  FeeBumpTransaction,
  Networks,
  TransactionBuilder,
  buildInvocationTree,
  inspectTransaction,
  type InvocationTree,
  type Transaction,
} from "@stellar/stellar-sdk";
import { parseDecimal } from "@stebritra/shared";

/** Classic Stellar amounts always have 7 decimals, whatever the asset. */
const STELLAR_AMOUNT_DECIMALS = 7;

export type ValidationResult = { ok: true } | { ok: false; reasons: string[] };

/** TW V1 role addresses, as sent to the deploy endpoint (architecture §6.2). */
export interface EscrowRoles {
  approver: string;
  serviceProvider: string;
  platformAddress: string;
  releaseSigner: string;
  disputeResolver: string;
  receiver: string;
}

/** The escrow terms we expect TW to encode on chain. */
export interface ExpectedEscrow {
  engagementId: string;
  title: string;
  description: string;
  /** USDC base units (7 decimals). */
  amount: bigint;
  /** Platform fee in basis points (1.5 % = 150). TW stores it on chain in bps. */
  platformFeeBps: number;
  roles: EscrowRoles;
  /** Token contract (SAC) of the escrowed asset, e.g. `TESTNET.usdcContractId`. */
  tokenContractId: string;
  /** Milestone descriptions, in order. */
  milestones: string[];
}

interface IntentBase {
  /** Passphrase the transaction will be signed for. Must be in `allowedNetworks`. */
  networkPassphrase: string;
  /** Expected transaction source account = the account whose key will sign. */
  source: string;
}

export interface TwDeployIntent extends IntentBase {
  kind: "tw.deploy";
  factoryContractId: string;
  /** Hex wasm hash of the escrow contract; checked only when given. */
  wasmHash?: string;
  escrow: ExpectedEscrow;
}
export interface TwFundIntent extends IntentBase {
  kind: "tw.fund";
  contractId: string;
  /** USDC base units. */
  amount: bigint;
  tokenContractId: string;
  /** When given, the escrow terms passed to `fund_escrow` must match too. */
  escrow?: ExpectedEscrow;
}
export interface TwChangeMilestoneStatusIntent extends IntentBase {
  kind: "tw.changeMilestoneStatus";
  contractId: string;
  milestoneIndex: number;
  newStatus: string;
  newEvidence: string;
}
export interface TwApproveMilestoneIntent extends IntentBase {
  kind: "tw.approveMilestone";
  contractId: string;
  milestoneIndex: number;
}
export interface TwReleaseFundsIntent extends IntentBase {
  kind: "tw.releaseFunds";
  contractId: string;
  /** Trustless Work fee receiver passed as 2nd argument, e.g. `TESTNET.twFeeAddress`. */
  twFeeAddress: string;
}
export interface TwDisputeIntent extends IntentBase {
  kind: "tw.dispute";
  contractId: string;
}
export interface TwResolveDisputeIntent extends IntentBase {
  kind: "tw.resolveDispute";
  contractId: string;
  twFeeAddress: string;
  /** Gross amounts in USDC base units; must match the on-chain map exactly. */
  distributions: { address: string; amount: bigint }[];
}
/** Classic payment, e.g. a Gaian payout order (architecture §8). */
export interface PaymentIntent extends IntentBase {
  kind: "payment";
  destination: string;
  asset: { code: string; issuer: string };
  /** Base units (7 decimals). */
  amount: bigint;
  /** Required text memo. */
  memoText: string;
}

export type TxIntent =
  | TwDeployIntent
  | TwFundIntent
  | TwChangeMilestoneStatusIntent
  | TwApproveMilestoneIntent
  | TwReleaseFundsIntent
  | TwDisputeIntent
  | TwResolveDisputeIntent
  | PaymentIntent;

export interface ValidateOptions {
  /** Clock for the time-bounds check. Default: `new Date()`. */
  now?: Date;
  /** Upper limit for `maxTime - now`. Default 600 s. */
  maxValiditySeconds?: number;
  /** Upper limit for the transaction fee (inclusion + Soroban resource fee). Default 5,000,000 stroops = 0.5 XLM. */
  maxFeeStroops?: bigint;
  /** Passphrases we are willing to sign for. Default: testnet only. */
  allowedNetworks?: readonly string[];
}

export const DEFAULT_MAX_VALIDITY_SECONDS = 600;
export const DEFAULT_MAX_FEE_STROOPS = 5_000_000n;

const TW_FUNCTIONS = {
  "tw.deploy": "tw_new_single_release_escrow",
  "tw.fund": "fund_escrow",
  "tw.changeMilestoneStatus": "change_milestone_status",
  "tw.approveMilestone": "approve_milestone",
  "tw.releaseFunds": "release_funds",
  "tw.dispute": "dispute_escrow",
  "tw.resolveDispute": "resolve_dispute",
} as const;

/** SHA-256 (hex) of the decoded envelope bytes; store as `ChainAction.unsignedXdrHash`. */
export function hashUnsignedXdr(xdrBase64: string): string {
  return createHash("sha256").update(Buffer.from(xdrBase64.trim(), "base64")).digest("hex");
}

/**
 * Network-bound transaction hash (hex). Signatures do not change it, so it is already the hash the
 * transaction will have on chain (`ChainAction.txHash`). Throws if the XDR cannot be decoded.
 */
export function transactionHash(xdrBase64: string, networkPassphrase: string): string {
  return Buffer.from(TransactionBuilder.fromXDR(xdrBase64, networkPassphrase).hash()).toString("hex");
}

/** Decodes `xdrBase64` and checks it against `intent`. Never throws. */
export function validateUnsignedXdr(
  xdrBase64: string,
  intent: TxIntent,
  options: ValidateOptions = {},
): ValidationResult {
  const reasons: string[] = [];
  try {
    check(xdrBase64, intent, options, reasons);
  } catch (e) {
    reasons.push(`validation error: ${errorMessage(e)}`);
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function check(xdrBase64: string, intent: TxIntent, options: ValidateOptions, reasons: string[]): void {
  const allowed = options.allowedNetworks ?? [Networks.TESTNET];
  if (!allowed.includes(intent.networkPassphrase)) {
    reasons.push(`network passphrase not allowed: "${intent.networkPassphrase}"`);
  }

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(xdrBase64, intent.networkPassphrase);
  } catch (e) {
    reasons.push(`cannot decode XDR: ${errorMessage(e)}`);
    return;
  }
  if (parsed instanceof FeeBumpTransaction) {
    reasons.push("fee bump envelope is not accepted");
    return;
  }
  const tx = parsed;
  const summary = inspectTransaction(tx);
  if ("inner" in summary) {
    reasons.push("fee bump envelope is not accepted");
    return;
  }

  // ---- envelope ----
  if (tx.signatures.length > 0) reasons.push(`transaction already has ${tx.signatures.length} signature(s)`);
  if (summary.source !== intent.source) reasons.push(`source account is ${summary.source}, expected ${intent.source}`);

  const maxFee = options.maxFeeStroops ?? DEFAULT_MAX_FEE_STROOPS;
  if (BigInt(summary.fees.max) > maxFee) reasons.push(`fee ${summary.fees.max} stroops exceeds limit ${maxFee}`);

  checkPreconditions(summary.preconditions, options, reasons);

  if (summary.operations.length !== 1) {
    reasons.push(`expected exactly 1 operation, got ${summary.operations.length}`);
    return;
  }
  const rawOp = tx.operations[0];
  if (rawOp?.source !== undefined) reasons.push(`operation has its own source account ${rawOp.source}`);
  const op = summary.operations[0]!;

  if (intent.kind === "payment") {
    checkPayment(summary, op, intent, reasons);
    return;
  }

  if (summary.memo.type !== "none") reasons.push(`unexpected memo of type ${summary.memo.type}`);
  if (summary.fees.resource === null) reasons.push("Soroban transaction data missing");

  const contractId = intent.kind === "tw.deploy" ? intent.factoryContractId : intent.contractId;
  const expectedSubs: ExpectedCall[] =
    intent.kind === "tw.fund"
      ? [{ contractId: intent.tokenContractId, fn: "transfer", args: [intent.source, intent.contractId, intent.amount] }]
      : [];
  const args = checkInvocation(op, contractId, TW_FUNCTIONS[intent.kind], expectedSubs, reasons);
  if (!args) return;

  switch (intent.kind) {
    case "tw.deploy": {
      if (!argCount(args, 6, reasons)) return;
      eq("deployer", args[0], intent.source, reasons);
      if (intent.wasmHash !== undefined) eq("wasm hash", hex(args[1]), intent.wasmHash.toLowerCase(), reasons);
      eq("init function", args[3], "initialize_escrow", reasons);
      const init = args[4];
      if (!Array.isArray(init) || init.length !== 1) {
        reasons.push("init arguments must be exactly one escrow struct");
      } else {
        checkEscrowStruct(init[0], intent.escrow, true, reasons);
      }
      if (!Array.isArray(args[5]) || args[5].length !== 0) reasons.push("unexpected constructor arguments");
      return;
    }
    case "tw.fund": {
      if (!argCount(args, 3, reasons)) return;
      eq("signer", args[0], intent.source, reasons);
      eqInt("amount", args[2], intent.amount, reasons);
      const struct = asRecord(args[1]);
      if (!struct) {
        reasons.push("escrow argument is not a struct");
      } else if (intent.escrow) {
        checkEscrowStruct(struct, intent.escrow, false, reasons);
        if (intent.escrow.amount !== intent.amount) reasons.push("intent amount differs from intent escrow amount");
        if (intent.escrow.tokenContractId !== intent.tokenContractId) reasons.push("intent token differs from intent escrow token");
      } else {
        eqInt("escrow.amount", struct.amount, intent.amount, reasons);
        eq("escrow.trustline.address", asRecord(struct.trustline)?.address, intent.tokenContractId, reasons);
      }
      return;
    }
    case "tw.changeMilestoneStatus":
      if (!argCount(args, 4, reasons)) return;
      eqInt("milestone index", args[0], intent.milestoneIndex, reasons);
      eq("new status", args[1], intent.newStatus, reasons);
      eq("new evidence", args[2], intent.newEvidence, reasons);
      eq("service provider", args[3], intent.source, reasons);
      return;
    case "tw.approveMilestone":
      if (!argCount(args, 2, reasons)) return;
      eqInt("milestone index", args[0], intent.milestoneIndex, reasons);
      eq("approver", args[1], intent.source, reasons);
      return;
    case "tw.releaseFunds":
      if (!argCount(args, 2, reasons)) return;
      eq("release signer", args[0], intent.source, reasons);
      eq("trustless work address", args[1], intent.twFeeAddress, reasons);
      return;
    case "tw.dispute":
      if (!argCount(args, 1, reasons)) return;
      eq("signer", args[0], intent.source, reasons);
      return;
    case "tw.resolveDispute":
      if (!argCount(args, 3, reasons)) return;
      eq("dispute resolver", args[0], intent.source, reasons);
      eq("trustless work address", args[1], intent.twFeeAddress, reasons);
      checkDistributions(args[2], intent.distributions, reasons);
      return;
  }
}

type Preconditions = ReturnType<typeof inspectTransaction> extends infer S
  ? S extends { preconditions: infer P }
    ? P
    : never
  : never;

function checkPreconditions(pre: Preconditions, options: ValidateOptions, reasons: string[]): void {
  const now = BigInt(Math.floor((options.now ?? new Date()).getTime() / 1000));
  const maxValidity = BigInt(options.maxValiditySeconds ?? DEFAULT_MAX_VALIDITY_SECONDS);
  const tb = pre?.timeBounds;
  if (!tb) {
    reasons.push("time bounds missing");
  } else {
    const minTime = BigInt(tb.minTime);
    const maxTime = BigInt(tb.maxTime);
    if (maxTime === 0n) reasons.push("time bounds have no upper limit");
    else if (maxTime <= now) reasons.push(`transaction expired (maxTime ${maxTime} <= now ${now})`);
    else if (maxTime - now > maxValidity) reasons.push(`maxTime ${maxTime} is more than ${maxValidity} s in the future`);
    if (minTime > now) reasons.push(`transaction not valid before ${minTime}`);
  }
  if (pre?.ledgerBounds) reasons.push("unexpected ledger bounds");
  if (pre?.minAccountSequence != null) reasons.push("unexpected minAccountSequence precondition");
  if (pre?.minAccountSequenceAge != null && pre.minAccountSequenceAge !== "0") {
    reasons.push("unexpected minAccountSequenceAge precondition");
  }
  if (pre?.minAccountSequenceLedgerGap != null && pre.minAccountSequenceLedgerGap !== 0) {
    reasons.push("unexpected minAccountSequenceLedgerGap precondition");
  }
  if (pre && pre.extraSigners.length > 0) reasons.push(`unexpected extra signers: ${pre.extraSigners.join(", ")}`);
}

type Summary = Exclude<ReturnType<typeof inspectTransaction>, { inner: unknown }>;
type OpSummary = Summary["operations"][number];

function checkPayment(summary: Summary, op: OpSummary, intent: PaymentIntent, reasons: string[]): void {
  if (summary.fees.resource !== null) reasons.push("unexpected Soroban transaction data on a classic payment");
  if (op.authEntries.length > 0) reasons.push("unexpected authorization entries");
  if (op.type !== "payment") {
    reasons.push(`operation type is ${op.type}, expected payment`);
    return;
  }
  const d = op.details as unknown as {
    destination?: string;
    amount?: string;
    asset?: { isNative(): boolean; getCode(): string; getIssuer(): string };
  };
  eq("destination", d.destination, intent.destination, reasons);
  if (!d.asset || d.asset.isNative()) {
    reasons.push("asset is native XLM, expected " + `${intent.asset.code}:${intent.asset.issuer}`);
  } else {
    eq("asset code", d.asset.getCode(), intent.asset.code, reasons);
    eq("asset issuer", d.asset.getIssuer(), intent.asset.issuer, reasons);
  }
  let amount: bigint | null = null;
  try {
    amount = parseDecimal(String(d.amount), STELLAR_AMOUNT_DECIMALS);
  } catch {
    reasons.push(`unreadable amount ${String(d.amount)}`);
  }
  if (amount !== null && amount !== intent.amount) reasons.push(`amount is ${amount} base units, expected ${intent.amount}`);
  if (summary.memo.type !== "text") reasons.push(`memo type is ${summary.memo.type}, expected text`);
  else if (summary.memo.value !== intent.memoText) {
    reasons.push(`memo is ${JSON.stringify(summary.memo.value)}, expected ${JSON.stringify(intent.memoText)}`);
  }
}

interface ExpectedCall {
  contractId: string;
  fn: string;
  args: unknown[];
}

/** Checks the host function and its authorization entries; returns the decoded call arguments. */
function checkInvocation(
  op: OpSummary,
  contractId: string,
  fn: string,
  expectedSubs: ExpectedCall[],
  reasons: string[],
): unknown[] | null {
  if (op.type !== "invokeHostFunction") {
    reasons.push(`operation type is ${op.type}, expected invokeHostFunction`);
    return null;
  }
  const inv = op.invocation;
  if (!inv || inv.type !== "execute") {
    reasons.push(`host function is not a contract call (${inv ? inv.type : "none"})`);
    return null;
  }
  const call = inv.args as { source: string; function: string; args: unknown[] };
  let ok = true;
  if (call.source !== contractId) {
    reasons.push(`contract is ${call.source}, expected ${contractId}`);
    ok = false;
  }
  if (call.function !== fn) {
    reasons.push(`function is ${call.function}, expected ${fn}`);
    ok = false;
  }

  // Authorization: one source-account entry whose root is exactly this call and whose nested
  // calls are exactly the expected ones (e.g. the USDC transfer of fund_escrow).
  if (op.authEntries.length !== 1) reasons.push(`expected exactly 1 authorization entry, got ${op.authEntries.length}`);
  op.authEntries.forEach((entry, i) => {
    if (entry.type !== "entry") {
      reasons.push(`authorization entry ${i} unreadable: ${entry.reason}`);
      return;
    }
    if (entry.info.credentialType !== "sourceAccount") {
      reasons.push(`authorization entry ${i} uses ${entry.info.credentialType} credentials for ${entry.info.address ?? "?"}`);
    }
    const tree = buildInvocationTree(entry.info.invocation);
    if (canon(callOf(tree)) !== canon({ contractId: call.source, fn: call.function, args: call.args })) {
      reasons.push(`authorization entry ${i} does not authorize the invoked call`);
    }
    const subs = tree.invocations.map(flatten);
    const want = expectedSubs.map((s) => ({ ...s, subs: [] as unknown[] }));
    if (canon(subs) !== canon(want)) {
      reasons.push(`authorization entry ${i} has unexpected nested calls: ${canon(subs)}`);
    }
  });
  return ok ? call.args : null;
}

function callOf(t: InvocationTree): { contractId: string; fn: string; args: unknown[] } | { create: unknown } {
  if (t.type !== "execute") return { create: t.args };
  const a = t.args as { source: string; function: string; args: unknown[] };
  return { contractId: a.source, fn: a.function, args: a.args };
}

function flatten(t: InvocationTree): unknown {
  return { ...callOf(t), subs: t.invocations.map(flatten) };
}

const ESCROW_KEYS = [
  "amount", "description", "engagement_id", "flags", "milestones", "platform_fee", "receiver_memo", "roles", "title",
  "trustline",
];
const ROLE_KEYS: [keyof EscrowRoles, string][] = [
  ["approver", "approver"],
  ["serviceProvider", "service_provider"],
  ["platformAddress", "platform"],
  ["releaseSigner", "release_signer"],
  ["disputeResolver", "dispute_resolver"],
  ["receiver", "receiver"],
];

function checkEscrowStruct(value: unknown, exp: ExpectedEscrow, initial: boolean, reasons: string[]): void {
  const s = asRecord(value);
  if (!s) {
    reasons.push("escrow is not a struct");
    return;
  }
  const extra = Object.keys(s).filter((k) => !ESCROW_KEYS.includes(k));
  if (extra.length) reasons.push(`unexpected escrow fields: ${extra.join(", ")}`);
  eqInt("escrow.amount", s.amount, exp.amount, reasons);
  eqInt("escrow.platform_fee", s.platform_fee, exp.platformFeeBps, reasons);
  eqInt("escrow.receiver_memo", s.receiver_memo, 0, reasons);
  eq("escrow.engagement_id", s.engagement_id, exp.engagementId, reasons);
  eq("escrow.title", s.title, exp.title, reasons);
  eq("escrow.description", s.description, exp.description, reasons);

  const trustline = asRecord(s.trustline);
  eq("escrow.trustline.address", trustline?.address, exp.tokenContractId, reasons);
  if (trustline && Object.keys(trustline).some((k) => k !== "address")) reasons.push("unexpected escrow.trustline fields");

  const roles = asRecord(s.roles);
  if (!roles) {
    reasons.push("escrow.roles missing");
  } else {
    for (const [ours, theirs] of ROLE_KEYS) eq(`escrow.roles.${theirs}`, roles[theirs], exp.roles[ours], reasons);
    const extraRoles = Object.keys(roles).filter((k) => !ROLE_KEYS.some(([, t]) => t === k));
    if (extraRoles.length) reasons.push(`unexpected escrow roles: ${extraRoles.join(", ")}`);
  }

  const ms = s.milestones;
  if (!Array.isArray(ms) || ms.length !== exp.milestones.length) {
    reasons.push(`escrow has ${Array.isArray(ms) ? ms.length : "no"} milestones, expected ${exp.milestones.length}`);
  } else {
    ms.forEach((m, i) => {
      const r = asRecord(m);
      eq(`milestone ${i} description`, r?.description, exp.milestones[i], reasons);
      if (initial) {
        eq(`milestone ${i} status`, r?.status, "pending", reasons);
        eq(`milestone ${i} evidence`, r?.evidence, "", reasons);
        eq(`milestone ${i} approved`, r?.approved, false, reasons);
      }
    });
  }
  if (initial) {
    const flags = asRecord(s.flags);
    if (!flags || Object.values(flags).some((f) => f !== false)) reasons.push("escrow flags must all be false at deploy");
  }
}

function checkDistributions(value: unknown, expected: { address: string; amount: bigint }[], reasons: string[]): void {
  const map = asRecord(value);
  if (!map) {
    reasons.push("distributions argument is not a map");
    return;
  }
  const want = new Map<string, bigint>();
  for (const d of expected) {
    if (want.has(d.address)) reasons.push(`intent lists ${d.address} twice`);
    want.set(d.address, d.amount);
  }
  for (const [addr, amount] of Object.entries(map)) {
    if (!want.has(addr)) reasons.push(`unexpected distribution to ${addr}`);
    else eqInt(`distribution to ${addr}`, amount, want.get(addr)!, reasons);
  }
  for (const addr of want.keys()) if (!(addr in map)) reasons.push(`distribution to ${addr} missing`);
}

// ---- small helpers ----

function argCount(args: unknown[], n: number, reasons: string[]): boolean {
  if (args.length === n) return true;
  reasons.push(`expected ${n} call arguments, got ${args.length}`);
  return false;
}

function eq(label: string, actual: unknown, expected: unknown, reasons: string[]): void {
  if (actual !== expected) reasons.push(`${label} is ${show(actual)}, expected ${show(expected)}`);
}

function eqInt(label: string, actual: unknown, expected: bigint | number, reasons: string[]): void {
  const ok =
    (typeof actual === "bigint" || (typeof actual === "number" && Number.isInteger(actual))) &&
    BigInt(actual) === BigInt(expected);
  if (!ok) reasons.push(`${label} is ${show(actual)}, expected ${show(expected)}`);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)
    ? (v as Record<string, unknown>)
    : null;
}

function hex(v: unknown): string | null {
  return v instanceof Uint8Array ? Buffer.from(v).toString("hex") : null;
}

function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    typeof x === "bigint" ? `${x}n` : x instanceof Uint8Array ? `0x${Buffer.from(x).toString("hex")}` : x,
  );
}

function show(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "bigint" ? v.toString() : canon(v);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
