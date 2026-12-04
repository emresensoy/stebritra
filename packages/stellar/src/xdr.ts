// Never sign blindly (architecture §9.2): decode an unsigned third-party transaction and compare it
// with what we asked for. Every mismatch becomes a reason; nothing here throws on a mismatch.
//
// Soroban arguments are compared in their typed SEP-51 JSON form (`{ "i128": "1" }`,
// `{ "address": "G..." }`, ...), so a value of the wrong ScVal type never matches.

import { createHash } from "node:crypto";
import {
  Address,
  FeeBumpTransaction,
  Networks,
  StrKey,
  TransactionBuilder,
  inspectTransaction,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { parseDecimal } from "@stebritra/shared";

/** Classic Stellar amounts always have 7 decimals, whatever the asset. */
const STELLAR_AMOUNT_DECIMALS = 7;

/**
 * On success, `tx` is the decoded transaction that was checked and `hash` its network hash.
 * Sign exactly this `tx` object, and only after asserting that the signer's network passphrase
 * equals the intent's `networkPassphrase`.
 */
export type ValidationResult = { ok: true; tx: Transaction; hash: string } | { ok: false; reasons: string[] };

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
  /** Hex wasm hash of the escrow contract (pinned), e.g. `TESTNET.twEscrowWasmHash`. */
  wasmHash: string;
  escrow: ExpectedEscrow;
}
export interface TwFundIntent extends IntentBase {
  kind: "tw.fund";
  /** Escrow id derived with `escrowContractIdFromDeploy`, never the id TW reports. */
  contractId: string;
  /** USDC base units. Must equal `escrow.amount`. */
  amount: bigint;
  tokenContractId: string;
  /** Full escrow terms; the struct passed to `fund_escrow` must match them. */
  escrow: ExpectedEscrow;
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
  /** The order's buyer and seller wallets: the only allowed recipients (§9.3). */
  parties: { buyer: string; seller: string };
  /** Escrow balance read from the chain (`readTokenBalance`), not from the TW indexer. */
  escrowBalance: bigint;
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

const DEPLOY_FUNCTION = "tw_new_single_release_escrow";
const TW_FUNCTIONS = {
  "tw.deploy": DEPLOY_FUNCTION,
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

/**
 * Escrow contract id that a TW deploy transaction will create: SHA-256 of the
 * `HashIdPreimage::ContractId { networkId, fromAddress(deployer contract, salt) }`.
 * Call it only on a deploy XDR that passed `validateUnsignedXdr` (which pins the deployer
 * contract, wasm hash and terms). Store this id on the order and trust no other.
 * Throws if the XDR is not a `tw_new_single_release_escrow` call with a 32-byte salt.
 */
export function escrowContractIdFromDeploy(xdrBase64: string, networkPassphrase: string): string {
  const call = contractCall(envelopeJson(xdrBase64));
  if (!call || call.function_name !== DEPLOY_FUNCTION) throw new Error(`not a ${DEPLOY_FUNCTION} call`);
  const salt = (call.args[2] as { bytes?: unknown } | undefined)?.bytes;
  if (typeof salt !== "string" || !/^[0-9a-f]{64}$/i.test(salt)) throw new Error("deploy salt is not 32 bytes");
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: createHash("sha256").update(networkPassphrase).digest(),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(call.contract_address).toScAddress(),
          salt: Buffer.from(salt, "hex"),
        }),
      ),
    }),
  );
  return StrKey.encodeContract(createHash("sha256").update(preimage.toXDR()).digest());
}

/**
 * The §9.3 arbiter guard: recipients only buyer and/or seller, no duplicates, every amount
 * positive, sum equal to the on-chain escrow balance. Returns the violations (empty = ok).
 */
export function checkDistributionPolicy(
  distributions: readonly { address: string; amount: bigint }[],
  parties: { buyer: string; seller: string },
  escrowBalance: bigint,
): string[] {
  const out: string[] = [];
  if (distributions.length === 0) out.push("no distributions");
  const seen = new Set<string>();
  let sum = 0n;
  for (const d of distributions) {
    if (d.address !== parties.buyer && d.address !== parties.seller) out.push(`recipient ${d.address} is neither buyer nor seller`);
    if (seen.has(d.address)) out.push(`recipient ${d.address} listed twice`);
    seen.add(d.address);
    if (typeof d.amount !== "bigint" || d.amount <= 0n) out.push(`amount for ${d.address} must be positive`);
    else sum += d.amount;
  }
  if (escrowBalance <= 0n) out.push("escrow balance must be positive");
  if (sum !== escrowBalance) out.push(`distributions sum to ${sum}, escrow balance is ${escrowBalance}`);
  return out;
}

