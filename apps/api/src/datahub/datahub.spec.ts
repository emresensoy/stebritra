import { Address, Keypair, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { calledFunction, invocation, makeEntry, randomContractId, simError, simSuccess, USDC } from '../../test/stellar-fixtures.js';
import { SerialQueue } from '../common/serial-queue.js';
import type { Env } from '../config.js';
import { decodeDeviceKey } from '../devices/wallet-key.js';
import { InvalidEntryError, MAX_EXPIRY_LEDGERS, parseAuthEntry, validateAuthEntry } from './entry-validation.js';
import { canTransition, checkInvoiceForPayment, effectiveStatus, PENDING_GRACE_MS, resolvePending, SETTLEABLE } from './invoice-state.js';
import { NetworkError, RelayerService, RelayerSettings } from './relayer.service.js';
import { contractErrorCode, mapPaymentFailure } from './results.js';

const WALLET = randomContractId();
const PAYEE = Keypair.random().publicKey();
const LATEST = 50_000;
const rules = { token: USDC, latestLedger: LATEST };
const base = { wallet: WALLET, to: PAYEE, amount: 500_000n, expirationLedger: LATEST + 60 };

function rejects(b64: string, detail: RegExp) {
  try {
    validateAuthEntry(b64, rules);
  } catch (e) {
    expect(e).toBeInstanceOf(InvalidEntryError);
    expect((e as InvalidEntryError).detail).toMatch(detail);
    return;
  }
  throw new Error('entry was accepted');
}

describe('validateAuthEntry', () => {
  it('accepts a signed transfer(wallet, to, amount) on the token and returns its parts', async () => {
    const v = validateAuthEntry(await makeEntry(base), rules);
    expect(v).toMatchObject({ wallet: WALLET, to: PAYEE, amount: 500_000n, expirationLedger: LATEST + 60 });
    expect(v.hostFunction.type).toBe('hostFunctionTypeInvokeContract');
  });

  it('accepts address V2 credentials (what testnet simulation returns now)', async () => {
    const v = validateAuthEntry(await makeEntry({ ...base, credentials: 'addressV2' }), rules);
    expect(v.entry.credentials.type).toBe('sorobanCredentialsAddressV2');
    expect(v).toMatchObject({ wallet: WALLET, to: PAYEE, amount: 500_000n });
  });

  it('accepts a contract recipient and the expiration bounds exactly', async () => {
    const to = randomContractId();
    expect(validateAuthEntry(await makeEntry({ ...base, to }), rules).to).toBe(to);
    await expect(makeEntry({ ...base, expirationLedger: LATEST })).resolves.toSatisfy((b) => !!validateAuthEntry(b, rules));
    expect(validateAuthEntry(await makeEntry({ ...base, expirationLedger: LATEST + MAX_EXPIRY_LEDGERS }), rules)).toBeTruthy();
  });

  it('rejects garbage and oversized input', () => {
    rejects('not-xdr', /not a base64 XDR/);
    rejects('A'.repeat(5000), /too large/);
  });

  it('rejects source-account credentials and unsigned entries', async () => {
    rejects(await makeEntry({ ...base, credentials: 'sourceAccount' }), /address credentials/);
    rejects(await makeEntry({ ...base, signature: null }), /signature must be 64 bytes/);
    rejects(await makeEntry({ ...base, signature: new Uint8Array(65) }), /signature must be 64 bytes/);
  });

  it('rejects delegated credentials (addressWithDelegates)', async () => {
    const plain = xdr.SorobanAuthorizationEntry.fromXDR(await makeEntry(base), 'base64');
    const creds = (plain.credentials as xdr.SorobanCredentialsAddress).address;
    const delegated = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
        new xdr.SorobanAddressCredentialsWithDelegates({
          addressCredentials: creds,
          delegates: [
            new xdr.SorobanDelegateSignature({
              address: new Address(Keypair.random().publicKey()).toScAddress(),
              signature: xdr.ScVal.scvBytes(new Uint8Array(64)),
              nestedDelegates: [],
            }),
          ],
        }),
      ),
      rootInvocation: plain.rootInvocation,
    });
    rejects(delegated.toXDR('base64'), /address credentials, got sorobanCredentialsAddressWithDelegates/);
  });

  it('rejects a muxed recipient', async () => {
    const muxed = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeMuxedAccount(new xdr.MuxedEd25519Account({ id: 7n, ed25519: Keypair.random().rawPublicKey() })),
    );
    const args = [new Address(WALLET).toScVal(), muxed, nativeToScVal(5n, { type: 'i128' })];
    rejects(await makeEntry({ ...base, args }), /to must be a plain account or contract address/);
  });

  it('parses without chain data and hashes the canonical entry', async () => {
    const b64 = await makeEntry({ ...base, expirationLedger: 1 });
    const v = parseAuthEntry(b64, { token: USDC });
    expect(v.expirationLedger).toBe(1);
    expect(v.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(parseAuthEntry(b64, { token: USDC }).entryHash).toBe(v.entryHash);
    expect(parseAuthEntry(await makeEntry(base), { token: USDC }).entryHash).not.toBe(v.entryHash);
  });

  it('rejects a G-account as the signer', async () => {
    const g = Keypair.random().publicKey();
    rejects(await makeEntry({ ...base, wallet: g }), /must be a contract/);
  });

  it('rejects the wrong contract', async () => {
    rejects(await makeEntry({ ...base, token: randomContractId() }), /must call the token/);
  });

  it('rejects the wrong function', async () => {
    rejects(await makeEntry({ ...base, fn: 'approve' }), /function must be transfer, not approve/);
    rejects(await makeEntry({ ...base, fn: 'transfer_from' }), /function must be transfer/);
  });

  it('rejects sub-invocations', async () => {
    const sub = invocation(randomContractId(), 'transfer', []);
    rejects(await makeEntry({ ...base, subInvocations: [sub] }), /sub-invocations/);
  });

  it('rejects a from that is not the signing wallet', async () => {
    rejects(await makeEntry({ ...base, from: randomContractId() }), /from must be the signing wallet/);
    rejects(await makeEntry({ ...base, from: Keypair.random().publicKey() }), /from must be the signing wallet/);
  });

  it('rejects malformed arguments, self-payments and non-positive amounts', async () => {
    const w = new Address(WALLET).toScVal();
    const to = new Address(PAYEE).toScVal();
    rejects(await makeEntry({ ...base, args: [w, to] }), /3 arguments/);
    rejects(await makeEntry({ ...base, args: [w, to, nativeToScVal(5, { type: 'u64' })] }), /amount must be i128/);
    rejects(await makeEntry({ ...base, args: [w, xdr.ScVal.scvVoid(), nativeToScVal(5n, { type: 'i128' })] }), /to must be an address/);
    rejects(await makeEntry({ ...base, to: WALLET }), /not be the wallet itself/);
    rejects(await makeEntry({ ...base, amount: 0n }), /amount must be positive/);
    rejects(await makeEntry({ ...base, amount: -5n }), /amount must be positive/);
  });

  it('reads large i128 amounts exactly', async () => {
    const big = 2n ** 100n + 7n;
    expect(validateAuthEntry(await makeEntry({ ...base, amount: big }), rules).amount).toBe(big);
  });

  it('rejects an expiration too far ahead or already past', async () => {
    rejects(await makeEntry({ ...base, expirationLedger: LATEST + MAX_EXPIRY_LEDGERS + 1 }), /more than 120 ledgers/);
    rejects(await makeEntry({ ...base, expirationLedger: LATEST - 1 }), /expired/);
  });
});

