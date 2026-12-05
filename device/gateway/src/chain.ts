// Soroban side of the gateway: preflight by simulation, the transfer's authorization entry, and
// signing it with the device key. The gateway never builds a fee-paying transaction and holds no XLM:
// simulations use SIM_SOURCE_ACCOUNT only as a placeholder source (sequence 0, never signed).
import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  authorizeEntry,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Result, type ResultCode } from "./payload.ts";
import type { Signer } from "./signer.ts";

/** The RPC calls the gateway uses (a subset of rpc.Server), so tests can pass a fake. */
export interface RpcLike {
  simulateTransaction(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): Promise<rpc.Api.SimulateTransactionResponse>;
  getLatestLedger(): Promise<{ sequence: number }>;
}

export interface ChainConfig {
  rpcUrl: string;
  networkPassphrase: string;
  /** Device wallet contract (C…). */
  wallet: string;
  /** USDC Stellar Asset Contract (C…). */
  token: string;
  /** Existing G-account used as the source of simulated transactions. */
  simSource: string;
  /** Signature expiration offset from the latest ledger (relay accepts ≤ 120). */
  expirationLedgers: number;
  /** Per-request RPC timeout (default 15 s). */
  rpcTimeoutMs?: number;
  /** Extra headers for every RPC request (the relay token). */
  rpcHeaders?: Record<string, string>;
}

/** Largest believable ledger advance: 1000 + one ledger per 4 s elapsed (ledgers close every ~5 s). */
export function maxLedgerAdvance(elapsedMs: number): number {
  return 1000 + Math.ceil(Math.max(0, elapsedMs) / 4000);
}

export class ChainError extends Error {
  override name = "ChainError";
  readonly result: ResultCode;
  readonly reason: string;
  constructor(result: ResultCode, reason: string, message?: string) {
    super(message ?? reason);
    this.result = result;
    this.reason = reason;
  }
}

/** Device wallet contract errors (contracts/device-wallet/src/lib.rs) → downlink result. */
const WALLET_ERRORS: Record<number, [ResultCode, string]> = {
  1: [Result.Error, "ContextNotAllowed"],
  2: [Result.Error, "BadArguments"],
  3: [Result.Error, "AmountNotPositive"],
  4: [Result.PayeeNotAllowed, "PayeeNotAllowed"],
  5: [Result.OverPerTxLimit, "OverPerTxLimit"],
  6: [Result.OverDailyLimit, "OverDailyLimit"],
  7: [Result.Error, "InvalidPolicy"],
  8: [Result.KeyRevoked, "KeyRevoked"],
  9: [Result.Error, "InvalidKey"],
};

/** Stellar Asset Contract error 10 = BalanceError (insufficient balance). */
const SAC_BALANCE_ERROR = 10;

