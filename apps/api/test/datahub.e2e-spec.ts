import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { DatahubService, MAX_OPEN_INVOICES } from '../src/datahub/datahub.service.js';
import { DatahubRateLimits } from '../src/datahub/rate-limits.js';
import { RelayerSettings } from '../src/datahub/relayer.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { STELLAR_RPC } from '../src/stellar/soroban.js';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { calledFunction, invocation, makeEntry, newP256Key, p256Sign, randomContractId, simError, simSuccess, USDC } from './stellar-fixtures.js';

// Runs against a dedicated test database (setup-e2e.ts); truncates the device/data hub tables.
// The Soroban RPC is a fake: no network access.

const LATEST = 80_000;
const DATAHUB = Keypair.random().publicKey();
const RELAYER = Keypair.random();
const WALLET = randomContractId();
const OTHER_WALLET = randomContractId();
const TTN = 'heltec-ab02s';
/** The device's software P-256 key (stands in for the ATECC608A); the relay checks its signatures. */
const DEVICE = newP256Key();
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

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
    .useValue(Object.assign(new RelayerSettings(), { pollIntervalMs: 5, pollTimeoutMs: 200, sweepIntervalMs: 0 }))
    .compile();
  const app = mod.createNestApplication<NestExpressApplication>({ logger: ['error'] });
  await app.init();
  resetLimits(app);
  return app;
}

