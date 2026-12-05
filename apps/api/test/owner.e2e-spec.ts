import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ReflectorPriceClient } from '@stebritra/stellar';
import { Account, Contract, Keypair, nativeToScVal, Networks, rpc, SorobanDataBuilder, TransactionBuilder, xdr, type Transaction } from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { DatahubRateLimits } from '../src/datahub/rate-limits.js';
import { RelayAttemptsService } from '../src/datahub/relay-attempts.js';
import { ownerOperation } from '../src/owner/owner-tx.js';
import { RelayerSettings } from '../src/datahub/relayer.service.js';
import { PRICE_CLIENT } from '../src/owner/fx.service.js';
import { OwnerRateLimits } from '../src/owner/owner.controller.js';
import { OwnerService, OwnerSettings } from '../src/owner/owner.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { STELLAR_RPC } from '../src/stellar/soroban.js';
import { infoScVal, instanceEntryData, ledgerEntries } from './owner-fixtures.js';
import { calledFunction, makeEntry, newP256Key, randomContractId, simError, USDC } from './stellar-fixtures.js';

// Owner panel routes against a dedicated test database (setup-e2e.ts) and a fake Soroban RPC.

const LATEST = 80_000;
const OWNER = Keypair.random();
const STRANGER = Keypair.random();
const NEW_OWNER = Keypair.random();
const DATAHUB = Keypair.random().publicKey();
const RELAYER = Keypair.random();
const WALLET = randomContractId();
const UNREGISTERED = randomContractId();
const DEVICE = newP256Key();
const P256 = DEVICE.publicKeySec1;

/** Mutable chain state the fake RPC answers from. */
const chain = {
  owner: OWNER.publicKey(),
  pendingOwner: null as string | null,
  keyActive: true,
  balance: 30_000_000n,
  /** Error of the next owner-action simulation, if any. */
  ownerSimError: null as string | null,
  txStatus: 'SUCCESS' as 'SUCCESS' | 'FAILED',
};

function resetChain() {
  Object.assign(chain, { owner: OWNER.publicKey(), pendingOwner: null, keyActive: true, balance: 30_000_000n, ownerSimError: null, txStatus: 'SUCCESS' });
}

/** A successful simulation with a source-account authorization entry for `fn` on the wallet. */
function ownerSim(tx: Transaction, retval: xdr.ScVal = xdr.ScVal.scvVoid()): rpc.Api.SimulateTransactionResponse {
  const op = tx.operations[0] as { func: xdr.HostFunction };
  const call = op.func.type === 'hostFunctionTypeInvokeContract' ? op.func.invokeContract : null;
  const auth = call
    ? [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
            subInvocations: [],
          }),
        }).toXDR('base64'),
      ]
    : [];
  return rpc.parseRawSimulation({
    id: 'x',
    latestLedger: LATEST,
    minResourceFee: '90000',
    transactionData: new SorobanDataBuilder().build().toXDR('base64'),
    results: [{ auth, xdr: retval.toXDR('base64') }],
    cost: { cpuInsns: '0', memBytes: '0' },
  } as unknown as rpc.Api.RawSimulateTransactionResponse);
}