describe('invoice state machine', () => {
  const now = new Date('2026-12-04T12:00:00Z');
  const open = {
    status: 'open' as const,
    expiresAt: new Date(now.getTime() + 60_000),
    walletId: WALLET,
    payTo: PAYEE,
    token: USDC,
    amount: 500_000n,
  };
  const pay = { wallet: WALLET, to: PAYEE, amount: 500_000n, token: USDC };

  it('expires open invoices lazily at expiresAt; paid and expired are kept', () => {
    expect(effectiveStatus(open, now)).toBe('open');
    expect(effectiveStatus({ ...open, expiresAt: now }, now)).toBe('expired');
    expect(effectiveStatus({ status: 'paid', expiresAt: new Date(0) }, now)).toBe('paid');
    expect(effectiveStatus({ status: 'expired', expiresAt: new Date(now.getTime() + 1e6) }, now)).toBe('expired');
  });

  it('allows exactly the documented transitions', () => {
    const allowed = ['open>paid', 'open>expired', 'open>pending', 'pending>paid', 'pending>open', 'expired>paid'];
    const all = ['open', 'pending', 'paid', 'expired'] as const;
    for (const from of all) {
      for (const to of all) expect(canTransition(from, to), `${from}>${to}`).toBe(allowed.includes(`${from}>${to}`));
    }
    expect([...SETTLEABLE].sort()).toEqual(['expired', 'open', 'pending']);
  });

  it('does not expire pending invoices lazily and reports them after the match checks', () => {
    const pending = { ...open, status: 'pending' as const, expiresAt: new Date(now.getTime() - 1) };
    expect(effectiveStatus(pending, now)).toBe('pending');
    expect(checkInvoiceForPayment(pending, pay, now)).toEqual({ ok: false, error: 'invoice_pending' });
    expect(checkInvoiceForPayment(pending, { ...pay, amount: 1n }, now)).toMatchObject({ error: 'invalid_entry' });
  });

  it('resolves a pending transaction: landed → paid, failed or dead → reopen, else wait', () => {
    const exp = new Date(now.getTime() - PENDING_GRACE_MS - 1);
    const live = new Date(now.getTime() + 10_000);
    expect(resolvePending({ status: 'SUCCESS', ledger: 9 }, live, now)).toBe('paid');
    expect(resolvePending({ status: 'SUCCESS', ledger: 9 }, exp, now)).toBe('paid');
    expect(resolvePending({ status: 'FAILED' }, live, now)).toBe('reopen');
    expect(resolvePending({ status: 'NOT_FOUND' }, exp, now)).toBe('reopen');
    expect(resolvePending({ status: 'NOT_FOUND' }, live, now)).toBe('wait');
    // Within the grace period after the time bound it may still be in a closing ledger.
    expect(resolvePending({ status: 'NOT_FOUND' }, new Date(now.getTime() - 1000), now)).toBe('wait');
    expect(resolvePending({ status: 'NOT_FOUND' }, null, now)).toBe('wait');
  });

  it('accepts an exact payment of an open invoice', () => {
    expect(checkInvoiceForPayment(open, pay, now)).toEqual({ ok: true });
  });

  it('refuses paid and expired invoices', () => {
    expect(checkInvoiceForPayment({ ...open, status: 'paid' }, pay, now)).toEqual({ ok: false, error: 'invoice_paid' });
    expect(checkInvoiceForPayment({ ...open, expiresAt: new Date(now.getTime() - 1) }, pay, now)).toEqual({ ok: false, error: 'invoice_expired' });
  });

  it('refuses amount, payTo, token or wallet mismatches as invalid_entry', () => {
    expect(checkInvoiceForPayment(open, { ...pay, amount: 500_001n }, now)).toMatchObject({ error: 'invalid_entry', detail: /amount/ });
    expect(checkInvoiceForPayment(open, { ...pay, to: Keypair.random().publicKey() }, now)).toMatchObject({ error: 'invalid_entry', detail: /payTo/ });
    expect(checkInvoiceForPayment(open, { ...pay, token: randomContractId() }, now)).toMatchObject({ error: 'invalid_entry', detail: /token/ });
    expect(checkInvoiceForPayment(open, { ...pay, wallet: randomContractId() }, now)).toMatchObject({ error: 'invalid_entry', detail: /another wallet/ });
  });
});

