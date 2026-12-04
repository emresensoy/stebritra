// Read-only chain checks against our own Soroban RPC, so that money state never depends on what
// Trustless Work reports (architecture §7: the chain is the source of truth). Nothing here signs
// or submits anything.

import { Address, StrKey, rpc, type xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "./constants.js";
import { ContractReadError, SorobanSimulationReader, type ContractReader } from "./reflector.js";

/** The part of `rpc.Server` used by `verifyEscrowInstance`. */
export interface ContractInstanceSource {
  getContractInstance(contractId: string): Promise<xdr.ScContractInstance>;
}

/** The part of `rpc.Server` used by `confirmTransaction`. */
export interface TransactionStatusSource {
  getTransaction(hash: string): Promise<{ status: string; ledger?: number }>;
}

export type InstanceCheck =
  | { ok: true }
  | { ok: false; kind: "invalid_input" | "unavailable" | "wrong_executable"; message: string };

/**
 * Reads the contract instance ledger entry and checks that its executable is the pinned wasm
 * hash. Run it before the first `fund`: it proves the derived escrow id is a TW escrow.
 */
export async function verifyEscrowInstance(
  source: ContractInstanceSource,
  contractId: string,
  wasmHash: string,
): Promise<InstanceCheck> {
  if (!StrKey.isValidContract(contractId)) return { ok: false, kind: "invalid_input", message: "not a contract id" };
  if (!/^[0-9a-f]{64}$/i.test(wasmHash)) return { ok: false, kind: "invalid_input", message: "wasm hash must be 32 bytes hex" };
  let instance: xdr.ScContractInstance;
  try {
    instance = await source.getContractInstance(contractId);
  } catch (e) {
    return { ok: false, kind: "unavailable", message: `instance of ${contractId} not readable: ${msg(e)}` };
  }
  let executable: unknown;
  try {
    executable = (instance.toJson() as { executable?: unknown }).executable;
  } catch (e) {
    return { ok: false, kind: "unavailable", message: `instance not decodable: ${msg(e)}` };
  }
  const wasm = (executable as { wasm?: unknown } | null)?.wasm;
  if (typeof wasm !== "string") {
    return { ok: false, kind: "wrong_executable", message: `executable is ${JSON.stringify(executable)}, not wasm` };
  }
  if (wasm.toLowerCase() !== wasmHash.toLowerCase()) {
    return { ok: false, kind: "wrong_executable", message: `wasm hash is ${wasm}, expected ${wasmHash.toLowerCase()}` };
  }
  return { ok: true };
}

export type ConfirmResult =
  | { status: "success"; ledger: number }
  | { status: "failed"; ledger: number }
  | { status: "not_found" }
  | { status: "error"; message: string };

/**
 * Looks up our own transaction hash (from `transactionHash()`) with Soroban RPC `getTransaction`.
 * `not_found` means not yet applied or outside the RPC's retention window.
 */
export async function confirmTransaction(source: TransactionStatusSource, txHash: string): Promise<ConfirmResult> {
  if (!/^[0-9a-f]{64}$/i.test(txHash)) return { status: "error", message: "transaction hash must be 32 bytes hex" };
  let r: { status: string; ledger?: number };
  try {
    r = await source.getTransaction(txHash.toLowerCase());
  } catch (e) {
    return { status: "error", message: msg(e) };
  }
  switch (r?.status) {
    case "SUCCESS":
      return typeof r.ledger === "number" ? { status: "success", ledger: r.ledger } : { status: "error", message: "no ledger" };
    case "FAILED":
      return { status: "failed", ledger: typeof r.ledger === "number" ? r.ledger : 0 };
    case "NOT_FOUND":
      return { status: "not_found" };
    default:
      return { status: "error", message: `unknown status ${String(r?.status)}` };
  }
}

/**
 * Token balance of `holder` (e.g. the escrow contract) from the token contract itself:
 * `balance(holder)` by simulation. Use it to size dispute distributions; never use the TW indexer
 * balance for that. Throws `ContractReadError`.
 */
export async function readTokenBalance(reader: ContractReader, tokenContractId: string, holder: string): Promise<bigint> {
  if (!StrKey.isValidContract(tokenContractId)) throw new ContractReadError("invalid_response", "token is not a contract id");
  const v = await reader.read(tokenContractId, "balance", [new Address(holder).toScVal()]);
  if (typeof v !== "bigint" || v < 0n) throw new ContractReadError("invalid_response", `bad balance ${String(v)}`);
  return v;
}

/** Soroban RPC client and simulation reader for testnet (escrow network). */
export function testnetRpc(rpcUrl: string = TESTNET.sorobanRpcUrl): { server: rpc.Server; reader: SorobanSimulationReader } {
  const server = new rpc.Server(rpcUrl);
  return {
    server,
    reader: new SorobanSimulationReader({ server, networkPassphrase: TESTNET.networkPassphrase, minIntervalMs: 0 }),
  };
}

function msg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 300);
}
