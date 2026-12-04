import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { newP256Key, p256Sign, randomContractId, simError, simSuccess } from '../../test/stellar-fixtures.js';
import type { Env } from '../config.js';
import { DeclinedService, declinedPreimage } from './declined.service.js';
import { verifyDeviceSignature } from './entry-validation.js';
import { NetworkError, RelayerService, RelayerSettings } from './relayer.service.js';

const WALLET = randomContractId();
const PAYEE = Keypair.random().publicKey();
const INVOICE = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

describe('declined report signature', () => {
  const device = newP256Key();
  const keyHex = device.publicKeySec1.toString('hex');

  it('is over sha256("stebritra/declined/v1:" + invoiceId + ":" + counter), the digest the gateway signs', () => {
    const pre = declinedPreimage(INVOICE, 17);
    expect(pre.toString('utf8')).toBe(`stebritra/declined/v1:${INVOICE}:17`);
    expect(declinedPreimage(INVOICE, 0).toString('utf8')).toBe(`stebritra/declined/v1:${INVOICE}:0`);
    // Never a Soroban HashIdPreimage: those start with a 4-byte envelope type 00 00 00 xx.
    expect(pre.subarray(0, 3).equals(Buffer.alloc(3))).toBe(false);
  });

  it('accepts a low-S P-256 signature of the device key, and nothing else', () => {
    const sig = Buffer.from(p256Sign(device.privateKey, declinedPreimage(INVOICE, 17)));
    expect(verifyDeviceSignature(keyHex, declinedPreimage(INVOICE, 17), sig)).toBe(true);
    // Another invoice, another key, the high-S twin, a short signature, a bad key.
    expect(verifyDeviceSignature(keyHex, declinedPreimage(INVOICE.replace('6f', '7f'), 17), sig)).toBe(false);
    expect(verifyDeviceSignature(keyHex, declinedPreimage(INVOICE, 18), sig)).toBe(false);
    expect(verifyDeviceSignature(newP256Key().publicKeySec1.toString('hex'), declinedPreimage(INVOICE, 17), sig)).toBe(false);
    const s = BigInt('0x' + sig.subarray(32).toString('hex'));
    const high = Buffer.concat([sig.subarray(0, 32), Buffer.from((P256_N - s).toString(16).padStart(64, '0'), 'hex')]);
    expect(verifyDeviceSignature(keyHex, declinedPreimage(INVOICE, 17), high)).toBe(false);
    expect(verifyDeviceSignature(keyHex, declinedPreimage(INVOICE, 17), sig.subarray(0, 63))).toBe(false);
    expect(verifyDeviceSignature('04abcd', declinedPreimage(INVOICE, 17), sig)).toBe(false);
  });

  it('accepts an Ed25519 signature over the 32-byte digest', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');
    const digest = createHash('sha256').update(declinedPreimage(INVOICE, 17)).digest();
    const sig = sign(null, digest, privateKey);
    expect(verifyDeviceSignature(raw, declinedPreimage(INVOICE, 17), sig)).toBe(true);
    expect(verifyDeviceSignature(raw, declinedPreimage(INVOICE, 17), sign(null, declinedPreimage(INVOICE, 17), privateKey))).toBe(false);
    expect(verifyDeviceSignature(Buffer.alloc(32, 1).toString('hex'), declinedPreimage(INVOICE, 17), sig)).toBe(false);
  });
});