/** Decodes `xdrBase64` and checks it against `intent`. Never throws. */
export function validateUnsignedXdr(
  xdrBase64: string,
  intent: TxIntent,
  options: ValidateOptions = {},
): ValidationResult {
  const reasons: string[] = [];
  let tx: Transaction | null = null;
  try {
    tx = check(xdrBase64, intent, options, reasons);
  } catch (e) {
    reasons.push(`validation error: ${errorMessage(e)}`);
  }
  if (reasons.length > 0 || !tx) return { ok: false, reasons: reasons.length ? reasons : ["validation failed"] };
  return { ok: true, tx, hash: Buffer.from(tx.hash()).toString("hex") };
}

function check(xdrBase64: string, intent: TxIntent, options: ValidateOptions, reasons: string[]): Transaction | null {
  const allowed = options.allowedNetworks ?? [Networks.TESTNET];
  if (!allowed.includes(intent.networkPassphrase)) {
    reasons.push(`network passphrase not allowed: "${intent.networkPassphrase}"`);
  }

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(xdrBase64, intent.networkPassphrase);
  } catch (e) {
    reasons.push(`cannot decode XDR: ${errorMessage(e)}`);
    return null;
  }
  if (parsed instanceof FeeBumpTransaction) {
    reasons.push("fee bump envelope is not accepted");
    return null;
  }
  const tx = parsed;
  const summary = inspectTransaction(tx);
  if ("inner" in summary) {
    reasons.push("fee bump envelope is not accepted");
    return null;
  }

  // ---- envelope ----
  if (tx.signatures.length > 0) reasons.push(`transaction already has ${tx.signatures.length} signature(s)`);
  if (summary.source !== intent.source) reasons.push(`source account is ${summary.source}, expected ${intent.source}`);

  const maxFee = options.maxFeeStroops ?? DEFAULT_MAX_FEE_STROOPS;
  if (BigInt(summary.fees.max) > maxFee) reasons.push(`fee ${summary.fees.max} stroops exceeds limit ${maxFee}`);

  checkPreconditions(summary.preconditions, options, reasons);

  if (summary.operations.length !== 1) {
    reasons.push(`expected exactly 1 operation, got ${summary.operations.length}`);
    return tx;
  }
  const rawOp = tx.operations[0];
  if (rawOp?.source !== undefined) reasons.push(`operation has its own source account ${rawOp.source}`);
  const op = summary.operations[0]!;

  if (intent.kind === "payment") {
    checkPayment(summary, op, intent, reasons);
    return tx;
  }

  if (summary.memo.type !== "none") reasons.push(`unexpected memo of type ${summary.memo.type}`);
  if (summary.fees.resource === null) reasons.push("Soroban transaction data missing");
  if (op.type !== "invokeHostFunction") {
    reasons.push(`operation type is ${op.type}, expected invokeHostFunction`);
    return tx;
  }
  checkSoroban(envelopeJson(xdrBase64), intent, reasons);
  return tx;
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

// ---- Soroban (typed SEP-51 JSON) ----

/** One SEP-51 ScVal: an object with exactly one key naming its type arm. */
type Sc = Record<string, unknown>;

const sc = {
  address: (s: string): Sc => ({ address: s }),
  i128: (n: bigint): Sc => ({ i128: n.toString() }),
  u32: (n: number): Sc => ({ u32: n }),
  string: (s: string): Sc => ({ string: s }),
  symbol: (s: string): Sc => ({ symbol: s }),
  bytes: (hex: string): Sc => ({ bytes: hex.toLowerCase() }),
  bool: (b: boolean): Sc => ({ bool: b }),
  vec: (xs: Sc[]): Sc => ({ vec: xs }),
};