/** First `Error(Contract, #N)` in a simulation error string. */
export function contractErrorCode(message: string): number | undefined {
  const m = /Error\(Contract, #(\d+)\)/.exec(message);
  return m ? Number(m[1]) : undefined;
}

export function mapPreflightError(message: string): { result: ResultCode; reason: string } {
  const code = contractErrorCode(message);
  const known = code === undefined ? undefined : WALLET_ERRORS[code];
  return known ? { result: known[0], reason: known[1] } : { result: Result.Error, reason: code === undefined ? "simulation_failed" : `ContractError${code}` };
}

export function mapTransferSimError(message: string): { result: ResultCode; reason: string } {
  return contractErrorCode(message) === SAC_BALANCE_ERROR
    ? { result: Result.NoFunds, reason: "InsufficientBalance" }
    : { result: Result.Error, reason: "simulation_failed" };
}

function simError(sim: rpc.Api.SimulateTransactionResponse): string | undefined {
  const e = (sim as { error?: unknown }).error;
  return typeof e === "string" ? e : undefined;
}

export interface PreflightOk {
  ok: true;
  /** Daily budget left after this payment (base units). */
  remaining: bigint;
}
export interface PreflightRejected {
  ok: false;
  result: ResultCode;
  reason: string;
}

export class Chain {
  readonly cfg: ChainConfig;
  readonly #rpc: RpcLike;
  readonly #now: () => number;
  #lastLedger: { sequence: number; at: number } | undefined;

  constructor(cfg: ChainConfig, server?: RpcLike, now: () => number = Date.now) {
    this.cfg = cfg;
    this.#now = now;
    this.#rpc = server ?? new rpc.Server(cfg.rpcUrl, { allowHttp: cfg.rpcUrl.startsWith("http://"), timeout: cfg.rpcTimeoutMs ?? 15_000, headers: cfg.rpcHeaders });
  }

  #tx(op: xdr.Operation) {
    return new TransactionBuilder(new Account(this.cfg.simSource, "0"), { fee: "100", networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(op)
      .setTimeout(60)
      .build();
  }

  async #simulate(op: xdr.Operation): Promise<rpc.Api.SimulateTransactionResponse> {
    try {
      return await this.#rpc.simulateTransaction(this.#tx(op));
    } catch (err) {
      throw new ChainError(Result.Error, "rpc_unavailable", `simulation request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Read-only `wallet.preflight(to, amount)` by simulation. RPC failures throw ChainError. */
  async preflight(to: string, amount: bigint): Promise<PreflightOk | PreflightRejected> {
    const op = new Contract(this.cfg.wallet).call("preflight", new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" }));
    const sim = await this.#simulate(op);
    const err = simError(sim);
    if (err !== undefined) return { ok: false, ...mapPreflightError(err) };
    const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    const remaining = retval ? scValToNative(retval) : undefined;
    return { ok: true, remaining: typeof remaining === "bigint" ? remaining : BigInt(String(remaining ?? 0)) };
  }

  /** The `transfer(wallet → to, amount)` operation on the USDC SAC. */
  transferOp(to: string, amount: bigint): xdr.Operation {
    return new Contract(this.cfg.token).call(
      "transfer",
      new Address(this.cfg.wallet).toScVal(),
      new Address(to).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
    );
  }

  /**
   * The authorization entry a transfer needs, built locally (unsigned, random nonce). `v2` selects
   * `SorobanCredentials::AddressV2`, which testnet simulation returns since 2026-12; both kinds
   * carry the same fields and are signed the same way by `authorizeEntry`. Defaults to V2, the
   * kind the relay also sees for type 1 payments; both kinds verified on testnet.
   */
  localEntry(to: string, amount: bigint, nonce?: bigint, v2 = true): xdr.SorobanAuthorizationEntry {
    const creds = new xdr.SorobanAddressCredentials({
      address: new Address(this.cfg.wallet).toScAddress(),
      nonce: nonce ?? randomBytes(8).readBigInt64BE(),
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    });
    return new xdr.SorobanAuthorizationEntry({
      credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(this.cfg.token).toScAddress(),
            functionName: "transfer",
            args: [new Address(this.cfg.wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
          }),
        ),
        subInvocations: [],
      }),
    });
  }

  /**
   * Recording simulation of the transfer → its single auth entry. The entry is checked against
   * the expected one (wallet credentials, root = USDC transfer to `to` of `amount`, no
   * sub-invocations) so a faulty or hostile RPC cannot get anything else signed.
   */
  async simulatedEntry(to: string, amount: bigint): Promise<xdr.SorobanAuthorizationEntry> {
    const sim = await this.#simulate(this.transferOp(to, amount));
    const err = simError(sim);
    if (err !== undefined) {
      const m = mapTransferSimError(err);
      throw new ChainError(m.result, m.reason, `transfer simulation failed: ${err.slice(0, 300)}`);
    }
    const auth = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.auth ?? [];
    if (auth.length !== 1 || !auth[0]) throw new ChainError(Result.Error, "unexpected_auth", `expected 1 auth entry, got ${auth.length}`);
    const entry = auth[0];
    this.assertTransferEntry(entry, to, amount);
    return entry;
  }

  /** Throws unless `entry` is exactly the unsigned transfer entry for (to, amount), any nonce. */
  assertTransferEntry(entry: xdr.SorobanAuthorizationEntry, to: string, amount: bigint): void {
    const creds = entry.credentials;
    let expected: xdr.SorobanAuthorizationEntry;
    if (creds.type === "sorobanCredentialsAddress") expected = this.localEntry(to, amount, creds.address.nonce, false);
    else if (creds.type === "sorobanCredentialsAddressV2") expected = this.localEntry(to, amount, creds.addressV2.nonce, true);
    else throw new ChainError(Result.Error, "unexpected_auth", `unexpected credentials ${creds.type}`);
    if (entry.toXDR("base64") !== expected.toXDR("base64")) throw new ChainError(Result.Error, "unexpected_auth", "auth entry differs from the expected transfer");
  }

  /**
   * Latest ledger, sanity-checked against the last value seen: it may not go backwards or jump
   * further than maxLedgerAdvance(elapsed). The expiration of every signature is based on it.
   */
  async latestLedger(): Promise<number> {
    let sequence: number;
    try {
      sequence = (await this.#rpc.getLatestLedger()).sequence;
    } catch (err) {
      throw new ChainError(Result.Error, "rpc_unavailable", `getLatestLedger failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const now = this.#now();
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new ChainError(Result.Error, "rpc_bad_ledger", `invalid ledger ${sequence}`);
    const last = this.#lastLedger;
    if (last && (sequence < last.sequence || sequence - last.sequence > maxLedgerAdvance(now - last.at))) {
      throw new ChainError(Result.Error, "rpc_bad_ledger", `ledger ${sequence} not plausible after ${last.sequence}`);
    }
    this.#lastLedger = { sequence, at: now };
    return sequence;
  }

  /**
   * Signs the entry's authorization payload with the device key. The wallet's `__check_auth`
   * takes the raw 64-byte r||s (low-S) as the signature.
   */
  async signEntry(entry: xdr.SorobanAuthorizationEntry, signer: Signer, validUntilLedger: number): Promise<{ entry: xdr.SorobanAuthorizationEntry; digest: Buffer }> {
    let digest = Buffer.alloc(0);
    const signed = await authorizeEntry(
      entry,
      async (_preimage, payload) => {
        digest = Buffer.from(payload);
        const sig = await signer.sign(payload);
        return { signatureScVal: xdr.ScVal.scvBytes(sig), address: this.cfg.wallet };
      },
      validUntilLedger,
      this.cfg.networkPassphrase,
      this.cfg.wallet,
    );
    return { entry: signed, digest };
  }

  /** The wallet's current device key (SEC1 bytes), or null when revoked. */
  async walletKey(): Promise<Buffer | null> {
    const sim = await this.#simulate(new Contract(this.cfg.wallet).call("key"));
    const err = simError(sim);
    if (err !== undefined) throw new ChainError(Result.Error, "simulation_failed", `key() failed: ${err.slice(0, 300)}`);
    const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    const v: unknown = retval ? scValToNative(retval) : null;
    // DeviceKey::P256(BytesN<65>) decodes as ["P256", Uint8Array].
    if (Array.isArray(v) && v[0] === "P256" && v[1] instanceof Uint8Array) return Buffer.from(v[1]);
    if (v === null || v === undefined) return null;
    throw new ChainError(Result.Error, "unexpected_key", "wallet key is not P-256");
  }
}
