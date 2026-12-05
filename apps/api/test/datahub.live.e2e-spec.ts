import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  Address,
  Asset,
  authorizeEntry,
  authorizeInvocation,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { newP256Key, p256Sign } from './stellar-fixtures.js';

/**
 * Live testnet relay test. Off by default; run with
 *   STEBRITRA_LIVE_TESTS=1 DATABASE_URL=…/stebritra_test_datahub pnpm test:e2e test/datahub.live.e2e-spec.ts
 * after `stellar contract build` in contracts/. It creates throwaway friendbot accounts and deploys
 * its own device wallet (software P-256 key, token = native XLM SAC, payees = [data hub]); it never
 * touches the demo wallet or the PoC accounts. Testnet only.
 */
const LIVE = process.env.STEBRITRA_LIVE_TESTS === '1';
const RPC_URL = 'https://soroban-testnet.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const WASM = join(import.meta.dirname, '../../../contracts/target/wasm32v1-none/release/device_wallet.wasm');
const XLM = 1_0000000n;

describe.skipIf(!LIVE)('data hub relay on testnet (live)', () => {
  const server = new rpc.Server(RPC_URL);
  const owner = Keypair.random();
  const relayer = Keypair.random();
  const datahub = Keypair.random();
  const device = newP256Key();
  const token = Asset.native().contractId(PASSPHRASE);
  let wallet: string;
  let app: NestExpressApplication;
  let prisma: PrismaService;

  async function friendbot(pub: string) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
    if (!res.ok) throw new Error(`friendbot ${res.status}`);
  }

  /** Simulate, assemble, sign with `signer` (source), send and wait; returns the result value. */
  async function submit(op: xdr.Operation, signer: Keypair): Promise<xdr.ScVal | undefined> {
    const account = await server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, { fee: '100000', networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation: ${sim.error.slice(0, 400)}`);
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(signer);
    const sent = await server.sendTransaction(ready);
    if (sent.status !== 'PENDING') throw new Error(`send: ${sent.status}`);
    const res = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (res.status !== 'SUCCESS') throw new Error(`tx ${sent.hash}: ${res.status}`);
    return res.returnValue;
  }

  /** What the gateway does: recording simulation, then the chip (here: software key) signs. */
  async function deviceEntry(to: string, amount: bigint): Promise<string> {
    const call = new Contract(token).call('transfer', new Address(wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' }));
    const tx = new TransactionBuilder(await server.getAccount(relayer.publicKey()), { fee: '100', networkPassphrase: PASSPHRASE })
      .addOperation(call)
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`recording simulation: ${sim.error.slice(0, 600)}`);
    if (!sim.result) throw new Error('recording simulation: no result');
    const { sequence } = await server.getLatestLedger();
    const signed = await authorizeEntry(
      sim.result.auth[0]!,
      async (preimage) => ({ signatureScVal: xdr.ScVal.scvBytes(p256Sign(device.privateKey, preimage.toXDR())), address: wallet }),
      sequence + 60,
      PASSPHRASE,
      wallet,
    );
    return signed.toXDR('base64');
  }

  /**
   * "Hacked firmware": an amount above the wallet balance fails the recording simulation (balance
   * error), so the entry is built by hand, as compromised software would, and signed by the key.
   */
  async function handBuiltEntry(to: string, amount: bigint): Promise<string> {
    const args = [new Address(wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' })];
    const invocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(token).toScAddress(), functionName: 'transfer', args }),
      ),
      subInvocations: [],
    });
    const { sequence } = await server.getLatestLedger();
    const entry = await authorizeInvocation({
      signer: async (preimage) => ({ signatureScVal: xdr.ScVal.scvBytes(p256Sign(device.privateKey, preimage.toXDR())), address: wallet }),
      validUntilLedgerSeq: sequence + 60,
      invocation,
      networkPassphrase: PASSPHRASE,
      publicKey: wallet,
    });
    return entry.toXDR('base64');
  }

  beforeAll(async () => {
    if (!existsSync(WASM)) throw new Error(`build the contract first: ${WASM}`);
    await Promise.all([owner, relayer, datahub].map((k) => friendbot(k.publicKey())));

    const wasm = readFileSync(WASM);
    await submit(Operation.uploadContractWasm({ wasm }), owner);
    const policy = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('daily'), val: nativeToScVal(2n * XLM, { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('payees'), val: xdr.ScVal.scvVec([new Address(datahub.publicKey()).toScVal()]) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('per_tx'), val: nativeToScVal(XLM, { type: 'i128' }) }),
    ]);
    const created = await submit(
      Operation.createCustomContract({
        address: new Address(owner.publicKey()),
        wasmHash: createHash('sha256').update(wasm).digest(),
        salt: randomBytes(32),
        constructorArgs: [
          new Address(owner.publicKey()).toScVal(),
          xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('P256'), xdr.ScVal.scvBytes(device.publicKeySec1)]),
          new Address(token).toScVal(),
          policy,
        ],
      }),
      owner,
    );
    wallet = Address.fromScVal(created!).toString();
    await submit(
      new Contract(token).call('transfer', new Address(owner.publicKey()).toScVal(), new Address(wallet).toScVal(), nativeToScVal(10n * XLM, { type: 'i128' })),
      owner,
    );

    const env: Env = {
      ...loadEnv(),
      APP_BASE_URL: 'https://app.test',
      STELLAR_RPC_URL: RPC_URL,
      USDC_CONTRACT_ID: token,
      DATAHUB_ACCOUNT: datahub.publicKey(),
      RELAYER_SECRET: relayer.secret(),
      DATA_PRICE_STROOPS: XLM / 2n,
    };
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(ENV).useValue(env).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: ['error'] });
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.device.create({ data: { walletId: wallet, ttnDeviceIds: ['live-test'], publicKey: device.publicKeySec1.toString('hex'), name: 'live test' } });
  }, 240_000);

  afterAll(async () => {
    if (prisma && wallet) {
      await prisma.relayAttempt.deleteMany({ where: { walletId: wallet } });
      await prisma.dataRecord.deleteMany({ where: { walletId: wallet } });
      await prisma.invoice.deleteMany({ where: { walletId: wallet } });
      await prisma.device.deleteMany({ where: { walletId: wallet } });
    }
    await app?.close();
  });

  it('pays a quote through the relay, then rejects over-limit and foreign-payee payments', async () => {
    const http = request(app.getHttpServer());
    const issuedAt = Date.now();
    const quoteSig = Buffer.from(p256Sign(device.privateKey, Buffer.from(`stebritra/quote/v1:${wallet}:telemetry:12:${issuedAt}`, 'utf8'))).toString('hex');
    const q = (await http.post('/v1/data/quote').send({ wallet, kind: 'telemetry', bytes: 12, issuedAt, signature: quoteSig }).expect(200)).body;
    const record = { ttnDeviceId: 'live-test', counter: 1, lat: 0, lon: 0, fix: false, receivedAt: new Date().toISOString() };
    const paid = await http.post('/v1/relay').send({ authEntry: await deviceEntry(q.payTo, BigInt(q.amount)), invoiceId: q.invoiceId, record });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body).toMatchObject({ ok: true, result: 0 });
    const tx = await server.getTransaction(paid.body.txHash);
    expect(tx.status).toBe('SUCCESS');

    const over = await http.post('/v1/relay').send({ authEntry: await deviceEntry(datahub.publicKey(), XLM + 1n) }).expect(422);
    expect(over.body).toEqual({ ok: false, result: 1, reason: 'OverPerTxLimit' });

    // An existing account that is not on the payee list (a fresh G-address fails as "account missing").
    const attacker = owner.publicKey();
    const stranger = await http.post('/v1/relay').send({ authEntry: await deviceEntry(attacker, XLM / 2n) }).expect(422);
    expect(stranger.body).toEqual({ ok: false, result: 3, reason: 'PayeeNotAllowed' });
    const hacked = await http.post('/v1/relay').send({ authEntry: await handBuiltEntry(attacker, 50n * XLM) }).expect(422);
    expect(hacked.body).toEqual({ ok: false, result: 3, reason: 'PayeeNotAllowed' });

    const records = await http.get('/v1/data').query({ wallet }).expect(200);
    expect(records.body.records[0]).toMatchObject({ txHash: paid.body.txHash, counter: 1 });
  }, 180_000);
});