function fakeRpc() {
  return {
    getLatestLedger: vi.fn(async () => ({ id: 'x', sequence: LATEST, protocolVersion: 23 })),
    getAccount: vi.fn(async (id: string) => {
      if (id === STRANGER.publicKey()) throw new Error(`Account not found: ${id}`);
      return { accountId: () => id, sequenceNumber: () => '700', incrementSequenceNumber() {} };
    }),
    getLedgerEntries: vi.fn(async () =>
      ledgerEntries(WALLET, instanceEntryData(WALLET, { owner: chain.owner, p256Key: chain.keyActive ? P256 : null, pendingOwner: chain.pendingOwner })),
    ),
    simulateTransaction: vi.fn(async (tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse> => {
      const fn = calledFunction(tx);
      if (fn === 'info') return ownerSim(tx, infoScVal({ owner: chain.owner, token: USDC, keyActive: chain.keyActive, payees: [DATAHUB], spentToday: 5_000_000n }));
      if (fn === 'balance') return ownerSim(tx, nativeToScVal(chain.balance, { type: 'i128' }));
      if (fn === 'transfer') return simError('HostError: Error(Auth, InvalidAction)');
      if (fn === 'preflight') return simError('HostError: Error(Contract, #4)');
      if (chain.ownerSimError) return simError(chain.ownerSimError);
      return ownerSim(tx);
    }),
    sendTransaction: vi.fn(async (tx: { hash(): Uint8Array }) => ({ status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex') })),
    getTransaction: vi.fn(async (): Promise<unknown> => (chain.txStatus === 'SUCCESS' ? { status: 'SUCCESS', ledger: LATEST + 3 } : { status: 'FAILED' })),
  };
}
type FakeRpc = ReturnType<typeof fakeRpc>;

/** Reflector fake: TRY 0.0283 USD, USDC 0.9998 USD, fresh. */
const priceClient = () =>
  new ReflectorPriceClient({
    reader: {
      async read(contractId: string, method: string, args: unknown[]) {
        if (method === 'decimals') return 14;
        const code = (args[0] as { vec?: { sym?: { toString(): string } }[] }).vec?.[1]?.sym?.toString();
        const ts = BigInt(Math.floor(Date.now() / 1000) - 60);
        if (code === 'USDC') return { price: 99_980_000_000_000n, timestamp: ts };
        if (code === 'TRY') return { price: 2_830_000_000_000n, timestamp: ts };
        if (code === 'CLP') return { price: 105_000_000_000n, timestamp: BigInt(Math.floor(Date.now() / 1000) - 5_000) };
        return null;
      },
    },
    forexOracleId: 'CFOREX',
    usdcOracleId: 'CPULSE',
  });

const env = (): Env => ({
  ...loadEnv(),
  APP_BASE_URL: 'https://app.test',
  USDC_CONTRACT_ID: USDC,
  DATAHUB_ACCOUNT: DATAHUB,
  RELAYER_SECRET: RELAYER.secret(),
});

describe('owner panel API (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let fake: FakeRpc;
  let http: ReturnType<typeof request>;

  const simulatedFns = () => fake.simulateTransaction.mock.calls.map((c) => calledFunction(c[0] as Transaction));

  beforeAll(async () => {
    fake = fakeRpc();
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ENV)
      .useValue(env())
      .overrideProvider(STELLAR_RPC)
      .useValue(fake)
      .overrideProvider(PRICE_CLIENT)
      .useValue(priceClient())
      .overrideProvider(RelayerSettings)
      .useValue(Object.assign(new RelayerSettings(), { pollIntervalMs: 5, pollTimeoutMs: 200, sweepIntervalMs: 0 }))
      .overrideProvider(OwnerSettings)
      .useValue(Object.assign(new OwnerSettings(), { pollIntervalMs: 5, pollTimeoutMs: 100 }))
      .compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: ['error'] });
    await app.init();
    const big = () => new RateLimiter(10_000, 60_000);
    Object.assign(app.get(DatahubRateLimits), { quote: big(), relay: big(), relayWallet: big(), data: big() });
    Object.assign(app.get(OwnerRateLimits), { read: big(), fx: big(), tx: big(), submit: big() });
    prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe('TRUNCATE "RelayAttempt", "DataRecord", "Invoice", "Device" CASCADE');
    await prisma.device.create({ data: { walletId: WALLET, ttnDeviceIds: ['heltec-ab02s'], publicKey: P256.toString('hex'), name: 'HT-M2808 gateway' } });
    http = request(app.getHttpServer());
  });
  afterAll(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE "RelayAttempt", "DataRecord", "Invoice", "Device" CASCADE');
    await app.close();
  });
  beforeEach(() => {
    resetChain();
    vi.clearAllMocks();
    const fresh = fakeRpc();
    for (const k of Object.keys(fresh) as (keyof FakeRpc)[]) fake[k].mockImplementation(fresh[k].getMockImplementation() as never);
    // Each test starts with an empty wallet cache.
    app.get(OwnerSettings).cacheTtlMs = 0;
    app.get(OwnerService).invalidate(WALLET);
  });

  describe('reads', () => {
    it('GET /v1/wallets/:id shows the on-chain state with the pending owner from instance storage', async () => {
      chain.pendingOwner = NEW_OWNER.publicKey();
      const res = await http.get(`/v1/wallets/${WALLET}`).expect(200);
      expect(res.body.wallet).toEqual({
        walletId: WALLET,
        name: 'HT-M2808 gateway',
        ttnDeviceIds: ['heltec-ab02s'],
        keyType: 'P256',
        keyActive: true,
        owner: OWNER.publicKey(),
        pendingOwner: NEW_OWNER.publicKey(),
        pendingOwnerKnown: true,
        token: USDC,
        balance: '30000000',
        policy: { perTx: '10000000', daily: '50000000', payees: [DATAHUB] },
        spentToday: '5000000',
        day: 20_791,
        readAt: expect.any(String),
      });
      await http.get(`/v1/wallets/${UNREGISTERED}`).expect(404, { error: 'unknown_wallet' });
      await http.get('/v1/wallets/not-an-address').expect(400);
    });

    it('caches wallet state for the configured time', async () => {
      app.get(OwnerSettings).cacheTtlMs = 15_000;
      await http.get(`/v1/wallets/${WALLET}`).expect(200);
      await http.get(`/v1/wallets/${WALLET}`).expect(200);
      expect(simulatedFns().filter((f) => f === 'info')).toHaveLength(1);
    });

    it('GET /v1/owner/:address/wallets lists owned wallets and wallets offered to the address', async () => {
      const mine = await http.get(`/v1/owner/${OWNER.publicKey()}/wallets`).expect(200);
      expect(mine.body).toMatchObject({ wallets: [{ walletId: WALLET, owner: OWNER.publicKey() }], pending: [], unavailable: 0, truncated: false });

      chain.pendingOwner = NEW_OWNER.publicKey();
      const offered = await http.get(`/v1/owner/${NEW_OWNER.publicKey()}/wallets`).expect(200);
      expect(offered.body).toMatchObject({ wallets: [], pending: [{ walletId: WALLET, pendingOwner: NEW_OWNER.publicKey() }] });

      await http.get(`/v1/owner/${WALLET}/wallets`).expect(400);
    });

    it('reports truncated when more devices are registered than it scans', async () => {
      const settings = app.get(OwnerSettings);
      const other = randomContractId();
      await prisma.device.create({ data: { walletId: other, ttnDeviceIds: ['second'], publicKey: P256.toString('hex'), name: 'second' } });
      settings.maxDevices = 1;
      try {
        const res = await http.get(`/v1/owner/${OWNER.publicKey()}/wallets`).expect(200);
        expect(res.body).toMatchObject({ truncated: true, wallets: [{ walletId: WALLET }] });
      } finally {
        settings.maxDevices = 200;
        await prisma.device.delete({ where: { walletId: other } });
      }
    });

    it('remembers a failed read for a few seconds', async () => {
      app.get(OwnerSettings).failedCacheTtlMs = 5_000;
      fake.simulateTransaction.mockImplementation(async () => simError('HostError: Error(Storage, MissingValue)'));
      await http.get(`/v1/wallets/${WALLET}`).expect(502);
      await http.get(`/v1/wallets/${WALLET}`).expect(502);
      expect(simulatedFns().filter((f) => f === 'info')).toHaveLength(1);
      fake.simulateTransaction.mockImplementation(fakeRpc().simulateTransaction.getMockImplementation()!);
    });

    it('shows a revoked key as inactive, with the registered key type', async () => {
      chain.keyActive = false;
      const res = await http.get(`/v1/wallets/${WALLET}`).expect(200);
      expect(res.body.wallet).toMatchObject({ keyActive: false, keyType: 'P256' });
    });

    it('GET /v1/fx converts with Reflector prices and refuses stale ones', async () => {
      const res = await http.get('/v1/fx').query({ currency: 'TRY' }).expect(200);
      expect(res.body).toMatchObject({ currency: 'TRY', minorUnits: 2, usdcPerUnit: '0.0283056', unitsPerUsdc: '35.3286' });
      const stale = await http.get('/v1/fx').query({ currency: 'CLP' }).expect(503);
      expect(stale.body).toMatchObject({ error: 'fx_stale' });
      await http.get('/v1/fx').query({ currency: 'USD' }).expect(400);
    });
  });

  describe('activity', () => {
    it('merges paid records and blocked relay attempts, newest first, capped per hour', async () => {
      const inv = await prisma.invoice.create({
        data: { walletId: WALLET, payTo: DATAHUB, token: USDC, amount: 500_000n, kind: 'telemetry', status: 'paid', expiresAt: new Date(), txHash: 'ab'.repeat(32) },
      });
      await prisma.dataRecord.create({
        data: { walletId: WALLET, ttnDeviceId: 'heltec-ab02s', counter: 2, lat: 38.4234, lon: 27.1429, fix: true, receivedAt: new Date(), invoiceId: inv.id, txHash: 'ab'.repeat(32) },
      });

      // "Hacked firmware": the chain refuses, preflight says PayeeNotAllowed.
      const attacker = Keypair.random().publicKey();
      const entry = await makeEntry({ wallet: WALLET, to: attacker, amount: 500_000_000n, expirationLedger: LATEST + 60, p256Key: DEVICE.privateKey });
      const rej = await http.post('/v1/relay').send({ authEntry: entry }).expect(422);
      expect(rej.body).toEqual({ ok: false, result: 3, reason: 'PayeeNotAllowed' });

      const res = await http.get(`/v1/wallets/${WALLET}/activity`).query({ limit: 10 }).expect(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items[0]).toMatchObject({ kind: 'blocked', to: attacker, amount: '500000000', result: 3, reason: 'PayeeNotAllowed', txHash: null });
      expect(res.body.items[1]).toMatchObject({ kind: 'paid', to: DATAHUB, amount: '500000', result: 0, txHash: 'ab'.repeat(32), counter: 2 });
      expect(res.body.items[1]).not.toHaveProperty('lat');
      const one = await http.get(`/v1/wallets/${WALLET}/activity`).query({ limit: 1 }).expect(200);
      expect(one.body.items).toHaveLength(1);

      // The per-hour cap keeps the table small.
      app.get(RelayAttemptsService).maxPerHour = 2;
      for (let i = 0; i < 3; i++) {
        const e = await makeEntry({ wallet: WALLET, to: attacker, amount: 1n + BigInt(i), expirationLedger: LATEST + 60, p256Key: DEVICE.privateKey });
        await http.post('/v1/relay').send({ authEntry: e }).expect(422);
      }
      await expect(prisma.relayAttempt.count({ where: { walletId: WALLET } })).resolves.toBe(2);
      app.get(RelayAttemptsService).maxPerHour = 60;

      await http.get(`/v1/wallets/${UNREGISTERED}/activity`).expect(404);
      await http.get(`/v1/wallets/${WALLET}/activity`).query({ limit: 500 }).expect(400);
    });
  });

  describe('POST /v1/owner/tx and /v1/owner/submit', () => {
    function build(body: object) {
      return http.post('/v1/owner/tx').send({ walletId: WALLET, source: OWNER.publicKey(), ...body });
    }

    it('builds an unsigned, simulated set_policy transaction with the owner as source (no CSRF header needed)', async () => {
      const res = await build({ action: 'set_policy', args: { perTx: '20000000', daily: '80000000', payees: [DATAHUB] } }).expect(200);
      expect(res.body).toMatchObject({
        networkPassphrase: Networks.TESTNET,
        simulation: { walletId: WALLET, function: 'set_policy', source: OWNER.publicKey(), args: { perTx: '20000000', daily: '80000000', payees: [DATAHUB] }, resourceFee: '90000' },
      });
      const tx = TransactionBuilder.fromXDR(res.body.xdr, Networks.TESTNET) as Transaction;
      expect(tx.source).toBe(OWNER.publicKey());
      expect(tx.signatures).toHaveLength(0);
      expect(BigInt(tx.fee)).toBeLessThanOrEqual(10_000_000n);
      expect(calledFunction(tx)).toBe('set_policy');
    });

    it('refuses non-owners, bad arguments, unknown wallets and missing source accounts', async () => {
      await build({ action: 'revoke_key', source: NEW_OWNER.publicKey() }).expect(403);
      await build({ action: 'set_policy', args: { perTx: '9', daily: '8', payees: [] } }).expect(400);
      await build({ action: 'withdraw', args: { amount: '-1' } }).expect(400);
      await build({ action: 'withdraw', args: { amount: '5', to: 'G123' } }).expect(400);
      await build({ action: 'revoke_key', walletId: UNREGISTERED }).expect(404, { error: 'unknown_wallet' });
      chain.owner = STRANGER.publicKey();
      const missing = await build({ action: 'revoke_key', source: STRANGER.publicKey() }).expect(400);
      expect(missing.body).toMatchObject({ error: 'source_account_missing' });
    });

    it('reports a failed simulation with the wallet error name', async () => {
      chain.ownerSimError = 'HostError: Error(Contract, #10) balance is not sufficient';
      const res = await build({ action: 'withdraw', args: { amount: '999999999999' } }).expect(422);
      expect(res.body).toMatchObject({ error: 'simulation_failed', reason: 'InsufficientBalance' });
    });

    it('accept_owner: only the pending owner, and only when there is one', async () => {
      await build({ action: 'accept_owner', source: NEW_OWNER.publicKey() }).expect(409, { error: 'no_pending_owner' });
      chain.pendingOwner = NEW_OWNER.publicKey();
      const ok = await build({ action: 'accept_owner', source: NEW_OWNER.publicKey() }).expect(200);
      expect(ok.body.simulation).toMatchObject({ function: 'accept_owner', source: NEW_OWNER.publicKey() });
      const other = await build({ action: 'accept_owner', source: OWNER.publicKey() }).expect(403);
      expect(other.body).toMatchObject({ error: 'not_pending_owner' });
    });

    it('submits a signed withdraw, waits for it and drops the cached state', async () => {
      app.get(OwnerSettings).cacheTtlMs = 15_000;
      await http.get(`/v1/wallets/${WALLET}`).expect(200);
      const built = await build({ action: 'withdraw', args: { amount: '1000000' } }).expect(200);
      expect(built.body.simulation.args).toEqual({ to: OWNER.publicKey(), amount: '1000000' });
      const tx = TransactionBuilder.fromXDR(built.body.xdr, Networks.TESTNET) as Transaction;
      tx.sign(OWNER);
      const res = await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(200);
      expect(res.body).toEqual({ txHash: Buffer.from(tx.hash()).toString('hex'), status: 'SUCCESS', ledger: LATEST + 3 });
      expect(fake.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(prisma.auditLog.count({ where: { action: 'owner.tx_submitted', entityId: WALLET } })).resolves.toBeGreaterThan(0);

      const before = simulatedFns().filter((f) => f === 'info').length;
      await http.get(`/v1/wallets/${WALLET}`).expect(200);
      expect(simulatedFns().filter((f) => f === 'info').length).toBe(before + 1);
    });

    it('restores the registered device key and refuses a rotate_key to another key', async () => {
      chain.keyActive = false;
      const built = await build({ action: 'restore_key' }).expect(200);
      const tx = TransactionBuilder.fromXDR(built.body.xdr, Networks.TESTNET) as Transaction;
      tx.sign(OWNER);
      await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(200);

      const account = new Account(OWNER.publicKey(), '1');
      const other = new TransactionBuilder(account, { fee: '10000', networkPassphrase: Networks.TESTNET })
        .addOperation(ownerOperation(WALLET, { fn: 'rotate_key', key: { type: 'Ed25519', hex: '22'.repeat(32) } }))
        .setTimeout(300)
        .build();
      other.sign(OWNER);
      const res = await http.post('/v1/owner/submit').send({ signedXdr: other.toXDR() }).expect(400);
      expect(res.body).toMatchObject({ error: 'invalid_tx', detail: 'rotate_key must restore the registered device key' });
    });

    it('answers a DUPLICATE submission with the current state, without a second audit row', async () => {
      const built = await build({ action: 'revoke_key' }).expect(200);
      const tx = TransactionBuilder.fromXDR(built.body.xdr, Networks.TESTNET) as Transaction;
      tx.sign(OWNER);
      const hash = Buffer.from(tx.hash()).toString('hex');
      await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(200);
      fake.sendTransaction.mockResolvedValueOnce({ status: 'DUPLICATE', hash } as never);
      const again = await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(200);
      expect(again.body).toEqual({ txHash: hash, status: 'SUCCESS', ledger: LATEST + 3, duplicate: true });
      const audits = await prisma.auditLog.findMany({ where: { action: 'owner.tx_submitted', entityId: WALLET } });
      expect(audits.filter((a) => (a.data as { txHash?: string }).txHash === hash)).toHaveLength(1);
    });

    it('keeps its 30 s deadline when getTransaction hangs (202 PENDING)', async () => {
      const built = await build({ action: 'revoke_key' }).expect(200);
      const tx = TransactionBuilder.fromXDR(built.body.xdr, Networks.TESTNET) as Transaction;
      tx.sign(OWNER);
      fake.getTransaction.mockImplementation(() => new Promise(() => {}));
      const t0 = Date.now();
      const res = await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(202);
      expect(res.body).toMatchObject({ status: 'PENDING' });
      expect(Date.now() - t0).toBeLessThan(2_000); // pollTimeoutMs is 100 ms in this test
      fake.getTransaction.mockImplementation(fakeRpc().getTransaction.getMockImplementation()!);
    });

    it('answers 422 for a transaction that failed on chain', async () => {
      const built = await build({ action: 'revoke_key' }).expect(200);
      const tx = TransactionBuilder.fromXDR(built.body.xdr, Networks.TESTNET) as Transaction;
      tx.sign(OWNER);
      chain.txStatus = 'FAILED';
      const res = await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() }).expect(422);
      expect(res.body).toMatchObject({ error: 'tx_failed', status: 'FAILED' });
    });

    it('refuses unsigned, foreign or malformed envelopes without sending them', async () => {
      const built = await build({ action: 'revoke_key' }).expect(200);
      const unsigned = await http.post('/v1/owner/submit').send({ signedXdr: built.body.xdr }).expect(400);
      expect(unsigned.body).toMatchObject({ error: 'invalid_tx', detail: expect.stringMatching(/not signed/) });

      // A call on an unregistered contract.
      const foreign = new TransactionBuilder(new Account(OWNER.publicKey(), '5'), {
        fee: '10000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(UNREGISTERED).call('revoke_key'))
        .setTimeout(60)
        .build();
      foreign.sign(OWNER);
      await http.post('/v1/owner/submit').send({ signedXdr: foreign.toXDR() }).expect(404);

      await http.post('/v1/owner/submit').send({ signedXdr: 'AAAA' }).expect(400);
      await http.post('/v1/owner/submit').send({}).expect(400);
      expect(fake.sendTransaction).not.toHaveBeenCalled();
    });
  });
});
