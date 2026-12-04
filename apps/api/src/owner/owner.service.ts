import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Address, rpc, scValToNative, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config.js';
import { DevicesService } from '../devices/devices.service.js';
import type { Device } from '../generated/prisma/client.js';
import { networkPassphrase, readSource, simulateRead, SimulationFailedError, STELLAR_RPC, type StellarRpc } from '../stellar/soroban.js';
import {
  checkOwnerTx,
  describeCall,
  InvalidOwnerTxError,
  MAX_OWNER_TX_FEE,
  ownerOperation,
  simulationReason,
  toOwnerCall,
  type OwnerTxRequest,
} from './owner-tx.js';
import { decodeInstanceExtras, decodeWalletInfo, instanceKey, type InstanceExtras } from './wallet-state.js';

/** Timing, fee and size limits; tests shorten them. */
@Injectable()
export class OwnerSettings {
  /** Wallet state cache (info, key, pending owner, balance). */
  cacheTtlMs = 15_000;
  /** A failed read is remembered this long, so an unreadable wallet does not hit the RPC on every request. */
  failedCacheTtlMs = 5_000;
  /** Wait for a submitted transaction (≤ 30 s). */
  pollTimeoutMs = 30_000;
  pollIntervalMs = 1_000;
  /** Inclusion fee bid of an owner transaction, stroops (the owner pays). */
  inclusionFee = 10_000;
  /** Time the owner has to sign in Freighter before the transaction expires. */
  txTimeoutSeconds = 300;
  /** Registered devices scanned for `GET /v1/owner/:address/wallets`. */
  maxDevices = 200;
  /** Parallel chain reads while scanning. */
  readConcurrency = 4;
}

export interface WalletView {
  walletId: string;
  name: string;
  ttnDeviceId: string;
  /** Type of the current device key; the registered key's type after a revoke. */
  keyType: 'P256' | 'Ed25519' | null;
  keyActive: boolean;
  owner: string;
  /** From the contract's instance storage (no getter exists). Null when none or not readable. */
  pendingOwner: string | null;
  /** False when the instance entry could not be read (then `pendingOwner` is unknown). */
  pendingOwnerKnown: boolean;
  token: string;
  /** Wallet balance of `token` in base units (7 decimals); null if it could not be read. */
  balance: string | null;
  policy: { perTx: string; daily: string; payees: string[] };
  spentToday: string;
  /** UTC day number of `spentToday`. */
  day: number;
  readAt: string;
}

type TxState = { status: 'SUCCESS'; ledger: number } | { status: 'FAILED' | 'PENDING' };

