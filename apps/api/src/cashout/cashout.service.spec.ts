import { HttpException } from '@nestjs/common';
import { Account, Asset, Keypair, Memo, Networks, Operation, rpc, TransactionBuilder } from '@stellar/stellar-sdk';
import type { AuditService } from '../audit/audit.service.js';
import type { Env } from '../config.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StellarRpc } from '../stellar/soroban.js';
import { CashoutAuth } from './cashout-auth.js';
import { CashoutService, CashoutSettings } from './cashout.service.js';
import type { GaianApi, GaianOrder } from './gaian.client.js';

const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = new Asset('USDC', ISSUER);
const OWNER = Keypair.random();
const STRANGER = Keypair.random();
const DEPOSIT = Keypair.random().publicKey();
const env = { STELLAR_NETWORK: 'testnet', USDC_ISSUER: ISSUER, APP_BASE_URL: 'https://app.example' } as Env;

function gaianTx(amount = '4.0689789') {
  return new TransactionBuilder(new Account(OWNER.publicKey(), '41'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: DEPOSIT, asset: USDC, amount }))
    .addMemo(Memo.text('memo1'))
    .setTimeout(180)
    .build();
}

function setup(o: { orderAmount?: string } = {}) {
  const unsigned = gaianTx(o.orderAmount);
  const order: GaianOrder = {
    orderId: 'o1',
    depositAddress: DEPOSIT,
    tokenAddress: `USDC:${ISSUER}`,
    settlementAmountBaseUnits: 40_689_789n,
    memo: 'memo1',
    encodedTransaction: unsigned.toXDR(),
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
  };
  const gaian = {
    userByWallet: vi.fn(async (a: string) => (a === OWNER.publicKey() ? { userId: 'u1', kycStatus: 'APPROVED' } : null)),
    user: vi.fn(),
    createUser: vi.fn(async () => 'u2'),
    addWallet: vi.fn(async () => undefined),
    kycUrl: vi.fn(async () => 'https://verify.example/s'),
    markets: vi.fn(async () => ({ VN: { status: 'APPROVED' as const } })),
    quote: vi.fn(async () => ({
      quoteId: 'q1',
      fiatAmount: 100000,
      fiatCurrency: 'VND',
      country: 'VN',
      settlementAmount: '4.0689789',
      exchangeRate: '1',
      protocolFeeUsd: '0',
      minimumFeeUsd: '0.19',
      beneficiary: { name: null, bank: null, account: null },
      expiresAt: order.expiresAt,
    })),
    placeOrder: vi.fn(async () => order),
    verify: vi.fn(async () => ({ status: 1, statusLabel: 'verified', reasonCode: null })),
    order: vi.fn(async () => ({ orderId: 'o1', status: 10, statusLabel: 'completed', transactionHash: null })),
  } satisfies GaianApi;

  const rows = new Map<string, Record<string, unknown>>();
  const prisma = {
    cashoutOrder: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row: Record<string, unknown> = { id: `id-${rows.size}`, submittedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        rows.set(row.gaianOrderId as string, row);
        return row;
      }),
      findUnique: vi.fn(async ({ where }: { where: { gaianOrderId: string } }) => rows.get(where.gaianOrderId) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...rows.values()].find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      findMany: vi.fn(async () => [...rows.values()]),
    },
  } as unknown as PrismaService;

  const server = {
    getAccount: vi.fn(async (a: string) => new Account(a, '41')),
    getLedgerEntries: vi.fn(async () => ({ entries: [], latestLedger: 1 })),
    sendTransaction: vi.fn(async () => ({ status: 'PENDING' })),
    getTransaction: vi.fn(async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 77 })),
  } as unknown as StellarRpc;
  const audit = { record: vi.fn(async () => undefined) } as unknown as AuditService;
  const settings = Object.assign(new CashoutSettings(), { pollTimeoutMs: 100, pollIntervalMs: 1, verifyIntervalMs: 1 });
  const svc = new CashoutService(env, server, gaian, prisma, audit, new CashoutAuth(), settings);
  return { svc, gaian, server, unsigned, rows };
}

async function errorOf(p: Promise<unknown>): Promise<Record<string, unknown>> {
  const e = await p.catch((x: unknown) => x);
  if (!(e instanceof HttpException)) throw new Error(`expected HttpException, got ${String(e)}`);
  return { status: e.getStatus(), ...(e.getResponse() as Record<string, unknown>) };
}

