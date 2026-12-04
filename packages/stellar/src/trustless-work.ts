// Typed client for the Trustless Work V1 REST API (single-release escrow). Only the endpoints the
// PoC verified (docs/research/2026-12-03-poc-trustless-work-v1.md). Every call returns a TwResult;
// nothing throws on HTTP, network or schema errors. The API key is never logged or returned.

import { StrKey } from "@stellar/stellar-sdk";
import { USDC_DECIMALS, formatUnits, parseDecimal } from "@stebritra/shared";
import { z } from "zod";
import { TESTNET } from "./constants.js";
import {
  checkDistributionPolicy,
  type EscrowRoles,
  type ExpectedEscrow,
  type TwDeployIntent,
  type TwFundIntent,
} from "./xdr.js";

/** `mismatch`: TW reported a contract id other than the one we derived. */
export type TwErrorKind = "invalid_input" | "network" | "http" | "invalid_response" | "failed" | "mismatch";

export interface TwError {
  kind: TwErrorKind;
  message: string;
  /** HTTP status, when there was a response. */
  status?: number;
  /** Parsed response body or zod issues (never request headers). */
  details?: unknown;
}

export type TwResult<T> = { ok: true; value: T } | { ok: false; error: TwError };

export interface UnsignedTransaction {
  /** Base64 transaction envelope; validate with `validateUnsignedXdr` before signing. */
  unsignedXdr: string;
}

export interface DeployEscrowInput {
  /** Deploy signer and transaction source (platform admin wallet). */
  signer: string;
  engagementId: string;
  title: string;
  description: string;
  roles: EscrowRoles;
  /** USDC base units (7 decimals). */
  amount: bigint;
  /** Platform fee in basis points; sent to TW as a percent (150 -> 1.5). */
  platformFeeBps: number;
  /** Milestone descriptions (single-release escrows use one). */
  milestones: string[];
  /**
   * Classic asset of the escrow: issuer G-address and code. TW requires `symbol`
   * although the `@trustless-work/escrow` SDK type omits it (PoC finding).
   */
  trustline: { address: string; symbol: string };
}

export interface SendTransactionResult {
  status: "SUCCESS";
  message: string;
  /** Present after a deploy. */
  contractId?: string;
}

export interface TwEscrowMilestone {
  description: string;
  status?: string;
  evidence?: string;
  approved?: boolean;
}

/** Escrow as reported by the TW indexer. Amounts converted to USDC base units. */
export interface TwEscrow {
  contractId: string;
  engagementId: string;
  title: string;
  description: string;
  signer?: string;
  type?: string;
  amount: bigint;
  /** Undefined when the indexer omits it. */
  balance?: bigint;
  platformFeeBps: number;
  roles: EscrowRoles;
  flags: { disputed: boolean; released: boolean; resolved: boolean };
  trustline: { address: string; symbol?: string; contractId?: string };
  milestones: TwEscrowMilestone[];
  isActive?: boolean;
  /** `validateOnChain=true`: whether the indexer found differences against the chain. */
  inconsistencyFound?: boolean;
  /** The parsed response object, for logging and debugging. */
  raw: Record<string, unknown>;
}

export interface TrustlessWorkClientOptions {
  /** e.g. `https://dev.api.trustlesswork.com` (`TW_API_URL`). */
  baseUrl: string;
  /** `TW_API_KEY`; sent as `x-api-key` and never exposed. */
  apiKey: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
}

// ---- input schemas ----

const account = z.string().refine((s) => StrKey.isValidEd25519PublicKey(s), "not a Stellar account (G...)");
const address = z
  .string()
  .refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "not a Stellar address (G.../C...)");
const contractId = z.string().refine((s) => StrKey.isValidContract(s), "not a contract id (C...)");
const units = z.bigint().positive();
const milestoneIndex = z.number().int().min(0);

const rolesSchema = z.object({
  approver: address,
  serviceProvider: address,
  platformAddress: address,
  releaseSigner: address,
  disputeResolver: address,
  receiver: address,
});

const deployInput = z.object({
  signer: account,
  engagementId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  roles: rolesSchema,
  amount: units,
  platformFeeBps: z.number().int().min(0).max(10_000),
  milestones: z.array(z.string().min(1)).min(1),
  trustline: z.object({ address: account, symbol: z.string().min(1).max(12) }),
});
const fundInput = z.object({ contractId, signer: account, amount: units });
const changeStatusInput = z.object({
  contractId,
  milestoneIndex,
  newStatus: z.string().min(1),
  newEvidence: z.string(),
  serviceProvider: account,
});
const approveInput = z.object({ contractId, milestoneIndex, approver: account });
const releaseInput = z.object({ contractId, releaseSigner: account });
const disputeInput = z.object({ contractId, signer: account });
const resolveInput = z.object({
  contractId,
  disputeResolver: account,
  distributions: z.array(z.object({ address, amount: z.bigint() })).min(1),
  parties: z.object({ buyer: address, seller: address }),
  escrowBalance: z.bigint(),
});