function httpError(status: HttpStatus, error: string, extra: Record<string, unknown> = {}): HttpException {
  return new HttpException({ error, ...extra }, status);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function registeredKeyType(publicKeyHex: string): 'P256' | 'Ed25519' | null {
  if (publicKeyHex.length === 130) return 'P256';
  if (publicKeyHex.length === 64) return 'Ed25519';
  return null;
}

/** Runs `fn` over `items` with at most `n` in flight; keeps the order. */
async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/**
 * Owner panel back end (D-023): reads device wallets from the chain, builds unsigned owner
 * transactions for Freighter and submits the signed ones. It holds no owner key and signs nothing.
 */
@Injectable()
export class OwnerService {
  private readonly log = new Logger(OwnerService.name);
  private readonly passphrase: string;
  private readonly source: string;
  private readonly cache = new Map<string, { at: number; value: Promise<WalletView>; failed: boolean }>();

  constructor(
    @Inject(ENV) env: Env,
    @Inject(STELLAR_RPC) private readonly rpcServer: StellarRpc,
    private readonly devices: DevicesService,
    private readonly audit: AuditService,
    private readonly settings: OwnerSettings,
  ) {
    this.passphrase = networkPassphrase(env);
    this.source = readSource(env);
  }

  get networkPassphrase(): string {
    return this.passphrase;
  }

  /** Registered wallets whose on-chain owner is `owner`, and those where it is the pending owner. */
  async walletsOf(owner: string): Promise<{ wallets: WalletView[]; pending: WalletView[]; unavailable: number; truncated: boolean }> {
    const found = await this.devices.list(this.settings.maxDevices + 1);
    const truncated = found.length > this.settings.maxDevices;
    const devices = found.slice(0, this.settings.maxDevices);
    const views = await mapLimit(devices, this.settings.readConcurrency, async (d) => {
      try {
        return await this.view(d);
      } catch (e) {
        this.log.warn(`wallet ${d.walletId} not readable: ${message(e)}`);
        return null;
      }
    });
    const read = views.filter((v): v is WalletView => v !== null);
    return {
      wallets: read.filter((v) => v.owner === owner),
      pending: read.filter((v) => v.pendingOwner === owner && v.owner !== owner),
      unavailable: views.length - read.length,
      truncated,
    };
  }

  /** One registered wallet (public). 404 `unknown_wallet`, 502 when the chain cannot be read. */
  async wallet(walletId: string): Promise<WalletView> {
    const device = await this.requireDevice(walletId);
    return this.readOrFail(device, false);
  }

  /** Builds and simulates an unsigned owner transaction (`POST /v1/owner/tx`). */
  async buildTx(req: OwnerTxRequest) {
    const device = await this.requireDevice(req.walletId);
    const state = await this.readOrFail(device, true);
    if (req.action === 'accept_owner') {
      if (state.pendingOwnerKnown && state.pendingOwner === null) throw httpError(HttpStatus.CONFLICT, 'no_pending_owner');
      if (state.pendingOwner !== null && state.pendingOwner !== req.source) {
        throw httpError(HttpStatus.FORBIDDEN, 'not_pending_owner', { detail: 'the source is not the proposed owner' });
      }
    } else if (state.owner !== req.source) {
      throw httpError(HttpStatus.FORBIDDEN, 'not_owner', { detail: 'the source is not the wallet owner' });
    }

    let call;
    try {
      call = toOwnerCall(req, device.publicKey);
    } catch (e) {
      if (e instanceof InvalidOwnerTxError) throw httpError(HttpStatus.CONFLICT, 'no_registered_key', { detail: e.detail });
      throw e;
    }
    let account;
    try {
      account = await this.rpcServer.getAccount(req.source);
    } catch (e) {
      if (/not found/i.test(message(e))) {
        throw httpError(HttpStatus.BAD_REQUEST, 'source_account_missing', { detail: 'the source account does not exist; fund it first' });
      }
      throw this.networkError('getAccount', e);
    }
    const tx = new TransactionBuilder(account, { fee: String(this.settings.inclusionFee), networkPassphrase: this.passphrase })
      .addOperation(ownerOperation(req.walletId, call))
      .setTimeout(this.settings.txTimeoutSeconds)
      .build();

    let sim: rpc.Api.SimulateTransactionResponse;
    try {
      sim = await this.rpcServer.simulateTransaction(tx);
    } catch (e) {
      throw this.networkError('simulateTransaction', e);
    }
    if (rpc.Api.isSimulationError(sim)) {
      throw httpError(HttpStatus.UNPROCESSABLE_ENTITY, 'simulation_failed', {
        reason: simulationReason(call.fn, sim.error),
        detail: sim.error.slice(0, 300),
      });
    }
    if (rpc.Api.isSimulationRestore(sim)) throw httpError(HttpStatus.CONFLICT, 'restore_needed');

    const ready = rpc.assembleTransaction(tx, sim).build();
    try {
      checkOwnerTx(ready, { requireSignature: false });
    } catch (e) {
      // E.g. an owner that is a contract account would need its own authorization entry.
      if (e instanceof InvalidOwnerTxError) throw httpError(HttpStatus.UNPROCESSABLE_ENTITY, 'unsupported_tx', { detail: e.detail });
      throw e;
    }
    if (BigInt(ready.fee) > MAX_OWNER_TX_FEE) {
      throw httpError(HttpStatus.UNPROCESSABLE_ENTITY, 'fee_too_high', { detail: `fee ${ready.fee} stroops` });
    }
    return {
      xdr: ready.toXDR(),
      networkPassphrase: this.passphrase,
      simulation: {
        walletId: req.walletId,
        function: call.fn,
        args: describeCall(call),
        source: req.source,
        fee: ready.fee,
        resourceFee: sim.minResourceFee,
        latestLedger: sim.latestLedger,
        validUntil: new Date(Number(ready.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
      },
    };
  }

  /** Checks and submits a signed owner transaction, waits ≤ 30 s (`POST /v1/owner/submit`). */
  async submit(signedXdr: string): Promise<{ status: number; body: Record<string, unknown> }> {
    let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
    try {
      tx = TransactionBuilder.fromXDR(signedXdr, this.passphrase);
    } catch {
      throw httpError(HttpStatus.BAD_REQUEST, 'invalid_tx', { detail: 'not a transaction envelope' });
    }
    let checked;
    try {
      checked = checkOwnerTx(tx, { requireSignature: true });
    } catch (e) {
      if (e instanceof InvalidOwnerTxError) throw httpError(HttpStatus.BAD_REQUEST, 'invalid_tx', { detail: e.detail });
      throw e;
    }
    const device = await this.requireDevice(checked.walletId);
    if (checked.rotateKey && checked.rotateKey.hex !== device.publicKey.toLowerCase()) {
      throw httpError(HttpStatus.BAD_REQUEST, 'invalid_tx', { detail: 'rotate_key must restore the registered device key' });
    }
    const ready = tx as Transaction;
    const txHash = Buffer.from(ready.hash()).toString('hex');

    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.rpcServer.sendTransaction(ready);
    } catch (e) {
      throw this.networkError('sendTransaction', e, txHash);
    }
    if (sent.status === 'TRY_AGAIN_LATER') throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'try_again_later');
    if (sent.status === 'DUPLICATE') {
      // Already submitted (e.g. a double click): report its current state; it was audited the first time.
      const current = await this.statusOnce(txHash);
      this.invalidate(checked.walletId);
      return this.answer(txHash, current, true);
    }
    if (sent.status === 'ERROR') {
      return {
        status: 422,
        body: { error: 'tx_rejected', txHash, status: 'ERROR', detail: JSON.stringify(sent.errorResult?.toJSON() ?? null).slice(0, 300) },
      };
    }

    const result = await this.waitFor(txHash);
    this.invalidate(checked.walletId);
    await this.audit.record({
      actorKind: 'system',
      action: 'owner.tx_submitted',
      entityType: 'device_wallet',
      entityId: checked.walletId,
      data: { fn: checked.fn, source: checked.source, txHash, status: result.status },
    });
    return this.answer(txHash, result, false);
  }

  private answer(txHash: string, r: TxState, duplicate: boolean): { status: number; body: Record<string, unknown> } {
    const dup = duplicate ? { duplicate: true } : {};
    if (r.status === 'SUCCESS') return { status: 200, body: { txHash, status: 'SUCCESS', ledger: r.ledger, ...dup } };
    if (r.status === 'FAILED') return { status: 422, body: { error: 'tx_failed', txHash, status: 'FAILED', ...dup } };
    return { status: 202, body: { txHash, status: 'PENDING', ...dup } };
  }

  /** Drops cached state of one wallet (after an owner transaction). */
  invalidate(walletId: string) {
    this.cache.delete(walletId);
  }

  /** The registered device of a wallet; 404 `unknown_wallet` otherwise. */
  async requireDevice(walletId: string): Promise<Device> {
    const d = await this.devices.findByWallet(walletId);
    if (!d) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    return d;
  }

  private async readOrFail(device: Device, fresh: boolean): Promise<WalletView> {
    try {
      return await this.view(device, fresh);
    } catch (e) {
      if (e instanceof SimulationFailedError) throw httpError(HttpStatus.BAD_GATEWAY, 'chain_read_failed', { detail: e.simError.slice(0, 200) });
      throw this.networkError('read', e);
    }
  }

  private view(device: Device, fresh = false): Promise<WalletView> {
    const hit = this.cache.get(device.walletId);
    const ttl = hit?.failed ? this.settings.failedCacheTtlMs : this.settings.cacheTtlMs;
    if (!fresh && hit && Date.now() - hit.at < ttl) return hit.value;
    const value = this.readChain(device);
    const entry = { at: Date.now(), value, failed: false };
    this.cache.set(device.walletId, entry);
    value.catch(() => {
      // Kept for `failedCacheTtlMs` from the failure.
      if (this.cache.get(device.walletId) === entry) this.cache.set(device.walletId, { ...entry, at: Date.now(), failed: true });
    });
    return value;
  }

  private async readChain(device: Device): Promise<WalletView> {
    const walletId = device.walletId;
    const [infoVal, extras] = await Promise.all([
      simulateRead(this.rpcServer, this.passphrase, this.source, walletId, 'info', []),
      this.instanceExtras(walletId),
    ]);
    const info = decodeWalletInfo(infoVal);
    const balance = await this.balance(info.token, walletId);
    return {
      walletId,
      name: device.name,
      ttnDeviceId: device.ttnDeviceId,
      keyType: extras?.key?.type ?? registeredKeyType(device.publicKey),
      keyActive: info.keyActive,
      owner: info.owner,
      pendingOwner: extras?.pendingOwner ?? null,
      pendingOwnerKnown: extras !== null,
      token: info.token,
      balance: balance === null ? null : balance.toString(),
      policy: { perTx: info.policy.perTx.toString(), daily: info.policy.daily.toString(), payees: info.policy.payees },
      spentToday: info.spentToday.toString(),
      day: info.day,
      readAt: new Date().toISOString(),
    };
  }

  /** Device key and pending owner from the instance entry; null when it cannot be read. */
  private async instanceExtras(walletId: string): Promise<InstanceExtras | null> {
    try {
      const res = await this.rpcServer.getLedgerEntries(instanceKey(walletId));
      const entry = res.entries[0];
      return entry ? decodeInstanceExtras(entry.val) : null;
    } catch (e) {
      this.log.warn(`instance of ${walletId} not readable: ${message(e)}`);
      return null;
    }
  }

  private async balance(token: string, walletId: string): Promise<bigint | null> {
    try {
      const v: unknown = scValToNative(
        await simulateRead(this.rpcServer, this.passphrase, this.source, token, 'balance', [new Address(walletId).toScVal()]),
      );
      return typeof v === 'bigint' ? v : null;
    } catch (e) {
      this.log.warn(`balance of ${walletId} not readable: ${message(e)}`);
      return null;
    }
  }

  /** Polls until the transaction is final or the deadline passes, even if an RPC call hangs. */
  private async waitFor(hash: string): Promise<TxState> {
    const deadline = Date.now() + this.settings.pollTimeoutMs;
    for (;;) {
      const r = await this.statusOnce(hash, Math.max(1, deadline - Date.now()));
      if (r.status !== 'PENDING') return r;
      if (Date.now() >= deadline) return r;
      await new Promise((res) => setTimeout(res, Math.min(this.settings.pollIntervalMs, Math.max(0, deadline - Date.now()))));
    }
  }

  /** One `getTransaction`, bounded by `limitMs`; unknown, failed or late answers are PENDING. */
  private async statusOnce(hash: string, limitMs = this.settings.pollTimeoutMs): Promise<TxState> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((res) => {
      timer = setTimeout(() => res(null), limitMs);
    });
    try {
      const res = await Promise.race([this.rpcServer.getTransaction(hash), late]);
      if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: 'SUCCESS', ledger: res.ledger };
      if (res?.status === rpc.Api.GetTransactionStatus.FAILED) return { status: 'FAILED' };
    } catch (e) {
      this.log.warn(`getTransaction ${hash}: ${message(e)}`);
    } finally {
      clearTimeout(timer);
    }
    return { status: 'PENDING' };
  }

  private networkError(what: string, e: unknown, txHash?: string): HttpException {
    if (e instanceof HttpException) return e;
    this.log.warn(`${what}: ${message(e)}`);
    return httpError(HttpStatus.BAD_GATEWAY, 'network', txHash ? { txHash } : {});
  }
}
