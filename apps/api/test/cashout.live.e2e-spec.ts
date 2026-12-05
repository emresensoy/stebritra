import { createHash } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

/**
 * Live cash-out test against the Gaian sandbox and Stellar testnet (D-024). Off by default; run with
 *   set -a; . /root/secrets/stebritra/gaian.env; set +a
 *   STEBRITRA_LIVE_TESTS=1 STEBRITRA_LIVE_GAIAN_PAYER_SECRET=S… DATABASE_URL=…_test… pnpm test:e2e test/cashout.live.e2e-spec.ts
 * The payer is a testnet account linked to a KYC-approved Gaian sandbox user, holding testnet USDC.
 * A software keypair stands in for Freighter (message and transaction signatures). The sandbox
 * pays a Gaian test VietQR beneficiary, so no real money moves. A friendbot account tests the
 * trustline step.
 */
const LIVE = process.env.STEBRITRA_LIVE_TESTS === '1' && !!process.env.GAIAN_API_KEY && !!process.env.STEBRITRA_LIVE_GAIAN_PAYER_SECRET;
const PASSPHRASE = Networks.TESTNET;
/** Gaian's sandbox VietQR sample (developer.gaian.network, sandbox test data). */
const VIETQR = '00020101021238600010A00000072701300006970407011697040000000000180208QRIBFTTA53037045802VN63047A5B';

const sep53 = (kp: Keypair, msg: string) => Buffer.from(kp.sign(createHash('sha256').update(`Stellar Signed Message:\n${msg}`).digest())).toString('base64');

describe.skipIf(!LIVE)('cash-out with Gaian sandbox (live)', () => {
  let app: NestExpressApplication;
  let http: ReturnType<typeof request>;
  let prisma: PrismaService;
  const payer = LIVE ? Keypair.fromSecret(process.env.STEBRITRA_LIVE_GAIAN_PAYER_SECRET!) : Keypair.random();
  const fresh = Keypair.random();

  async function signIn(kp: Keypair): Promise<string> {
    const ch = await http.post('/v1/cashout/challenge').send({ address: kp.publicKey() }).expect(200);
    const s = await http.post('/v1/cashout/session').send({ address: kp.publicKey(), message: ch.body.message, signature: sep53(kp, ch.body.message) }).expect(200);
    return `Bearer ${s.body.token}`;
  }

  function sign(envelope: string, kp: Keypair): string {
    const tx = TransactionBuilder.fromXDR(envelope, PASSPHRASE);
    tx.sign(kp);
    return tx.toXDR();
  }

  beforeAll(async () => {
    const env: Env = { ...loadEnv(), APP_BASE_URL: 'https://app.test' };
    const mod = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(ENV).useValue(env).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: ['error'] });
    await app.init();
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());
    const fb = await fetch(`https://friendbot.stellar.org/?addr=${fresh.publicKey()}`);
    if (!fb.ok) throw new Error(`friendbot ${fb.status}`);
  }, 60_000);

  afterAll(async () => {
    await prisma?.cashoutOrder.deleteMany({ where: { owner: { in: [payer.publicKey(), fresh.publicKey()] } } });
    await app?.close();
  });

  it('refuses requests without a session', async () => {
    await http.get('/v1/cashout/account').expect(401);
    await http.get('/v1/cashout/account').set('Authorization', 'Bearer nope').expect(401);
  });

  it('adds a USDC trustline signed by the owner', async () => {
    const auth = await signIn(fresh);
    const before = await http.get('/v1/cashout/account').set('Authorization', auth).expect(200);
    expect(before.body).toMatchObject({ usdc: { accountExists: true, trustline: false } });
    const built = await http.post('/v1/cashout/trustline').set('Authorization', auth).expect(200);
    const sent = await http.post('/v1/cashout/submit').set('Authorization', auth).send({ kind: 'trustline', signedXdr: sign(built.body.xdr, fresh) });
    expect(sent.status).toBe(200);
    expect(sent.body.status).toBe('SUCCESS');
    const after = await http.get('/v1/cashout/account').set('Authorization', auth).expect(200);
    expect(after.body.usdc).toMatchObject({ trustline: true, balance: '0' });
    await http.post('/v1/cashout/trustline').set('Authorization', auth).expect(409);
  }, 90_000);

  it('cashes out USDC to a VietQR beneficiary: quote, order, owner signature, verify, completed', async () => {
    const auth = await signIn(payer);
    const acc = await http.get('/v1/cashout/account').set('Authorization', auth).expect(200);
    expect(acc.body).toMatchObject({ enabled: true, usdc: { trustline: true }, gaian: { linked: true } });
    expect(acc.body.gaian.markets.VN.status).toBe('APPROVED');

    const q = await http.post('/v1/cashout/quote').set('Authorization', auth).send({ qrString: VIETQR, amount: 50000 }).expect(200);
    expect(q.body).toMatchObject({ fiatCurrency: 'VND', country: 'VN' });
    const o = await http.post('/v1/cashout/order').set('Authorization', auth).send({ quoteId: q.body.quoteId }).expect(200);
    expect(o.body.order).toMatchObject({ status: 1, fiatAmount: '50000', fiatCurrency: 'VND' });

    const sent = await http
      .post('/v1/cashout/submit')
      .set('Authorization', auth)
      .send({ kind: 'payment', orderId: o.body.order.orderId, signedXdr: sign(o.body.xdr, payer) });
    expect(sent.status).toBe(200);
    expect(sent.body.status).toBe('SUCCESS');

    let status = sent.body.order.status as number;
    for (let i = 0; i < 20 && ![10, 20, 21, 22].includes(status); i++) {
      await new Promise((r) => setTimeout(r, 3000));
      status = (await http.get(`/v1/cashout/orders/${o.body.order.orderId}`).set('Authorization', auth).expect(200)).body.order.status;
    }
    expect(status).toBe(10);
    const list = await http.get('/v1/cashout/orders').set('Authorization', auth).expect(200);
    expect(list.body.orders[0]).toMatchObject({ orderId: o.body.order.orderId, status: 10, txHash: sent.body.txHash });
  }, 180_000);
});