describe('error mapping', () => {
  it('finds the first contract error code', () => {
    expect(contractErrorCode('HostError: Error(Contract, #5)\nEvent log: ... Error(Contract, #10)')).toBe(5);
    expect(contractErrorCode('HostError: Error(Auth, InvalidAction)')).toBeNull();
  });

  it('maps wallet errors from preflight to result codes 1–4', () => {
    const auth = 'HostError: Error(Auth, InvalidAction)';
    expect(mapPaymentFailure('HostError: Error(Contract, #5)', auth)).toEqual({ result: 1, reason: 'OverPerTxLimit' });
    expect(mapPaymentFailure('HostError: Error(Contract, #6)', auth)).toEqual({ result: 2, reason: 'OverDailyLimit' });
    expect(mapPaymentFailure('HostError: Error(Contract, #4)', auth)).toEqual({ result: 3, reason: 'PayeeNotAllowed' });
    expect(mapPaymentFailure('HostError: Error(Contract, #8)', auth)).toEqual({ result: 4, reason: 'KeyRevoked' });
  });

  it('maps balance errors of the payment to 5 when preflight passed', () => {
    expect(mapPaymentFailure(null, 'HostError: Error(Contract, #10) ... balance is not sufficient to spend')).toEqual({
      result: 5,
      reason: 'InsufficientBalance',
    });
  });

  it('maps everything else to 6', () => {
    expect(mapPaymentFailure(null, 'HostError: Error(Auth, InvalidAction)')).toEqual({ result: 6, reason: 'Error' });
    expect(mapPaymentFailure('HostError: Error(Contract, #3)', 'x')).toEqual({ result: 6, reason: 'Error' });
    expect(mapPaymentFailure('HostError: Error(Contract, #2)', 'x')).toEqual({ result: 6, reason: 'Error' });
    // A wallet error #10 (NoPendingOwner) from preflight is not a balance error.
    expect(mapPaymentFailure('HostError: Error(Contract, #10)', 'x')).toEqual({ result: 6, reason: 'Error' });
  });
});