// ---- response schemas (TW data is untrusted: informational only) ----

const statusSchema = z.enum(["SUCCESS", "FAILED"]);
const buildResponse = z.looseObject({
  status: statusSchema,
  unsignedTransaction: z.string().min(1).optional(),
  message: z.string().optional(),
});
const sendResponse = z.looseObject({
  status: statusSchema,
  message: z.string().optional(),
  contractId: z.string().optional(),
});
const escrowResponse = z.looseObject({
  contractId,
  engagementId: z.string(),
  title: z.string(),
  description: z.string(),
  signer: account.optional(),
  type: z.string().optional(),
  amount: z.number().nonnegative(),
  balance: z.number().nonnegative().optional(),
  platformFee: z.number().nonnegative(),
  roles: z.looseObject({
    approver: address,
    serviceProvider: address,
    platformAddress: address,
    releaseSigner: address,
    disputeResolver: address,
    receiver: address,
  }),
  flags: z
    .looseObject({ disputed: z.boolean().optional(), released: z.boolean().optional(), resolved: z.boolean().optional() })
    .optional(),
  trustline: z.looseObject({ address, symbol: z.string().optional(), contractId: contractId.optional() }),
  milestones: z.array(
    z.looseObject({
      description: z.string(),
      status: z.string().optional(),
      evidence: z.string().optional(),
      approved: z.boolean().optional(),
    }),
  ),
  isActive: z.boolean().optional(),
  inconsistencies: z.looseObject({ inconsistencyFound: z.boolean() }).optional(),
});
const escrowListResponse = z.array(escrowResponse);

// ---- amount conversion (the TW API uses JSON numbers in whole USDC) ----

/** Largest amount a double carries with stroop precision: 2^53 - 1 base units (~900,719,925 USDC). */
export const MAX_TW_AMOUNT_BASE_UNITS = 2n ** 53n - 1n;

/**
 * USDC base units -> TW JSON number. Returns null for negative amounts, amounts above
 * `MAX_TW_AMOUNT_BASE_UNITS`, or numbers that would not round-trip exactly.
 */
export function toTwAmount(baseUnits: bigint): number | null {
  if (typeof baseUnits !== "bigint" || baseUnits < 0n || baseUnits > MAX_TW_AMOUNT_BASE_UNITS) return null;
  const n = Number(formatUnits(baseUnits, USDC_DECIMALS));
  return Number.isFinite(n) && parseDecimal(n.toFixed(USDC_DECIMALS), USDC_DECIMALS) === baseUnits ? n : null;
}

/**
 * TW JSON number -> USDC base units (rounded to 7 decimals). Returns null for negative or
 * non-finite input and above `MAX_TW_AMOUNT_BASE_UNITS`, where a double loses stroop precision.
 */
export function fromTwAmount(amount: number): bigint | null {
  if (!Number.isFinite(amount) || amount < 0 || amount * 1e7 > Number(MAX_TW_AMOUNT_BASE_UNITS)) return null;
  return parseDecimal(amount.toFixed(USDC_DECIMALS), USDC_DECIMALS);
}

/** The terms `validateUnsignedXdr` should find in the deploy (and fund) transaction for this input. */
export function expectedEscrowFrom(input: DeployEscrowInput, tokenContractId: string): ExpectedEscrow {
  return {
    engagementId: input.engagementId,
    title: input.title,
    description: input.description,
    amount: input.amount,
    platformFeeBps: input.platformFeeBps,
    roles: { ...input.roles },
    tokenContractId,
    milestones: [...input.milestones],
  };
}

/** Chain-side values the deploy and fund intents are pinned to. */
export interface TwChainConfig {
  networkPassphrase: string;
  factoryContractId: string;
  /** Pinned escrow wasm hash (hex). */
  wasmHash: string;
  /** SAC of the escrowed asset. */
  tokenContractId: string;
  twFeeAddress: string;
}

export const TESTNET_TW: TwChainConfig = {
  networkPassphrase: TESTNET.networkPassphrase,
  factoryContractId: TESTNET.twEscrowFactoryId,
  wasmHash: TESTNET.twEscrowWasmHash,
  tokenContractId: TESTNET.usdcContractId,
  twFeeAddress: TESTNET.twFeeAddress,
};