describe('RelayerService.preflightOrThrow', () => {
  const env = { STELLAR_NETWORK: 'testnet', RELAYER_SECRET: Keypair.random().secret() } as Env;
  const make = (simulateTransaction: () => Promise<rpc.Api.SimulateTransactionResponse>) =>
    new RelayerService(env, { simulateTransaction: vi.fn(simulateTransaction) } as never, new RelayerSettings());

  it('null when preflight passes, the simulation error when it fails, NetworkError when the RPC fails', async () => {
    await expect(make(async () => simSuccess()).preflightOrThrow(WALLET, PAYEE, 1n)).resolves.toBeNull();
    await expect(make(async () => simError('HostError: Error(Contract, #6)')).preflightOrThrow(WALLET, PAYEE, 1n)).resolves.toMatch(/#6/);
    const down = make(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(down.preflightOrThrow(WALLET, PAYEE, 1n)).rejects.toBeInstanceOf(NetworkError);
    // The relay's lenient variant still treats an unavailable preflight as "no verdict".
    await expect(down.preflight(WALLET, PAYEE, 1n)).resolves.toBeNull();
  });
});

describe('DeclinedService.report', () => {
  const device = newP256Key();
  const keyHex = device.publicKeySec1.toString('hex');
  const signature = Buffer.from(p256Sign(device.privateKey, declinedPreimage(INVOICE, 17))).toString('hex');

  function setup(
    o: { invoice?: object | null; prior?: object | null; preflight?: () => Promise<string | null>; device?: object | null; walletLimited?: boolean } = {},
  ) {
    const invoice =
      o.invoice === null
        ? null
        : { id: INVOICE, walletId: WALLET, payTo: PAYEE, amount: 500_000n, status: 'open', expiresAt: new Date(Date.now() + 60_000), ...o.invoice };
    const prisma = {
      invoice: { findUnique: vi.fn(async () => invoice), updateMany: vi.fn(async () => ({ count: 1 })) },
      relayAttempt: { findFirst: vi.fn(async () => o.prior ?? null) },
    };
    const devices = { findByWallet: vi.fn(async () => (o.device === null ? null : { walletId: WALLET, publicKey: keyHex, ...o.device })) };
    const relayer = { preflightOrThrow: vi.fn(o.preflight ?? (async () => 'HostError: Error(Contract, #6)')) };
    const attempts = { record: vi.fn(async () => true) };
    const limits = { declinedWallet: { consume: vi.fn(() => !o.walletLimited) } };
    const svc = new DeclinedService(prisma as never, devices as never, relayer as never, attempts as never, limits as never);
    return { svc, prisma, relayer, attempts, limits };
  }
  const input = { invoiceId: INVOICE, counter: 17, signature };

  async function status(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
    try {
      await p;
    } catch (e) {
      if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
      throw e;
    }
    throw new Error('did not throw');
  }

  it('re-checks preflight and stores the refusal as a relay attempt without a tx hash', async () => {
    const t = setup();
    await expect(t.svc.report(input)).resolves.toEqual({ result: 2, reason: 'OverDailyLimit' });
    expect(t.relayer.preflightOrThrow).toHaveBeenCalledWith(WALLET, PAYEE, 500_000n);
    expect(t.attempts.record).toHaveBeenCalledWith({
      walletId: WALLET,
      to: PAYEE,
      amount: 500_000n,
      result: 2,
      reason: 'OverDailyLimit',
      invoiceId: INVOICE,
      counter: 17,
      txHash: null,
    });
    expect(t.prisma.invoice.updateMany).not.toHaveBeenCalled();
    // The earlier-report lookup uses the (walletId, …) index; the per-wallet limit is by wallet.
    expect(t.prisma.relayAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { walletId: WALLET, invoiceId: INVOICE } }));
    expect(t.limits.declinedWallet.consume).toHaveBeenCalledWith(`wallet:${WALLET}`);
  });

  it('maps every wallet policy refusal like the relay does', async () => {
    for (const [code, result, reason] of [
      [5, 1, 'OverPerTxLimit'],
      [6, 2, 'OverDailyLimit'],
      [4, 3, 'PayeeNotAllowed'],
      [8, 4, 'KeyRevoked'],
    ] as const) {
      const t = setup({ preflight: async () => `HostError: Error(Contract, #${code})` });
      await expect(t.svc.report(input)).resolves.toEqual({ result, reason });
    }
  });

  it('409 not_declined for any failure that is not a wallet policy refusal; nothing stored', async () => {
    for (const err of [
      'HostError: Error(Contract, #7)',
      'HostError: Error(Contract, #10)',
      'contract state is archived (restore needed)',
      'simulation returned no result',
      'HostError: Error(Auth, InvalidAction)',
      'HostError: Error(Budget, ExceededLimit)',
    ]) {
      const t = setup({ preflight: async () => err });
      expect(await status(t.svc.report(input))).toEqual({ status: 409, body: { error: 'not_declined' } });
      expect(t.attempts.record).not.toHaveBeenCalled();
    }
  });

  it('429 over the per-wallet limit: nothing looked up, simulated or stored', async () => {
    const t = setup({ walletLimited: true });
    expect(await status(t.svc.report(input))).toEqual({ status: 429, body: { error: 'rate_limited' } });
    expect(t.prisma.relayAttempt.findFirst).not.toHaveBeenCalled();
    expect(t.relayer.preflightOrThrow).not.toHaveBeenCalled();
    expect(t.attempts.record).not.toHaveBeenCalled();
  });

  it('is idempotent: a stored refusal for the invoice is returned without a new check or row', async () => {
    const t = setup({ prior: { result: 3, reason: 'PayeeNotAllowed' } });
    await expect(t.svc.report(input)).resolves.toEqual({ result: 3, reason: 'PayeeNotAllowed' });
    expect(t.relayer.preflightOrThrow).not.toHaveBeenCalled();
    expect(t.attempts.record).not.toHaveBeenCalled();
  });

  it('refuses a bad signature (400) before any lookup of earlier reports or the chain', async () => {
    const t = setup();
    const other = Buffer.from(p256Sign(newP256Key().privateKey, declinedPreimage(INVOICE, 17))).toString('hex');
    const otherCounter = Buffer.from(p256Sign(device.privateKey, declinedPreimage(INVOICE, 18))).toString('hex');
    for (const sig of [other, otherCounter, '00'.repeat(64)]) {
      expect(await status(t.svc.report({ ...input, signature: sig }))).toEqual({ status: 400, body: { error: 'bad_signature' } });
    }
    expect(t.prisma.relayAttempt.findFirst).not.toHaveBeenCalled();
    expect(t.relayer.preflightOrThrow).not.toHaveBeenCalled();
    expect(t.limits.declinedWallet.consume).not.toHaveBeenCalled();
  });

  it('404 for an unknown invoice or wallet', async () => {
    expect(await status(setup({ invoice: null }).svc.report(input))).toEqual({ status: 404, body: { error: 'unknown_invoice' } });
    expect(await status(setup({ device: null }).svc.report(input))).toEqual({ status: 404, body: { error: 'unknown_wallet' } });
  });

  it('409 for an invoice that is not open; an expired one is marked expired', async () => {
    const expired = setup({ invoice: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await status(expired.svc.report(input))).toEqual({ status: 409, body: { error: 'invoice_expired' } });
    expect(expired.prisma.invoice.updateMany).toHaveBeenCalledWith({ where: { id: INVOICE, status: 'open' }, data: { status: 'expired' } });
    for (const s of ['paid', 'pending'] as const) {
      const t = setup({ invoice: { status: s } });
      expect(await status(t.svc.report(input))).toEqual({ status: 409, body: { error: `invoice_${s}` } });
      expect(t.relayer.preflightOrThrow).not.toHaveBeenCalled();
    }
  });

  it('409 not_declined when preflight passes now; 503 when the RPC fails; nothing stored', async () => {
    const passes = setup({ preflight: async () => null });
    expect(await status(passes.svc.report(input))).toEqual({ status: 409, body: { error: 'not_declined' } });
    expect(passes.attempts.record).not.toHaveBeenCalled();
    const down = setup({
      preflight: async () => {
        throw new NetworkError('preflight: ECONNREFUSED');
      },
    });
    expect(await status(down.svc.report(input))).toEqual({ status: 503, body: { error: 'rpc_unavailable' } });
    expect(down.attempts.record).not.toHaveBeenCalled();
  });
});
