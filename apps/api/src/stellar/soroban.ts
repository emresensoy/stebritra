import { Account, Contract, Keypair, Networks, rpc, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import type { Env } from '../config.js';

/**
 * The part of `rpc.Server` the API uses. Tests replace it with a fake (Nest token `STELLAR_RPC`),
 * so nothing here may depend on other `rpc.Server` methods.
 */
export type StellarRpc = Pick<
  rpc.Server,
  'getLatestLedger' | 'getAccount' | 'simulateTransaction' | 'sendTransaction' | 'getTransaction' | 'getLedgerEntries'
>;

export const STELLAR_RPC = Symbol('STELLAR_RPC');

/** Only testnet exists in the configuration (STELLAR_NETWORK); there is no mainnet path. */
export function networkPassphrase(env: Pick<Env, 'STELLAR_NETWORK'>): string {
  if (env.STELLAR_NETWORK !== 'testnet') throw new Error(`unsupported network ${String(env.STELLAR_NETWORK)}`);
  return Networks.TESTNET;
}

/** Per-request timeout of RPC calls, so a hanging RPC cannot hold a request or the relay queue. */
export const RPC_TIMEOUT_MS = 10_000;

export function createRpc(env: Pick<Env, 'STELLAR_RPC_URL'>): StellarRpc {
  return new rpc.Server(env.STELLAR_RPC_URL, { allowHttp: env.STELLAR_RPC_URL.startsWith('http://'), timeout: RPC_TIMEOUT_MS });
}

/** A simulation that answered with an error (the RPC itself worked). */
export class SimulationFailedError extends Error {
  constructor(readonly simError: string) {
    super(`simulation failed: ${simError.slice(0, 300)}`);
  }
}

/**
 * Read-only contract call by simulation. `source` only needs to be a valid G-address: the
 * simulation does not check its sequence number and nothing is signed or submitted.
 * Throws SimulationFailedError when the contract call fails; RPC errors propagate as they are.
 */
export async function simulateRead(
  server: StellarRpc,
  passphrase: string,
  source: string,
  contractId: string,
  fn: string,
  args: xdr.ScVal[],
): Promise<xdr.ScVal> {
  const tx = new TransactionBuilder(new Account(source, '0'), { fee: '100', networkPassphrase: passphrase })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new SimulationFailedError(sim.error);
  if (rpc.Api.isSimulationRestore(sim)) throw new SimulationFailedError('contract state is archived (restore needed)');
  if (!sim.result) throw new SimulationFailedError('simulation returned no result');
  return sim.result.retval;
}

/** Any valid G-address for read-only simulations, preferring the relayer's. */
export function readSource(env: Pick<Env, 'RELAYER_SECRET' | 'DATAHUB_ACCOUNT'>): string {
  if (env.RELAYER_SECRET) return Keypair.fromSecret(env.RELAYER_SECRET).publicKey();
  return env.DATAHUB_ACCOUNT ?? Keypair.random().publicKey();
}

export type TxState = { status: 'SUCCESS'; ledger: number } | { status: 'FAILED' | 'PENDING' };

/** One `getTransaction`, bounded by `limitMs`; unknown, failed-to-read or late answers are PENDING. */
export async function txStateOnce(server: StellarRpc, hash: string, limitMs: number, onError?: (e: unknown) => void): Promise<TxState> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((res) => {
    timer = setTimeout(() => res(null), limitMs);
  });
  try {
    const res = await Promise.race([server.getTransaction(hash), late]);
    if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: res.ledger };
    if (res?.status === rpc.Api.GetTransactionStatus.FAILED) return { status: 'FAILED' };
  } catch (e) {
    onError?.(e);
  } finally {
    clearTimeout(timer);
  }
  return { status: 'PENDING' };
}

/** Polls until the transaction is final or `timeoutMs` passes, even if an RPC call hangs. */
export async function waitForTx(
  server: StellarRpc,
  hash: string,
  o: { timeoutMs: number; intervalMs: number; onError?: (e: unknown) => void },
): Promise<TxState> {
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    const r = await txStateOnce(server, hash, Math.max(1, deadline - Date.now()), o.onError);
    if (r.status !== 'PENDING') return r;
    if (Date.now() >= deadline) return r;
    await new Promise((res) => setTimeout(res, Math.min(o.intervalMs, Math.max(0, deadline - Date.now()))));
  }
}
