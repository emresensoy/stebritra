import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { DatahubRateLimits } from '../src/datahub/datahub.controller.js';
import { RelayerSettings } from '../src/datahub/relayer.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { STELLAR_RPC } from '../src/stellar/soroban.js';
import { calledFunction, makeEntry, randomContractId, simError, simSuccess, USDC } from './stellar-fixtures.js';

// Runs against a dedicated test database (setup-e2e.ts); truncates the device/data hub tables.
// The Soroban RPC is a fake: no network access.

const LATEST = 80_000;
const DATAHUB = Keypair.random().publicKey();
const RELAYER = Keypair.random();
const WALLET = randomContractId();
const OTHER_WALLET = randomContractId();
const TTN = 'heltec-ab02s';

function fakeRpc() {
  return {
    getLatestLedger: vi.fn(async () => ({ id: 'x', sequence: LATEST, protocolVersion: 23 })),
    getAccount: vi.fn(async (id: string) => ({ accountId: () => id, sequenceNumber: () => '500', incrementSequenceNumber() {} })),
    /** Default: every simulation succeeds. */
    simulateTransaction: vi.fn(async (_tx: unknown): Promise<rpc.Api.SimulateTransactionResponse> => simSuccess()),
    sendTransaction: vi.fn(async (tx: { hash(): Uint8Array }) => ({ status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') })),
    getTransaction: vi.fn(async (): Promise<unknown> => ({ status: 'SUCCESS', ledger: LATEST + 2 })),
  };
}
type FakeRpc = ReturnType<typeof fakeRpc>;

async function makeApp(env: Env, fake: FakeRpc): Promise<NestExpressApplication> {
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(STELLAR_RPC)
    .useValue(fake)
    .overrideProvider(RelayerSettings)
    .useValue(Object.assign(new RelayerSettings(), { pollIntervalMs: 5, pollTimeoutMs: 200 }))
    .compile();
  const app = mod.createNestApplication<NestExpressApplication>({ logger: ['error'] });
  await app.init();
  Object.assign(app.get(DatahubRateLimits), { quote: new RateLimiter(10_000, 60_000), relay: new RateLimiter(10_000, 60_000) });
  return app;
}

const baseEnv = (): Env => ({
  ...loadEnv(),
  APP_BASE_URL: 'https://app.test',
  USDC_CONTRACT_ID: USDC,
  DATAHUB_ACCOUNT: DATAHUB,
  RELAYER_SECRET: RELAYER.secret(),
  DATA_PRICE_STROOPS: 500_000n,
});

const record = (counter: number) => ({ ttnDeviceId: TTN, counter, lat: 38.423456, lon: 27.142987, fix: true, receivedAt: '2026-12-04T12:00:00.000Z' });

describe('data hub: quote, relay, records (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let fake: FakeRpc;
  let http: ReturnType<typeof request>;

  async function quote(wallet = WALLET) {
    const res = await http.post('/v1/data/quote').send({ wallet, kind: 'telemetry', bytes: 12 }).expect(200);
    return res.body as { invoiceId: string; payTo: string; token: string; amount: string; expiresAt: string };
  }
  const entryFor = (q: { payTo: string; amount: string }, extra: Partial<Parameters<typeof makeEntry>[0]> = {}) =>
    makeEntry({ wallet: WALLET, to: q.payTo, amount: BigInt(q.amount), expirationLedger: LATEST + 60, ...extra });

  beforeAll(async () => {
    fake = fakeRpc();
    app = await makeApp(baseEnv(), fake);
    prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe('TRUNCATE "DataRecord", "Invoice", "Device" CASCADE');
    await prisma.device.create({ data: { walletId: WALLET, ttnDeviceId: TTN, publicKey: '04' + 'ab'.repeat(64), name: 'HT-M2808 gateway' } });
    http = request(app.getHttpServer());
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "DataRecord", "Invoice", "Device" CASCADE');
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    const fresh = fakeRpc();
    for (const k of Object.keys(fresh) as (keyof FakeRpc)[]) fake[k].mockImplementation(fresh[k].getMockImplementation() as never);
  });

  describe('POST /v1/data/quote', () => {
    it('creates a 5-minute open invoice for a registered wallet, without the CSRF header', async () => {
      const t0 = Date.now();
      const q = await quote();
      expect(q).toMatchObject({ payTo: DATAHUB, token: USDC, amount: '500000' });
      const ttl = new Date(q.expiresAt).getTime() - t0;
      expect(ttl).toBeGreaterThan(299_000);
      expect(ttl).toBeLessThanOrEqual(301_000);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } });
      expect(inv).toMatchObject({ walletId: WALLET, status: 'open', amount: 500_000n, kind: 'telemetry', txHash: null });
    });

    it('answers 404 unknown_wallet and 400 on a bad body', async () => {
      const res = await http.post('/v1/data/quote').send({ wallet: OTHER_WALLET, kind: 'telemetry', bytes: 12 }).expect(404);
      expect(res.body).toEqual({ error: 'unknown_wallet' });
      await http.post('/v1/data/quote').send({ wallet: DATAHUB, kind: 'telemetry', bytes: 12 }).expect(400);
      await http.post('/v1/data/quote').send({ wallet: WALLET, kind: 'Bad Kind', bytes: 12 }).expect(400);
    });
  });

  describe('POST /v1/relay', () => {
    it('pays an invoice: enforcing simulation, signed submit, invoice paid, record stored', async () => {
      const q = await quote();
      const res = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(17) }).expect(200);
      expect(res.body).toEqual({ ok: true, txHash: expect.stringMatching(/^[0-9a-f]{64}$/), ledger: LATEST + 2, result: 0 });

      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
      const tx = fake.sendTransaction.mock.calls[0]![0] as unknown as { source: string; hash(): Uint8Array; signatures: unknown[] };
      expect(tx.source).toBe(RELAYER.publicKey());
      expect(tx.signatures).toHaveLength(1);
      expect(Buffer.from(tx.hash()).toString('hex')).toBe(res.body.txHash);

      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId }, include: { record: true } });
      expect(inv).toMatchObject({ status: 'paid', txHash: res.body.txHash });
      expect(inv.paidAt).toBeInstanceOf(Date);
      expect(inv.record).toMatchObject({ walletId: WALLET, counter: 17, fix: true, txHash: res.body.txHash, lat: 38.423456 });
      await expect(prisma.auditLog.count({ where: { action: 'datahub.relay_paid', entityId: WALLET } })).resolves.toBe(1);

      // The same invoice cannot be paid twice.
      const again = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(17) }).expect(409);
      expect(again.body).toEqual({ error: 'invoice_paid' });
      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('GET /v1/data lists paid records newest first with rounded coordinates', async () => {
      const q = await quote();
      await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(18) }).expect(200);
      const res = await http.get('/v1/data').query({ wallet: WALLET, limit: 1 }).expect(200);
      expect(res.body.records).toHaveLength(1);
      expect(res.body.records[0]).toMatchObject({ counter: 18, lat: 38.42, lon: 27.14, fix: true, amount: '500000', invoiceId: q.invoiceId });
      const all = await http.get('/v1/data').query({ wallet: WALLET }).expect(200);
      expect(all.body.records.map((r: { counter: number }) => r.counter)).toEqual([18, 17]);
      await http.get('/v1/data').query({ wallet: 'nope' }).expect(400);
      await http.get('/v1/data').query({ wallet: WALLET, limit: 1000 }).expect(400);
    });

    it('lets only one of two concurrent relays pay an invoice', async () => {
      const q = await quote();
      const [e1, e2] = [await entryFor(q), await entryFor(q)];
      const [a, b] = await Promise.all([
        http.post('/v1/relay').send({ authEntry: e1, invoiceId: q.invoiceId, record: record(19) }),
        http.post('/v1/relay').send({ authEntry: e2, invoiceId: q.invoiceId, record: record(19) }),
      ]);
      expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('refuses an expired invoice with 409 and marks it expired', async () => {
      const q = await quote();
      await prisma.invoice.update({ where: { id: q.invoiceId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(20) }).expect(409);
      expect(res.body).toEqual({ error: 'invoice_expired' });
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'expired' });
      expect(fake.simulateTransaction).not.toHaveBeenCalled();
    });

    it('refuses entries that do not match the invoice, are malformed, or come from unknown wallets', async () => {
      const q = await quote();
      const send = (authEntry: string, extra: object = {}) =>
        http.post('/v1/relay').send({ authEntry, invoiceId: q.invoiceId, record: record(21), ...extra });

      let res = await send(await entryFor(q, { amount: 500_001n })).expect(400);
      expect(res.body).toEqual({ error: 'invalid_entry', detail: expect.stringMatching(/amount/) });
      res = await send(await entryFor(q, { to: Keypair.random().publicKey() })).expect(400);
      expect(res.body.detail).toMatch(/payTo/);
      res = await send(await entryFor(q, { fn: 'burn' })).expect(400);
      expect(res.body).toMatchObject({ error: 'invalid_entry', detail: expect.stringMatching(/function must be transfer/) });
      res = await send(await entryFor(q, { expirationLedger: LATEST + 500 })).expect(400);
      expect(res.body.detail).toMatch(/120 ledgers/);
      res = await send(await entryFor(q, { wallet: OTHER_WALLET })).expect(404);
      expect(res.body).toEqual({ error: 'unknown_wallet' });
      res = await send(await entryFor(q), { record: { ...record(21), ttnDeviceId: 'someone-else' } }).expect(400);
      expect(res.body.detail).toMatch(/ttnDeviceId/);
      res = await send(await entryFor(q), { invoiceId: '00000000-0000-4000-8000-000000000000' }).expect(404);
      expect(res.body).toEqual({ error: 'unknown_invoice' });
      await send(await entryFor(q), { record: undefined }).expect(400); // record required with invoiceId

      expect(fake.simulateTransaction).not.toHaveBeenCalled();
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'open' });
    });

    it('"hacked firmware": no invoice, chain rejects, preflight gives the reason (422), nothing is sent', async () => {
      fake.simulateTransaction.mockImplementation(async (tx) =>
        calledFunction(tx as never) === 'preflight' ? simError('HostError: Error(Contract, #4)') : simError('HostError: Error(Auth, InvalidAction)'),
      );
      const attacker = Keypair.random().publicKey();
      const authEntry = await makeEntry({ wallet: WALLET, to: attacker, amount: 500_000_000n, expirationLedger: LATEST + 60 });
      const res = await http.post('/v1/relay').send({ authEntry }).expect(422);
      expect(res.body).toEqual({ ok: false, result: 3, reason: 'PayeeNotAllowed' });
      expect(fake.sendTransaction).not.toHaveBeenCalled();
    });

    it('answers 502 network when the RPC fails', async () => {
      const q = await quote();
      fake.getLatestLedger.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const res = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(22) }).expect(502);
      expect(res.body).toEqual({ error: 'network' });
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'open', txHash: null });
    });

    describe('pending invoices (sent, not confirmed within 30 s)', () => {
      /** Relays a fresh entry for the quote and expects `status` (and `body` if given). */
      async function relayFor(q: { invoiceId: string; payTo: string; amount: string }, counter: number, status: number, body?: object) {
        const authEntry = await entryFor(q);
        const req = http.post('/v1/relay').send({ authEntry, invoiceId: q.invoiceId, record: record(counter) });
        return body === undefined ? req.expect(status) : req.expect(status, body);
      }

      /** A quote whose first relay timed out: 502 with the hash, invoice pending. */
      async function pendingQuote(counter: number) {
        const q = await quote();
        fake.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
        const res = await relayFor(q, counter, 502);
        expect(res.body).toEqual({ error: 'network', txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } });
        expect(inv).toMatchObject({ status: 'pending', txHash: res.body.txHash });
        expect(inv.txExpiresAt!.getTime()).toBeGreaterThan(Date.now());
        vi.clearAllMocks();
        return { q, txHash: res.body.txHash as string };
      }

      it('a timeout stores the hash with status pending; while it may still land: 409 invoice_pending, nothing sent', async () => {
        const { q, txHash } = await pendingQuote(30);
        fake.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
        const res = await relayFor(q, 30, 409);
        expect(res.body).toEqual({ error: 'invoice_pending', txHash });
        expect(fake.getTransaction).toHaveBeenCalledWith(txHash);
        expect(fake.simulateTransaction).not.toHaveBeenCalled();
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      });

      it('the stored transaction landed: paid with that hash and the record, 200, nothing sent', async () => {
        const { q, txHash } = await pendingQuote(31);
        fake.getTransaction.mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 7 });
        const res = await relayFor(q, 31, 200);
        expect(res.body).toEqual({ ok: true, txHash, ledger: LATEST + 7, result: 0 });
        expect(fake.sendTransaction).not.toHaveBeenCalled();
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId }, include: { record: true } });
        expect(inv).toMatchObject({ status: 'paid', txHash });
        expect(inv.record).toMatchObject({ counter: 31, txHash });
        await relayFor(q, 31, 409, { error: 'invoice_paid' });
      });

      it('the stored transaction failed: back to open and paid with a new transaction', async () => {
        const { q, txHash } = await pendingQuote(32);
        fake.getTransaction.mockResolvedValueOnce({ status: 'FAILED', ledger: LATEST + 3 }).mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 9 });
        const res = await relayFor(q, 32, 200);
        expect(res.body).toMatchObject({ ok: true, ledger: LATEST + 9 });
        expect(res.body.txHash).not.toBe(txHash);
        expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'paid', txHash: res.body.txHash });
      });

      it('unknown after its time bound: back to open and paid with a new transaction', async () => {
        const { q, txHash } = await pendingQuote(33);
        await prisma.invoice.update({ where: { id: q.invoiceId }, data: { txExpiresAt: new Date(Date.now() - 60_000) } });
        fake.getTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' }).mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 4 });
        const res = await relayFor(q, 33, 200);
        expect(res.body.txHash).not.toBe(txHash);
        expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
      });

      it('reopened but the quote has expired meanwhile: 409 invoice_expired, nothing sent', async () => {
        const { q } = await pendingQuote(34);
        await prisma.invoice.update({
          where: { id: q.invoiceId },
          data: { txExpiresAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1000) },
        });
        fake.getTransaction.mockResolvedValue({ status: 'FAILED', ledger: 1 });
        await relayFor(q, 34, 409, { error: 'invoice_expired' });
        expect(fake.sendTransaction).not.toHaveBeenCalled();
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'expired', txHash: null });
      });

      it('RPC down while checking the stored transaction: 502 with that hash, still pending', async () => {
        const { q, txHash } = await pendingQuote(35);
        fake.getTransaction.mockRejectedValue(new Error('ECONNRESET'));
        await relayFor(q, 35, 502, { error: 'network', txHash });
        expect(fake.sendTransaction).not.toHaveBeenCalled();
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'pending', txHash });
      });

      it('a send that errors at the transport is pending too', async () => {
        const q = await quote();
        fake.sendTransaction.mockRejectedValueOnce(new Error('socket hang up'));
        const res = await relayFor(q, 36, 502);
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'pending', txHash: res.body.txHash });
      });
    });

    it('rate-limits quote and relay per IP', async () => {
      Object.assign(app.get(DatahubRateLimits), { quote: new RateLimiter(1, 60_000), relay: new RateLimiter(0, 60_000) });
      try {
        await quote();
        const res = await http.post('/v1/data/quote').send({ wallet: WALLET, kind: 'telemetry', bytes: 12 }).expect(429);
        expect(res.body).toEqual({ error: 'rate_limited' });
        await http.post('/v1/relay').send({ authEntry: 'x' }).expect(429);
      } finally {
        Object.assign(app.get(DatahubRateLimits), { quote: new RateLimiter(10_000, 60_000), relay: new RateLimiter(10_000, 60_000) });
      }
    });
  });

  it('answers 503 relay_disabled without RELAYER_SECRET (quotes still work)', async () => {
    const other = await makeApp({ ...baseEnv(), RELAYER_SECRET: undefined }, fakeRpc());
    try {
      const h = request(other.getHttpServer());
      await h.post('/v1/data/quote').send({ wallet: WALLET, kind: 'telemetry', bytes: 12 }).expect(200);
      const res = await h.post('/v1/relay').send({ authEntry: 'AAAA' }).expect(503);
      expect(res.body).toEqual({ error: 'relay_disabled' });
    } finally {
      await other.close();
    }
  });
});