describe('decodeDeviceKey', () => {
  it('decodes P256 and Ed25519 keys and None', () => {
    const p256 = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]);
    const val = (tag: string, b: Buffer) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(tag), xdr.ScVal.scvBytes(b)]);
    expect(decodeDeviceKey(val('P256', p256))).toEqual({ type: 'P256', publicKeyHex: p256.toString('hex') });
    expect(decodeDeviceKey(val('Ed25519', Buffer.alloc(32, 2)))).toEqual({ type: 'Ed25519', publicKeyHex: '02'.repeat(32) });
    expect(decodeDeviceKey(xdr.ScVal.scvVoid())).toBeNull();
    expect(() => decodeDeviceKey(val('P256', Buffer.alloc(65)))).toThrow(/unexpected/);
    expect(() => decodeDeviceKey(xdr.ScVal.scvU32(1))).toThrow();
  });
});

describe('SerialQueue', () => {
  it('runs one job at a time in order and survives failures', async () => {
    const q = new SerialQueue();
    const log: string[] = [];
    let running = 0;
    const job = (name: string, fail = false) => async () => {
      running++;
      expect(running).toBe(1);
      log.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`end ${name}`);
      running--;
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([q.run(job('a')), q.run(job('b', true)), q.run(job('c'))]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    await new Promise((r) => setTimeout(r, 0));
    expect(q.pending).toBe(0);
  });
});

describe('RelayerService', () => {
  const relayer = Keypair.random();
  const env = { STELLAR_NETWORK: 'testnet', RELAYER_SECRET: relayer.secret(), DATAHUB_ACCOUNT: PAYEE } as Env;

  function fakeRpc() {
    return {
      getLatestLedger: vi.fn(async () => ({ id: 'x', sequence: LATEST, protocolVersion: 23 })),
      getAccount: vi.fn(async (id: string) => ({ accountId: () => id, sequenceNumber: () => '100', incrementSequenceNumber() {} })),
      simulateTransaction: vi.fn(async (_tx: unknown): Promise<rpc.Api.SimulateTransactionResponse> => simSuccess()),
      sendTransaction: vi.fn(async (tx: { hash(): Uint8Array }) => ({ status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') })),
      getTransaction: vi.fn(async (): Promise<unknown> => ({ status: 'SUCCESS', ledger: 777 })),
    };
  }
  function service(rpcFake: ReturnType<typeof fakeRpc>) {
    const settings = Object.assign(new RelayerSettings(), { pollIntervalMs: 1, pollTimeoutMs: 50 });
    return new RelayerService(env, rpcFake as never, settings);
  }
  async function entry(amount = 500_000n) {
    return validateAuthEntry(await makeEntry({ ...base, amount }), rules);
  }

  it('precheck: null when the enforcing simulation passes, else the mapped rejection; never sends', async () => {
    const r = fakeRpc();
    const s = service(r);
    await expect(s.precheck(await entry())).resolves.toBeNull();
    r.simulateTransaction.mockImplementation(async (tx) =>
      calledFunction(tx as never) === 'preflight' ? simError('HostError: Error(Contract, #5)') : simError('HostError: Error(Auth, InvalidAction)'),
    );
    await expect(s.precheck(await entry())).resolves.toMatchObject({ ok: false, result: 1, reason: 'OverPerTxLimit' });
    expect(r.sendTransaction).not.toHaveBeenCalled();
  });

  it('calls beforeSend with the hash and time bound before sending; a failing hook stops the send', async () => {
    const r = fakeRpc();
    const s = service(r);
    const order: string[] = [];
    r.sendTransaction.mockImplementation(async (tx: { hash(): Uint8Array }) => {
      order.push('send');
      return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') };
    });
    let seen = '';
    const out = await s.pay(await entry(), {
      beforeSend: async (hash, exp) => {
        order.push('hook');
        seen = hash;
        expect(exp.getTime()).toBeGreaterThan(Date.now());
      },
    });
    expect(order).toEqual(['hook', 'send']);
    expect(out).toMatchObject({ ok: true, txHash: seen });
    await expect(s.pay(await entry(), { beforeSend: async () => Promise.reject(new Error('db down')) })).rejects.toThrow('db down');
    expect(r.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('caps the resource fee at 0.1 XLM', async () => {
    const r = fakeRpc();
    r.simulateTransaction.mockImplementation(async (tx) => (calledFunction(tx as never) === 'preflight' ? simSuccess() : simSuccess(undefined, '1000001')));
    expect(await service(r).precheck(await entry())).toMatchObject({ ok: false, result: 6 });
    r.simulateTransaction.mockImplementation(async () => simSuccess(undefined, '1000000'));
    expect(await service(r).precheck(await entry())).toBeNull();
  });

  it('submits from the relayer account and returns the ledger; the sequence advances locally', async () => {
    const r = fakeRpc();
    const s = service(r);
    const out = await s.pay(await entry());
    expect(out).toMatchObject({ ok: true, ledger: 777 });
    const sent = r.sendTransaction.mock.calls[0]![0] as unknown as { source: string; sequence: string; signatures: unknown[] };
    expect(sent.source).toBe(relayer.publicKey());
    expect(sent.sequence).toBe('101');
    expect(sent.signatures).toHaveLength(1);
    await s.pay(await entry());
    expect((r.sendTransaction.mock.calls[1]![0] as unknown as { sequence: string }).sequence).toBe('102');
    expect(r.getAccount).toHaveBeenCalledTimes(1);
  });

  it('on an enforcing simulation failure asks preflight and maps its error; nothing is sent', async () => {
    const r = fakeRpc();
    r.simulateTransaction.mockImplementation(async (tx) =>
      calledFunction(tx as never) === 'preflight' ? simError('HostError: Error(Contract, #4)') : simError('HostError: Error(Auth, InvalidAction)'),
    );
    const out = await service(r).pay(await entry());
    expect(out).toMatchObject({ ok: false, result: 3, reason: 'PayeeNotAllowed' });
    expect(r.sendTransaction).not.toHaveBeenCalled();
    const preflightTx = r.simulateTransaction.mock.calls[1]![0] as never;
    expect(calledFunction(preflightTx)).toBe('preflight');
  });

  it('maps a balance failure to 5 when preflight passes', async () => {
    const r = fakeRpc();
    r.simulateTransaction.mockImplementation(async (tx) =>
      calledFunction(tx as never) === 'preflight'
        ? simSuccess(nativeToScVal(1n, { type: 'i128' }))
        : simError('HostError: Error(Contract, #10) balance is not sufficient to spend'),
    );
    expect(await service(r).pay(await entry())).toMatchObject({ ok: false, result: 5, reason: 'InsufficientBalance' });
  });

  it('refuses a resource fee above the limit', async () => {
    const r = fakeRpc();
    r.simulateTransaction.mockImplementation(async (tx) => (calledFunction(tx as never) === 'preflight' ? simSuccess() : simSuccess(undefined, '20000000')));
    expect(await service(r).pay(await entry())).toMatchObject({ ok: false, result: 6 });
    expect(r.sendTransaction).not.toHaveBeenCalled();
  });

  it('maps an on-chain failure through preflight and keeps the hash', async () => {
    const r = fakeRpc();
    let n = 0;
    r.simulateTransaction.mockImplementation(async () => (n++ === 0 ? simSuccess() : simError('HostError: Error(Contract, #6)')));
    r.getTransaction.mockResolvedValue({ status: 'FAILED', ledger: 5 });
    const out = await service(r).pay(await entry());
    expect(out).toMatchObject({ ok: false, result: 2, reason: 'OverDailyLimit' });
    expect((out as { txHash?: string }).txHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('throws NetworkError on RPC failures and on a poll timeout (with the hash)', async () => {
    const r = fakeRpc();
    r.simulateTransaction.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(service(r).pay(await entry())).rejects.toBeInstanceOf(NetworkError);

    const r2 = fakeRpc();
    r2.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
    const err = await service(r2)
      .pay(await entry())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).txHash).toMatch(/^[0-9a-f]{64}$/);
    // The transaction's upper time bound (setTimeout(60)) comes with it.
    const ttl = (err as NetworkError).txExpiresAt!.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(50_000);
    expect(ttl).toBeLessThanOrEqual(61_000);
  });

  it('reads the status of an earlier transaction', async () => {
    const r = fakeRpc();
    const s = service(r);
    r.getTransaction.mockResolvedValueOnce({ status: 'SUCCESS', ledger: 9 });
    await expect(s.transactionStatus('h')).resolves.toEqual({ status: 'SUCCESS', ledger: 9 });
    r.getTransaction.mockResolvedValueOnce({ status: 'FAILED', ledger: 9 });
    await expect(s.transactionStatus('h')).resolves.toEqual({ status: 'FAILED' });
    r.getTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' });
    await expect(s.transactionStatus('h')).resolves.toEqual({ status: 'NOT_FOUND' });
    r.getTransaction.mockRejectedValueOnce(new Error('down'));
    await expect(s.transactionStatus('h')).rejects.toBeInstanceOf(NetworkError);
  });

  it('re-reads the sequence and retries once after a bad-sequence send error', async () => {
    const r = fakeRpc();
    r.sendTransaction
      .mockResolvedValueOnce({ status: 'ERROR', hash: 'h', errorResult: { toJSON: () => ({ result: 'tx_bad_seq' }) } } as never)
      .mockImplementation(async (tx: { hash(): Uint8Array }) => ({ status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') }));
    expect(await service(r).pay(await entry())).toMatchObject({ ok: true });
    expect(r.getAccount).toHaveBeenCalledTimes(2);
    expect(r.sendTransaction).toHaveBeenCalledTimes(2);
  });

  it('is disabled without RELAYER_SECRET', () => {
    const s = new RelayerService({ ...env, RELAYER_SECRET: undefined }, fakeRpc() as never, new RelayerSettings());
    expect(s.enabled).toBe(false);
  });
});