interface ContractCallJson {
  contract_address: string;
  function_name: string;
  args: Sc[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function envelopeJson(xdrBase64: string): any {
  return xdr.TransactionEnvelope.fromXDR(xdrBase64.trim(), "base64").toJson();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function contractCall(env: any): ContractCallJson | null {
  const ic = env?.tx?.tx?.operations?.[0]?.body?.invoke_host_function?.host_function?.invoke_contract;
  return ic && typeof ic.contract_address === "string" && Array.isArray(ic.args) ? (ic as ContractCallJson) : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function checkSoroban(env: any, intent: Exclude<TxIntent, PaymentIntent>, reasons: string[]): void {
  const ihf = env?.tx?.tx?.operations?.[0]?.body?.invoke_host_function;
  const call = contractCall(env);
  if (!call) {
    reasons.push(`host function is not a contract call (${Object.keys(ihf?.host_function ?? {}).join(",") || "none"})`);
    return;
  }
  const contractId = intent.kind === "tw.deploy" ? intent.factoryContractId : intent.contractId;
  const fn = TW_FUNCTIONS[intent.kind];
  let ok = true;
  if (call.contract_address !== contractId) {
    reasons.push(`contract is ${call.contract_address}, expected ${contractId}`);
    ok = false;
  }
  if (call.function_name !== fn) {
    reasons.push(`function is ${call.function_name}, expected ${fn}`);
    ok = false;
  }

  // Authorization: one source-account entry whose root is exactly this call and whose nested
  // calls are exactly the expected ones (only fund_escrow: the token transfer).
  const expectedSubs: Sc[] =
    intent.kind === "tw.fund"
      ? [
          {
            function: {
              contract_fn: {
                contract_address: intent.tokenContractId,
                function_name: "transfer",
                args: [sc.address(intent.source), sc.address(intent.contractId), sc.i128(intent.amount)],
              },
            },
            sub_invocations: [],
          },
        ]
      : [];
  const auth: unknown[] = Array.isArray(ihf?.auth) ? ihf.auth : [];
  if (auth.length !== 1) reasons.push(`expected exactly 1 authorization entry, got ${auth.length}`);
  auth.forEach((entry, i) => {
    const e = entry as { credentials?: unknown; root_invocation?: { function?: { contract_fn?: unknown }; sub_invocations?: unknown } };
    if (e.credentials !== "source_account") {
      const kind = e.credentials && typeof e.credentials === "object" ? Object.keys(e.credentials)[0] : String(e.credentials);
      reasons.push(`authorization entry ${i} uses ${kind} credentials`);
    }
    if (!same(e.root_invocation?.function?.contract_fn, call)) {
      reasons.push(`authorization entry ${i} does not authorize the invoked call`);
    }
    if (!same(e.root_invocation?.sub_invocations, expectedSubs)) {
      reasons.push(`authorization entry ${i} has unexpected nested calls: ${canon(e.root_invocation?.sub_invocations)}`);
    }
  });
  if (!ok) return;

  const a = call.args;
  switch (intent.kind) {
    case "tw.deploy": {
      if (!argCount(a, 6, reasons)) return;
      scEq("deployer", a[0], sc.address(intent.source), reasons);
      scEq("wasm hash", a[1], sc.bytes(intent.wasmHash), reasons);
      const salt = (a[2] as { bytes?: unknown }).bytes;
      if (typeof salt !== "string" || !/^[0-9a-f]{64}$/i.test(salt)) reasons.push("salt is not 32 bytes");
      scEq("init function", a[3], sc.symbol("initialize_escrow"), reasons);
      const init = (a[4] as { vec?: unknown }).vec;
      if (!Array.isArray(init) || init.length !== 1) reasons.push("init arguments must be exactly one escrow struct");
      else checkEscrowStruct(init[0], intent.escrow, true, reasons);
      scEq("constructor arguments", a[5], sc.vec([]), reasons);
      return;
    }
    case "tw.fund":
      if (!argCount(a, 3, reasons)) return;
      if (intent.escrow.amount !== intent.amount) reasons.push("intent amount differs from intent escrow amount");
      if (intent.escrow.tokenContractId !== intent.tokenContractId) reasons.push("intent token differs from intent escrow token");
      scEq("signer", a[0], sc.address(intent.source), reasons);
      checkEscrowStruct(a[1], intent.escrow, false, reasons);
      scEq("amount", a[2], sc.i128(intent.amount), reasons);
      return;
    case "tw.changeMilestoneStatus":
      if (!argCount(a, 4, reasons)) return;
      scEq("milestone index", a[0], sc.u32(intent.milestoneIndex), reasons);
      scEq("new status", a[1], sc.string(intent.newStatus), reasons);
      scEq("new evidence", a[2], sc.string(intent.newEvidence), reasons);
      scEq("service provider", a[3], sc.address(intent.source), reasons);
      return;
    case "tw.approveMilestone":
      if (!argCount(a, 2, reasons)) return;
      scEq("milestone index", a[0], sc.u32(intent.milestoneIndex), reasons);
      scEq("approver", a[1], sc.address(intent.source), reasons);
      return;
    case "tw.releaseFunds":
      if (!argCount(a, 2, reasons)) return;
      scEq("release signer", a[0], sc.address(intent.source), reasons);
      scEq("trustless work address", a[1], sc.address(intent.twFeeAddress), reasons);
      return;
    case "tw.dispute":
      if (!argCount(a, 1, reasons)) return;
      scEq("signer", a[0], sc.address(intent.source), reasons);
      return;
    case "tw.resolveDispute":
      if (!argCount(a, 3, reasons)) return;
      for (const v of checkDistributionPolicy(intent.distributions, intent.parties, intent.escrowBalance)) {
        reasons.push(`arbiter guard: ${v}`);
      }
      scEq("dispute resolver", a[0], sc.address(intent.source), reasons);
      scEq("trustless work address", a[1], sc.address(intent.twFeeAddress), reasons);
      checkDistributions(a[2], intent.distributions, reasons);
      return;
  }
}

const ROLE_KEYS: [keyof EscrowRoles, string][] = [
  ["approver", "approver"],
  ["serviceProvider", "service_provider"],
  ["platformAddress", "platform"],
  ["releaseSigner", "release_signer"],
  ["disputeResolver", "dispute_resolver"],
  ["receiver", "receiver"],
];

/** A Soroban struct (map with symbol keys) as a record; null if it is not one. */
function struct(v: unknown, label: string, reasons: string[]): Record<string, Sc> | null {
  const entries = (v as { map?: unknown } | undefined)?.map;
  if (!Array.isArray(entries)) {
    reasons.push(`${label} is not a struct`);
    return null;
  }
  const out: Record<string, Sc> = {};
  for (const e of entries as { key?: { symbol?: unknown }; val?: Sc }[]) {
    const k = e.key?.symbol;
    if (typeof k !== "string") {
      reasons.push(`${label} has a non-symbol key`);
      return null;
    }
    if (k in out) reasons.push(`${label}.${k} appears twice`);
    out[k] = e.val ?? {};
  }
  return out;
}

function exactKeys(label: string, rec: Record<string, Sc>, keys: string[], reasons: string[]): void {
  const extra = Object.keys(rec).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in rec));
  if (extra.length) reasons.push(`unexpected ${label} fields: ${extra.join(", ")}`);
  if (missing.length) reasons.push(`missing ${label} fields: ${missing.join(", ")}`);
}

function checkEscrowStruct(value: unknown, exp: ExpectedEscrow, initial: boolean, reasons: string[]): void {
  const s = struct(value, "escrow", reasons);
  if (!s) return;
  exactKeys("escrow", s, [
    "amount", "description", "engagement_id", "flags", "milestones", "platform_fee", "receiver_memo", "roles", "title",
    "trustline",
  ], reasons);
  scEq("escrow.amount", s.amount, sc.i128(exp.amount), reasons);
  scEq("escrow.platform_fee", s.platform_fee, sc.u32(exp.platformFeeBps), reasons);
  scEq("escrow.receiver_memo", s.receiver_memo, sc.u32(0), reasons);
  scEq("escrow.engagement_id", s.engagement_id, sc.string(exp.engagementId), reasons);
  scEq("escrow.title", s.title, sc.string(exp.title), reasons);
  scEq("escrow.description", s.description, sc.string(exp.description), reasons);

  const trustline = struct(s.trustline, "escrow.trustline", reasons);
  if (trustline) {
    exactKeys("escrow.trustline", trustline, ["address"], reasons);
    scEq("escrow.trustline.address", trustline.address, sc.address(exp.tokenContractId), reasons);
  }

  const roles = struct(s.roles, "escrow.roles", reasons);
  if (roles) {
    exactKeys("escrow.roles", roles, ROLE_KEYS.map(([, t]) => t), reasons);
    for (const [ours, theirs] of ROLE_KEYS) scEq(`escrow.roles.${theirs}`, roles[theirs], sc.address(exp.roles[ours]), reasons);
  }

  const ms = (s.milestones as { vec?: unknown } | undefined)?.vec;
  if (!Array.isArray(ms) || ms.length !== exp.milestones.length) {
    reasons.push(`escrow has ${Array.isArray(ms) ? ms.length : "no"} milestones, expected ${exp.milestones.length}`);
  } else {
    ms.forEach((m, i) => {
      const r = struct(m, `milestone ${i}`, reasons);
      if (!r) return;
      exactKeys(`milestone ${i}`, r, ["approved", "description", "evidence", "status"], reasons);
      scEq(`milestone ${i} description`, r.description, sc.string(exp.milestones[i]!), reasons);
      if (initial) {
        scEq(`milestone ${i} status`, r.status, sc.string("pending"), reasons);
        scEq(`milestone ${i} evidence`, r.evidence, sc.string(""), reasons);
        scEq(`milestone ${i} approved`, r.approved, sc.bool(false), reasons);
      }
    });
  }
  const flags = struct(s.flags, "escrow.flags", reasons);
  if (flags) {
    exactKeys("escrow.flags", flags, ["disputed", "released", "resolved"], reasons);
    for (const [k, v] of Object.entries(flags)) {
      if (initial) scEq(`escrow.flags.${k}`, v, sc.bool(false), reasons);
      else if (typeof v.bool !== "boolean") reasons.push(`escrow.flags.${k} is not a bool`);
    }
  }
}

function checkDistributions(value: unknown, expected: { address: string; amount: bigint }[], reasons: string[]): void {
  const entries = (value as { map?: unknown } | undefined)?.map;
  if (!Array.isArray(entries)) {
    reasons.push("distributions argument is not a map");
    return;
  }
  const want = new Map(expected.map((d) => [d.address, d.amount] as const));
  const seen = new Set<string>();
  for (const e of entries as { key?: { address?: unknown }; val?: Sc }[]) {
    const addr = e.key?.address;
    if (typeof addr !== "string") {
      reasons.push(`distribution key ${canon(e.key)} is not an address`);
      continue;
    }
    if (seen.has(addr)) reasons.push(`distribution to ${addr} appears twice`);
    seen.add(addr);
    const amount = want.get(addr);
    if (amount === undefined) reasons.push(`unexpected distribution to ${addr}`);
    else scEq(`distribution to ${addr}`, e.val, sc.i128(amount), reasons);
  }
  for (const addr of want.keys()) if (!seen.has(addr)) reasons.push(`distribution to ${addr} missing`);
}

// ---- small helpers ----

function argCount(args: unknown[], n: number, reasons: string[]): boolean {
  if (args.length === n) return true;
  reasons.push(`expected ${n} call arguments, got ${args.length}`);
  return false;
}

/** Typed comparison of one ScVal: the type arm and the value must both match. */
function scEq(label: string, actual: unknown, expected: Sc, reasons: string[]): void {
  if (same(actual, expected)) return;
  const [eArm, eVal] = Object.entries(expected)[0]!;
  const aEntries = actual && typeof actual === "object" && !Array.isArray(actual) ? Object.entries(actual) : [];
  if (aEntries.length !== 1 || aEntries[0]![0] !== eArm) {
    reasons.push(`${label} has type ${aEntries.map(([k]) => k).join(",") || typeof actual}, expected ${eArm}`);
    return;
  }
  reasons.push(`${label} is ${show(aEntries[0]![1])}, expected ${show(eVal)}`);
}

const INT_ARMS = new Set(["u32", "i32", "u64", "i64", "u128", "i128", "u256", "i256", "timepoint", "duration"]);

/** Normalizes integer arms to decimal strings so `{u32: 1}` and `{u32: "1"}` compare equal. */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0))) {
      out[k] = INT_ARMS.has(k) && (typeof x === "number" || typeof x === "string" || typeof x === "bigint")
        ? String(x)
        : k === "bytes" && typeof x === "string"
          ? x.toLowerCase()
          : normalize(x);
    }
    return out;
  }
  return v;
}

function same(a: unknown, b: unknown): boolean {
  return a !== undefined && canon(normalize(a)) === canon(normalize(b));
}

function eq(label: string, actual: unknown, expected: unknown, reasons: string[]): void {
  if (actual !== expected) reasons.push(`${label} is ${show(actual)}, expected ${show(expected)}`);
}

function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x)) ?? "undefined";
}

function show(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "bigint" ? v.toString() : canon(v);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
