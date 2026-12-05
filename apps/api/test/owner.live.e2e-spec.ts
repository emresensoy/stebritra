import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  Address,
  Asset,
  authorizeEntry,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { OwnerService } from '../src/owner/owner.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { newP256Key, p256Sign } from './stellar-fixtures.js';

/**
 * Live testnet owner-panel test. Off by default; run with
 *   STEBRITRA_LIVE_TESTS=1 DATABASE_URL=…/stebritra_test_owner pnpm test:e2e test/owner.live.e2e-spec.ts
 * after `stellar contract build` in contracts/. It creates throwaway friendbot accounts and deploys
 * its own device wallet (token = native XLM SAC). A software keypair stands in for Freighter: it
 * signs the transactions that `POST /v1/owner/tx` builds, and `POST /v1/owner/submit` sends them.
 * It never touches the demo wallet. Testnet only.
 */
const LIVE = process.env.STEBRITRA_LIVE_TESTS === '1';
const RPC_URL = 'https://soroban-testnet.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const WASM = join(import.meta.dirname, '../../../contracts/target/wasm32v1-none/release/device_wallet.wasm');
const XLM = 1_0000000n;

describe.skipIf(!LIVE)('owner panel on testnet (live)', () => {
  const server = new rpc.Server(RPC_URL);
  const owner = Keypair.random();
  const newOwner = Keypair.random();
  const relayer = Keypair.random();
  const datahub = Keypair.random();
  const device = newP256Key();
  const token = Asset.native().contractId(PASSPHRASE);
  let wallet: string;
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  async function friendbot(pub: string) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
    if (!res.ok) throw new Error(`friendbot ${res.status}`);
  }

  /** Direct submission (setup and `propose_owner`, which the panel does not offer). */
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

  /** The panel flow: build (API) → sign (Keypair in place of Freighter) → submit (API). */
  async function ownerAction(signer: Keypair, action: string, args?: object) {
    const built = await http.post('/v1/owner/tx').send({ walletId: wallet, source: signer.publicKey(), action, ...(args ? { args } : {}) });
    expect(built.status, JSON.stringify(built.body)).toBe(200);
    expect(built.body.networkPassphrase).toBe(PASSPHRASE);
    const tx = TransactionBuilder.fromXDR(built.body.xdr, PASSPHRASE) as Transaction;
    tx.sign(signer);
    const sent = await http.post('/v1/owner/submit').send({ signedXdr: tx.toXDR() });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({ status: 'SUCCESS', txHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    return sent.body as { txHash: string; ledger: number };
  }

  async function state() {
    const res = await http.get(`/v1/wallets/${wallet}`).expect(200);
    return res.body.wallet as Record<string, unknown> & { policy: { perTx: string; daily: string; payees: string[] }; balance: string };
  }

  /** What the gateway does: recording simulation, then the device key signs. */
  async function deviceEntry(to: string, amount: bigint): Promise<string> {
    const call = new Contract(token).call('transfer', new Address(wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' }));
    const tx = new TransactionBuilder(await server.getAccount(relayer.publicKey()), { fee: '100', networkPassphrase: PASSPHRASE })
      .addOperation(call)
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error('recording simulation failed');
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

  beforeAll(async () => {
    if (!existsSync(WASM)) throw new Error(`build the contract first: ${WASM}`);
    await Promise.all([owner, newOwner, relayer, datahub].map((k) => friendbot(k.publicKey())));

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
    await prisma.device.create({ data: { walletId: wallet, ttnDeviceIds: ['live-owner'], publicKey: device.publicKeySec1.toString('hex'), name: 'live owner test' } });
    http = request(app.getHttpServer());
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

  it('reads the wallet, sets the policy and withdraws with owner-signed transactions', async () => {
    const before = await state();
    expect(before).toMatchObject({ owner: owner.publicKey(), keyActive: true, keyType: 'P256', token, balance: (10n * XLM).toString(), pendingOwner: null, pendingOwnerKnown: true });
    const listed = await http.get(`/v1/owner/${owner.publicKey()}/wallets`).expect(200);
    expect(listed.body.wallets.map((w: { walletId: string }) => w.walletId)).toContain(wallet);

    await ownerAction(owner, 'set_policy', { perTx: (2n * XLM).toString(), daily: (3n * XLM).toString(), payees: [datahub.publicKey(), owner.publicKey()] });
    expect((await state()).policy).toEqual({ perTx: (2n * XLM).toString(), daily: (3n * XLM).toString(), payees: [datahub.publicKey(), owner.publicKey()] });

    await ownerAction(owner, 'withdraw', { amount: XLM.toString() });
    expect((await state()).balance).toBe((9n * XLM).toString());

    // A device payment over the per-payment limit is refused and shows up as blocked.
    const over = await http.post('/v1/relay').send({ authEntry: await deviceEntry(datahub.publicKey(), 2n * XLM + 1n) }).expect(422);
    expect(over.body).toMatchObject({ result: 1, reason: 'OverPerTxLimit' });
    const activity = await http.get(`/v1/wallets/${wallet}/activity`).expect(200);
    expect(activity.body.items[0]).toMatchObject({ kind: 'blocked', reason: 'OverPerTxLimit', amount: (2n * XLM + 1n).toString() });

    // perTx above daily is refused by validation (400), before any simulation.
    await http
      .post('/v1/owner/tx')
      .send({ walletId: wallet, source: owner.publicKey(), action: 'set_policy', args: { perTx: '5', daily: '4', payees: [] } })
      .expect(400);
  }, 180_000);

  it('hands over ownership (propose, then accept in the panel) and revokes the key as the new owner', async () => {
    await submit(new Contract(wallet).call('propose_owner', new Address(newOwner.publicKey()).toScVal()), owner);
    // Sent outside the panel: drop the 15 s state cache instead of waiting for it.
    app.get(OwnerService).invalidate(wallet);
    expect(await state()).toMatchObject({ owner: owner.publicKey(), pendingOwner: newOwner.publicKey() });
    const offered = await http.get(`/v1/owner/${newOwner.publicKey()}/wallets`).expect(200);
    expect(offered.body.pending.map((w: { walletId: string }) => w.walletId)).toContain(wallet);

    const wrong = await http.post('/v1/owner/tx').send({ walletId: wallet, source: owner.publicKey(), action: 'accept_owner' }).expect(403);
    expect(wrong.body).toMatchObject({ error: 'not_pending_owner' });
    await ownerAction(newOwner, 'accept_owner');
    expect(await state()).toMatchObject({ owner: newOwner.publicKey(), pendingOwner: null });

    // The old owner can no longer act.
    await http.post('/v1/owner/tx').send({ walletId: wallet, source: owner.publicKey(), action: 'revoke_key' }).expect(403);

    await ownerAction(newOwner, 'revoke_key');
    expect(await state()).toMatchObject({ keyActive: false, keyType: 'P256' });
  }, 180_000);

  it('reads Reflector rates from mainnet (or reports them stale)', async () => {
    const res = await http.get('/v1/fx').query({ currency: 'TRY' });
    if (res.status === 200) expect(res.body).toMatchObject({ currency: 'TRY', usdcPerUnit: expect.stringMatching(/^0\.\d{7}$/) });
    else expect(res.body).toMatchObject({ error: expect.stringMatching(/^fx_/) });
  }, 60_000);
});
