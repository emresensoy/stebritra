import { Inject, Injectable, Logger } from '@nestjs/common';
import { Account, Address, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder } from '@stellar/stellar-sdk';
import { SerialQueue } from '../common/serial-queue.js';
import { ENV, type Env } from '../config.js';
import { networkPassphrase, simulateRead, SimulationFailedError, STELLAR_RPC, type StellarRpc } from '../stellar/soroban.js';
import type { ValidEntry } from './entry-validation.js';
import type { PendingTxStatus } from './invoice-state.js';
import { mapPaymentFailure, type Rejection } from './results.js';

/** The RPC failed or did not answer in time (HTTP 502 `network`). */
export class NetworkError extends Error {
  constructor(
    message: string,
    /** Set when the transaction was sent but its outcome is unknown. */
    readonly txHash?: string,
    /** Upper time bound of that transaction: it cannot land after this. */
    readonly txExpiresAt?: Date,
  ) {
    super(message);
  }
}

export type PaymentOutcome =
  | { ok: true; txHash: string; ledger: number }
  | ({ ok: false; txHash?: string; cause: string } & Rejection);

/** Timing and fee limits; tests shorten the poll. */
@Injectable()
export class RelayerSettings {
  /** gateway-api.md §2: wait ≤ 30 s. */
  pollTimeoutMs = 30_000;
  pollIntervalMs = 1_000;
  /** Inclusion fee bid, stroops. */
  inclusionFee = 10_000;
  /** Refuse to pay more than this resource fee for one transfer (stroops, 1 XLM). */
  maxResourceFee = 10_000_000n;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Fee sponsor for device payments (gateway-api.md §2). Builds `invokeHostFunction` from the
 * relayer account with the device-signed entry, runs an enforcing simulation (this executes the
 * wallet's `__check_auth`), assembles, signs, sends and waits for the result.
 *
 * One submission is in flight at a time (`exclusive`): the relayer account's sequence number is
 * tracked here and only advanced when a transaction was accepted by the RPC.
 */
@Injectable()
export class RelayerService {
  private readonly log = new Logger(RelayerService.name);
  private readonly queue = new SerialQueue();
  private readonly keypair: Keypair | null;
  private readonly passphrase: string;
  /** Next transaction uses `sequence + 1`. Null = read from the chain. */
  private sequence: string | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(STELLAR_RPC) private readonly rpcServer: StellarRpc,
    private readonly settings: RelayerSettings,
  ) {
    this.keypair = env.RELAYER_SECRET ? Keypair.fromSecret(env.RELAYER_SECRET) : null;
    this.passphrase = networkPassphrase(env);
  }

  get enabled(): boolean {
    return this.keypair !== null;
  }

  get publicKey(): string | null {
    return this.keypair?.publicKey() ?? null;
  }

  /** Runs `job` when no other relay job is running (one relayer transaction in flight). */
  exclusive<T>(job: () => Promise<T>): Promise<T> {
    return this.queue.run(job);
  }

  async latestLedger(): Promise<number> {
    try {
      return (await this.rpcServer.getLatestLedger()).sequence;
    } catch (e) {
      throw new NetworkError(`getLatestLedger: ${message(e)}`);
    }
  }

  /**
   * Submits the payment and waits for it. Call inside `exclusive`. Rejections (wallet limits,
   * balance, failed transaction) come back as `{ ok: false }`; RPC failures throw NetworkError.
   */
  async pay(p: ValidEntry): Promise<PaymentOutcome> {
    const kp = this.keypair;
    if (!kp) throw new Error('relayer disabled');
    for (let attempt = 0; ; attempt++) {
      const seq = await this.currentSequence(kp.publicKey());
      const tx = new TransactionBuilder(new Account(kp.publicKey(), seq), {
        fee: String(this.settings.inclusionFee),
        networkPassphrase: this.passphrase,
      })
        .addOperation(Operation.invokeHostFunction({ func: p.hostFunction, auth: [p.entry] }))
        .setTimeout(60)
        .build();

      let sim: rpc.Api.SimulateTransactionResponse;
      try {
        sim = await this.rpcServer.simulateTransaction(tx);
      } catch (e) {
        throw new NetworkError(`simulateTransaction: ${message(e)}`);
      }
      if (rpc.Api.isSimulationError(sim)) return this.reject(p, sim.error);
      if (rpc.Api.isSimulationRestore(sim)) return this.reject(p, 'state archived: restore needed');
      if (BigInt(sim.minResourceFee) > this.settings.maxResourceFee) {
        return this.reject(p, `resource fee ${sim.minResourceFee} above the relayer limit`);
      }

      const ready = rpc.assembleTransaction(tx, sim).build();
      ready.sign(kp);
      const hash = Buffer.from(ready.hash()).toString('hex');
      const expiresAt = new Date(Number(ready.timeBounds?.maxTime ?? 0) * 1000);

      let sent: rpc.Api.SendTransactionResponse;
      try {
        sent = await this.rpcServer.sendTransaction(ready);
      } catch (e) {
        // The RPC may or may not have the transaction; re-read the sequence next time.
        this.sequence = null;
        throw new NetworkError(`sendTransaction: ${message(e)}`, hash, expiresAt);
      }
      if (sent.status === 'TRY_AGAIN_LATER') throw new NetworkError('sendTransaction: TRY_AGAIN_LATER');
      if (sent.status === 'ERROR') {
        this.sequence = null;
        const cause = JSON.stringify(sent.errorResult?.toJSON() ?? null);
        if (/bad_?seq/i.test(cause) && attempt === 0) continue;
        return this.reject(p, `send error: ${cause}`);
      }
      // PENDING or DUPLICATE: the sequence number is used.
      this.sequence = (BigInt(seq) + 1n).toString();
      return this.waitFor(p, hash, expiresAt);
    }
  }

  /** Status of an earlier transaction (pending invoices). RPC failures throw NetworkError. */
  async transactionStatus(hash: string): Promise<PendingTxStatus> {
    let res: rpc.Api.GetTransactionResponse;
    try {
      res = await this.rpcServer.getTransaction(hash);
    } catch (e) {
      throw new NetworkError(`getTransaction: ${message(e)}`, hash);
    }
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: res.ledger };
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) return { status: 'FAILED' };
    return { status: 'NOT_FOUND' };
  }

  /**
   * The wallet's own verdict on a payment: null if `preflight(to, amount)` passes or cannot be
   * run, else the simulation error (which carries `Error(Contract, #N)`).
   */
  async preflight(wallet: string, to: string, amount: bigint): Promise<string | null> {
    const source = this.keypair?.publicKey() ?? Keypair.random().publicKey();
    try {
      await simulateRead(this.rpcServer, this.passphrase, source, wallet, 'preflight', [
        new Address(to).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ]);
      return null;
    } catch (e) {
      if (e instanceof SimulationFailedError) return e.simError;
      this.log.warn(`preflight not available: ${message(e)}`);
      return null;
    }
  }

  private async reject(p: ValidEntry, cause: string, txHash?: string): Promise<PaymentOutcome> {
    const preflightError = await this.preflight(p.wallet, p.to, p.amount);
    const rejection = mapPaymentFailure(preflightError, cause);
    this.log.log(`payment rejected: ${rejection.reason} (${cause.slice(0, 200)})`);
    return { ok: false, ...rejection, cause: cause.slice(0, 500), ...(txHash ? { txHash } : {}) };
  }

  private async currentSequence(account: string): Promise<string> {
    if (this.sequence !== null) return this.sequence;
    try {
      this.sequence = (await this.rpcServer.getAccount(account)).sequenceNumber();
    } catch (e) {
      throw new NetworkError(`getAccount: ${message(e)}`);
    }
    return this.sequence;
  }

  private async waitFor(p: ValidEntry, hash: string, expiresAt: Date): Promise<PaymentOutcome> {
    const deadline = Date.now() + this.settings.pollTimeoutMs;
    for (;;) {
      let res: rpc.Api.GetTransactionResponse | null = null;
      try {
        res = await this.rpcServer.getTransaction(hash);
      } catch (e) {
        this.log.warn(`getTransaction ${hash}: ${message(e)}`);
      }
      if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { ok: true, txHash: hash, ledger: res.ledger };
      if (res?.status === rpc.Api.GetTransactionStatus.FAILED) {
        return this.reject(p, `transaction failed: ${JSON.stringify(res.resultXdr?.toJSON() ?? null)}`, hash);
      }
      if (Date.now() >= deadline) throw new NetworkError('transaction not confirmed within the timeout', hash, expiresAt);
      await new Promise((r) => setTimeout(r, this.settings.pollIntervalMs));
    }
  }
}