/** Intent for the deploy transaction built from `input` (source = `input.signer`, wasm hash pinned). */
export function deployIntent(input: DeployEscrowInput, cfg: TwChainConfig): TwDeployIntent {
  return {
    kind: "tw.deploy",
    networkPassphrase: cfg.networkPassphrase,
    source: input.signer,
    factoryContractId: cfg.factoryContractId,
    wasmHash: cfg.wasmHash,
    escrow: expectedEscrowFrom(input, cfg.tokenContractId),
  };
}

/**
 * Intent for funding the escrow deployed from `input`, with the full escrow terms. `contractId`
 * must be the id derived with `escrowContractIdFromDeploy`; the signer is the buyer (`roles.approver`).
 */
export function fundIntent(input: DeployEscrowInput, contractId: string, cfg: TwChainConfig): TwFundIntent {
  return {
    kind: "tw.fund",
    networkPassphrase: cfg.networkPassphrase,
    source: input.roles.approver,
    contractId,
    amount: input.amount,
    tokenContractId: cfg.tokenContractId,
    escrow: expectedEscrowFrom(input, cfg.tokenContractId),
  };
}

export class TrustlessWorkClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: TrustlessWorkClientOptions) {
    const url = new URL(options.baseUrl);
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error("Trustless Work base URL must use https");
    }
    if (!options.apiKey) throw new Error("Trustless Work API key missing");
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** POST /deployer/single-release (signer: platform admin). */
  async deploySingleRelease(input: DeployEscrowInput): Promise<TwResult<UnsignedTransaction>> {
    const v = deployInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    const amount = toTwAmount(input.amount);
    if (amount === null) return fail("invalid_input", "amount cannot be expressed as a TW number");
    return this.#build("/deployer/single-release", {
      signer: input.signer,
      engagementId: input.engagementId,
      title: input.title,
      description: input.description,
      roles: { ...input.roles },
      amount,
      platformFee: input.platformFeeBps / 100,
      milestones: input.milestones.map((description) => ({ description })),
      trustline: { address: input.trustline.address, symbol: input.trustline.symbol },
    });
  }

  /** POST /escrow/single-release/fund-escrow (signer: buyer). */
  async fundEscrow(input: { contractId: string; signer: string; amount: bigint }): Promise<TwResult<UnsignedTransaction>> {
    const v = fundInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    const amount = toTwAmount(input.amount);
    if (amount === null) return fail("invalid_input", "amount cannot be expressed as a TW number");
    return this.#build("/escrow/single-release/fund-escrow", { contractId: input.contractId, signer: input.signer, amount });
  }

  /** POST /escrow/single-release/change-milestone-status (signer: seller as service provider). */
  async changeMilestoneStatus(input: {
    contractId: string;
    milestoneIndex: number;
    newStatus: string;
    newEvidence: string;
    serviceProvider: string;
  }): Promise<TwResult<UnsignedTransaction>> {
    const v = changeStatusInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    return this.#build("/escrow/single-release/change-milestone-status", {
      contractId: input.contractId,
      milestoneIndex: String(input.milestoneIndex),
      newStatus: input.newStatus,
      newEvidence: input.newEvidence,
      serviceProvider: input.serviceProvider,
    });
  }

  /** POST /escrow/single-release/approve-milestone (signer: buyer as approver). */
  async approveMilestone(input: {
    contractId: string;
    milestoneIndex: number;
    approver: string;
  }): Promise<TwResult<UnsignedTransaction>> {
    const v = approveInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    return this.#build("/escrow/single-release/approve-milestone", {
      contractId: input.contractId,
      milestoneIndex: String(input.milestoneIndex),
      approver: input.approver,
    });
  }

  /** POST /escrow/single-release/release-funds (signer: seller as release signer). */
  async releaseFunds(input: { contractId: string; releaseSigner: string }): Promise<TwResult<UnsignedTransaction>> {
    const v = releaseInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    return this.#build("/escrow/single-release/release-funds", {
      contractId: input.contractId,
      releaseSigner: input.releaseSigner,
    });
  }

  /** POST /escrow/single-release/dispute-escrow (signer: buyer or seller). */
  async disputeEscrow(input: { contractId: string; signer: string }): Promise<TwResult<UnsignedTransaction>> {
    const v = disputeInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    return this.#build("/escrow/single-release/dispute-escrow", { contractId: input.contractId, signer: input.signer });
  }

  /**
   * POST /escrow/single-release/resolve-dispute (signer: arbiter). Amounts are gross and must sum to
   * the escrow balance; TW then takes its fees from each share (PoC facts 4 and 5).
   * Enforces the §9.3 guard before calling TW: recipients only `parties.buyer`/`parties.seller`, no
   * duplicates, positive amounts, sum = `escrowBalance` (read on chain with `readTokenBalance`).
   */
  async resolveDispute(input: {
    contractId: string;
    disputeResolver: string;
    distributions: { address: string; amount: bigint }[];
    parties: { buyer: string; seller: string };
    escrowBalance: bigint;
  }): Promise<TwResult<UnsignedTransaction>> {
    const v = resolveInput.safeParse(input);
    if (!v.success) return invalidInput(v.error);
    const violations = checkDistributionPolicy(input.distributions, input.parties, input.escrowBalance);
    if (violations.length) return fail("invalid_input", `arbiter guard: ${violations.join("; ")}`, undefined, violations);
    const distributions: { address: string; amount: number }[] = [];
    for (const d of input.distributions) {
      const amount = toTwAmount(d.amount);
      if (amount === null) return fail("invalid_input", "distribution amount cannot be expressed as a TW number");
      distributions.push({ address: d.address, amount });
    }
    return this.#build("/escrow/single-release/resolve-dispute", {
      contractId: input.contractId,
      disputeResolver: input.disputeResolver,
      distributions,
    });
  }

  /**
   * POST /helper/send-transaction. A `FAILED` status becomes `{ ok: false, error.kind: "failed" }`.
   * With `expectedContractId` (from `escrowContractIdFromDeploy`), a different reported `contractId`
   * becomes `error.kind: "mismatch"`. The transaction may still have been submitted; confirm it with
   * `confirmTransaction` on our own hash and keep using the derived id.
   */
  async sendTransaction(
    signedXdr: string,
    options: { expectedContractId?: string } = {},
  ): Promise<TwResult<SendTransactionResult>> {
    if (typeof signedXdr !== "string" || signedXdr.length === 0) return fail("invalid_input", "signedXdr is empty");
    const res = await this.#request("POST", "/helper/send-transaction", { signedXdr });
    if (!res.ok) return res;
    const parsed = sendResponse.safeParse(res.value.body);
    if (!parsed.success) return invalidResponse(res.value.status, parsed.error);
    const body = parsed.data;
    if (body.status !== "SUCCESS") {
      return fail("failed", body.message ?? "transaction failed", res.value.status, body);
    }
    if (
      options.expectedContractId !== undefined &&
      body.contractId !== undefined &&
      body.contractId !== options.expectedContractId
    ) {
      return fail(
        "mismatch",
        `TW reported contract ${body.contractId}, derived id is ${options.expectedContractId}`,
        res.value.status,
        { status: body.status, contractId: body.contractId },
      );
    }
    const value: SendTransactionResult = { status: "SUCCESS", message: body.message ?? "" };
    if (body.contractId !== undefined) value.contractId = body.contractId;
    return { ok: true, value };
  }

  /**
   * GET /helper/get-escrow-by-contract-ids (indexer; `validateOnChain` defaults to true).
   * Only escrows whose `contractId` was requested are returned; anything else in the response is
   * dropped. The data is informational: never move money or advance an order on it.
   */
  async getEscrowsByContractIds(
    contractIds: string[],
    options: { validateOnChain?: boolean } = {},
  ): Promise<TwResult<TwEscrow[]>> {
    const v = z.array(contractId).min(1).safeParse(contractIds);
    if (!v.success) return invalidInput(v.error);
    const q = new URLSearchParams();
    for (const id of contractIds) q.append("contractIds[]", id);
    q.append("validateOnChain", String(options.validateOnChain ?? true));
    const res = await this.#request("GET", `/helper/get-escrow-by-contract-ids?${q.toString()}`);
    if (!res.ok) return res;
    const list = z.array(z.unknown()).safeParse(res.value.body);
    if (!list.success) return invalidResponse(res.value.status, list.error);
    const wanted = new Set(contractIds);
    const relevant = list.data.filter((e) => {
      const id = (e as { contractId?: unknown } | null)?.contractId;
      return typeof id === "string" && wanted.has(id);
    });
    const parsed = escrowListResponse.safeParse(relevant);
    if (!parsed.success) return invalidResponse(res.value.status, parsed.error);
    const out: TwEscrow[] = [];
    for (const e of parsed.data) {
      const escrow = toEscrow(e);
      if (!escrow) return fail("invalid_response", `escrow ${e.contractId} has unreadable amounts`, res.value.status, e);
      out.push(escrow);
    }
    return { ok: true, value: out };
  }

  async #build(route: string, body: unknown): Promise<TwResult<UnsignedTransaction>> {
    const res = await this.#request("POST", route, body);
    if (!res.ok) return res;
    const parsed = buildResponse.safeParse(res.value.body);
    if (!parsed.success) return invalidResponse(res.value.status, parsed.error);
    const { status, unsignedTransaction, message } = parsed.data;
    if (status !== "SUCCESS" || !unsignedTransaction) {
      return fail("failed", message ?? `build returned status ${status} without a transaction`, res.value.status, parsed.data);
    }
    return { ok: true, value: { unsignedXdr: unsignedTransaction } };
  }

  async #request(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
  ): Promise<TwResult<{ status: number; body: unknown }>> {
    let response: Response;
    try {
      const init: RequestInit = {
        method,
        headers: { "content-type": "application/json", accept: "application/json", "x-api-key": this.#apiKey },
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: "error",
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      response = await this.#fetch(this.#baseUrl + route, init);
    } catch (e) {
      return fail("network", `${method} ${route.split("?")[0]} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    let text = "";
    try {
      text = await response.text();
    } catch (e) {
      return fail("network", `reading response failed: ${e instanceof Error ? e.message : String(e)}`, response.status);
    }
    let parsed: unknown = text;
    let isJson = false;
    try {
      parsed = text.length ? JSON.parse(text) : null;
      isJson = true;
    } catch {
      // keep the text
    }
    if (!response.ok) {
      return fail("http", `HTTP ${response.status}: ${errorText(parsed)}`, response.status, truncate(parsed));
    }
    if (!isJson) return fail("invalid_response", "response is not JSON", response.status, truncate(parsed));
    return { ok: true, value: { status: response.status, body: parsed } };
  }
}

function toEscrow(e: z.infer<typeof escrowResponse>): TwEscrow | null {
  const amount = fromTwAmount(e.amount);
  const balance = e.balance === undefined ? undefined : fromTwAmount(e.balance);
  const feeBps = Number.isFinite(e.platformFee) ? Math.round(e.platformFee * 100) : NaN;
  if (amount === null || balance === null || !Number.isInteger(feeBps)) return null;
  const escrow: TwEscrow = {
    contractId: e.contractId,
    engagementId: e.engagementId,
    title: e.title,
    description: e.description,
    amount,
    platformFeeBps: feeBps,
    roles: {
      approver: e.roles.approver,
      serviceProvider: e.roles.serviceProvider,
      platformAddress: e.roles.platformAddress,
      releaseSigner: e.roles.releaseSigner,
      disputeResolver: e.roles.disputeResolver,
      receiver: e.roles.receiver,
    },
    flags: {
      disputed: e.flags?.disputed ?? false,
      released: e.flags?.released ?? false,
      resolved: e.flags?.resolved ?? false,
    },
    trustline: { address: e.trustline.address },
    milestones: e.milestones.map((m) => {
      const out: TwEscrowMilestone = { description: m.description };
      if (m.status !== undefined) out.status = m.status;
      if (m.evidence !== undefined) out.evidence = m.evidence;
      if (m.approved !== undefined) out.approved = m.approved;
      return out;
    }),
    raw: e,
  };
  if (balance !== undefined) escrow.balance = balance;
  if (e.signer !== undefined) escrow.signer = e.signer;
  if (e.type !== undefined) escrow.type = e.type;
  if (e.trustline.symbol !== undefined) escrow.trustline.symbol = e.trustline.symbol;
  if (e.trustline.contractId !== undefined) escrow.trustline.contractId = e.trustline.contractId;
  if (e.isActive !== undefined) escrow.isActive = e.isActive;
  if (e.inconsistencies !== undefined) escrow.inconsistencyFound = e.inconsistencies.inconsistencyFound;
  return escrow;
}

function fail(kind: TwErrorKind, message: string, status?: number, details?: unknown): { ok: false; error: TwError } {
  const error: TwError = { kind, message };
  if (status !== undefined) error.status = status;
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

function invalidInput(err: z.ZodError): { ok: false; error: TwError } {
  return fail("invalid_input", z.prettifyError(err), undefined, err.issues);
}

function invalidResponse(status: number, err: z.ZodError): { ok: false; error: TwError } {
  return fail("invalid_response", `unexpected response shape: ${z.prettifyError(err)}`, status, err.issues);
}

function errorText(body: unknown): string {
  if (body && typeof body === "object") {
    const m = (body as Record<string, unknown>).message;
    if (typeof m === "string") return m.slice(0, 300);
    if (Array.isArray(m)) return m.map(String).join("; ").slice(0, 300);
  }
  return typeof body === "string" ? body.slice(0, 300) : "request failed";
}

function truncate(body: unknown): unknown {
  return typeof body === "string" ? body.slice(0, 1000) : body;
}