describe('CashoutService', () => {
  it('needs a session token', () => {
    const { svc } = setup();
    expect(() => svc.requireSession(undefined)).toThrow(HttpException);
    expect(() => svc.requireSession('Bearer nope')).toThrow(HttpException);
  });

  it('reports a missing trustline and links an unknown account to a new Gaian user', async () => {
    const { svc, gaian } = setup();
    const acc = await svc.account(STRANGER.publicKey());
    expect(acc).toMatchObject({ enabled: true, usdc: { accountExists: true, trustline: false, balance: null }, gaian: { linked: false } });
    await svc.link(STRANGER.publicKey());
    expect(gaian.createUser).toHaveBeenCalledOnce();
    expect(gaian.addWallet).toHaveBeenCalledWith('u2', STRANGER.publicKey());
  });

  it('places an order only from a quote of the same account', async () => {
    const { svc, gaian } = setup();
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    expect(await errorOf(svc.order(STRANGER.publicKey(), 'q1'))).toMatchObject({ status: 409, error: 'quote_expired' });
    const out = await svc.order(OWNER.publicKey(), 'q1');
    expect(out.order).toMatchObject({ orderId: 'o1', amount: '40689789', fiatAmount: '100000', fiatCurrency: 'VND', country: 'VN', status: 1 });
    expect(gaian.placeOrder).toHaveBeenCalledOnce();
    // Single use.
    expect(await errorOf(svc.order(OWNER.publicKey(), 'q1'))).toMatchObject({ status: 409 });
  });

  it("refuses Gaian's transaction when it does not match the order", async () => {
    const { svc, rows } = setup({ orderAmount: '5' });
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    expect(await errorOf(svc.order(OWNER.publicKey(), 'q1'))).toMatchObject({ status: 502, error: 'gaian_bad_order' });
    expect(rows.size).toBe(0);
  });

  it('refuses an order whose amount differs from the accepted quote', async () => {
    const { svc, gaian, rows } = setup();
    gaian.quote.mockResolvedValueOnce({ ...(await gaian.quote()), settlementAmount: '2' });
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    expect(await errorOf(svc.order(OWNER.publicKey(), 'q1'))).toMatchObject({ status: 502, error: 'gaian_bad_order' });
    expect(rows.size).toBe(0);
  });

  it('refuses to pay an order Gaian has ended', async () => {
    const { svc, rows, unsigned, server } = setup();
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    await svc.order(OWNER.publicKey(), 'q1');
    for (const r of rows.values()) Object.assign(r, { status: 22, statusLabel: 'cancelled' });
    const signed = TransactionBuilder.fromXDR(unsigned.toXDR(), Networks.TESTNET);
    signed.sign(OWNER);
    expect(await errorOf(svc.submit(OWNER.publicKey(), { kind: 'payment', orderId: 'o1', signedXdr: signed.toXDR() }))).toMatchObject({
      status: 409,
      error: 'order_closed',
    });
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it('submits the signed order payment, then has Gaian verify it', async () => {
    const { svc, gaian, server, unsigned } = setup();
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    await svc.order(OWNER.publicKey(), 'q1');

    expect(await errorOf(svc.submit(STRANGER.publicKey(), { kind: 'payment', orderId: 'o1', signedXdr: unsigned.toXDR() }))).toMatchObject({
      status: 404,
      error: 'unknown_order',
    });
    const other = gaianTx('1');
    other.sign(OWNER);
    expect(await errorOf(svc.submit(OWNER.publicKey(), { kind: 'payment', orderId: 'o1', signedXdr: other.toXDR() }))).toMatchObject({
      status: 400,
      error: 'invalid_tx',
    });

    const signed = TransactionBuilder.fromXDR(unsigned.toXDR(), Networks.TESTNET);
    signed.sign(OWNER);
    const res = await svc.submit(OWNER.publicKey(), { kind: 'payment', orderId: 'o1', signedXdr: signed.toXDR() });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'SUCCESS', ledger: 77, order: { status: 10, statusLabel: 'completed' } });
    expect(server.sendTransaction).toHaveBeenCalledOnce();
    expect(gaian.verify).toHaveBeenCalledWith('o1', Buffer.from(unsigned.hash()).toString('hex'));
  });

  it('asks Gaian again while verify is pending', async () => {
    const { svc, gaian, unsigned } = setup();
    gaian.verify.mockResolvedValueOnce({ status: 0, statusLabel: 'pending', reasonCode: null });
    await svc.quote(OWNER.publicKey(), { qrString: 'qr-string-1', amount: 100000 });
    await svc.order(OWNER.publicKey(), 'q1');
    const signed = TransactionBuilder.fromXDR(unsigned.toXDR(), Networks.TESTNET);
    signed.sign(OWNER);
    await svc.submit(OWNER.publicKey(), { kind: 'payment', orderId: 'o1', signedXdr: signed.toXDR() });
    expect(gaian.verify).toHaveBeenCalledTimes(2);
  });
});