function resetLimits(app: NestExpressApplication) {
  const big = () => new RateLimiter(10_000, 60_000);
  Object.assign(app.get(DatahubRateLimits), { quote: big(), relay: big(), relayWallet: big(), declined: big(), declinedWallet: big(), data: big() });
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

let lastIssued = 0;
/** A quote request signed like the gateway does (D-027); `issuedAt` strictly increases. */
function quoteReq(wallet = WALLET, key = DEVICE.privateKey, issuedAt = (lastIssued = Math.max(Date.now(), lastIssued + 1))) {
  const signature = Buffer.from(p256Sign(key, Buffer.from(`stebritra/quote/v1:${wallet}:telemetry:12:${issuedAt}`, 'utf8'))).toString('hex');
  return { wallet, kind: 'telemetry', bytes: 12, issuedAt, signature };
}

describe('data hub: quote, relay, records (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let fake: FakeRpc;
  let http: ReturnType<typeof request>;

  async function quote(wallet = WALLET, key = DEVICE.privateKey) {
    const res = await http.post('/v1/data/quote').send(quoteReq(wallet, key)).expect(200);
    return res.body as { invoiceId: string; payTo: string; token: string; amount: string; expiresAt: string };
  }
  const entryFor = (q: { payTo: string; amount: string }, extra: Partial<Parameters<typeof makeEntry>[0]> = {}) =>
    makeEntry({ wallet: WALLET, to: q.payTo, amount: BigInt(q.amount), expirationLedger: LATEST + 60, p256Key: DEVICE.privateKey, ...extra });

  beforeAll(async () => {
    fake = fakeRpc();
    app = await makeApp(baseEnv(), fake);
    prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe('TRUNCATE "DataRecord", "Invoice", "Device" CASCADE');
    await prisma.device.create({ data: { walletId: WALLET, ttnDeviceIds: [TTN, 'second-sensor'], publicKey: DEVICE.publicKeySec1.toString('hex'), name: 'HT-M2808 gateway' } });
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
      const res = await http.post('/v1/data/quote').send(quoteReq(OTHER_WALLET)).expect(404);
      expect(res.body).toEqual({ error: 'unknown_wallet' });
      await http.post('/v1/data/quote').send(quoteReq(DATAHUB)).expect(400);
      await http.post('/v1/data/quote').send({ ...quoteReq(), kind: 'Bad Kind' }).expect(400);
      await http.post('/v1/data/quote').send({ wallet: WALLET, kind: 'telemetry', bytes: 12 }).expect(400); // unsigned
    });

    it('opens an invoice only for a fresh request signed by the device (D-027)', async () => {
      const stranger = newP256Key().privateKey;
      expect((await http.post('/v1/data/quote').send(quoteReq(WALLET, stranger)).expect(400)).body).toEqual({ error: 'bad_signature' });
      const tampered = { ...quoteReq(), bytes: 13 };
      expect((await http.post('/v1/data/quote').send(tampered).expect(400)).body).toEqual({ error: 'bad_signature' });
      const old = quoteReq(WALLET, DEVICE.privateKey, Date.now() - 61_000);
      expect((await http.post('/v1/data/quote').send(old).expect(400)).body.error).toBe('invalid_quote');
      const once = quoteReq();
      await http.post('/v1/data/quote').send(once).expect(200);
      expect((await http.post('/v1/data/quote').send(once).expect(409)).body).toEqual({ error: 'quote_replayed' });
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
      expect(again.body).toEqual({ error: 'invoice_paid', txHash: res.body.txHash });
      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('GET /v1/data lists paid records newest first with rounded coordinates (any of the wallet’s sensors)', async () => {
      const q = await quote();
      await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: { ...record(18), ttnDeviceId: 'second-sensor' } }).expect(200);
      const res = await http.get('/v1/data').query({ wallet: WALLET, limit: 1 }).expect(200);
      expect(res.body.records).toHaveLength(1);
      expect(res.body.records[0]).toMatchObject({ ttnDeviceId: 'second-sensor', counter: 18, lat: 38.42, lon: 27.14, fix: true, amount: '500000', invoiceId: q.invoiceId });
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
      const [paid, refused] = a.status === 200 ? [a, b] : [b, a];
      expect(['invoice_paid', 'invoice_pending']).toContain(refused.body.error);
      expect(refused.body.txHash).toBe(paid.body.txHash);
      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(prisma.dataRecord.count({ where: { invoiceId: q.invoiceId } })).resolves.toBe(1);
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
      const authEntry = await makeEntry({ wallet: WALLET, to: attacker, amount: 500_000_000n, expirationLedger: LATEST + 60, p256Key: DEVICE.privateKey });
      const res = await http.post('/v1/relay').send({ authEntry }).expect(422);
      expect(res.body).toEqual({ ok: false, result: 3, reason: 'PayeeNotAllowed' });
      expect(fake.sendTransaction).not.toHaveBeenCalled();
      // Anyone can resend the public entry: same answer, but the owner's activity gets one row only.
      await http.post('/v1/relay').send({ authEntry }).expect(422);
      await expect(prisma.relayAttempt.count({ where: { walletId: WALLET, to: attacker } })).resolves.toBe(1);
    });

    it('without an invoice, a payment the wallet would allow is not sent (no sponsored fee)', async () => {
      const authEntry = await makeEntry({ wallet: WALLET, to: Keypair.random().publicKey(), amount: 1n, expirationLedger: LATEST + 60, p256Key: DEVICE.privateKey });
      const res = await http.post('/v1/relay').send({ authEntry }).expect(400);
      expect(res.body.error).toBe('invoice_required');
      expect(fake.sendTransaction).not.toHaveBeenCalled();
    });

    describe('device signature (checked off-chain before any simulation)', () => {
      /** Rebuilds an entry with new credentials signature and/or root invocation. */
      function rebuild(b64: string, o: { signature?: (sig: Buffer) => Buffer; amount?: bigint }): string {
        const e = xdr.SorobanAuthorizationEntry.fromXDR(b64, 'base64');
        if (e.credentials.type !== 'sorobanCredentialsAddress') throw new Error('expected address credentials');
        const c = e.credentials.address;
        if (c.signature.type !== 'scvBytes') throw new Error('unsigned');
        const sig = Buffer.from(c.signature.bytes.value);
        const creds = new xdr.SorobanAddressCredentials({
          address: c.address,
          nonce: c.nonce,
          signatureExpirationLedger: c.signatureExpirationLedger,
          signature: xdr.ScVal.scvBytes(o.signature ? o.signature(sig) : sig),
        });
        let root = e.rootInvocation;
        if (o.amount !== undefined) {
          const f = root.function;
          if (f.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('not a call');
          const [from, to] = f.contractFn.args;
          root = invocation(USDC, 'transfer', [from!, to!, nativeToScVal(o.amount, { type: 'i128' })]);
        }
        return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(creds), rootInvocation: root }).toXDR('base64');
      }
      const highS = (sig: Buffer) => {
        const s = BigInt('0x' + sig.subarray(32).toString('hex'));
        return Buffer.concat([sig.subarray(0, 32), Buffer.from((P256_N - s).toString(16).padStart(64, '0'), 'hex')]);
      };

      it('refuses a wrong key, a high-S signature, a tampered amount and a zero signature with 400 bad_signature', async () => {
        const q = await quote();
        const good = await entryFor(q);
        const bad = [
          await entryFor(q, { p256Key: newP256Key().privateKey }),
          rebuild(good, { signature: highS }),
          rebuild(good, { amount: BigInt(q.amount) - 1n }),
          await entryFor(q, { p256Key: undefined, signature: new Uint8Array(64) }),
          // Without an invoice too ("hacked firmware" with a forged signature).
          await makeEntry({ wallet: WALLET, to: Keypair.random().publicKey(), amount: 500_000_000n, expirationLedger: LATEST + 60 }),
        ];
        const attemptsBefore = await prisma.relayAttempt.count();
        for (const authEntry of bad.slice(0, 4)) {
          const res = await http.post('/v1/relay').send({ authEntry, invoiceId: q.invoiceId, record: record(60) }).expect(400);
          expect(res.body).toEqual({ error: 'invalid_entry', detail: 'bad_signature' });
        }
        const noInvoice = await http.post('/v1/relay').send({ authEntry: bad[4] }).expect(400);
        expect(noInvoice.body).toEqual({ error: 'invalid_entry', detail: 'bad_signature' });
        expect(fake.simulateTransaction).not.toHaveBeenCalled();
        await expect(prisma.relayAttempt.count()).resolves.toBe(attemptsBefore);

        // The untouched entry still pays.
        await http.post('/v1/relay').send({ authEntry: good, invoiceId: q.invoiceId, record: record(60) }).expect(200);
      });
    });

    it('answers 502 network when the RPC fails', async () => {
      const q = await quote();
      fake.getLatestLedger.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const res = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(22) }).expect(502);
      expect(res.body).toEqual({ error: 'network' });
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'open', txHash: null });
    });

    describe('pending invoices (marked before sending; unconfirmed after 30 s)', () => {
      /** Relays `authEntry` (default: a fresh one) for the quote and expects `status` (and `body`). */
      async function relayFor(
        q: { invoiceId: string; payTo: string; amount: string },
        counter: number,
        status: number,
        body?: object,
        authEntry?: string,
      ) {
        const req = http.post('/v1/relay').send({ authEntry: authEntry ?? (await entryFor(q)), invoiceId: q.invoiceId, record: record(counter) });
        return body === undefined ? req.expect(status) : req.expect(status, body);
      }

      /** A quote whose first relay timed out: 502 with the hash, invoice pending with entry and record. */
      async function pendingQuote(counter: number) {
        const q = await quote();
        const authEntry = await entryFor(q);
        fake.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
        const res = await relayFor(q, counter, 502, undefined, authEntry);
        expect(res.body).toEqual({ error: 'network', txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } });
        expect(inv).toMatchObject({ status: 'pending', txHash: res.body.txHash, entryHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(inv.pendingRecord).toMatchObject({ counter, ttnDeviceId: TTN });
        expect(inv.txExpiresAt!.getTime()).toBeGreaterThan(Date.now());
        vi.clearAllMocks();
        return { q, txHash: res.body.txHash as string, authEntry };
      }

      it('a timeout leaves it pending; while the tx may still land: 409 invoice_pending, nothing sent', async () => {
        const { q, txHash } = await pendingQuote(30);
        fake.getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
        const res = await relayFor(q, 30, 409);
        expect(res.body).toEqual({ error: 'invoice_pending', txHash });
        expect(fake.getTransaction).toHaveBeenCalledWith(txHash);
        expect(fake.simulateTransaction).not.toHaveBeenCalled();
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      });

      it('the stored tx landed: paid with the stored record; 200 only for the same entry, else 409 invoice_paid', async () => {
        const { q, txHash, authEntry } = await pendingQuote(31);
        fake.getTransaction.mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 7 });
        // A different entry with a forged record: the invoice settles with the stored record, no 200.
        await relayFor(q, 999, 409, { error: 'invoice_paid', txHash });
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId }, include: { record: true } });
        expect(inv).toMatchObject({ status: 'paid', txHash, pendingRecord: null });
        expect(inv.record).toMatchObject({ counter: 31, txHash });
        // The gateway's retry with the same entry gets the stored hash.
        const res = await relayFor(q, 31, 200, undefined, authEntry);
        expect(res.body).toEqual({ ok: true, txHash, ledger: LATEST + 7, result: 0 });
        expect(fake.simulateTransaction).not.toHaveBeenCalled();
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      });

      it('concurrent settlements of a landed tx (relays and the sweep) never answer 500', async () => {
        const { q, txHash } = await pendingQuote(33);
        fake.getTransaction.mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 7 });
        const svc = app.get(DatahubService);
        const [r1, r2, r3, swept] = await Promise.all([
          relayFor(q, 33, 409),
          relayFor(q, 33, 409),
          relayFor(q, 33, 409),
          svc.sweepPending(),
        ]);
        for (const r of [r1, r2, r3]) expect(r.body).toEqual({ error: 'invoice_paid', txHash });
        expect(swept.errors).toBe(0);
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId }, include: { record: true } });
        expect(inv).toMatchObject({ status: 'paid', txHash });
        expect(inv.record).toMatchObject({ counter: 33, txHash });
        const audits = await prisma.auditLog.findMany({ where: { action: 'datahub.relay_paid', entityId: WALLET } });
        expect(audits.filter((x) => (x.data as { txHash?: string }).txHash === txHash)).toHaveLength(1);
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      });

      it('the stored tx failed: back to open and paid with a new transaction', async () => {
        const { q, txHash } = await pendingQuote(32);
        fake.getTransaction.mockResolvedValueOnce({ status: 'FAILED', ledger: LATEST + 3 }).mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 9 });
        const res = await relayFor(q, 32, 200);
        expect(res.body).toMatchObject({ ok: true, ledger: LATEST + 9 });
        expect(res.body.txHash).not.toBe(txHash);
        expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'paid', txHash: res.body.txHash });
      });

      it('unknown after its time bound: back to open and paid with a new transaction', async () => {
        const { q, txHash } = await pendingQuote(39);
        await prisma.invoice.update({ where: { id: q.invoiceId }, data: { txExpiresAt: new Date(Date.now() - 60_000) } });
        fake.getTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' }).mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 4 });
        const res = await relayFor(q, 39, 200);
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

      it('RPC down while checking the stored tx: 502 with that hash, still pending', async () => {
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

      it('a send the RPC refuses (ERROR) reopens the invoice: 422, open, no hash', async () => {
        const q = await quote();
        fake.sendTransaction.mockResolvedValueOnce({ status: 'ERROR', hash: 'x', errorResult: { toJSON: () => ({ result: 'tx_insufficient_fee' }) } } as never);
        const res = await relayFor(q, 37, 422);
        expect(res.body).toMatchObject({ ok: false, result: 6 });
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({
          status: 'open',
          txHash: null,
          entryHash: null,
          pendingRecord: null,
        });
      });

      it('settlement failure after a confirmed payment: 500 with the hash, invoice still pending, the sweep settles it', async () => {
        const q = await quote();
        const spy = vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('db down'));
        const res = await relayFor(q, 38, 500);
        spy.mockRestore();
        expect(res.body).toEqual({ error: 'not_recorded', txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
        await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'pending', txHash: res.body.txHash });

        fake.getTransaction.mockResolvedValue({ status: 'SUCCESS', ledger: LATEST + 11 });
        const swept = await app.get(DatahubService).sweepPending();
        expect(swept.paid).toBeGreaterThanOrEqual(1);
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId }, include: { record: true } });
        expect(inv).toMatchObject({ status: 'paid', txHash: res.body.txHash });
        expect(inv.record).toMatchObject({ counter: 38 });
      });

      it('the sweep resolves pending invoices without a retry: landed, failed, still unknown', async () => {
        const landed = await pendingQuote(40);
        const failed = await pendingQuote(41);
        const waiting = await pendingQuote(42);
        const status: Record<string, unknown> = {
          [landed.txHash]: { status: 'SUCCESS', ledger: LATEST + 20 },
          [failed.txHash]: { status: 'FAILED', ledger: LATEST + 20 },
          [waiting.txHash]: { status: 'NOT_FOUND' },
        };
        fake.getTransaction.mockImplementation((async (hash: string) => status[hash] ?? { status: 'NOT_FOUND' }) as never);
        await app.get(DatahubService).sweepPending();
        const get = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id }, include: { record: true } });
        expect(await get(landed.q.invoiceId)).toMatchObject({ status: 'paid', record: { counter: 40 } });
        expect(await get(failed.q.invoiceId)).toMatchObject({ status: 'open', txHash: null, record: null });
        expect(await get(waiting.q.invoiceId)).toMatchObject({ status: 'pending', txHash: waiting.txHash });
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      });
    });

    it('precheck: a failing simulation never enters the queue; a full queue answers 503 busy', async () => {
      const settings = app.get(RelayerSettings);
      const q = await quote();
      settings.maxQueue = 0;
      try {
        fake.simulateTransaction.mockImplementation(async (tx) =>
          calledFunction(tx as never) === 'preflight' ? simError('HostError: Error(Contract, #6)') : simError('HostError: Error(Auth, InvalidAction)'),
        );
        // Rejected outside the queue, so the full queue does not matter.
        const rej = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(50) }).expect(422);
        expect(rej.body).toEqual({ ok: false, result: 2, reason: 'OverDailyLimit' });
        fake.simulateTransaction.mockImplementation(async () => simSuccess());
        const busy = await http.post('/v1/relay').send({ authEntry: await entryFor(q), invoiceId: q.invoiceId, record: record(50) }).expect(503);
        expect(busy.body).toEqual({ error: 'busy' });
        expect(fake.sendTransaction).not.toHaveBeenCalled();
      } finally {
        settings.maxQueue = 20;
      }
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'open' });
    });

    it('checks the entry statically before asking the chain', async () => {
      await http.post('/v1/relay').send({ authEntry: 'garbage' }).expect(400);
      const q = await quote();
      await http.post('/v1/relay').send({ authEntry: await entryFor(q, { fn: 'burn' }) }).expect(400);
      expect(fake.getLatestLedger).not.toHaveBeenCalled();
      expect(fake.simulateTransaction).not.toHaveBeenCalled();
    });

    it('rate-limits quote, relay and GET per IP, and relay per wallet', async () => {
      const limits = app.get(DatahubRateLimits);
      try {
        Object.assign(limits, { quote: new RateLimiter(1, 60_000), relay: new RateLimiter(0, 60_000), data: new RateLimiter(0, 60_000) });
        const q = await quote();
        const res = await http.post('/v1/data/quote').send(quoteReq()).expect(429);
        expect(res.body).toEqual({ error: 'rate_limited' });
        await http.post('/v1/relay').send({ authEntry: 'x' }).expect(429);
        await http.get('/v1/data').query({ wallet: WALLET }).expect(429);

        resetLimits(app);
        Object.assign(limits, { relayWallet: new RateLimiter(1, 3_600_000) });
        const entry = () => entryFor(q, { to: Keypair.random().publicKey() });
        await http.post('/v1/relay').send({ authEntry: await entry() }).expect(400);
        await http.post('/v1/relay').send({ authEntry: await entry() }).expect(429, { error: 'rate_limited' });
      } finally {
        resetLimits(app);
      }
    });

    it('a resent genuine entry never uses up the wallet quota: expired ones fail first, a repeat counts once', async () => {
      const limits = app.get(DatahubRateLimits);
      try {
        Object.assign(limits, { relayWallet: new RateLimiter(1, 3_600_000) });
        const q = await quote();
        // Genuine but expired (as every entry on the public ledger is, minutes after its payment).
        const old = await entryFor(q, { to: Keypair.random().publicKey(), expirationLedger: LATEST - 5 });
        for (let i = 0; i < 5; i++) {
          const res = await http.post('/v1/relay').send({ authEntry: old }).expect(400);
          expect(res.body.error).toBe('invalid_entry');
        }
        // Not expired, sent again and again: counted once.
        const fresh = await entryFor(q, { to: Keypair.random().publicKey() });
        for (let i = 0; i < 3; i++) await http.post('/v1/relay').send({ authEntry: fresh }).expect(400, { error: 'invoice_required', detail: 'this payment passes the wallet checks; quote an invoice to pay' });
        // A second distinct entry is over the quota of 1.
        await http.post('/v1/relay').send({ authEntry: await entryFor(q, { to: Keypair.random().publicKey() }) }).expect(429, { error: 'rate_limited' });
      } finally {
        resetLimits(app);
      }
    });
  });

  describe('fleet (D-026): membership, one payment per press, reception', () => {
    const PEER = randomContractId();
    const PEER_KEY = newP256Key();
    const LONE = randomContractId();
    const at = '2026-12-05T09:30:00.123456789Z';

    beforeAll(async () => {
      await prisma.device.update({ where: { walletId: WALLET }, data: { ttnGatewayId: 'gw-alpha' } });
      await prisma.device.create({ data: { walletId: PEER, ttnDeviceIds: [TTN], publicKey: PEER_KEY.publicKeySec1.toString('hex'), name: 'Gateway Beta', ttnGatewayId: 'gw-beta' } });
      await prisma.device.create({ data: { walletId: LONE, ttnDeviceIds: [TTN], publicKey: PEER_KEY.publicKeySec1.toString('hex'), name: 'No fleet' } });
    });
    afterAll(async () => {
      await prisma.device.update({ where: { walletId: WALLET }, data: { ttnGatewayId: null } });
    });

    async function pay(wallet: string, key: typeof DEVICE.privateKey, rec: object, expect: number) {
      const q = await quote(wallet, key);
      const authEntry = await makeEntry({ wallet, to: q.payTo, amount: BigInt(q.amount), expirationLedger: LATEST + 60, p256Key: key });
      return http.post('/v1/relay').send({ authEntry, invoiceId: q.invoiceId, record: rec }).expect(expect);
    }

    it('GET /v1/fleet: the gateways of every wallet serving each of this wallet’s sensors', async () => {
      const res = await http.get('/v1/fleet').query({ wallet: WALLET }).expect(200);
      expect(res.body).toEqual({ wallet: WALLET, self: 'gw-alpha', sensors: { [TTN]: ['gw-alpha', 'gw-beta'], 'second-sensor': ['gw-alpha'] } });
      await http.get('/v1/fleet').query({ wallet: LONE }).expect(200, { wallet: LONE, self: null, sensors: {} });
      await http.get('/v1/fleet').query({ wallet: OTHER_WALLET }).expect(404, { error: 'unknown_wallet' });
      await http.get('/v1/fleet').query({ wallet: 'nope' }).expect(400);
    });

    it('a press paid by one wallet is refused for any other wallet before anything is sent', async () => {
      const rec = { ...record(70), receivedAt: at };
      const first = await pay(WALLET, DEVICE.privateKey, rec, 200);
      fake.sendTransaction.mockClear();
      const dup = await pay(PEER, PEER_KEY.privateKey, rec, 409);
      expect(dup.body).toEqual({ error: 'duplicate_press', txHash: first.body.txHash });
      expect(fake.sendTransaction).not.toHaveBeenCalled();
      await expect(prisma.dataRecord.count({ where: { counter: 70, ttnDeviceId: TTN } })).resolves.toBe(1);
      // Same counter after a sensor reboot: another TTN receive time, so another press.
      await pay(PEER, PEER_KEY.privateKey, { ...rec, receivedAt: '2026-12-05T09:45:00Z' }, 200);
    });

    it('concurrent relays of one press by two wallets: exactly one is paid', async () => {
      const rec = { ...record(71), receivedAt: at };
      const [a, b] = await Promise.all([pay(WALLET, DEVICE.privateKey, rec, 200).catch((e) => e), pay(PEER, PEER_KEY.privateKey, rec, 200).catch((e) => e)]);
      const codes = [a, b].map((r) => (r instanceof Error ? 409 : 200)).sort((x, y) => x - y);
      expect(codes).toEqual([200, 409]);
      await expect(prisma.dataRecord.count({ where: { counter: 71, ttnDeviceId: TTN } })).resolves.toBe(1);
      await expect(prisma.invoice.count({ where: { status: 'paid', pressKey: { startsWith: `${TTN}|71|` } } })).resolves.toBe(1);
    });

    it('stores the reception; the activity names fleet gateways, marks the payer and hides other gateway ids', async () => {
      const reception = [
        { gatewayId: 'gw-alpha', rssi: -17, snr: 11.2 },
        { gatewayId: 'someone-elses-gw', rssi: -98, snr: -3 },
        { gatewayId: 'gw-beta', rssi: -110 },
      ];
      await pay(WALLET, DEVICE.privateKey, { ...record(72), receivedAt: at, reception }, 200);
      const res = await http.get(`/v1/wallets/${WALLET}/activity`).query({ limit: 50 }).expect(200);
      const item = res.body.items.find((i: { counter: number }) => i.counter === 72);
      expect(item).toMatchObject({ kind: 'paid', ttnDeviceId: TTN });
      expect(item.reception).toEqual([
        { gateway: 'HT-M2808 gateway', rssi: -17, snr: 11.2, paid: true },
        { gateway: null, rssi: -98, snr: -3, paid: false },
        { gateway: 'Gateway Beta', rssi: -110, snr: null, paid: false },
      ]);
      expect(JSON.stringify(res.body)).not.toContain('someone-elses-gw');
      await pay(WALLET, DEVICE.privateKey, { ...record(73), receivedAt: at, reception: [{ gatewayId: 'Bad Id' }] }, 400);
    });
  });

  describe('POST /v1/data/declined', () => {
    /** The device's signature over sha256("stebritra/declined/v1:" + invoiceId + ":" + counter), as the gateway makes it. */
    const declinedSig = (invoiceId: string, counter = 70, key = DEVICE.privateKey) =>
      Buffer.from(p256Sign(key, Buffer.from(`stebritra/declined/v1:${invoiceId}:${counter}`, 'utf8'))).toString('hex');
    const report = (invoiceId: string, signature = declinedSig(invoiceId), counter = 70) =>
      http.post('/v1/data/declined').send({ invoiceId, counter, signature });
    /** Preflight refuses with wallet error `code`; any other simulation would pass. */
    const preflightRefuses = (code: number) =>
      fake.simulateTransaction.mockImplementation(async (tx) =>
        calledFunction(tx as never) === 'preflight' ? simError(`HostError: Error(Contract, #${code})`) : simSuccess(),
      );

    it('stores a re-checked refusal once (idempotent) and shows it as blocked; the invoice stays open', async () => {
      const q = await quote();
      preflightRefuses(6);
      const res = await report(q.invoiceId).expect(200);
      expect(res.body).toEqual({ result: 2, reason: 'OverDailyLimit' });
      expect(fake.simulateTransaction).toHaveBeenCalledTimes(1);
      expect(calledFunction(fake.simulateTransaction.mock.calls[0]![0] as never)).toBe('preflight');
      expect(fake.sendTransaction).not.toHaveBeenCalled();

      const rows = await prisma.relayAttempt.findMany({ where: { invoiceId: q.invoiceId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ walletId: WALLET, to: DATAHUB, amount: 500_000n, result: 2, reason: 'OverDailyLimit', counter: 70, txHash: null });
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: q.invoiceId } })).resolves.toMatchObject({ status: 'open' });

      // A retry (even after the policy changed) answers the stored result and adds nothing.
      fake.simulateTransaction.mockImplementation(async () => simSuccess());
      await report(q.invoiceId).expect(200, { result: 2, reason: 'OverDailyLimit' });
      await expect(prisma.relayAttempt.count({ where: { invoiceId: q.invoiceId } })).resolves.toBe(1);
      expect(fake.simulateTransaction).toHaveBeenCalledTimes(1);

      const activity = await http.get(`/v1/wallets/${WALLET}/activity`).query({ limit: 100 }).expect(200);
      const item = (activity.body.items as { invoiceId: string | null }[]).find((i) => i.invoiceId === q.invoiceId);
      expect(item).toMatchObject({ kind: 'blocked', to: DATAHUB, amount: '500000', result: 2, reason: 'OverDailyLimit', txHash: null, counter: 70 });
    });

    it('refuses a bad signature, another key, invoice or counter with 400 bad_signature, before any simulation', async () => {
      const q = await quote();
      preflightRefuses(5);
      const other = await quote();
      for (const sig of [declinedSig(q.invoiceId, 70, newP256Key().privateKey), declinedSig(other.invoiceId), declinedSig(q.invoiceId, 71), '00'.repeat(64)]) {
        await report(q.invoiceId, sig).expect(400, { error: 'bad_signature' });
      }
      expect(fake.simulateTransaction).not.toHaveBeenCalled();
      await expect(prisma.relayAttempt.count({ where: { invoiceId: q.invoiceId } })).resolves.toBe(0);
    });

    it('refuses an expired or paid invoice with 409 and an unknown one with 404', async () => {
      preflightRefuses(5);
      const expired = await quote();
      await prisma.invoice.update({ where: { id: expired.invoiceId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await report(expired.invoiceId).expect(409, { error: 'invoice_expired' });
      await expect(prisma.invoice.findUniqueOrThrow({ where: { id: expired.invoiceId } })).resolves.toMatchObject({ status: 'expired' });

      const paid = await quote();
      await prisma.invoice.update({ where: { id: paid.invoiceId }, data: { status: 'paid', txHash: 'cd'.repeat(32) } });
      await report(paid.invoiceId).expect(409, { error: 'invoice_paid' });

      const unknown = '00000000-0000-4000-8000-000000000000';
      await report(unknown).expect(404, { error: 'unknown_invoice' });
      await expect(prisma.relayAttempt.count({ where: { invoiceId: { in: [expired.invoiceId, paid.invoiceId] } } })).resolves.toBe(0);
    });

    it('409 not_declined when preflight passes now or fails for a non-policy reason; 503 when the RPC fails; nothing stored', async () => {
      const q = await quote();
      fake.simulateTransaction.mockImplementation(async () => simSuccess());
      await report(q.invoiceId).expect(409, { error: 'not_declined' });
      preflightRefuses(7); // InvalidPolicy: not a limit the owner set
      await report(q.invoiceId).expect(409, { error: 'not_declined' });
      fake.simulateTransaction.mockImplementation(async () => simError('HostError: Error(Budget, ExceededLimit)'));
      await report(q.invoiceId).expect(409, { error: 'not_declined' });
      fake.simulateTransaction.mockRejectedValue(new Error('ECONNREFUSED'));
      await report(q.invoiceId).expect(503, { error: 'rpc_unavailable' });
      await expect(prisma.relayAttempt.count({ where: { invoiceId: q.invoiceId } })).resolves.toBe(0);
    });

    it('validates the body and rate-limits per IP', async () => {
      const q = await quote();
      await http.post('/v1/data/declined').send({ invoiceId: 'nope', counter: 1, signature: declinedSig(q.invoiceId) }).expect(400);
      await http.post('/v1/data/declined').send({ invoiceId: q.invoiceId, counter: 70_000, signature: declinedSig(q.invoiceId) }).expect(400);
      await http.post('/v1/data/declined').send({ invoiceId: q.invoiceId, counter: 1, signature: 'ab'.repeat(65) }).expect(400);
      const limits = app.get(DatahubRateLimits);
      try {
        Object.assign(limits, { declined: new RateLimiter(0, 60_000) });
        await report(q.invoiceId).expect(429, { error: 'rate_limited' });
      } finally {
        resetLimits(app);
      }
      expect(fake.simulateTransaction).not.toHaveBeenCalled();
    });

    it('rate-limits per wallet after the signature check: 429, no simulation, nothing stored', async () => {
      const limits = app.get(DatahubRateLimits);
      preflightRefuses(5);
      try {
        Object.assign(limits, { declinedWallet: new RateLimiter(1, 3_600_000) });
        const [a, b] = [await quote(), await quote()];
        // A forged report does not use the wallet's quota.
        await report(a.invoiceId, declinedSig(a.invoiceId, 70, newP256Key().privateKey)).expect(400, { error: 'bad_signature' });
        await report(a.invoiceId).expect(200, { result: 1, reason: 'OverPerTxLimit' });
        expect(fake.simulateTransaction).toHaveBeenCalledTimes(1);
        await report(b.invoiceId).expect(429, { error: 'rate_limited' });
        expect(fake.simulateTransaction).toHaveBeenCalledTimes(1);
        await expect(prisma.relayAttempt.count({ where: { invoiceId: b.invoiceId } })).resolves.toBe(0);
      } finally {
        resetLimits(app);
      }
    });
  });

  it('keeps at most MAX_OPEN_INVOICES open invoices per wallet (oldest expire)', async () => {
    const wallet = randomContractId();
    const capKey = newP256Key();
    await prisma.device.create({ data: { walletId: wallet, ttnDeviceIds: ['cap-test'], publicKey: capKey.publicKeySec1.toString('hex'), name: 'cap' } });
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_INVOICES + 3; i++) ids.push((await quote(wallet, capKey.privateKey)).invoiceId);
    expect(await prisma.invoice.count({ where: { walletId: wallet, status: 'open' } })).toBe(MAX_OPEN_INVOICES);
    const oldest = await prisma.invoice.findMany({ where: { id: { in: ids.slice(0, 3) } } });
    expect(oldest.map((i) => i.status)).toEqual(['expired', 'expired', 'expired']);
    await expect(prisma.invoice.findUniqueOrThrow({ where: { id: ids.at(-1)! } })).resolves.toMatchObject({ status: 'open' });
    // Unpaid invoices that expired more than a day ago are deleted by the next quote.
    await prisma.invoice.updateMany({ where: { id: { in: ids.slice(0, 3) } }, data: { expiresAt: new Date(Date.now() - 25 * 3600_000) } });
    await quote(wallet, capKey.privateKey);
    await expect(prisma.invoice.count({ where: { id: { in: ids.slice(0, 3) } } })).resolves.toBe(0);
  });

  it('answers 503 relay_disabled without RELAYER_SECRET (quotes still work)', async () => {
    const other = await makeApp({ ...baseEnv(), RELAYER_SECRET: undefined }, fakeRpc());
    try {
      const h = request(other.getHttpServer());
      await h.post('/v1/data/quote').send(quoteReq()).expect(200);
      const res = await h.post('/v1/relay').send({ authEntry: 'AAAA' }).expect(503);
      expect(res.body).toEqual({ error: 'relay_disabled' });
    } finally {
      await other.close();
    }
  });
});
