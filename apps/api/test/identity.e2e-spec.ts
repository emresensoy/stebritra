import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Keypair } from '@stellar/stellar-sdk';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { sha256Hex } from '../src/common/crypto.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import type { User } from '../src/generated/prisma/client.js';
import { Authenticated, CurrentUser } from '../src/identity/auth.guard.js';
import { AuthRateLimits } from '../src/identity/auth.service.js';
import { GOOGLE_OIDC_DEPS, pkceChallenge } from '../src/identity/google-oidc.js';
import { IdentityModule } from '../src/identity/identity.module.js';
import { OutboxSender } from '../src/notifications/outbox-sender.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WalletVault } from '../src/wallet/wallet-vault.js';
import { WALLET_VAULT, WalletService } from '../src/wallet/wallet.service.js';

// Runs against a dedicated test database (never the dev one): it truncates identity tables.
const dbName = new URL(process.env.DATABASE_URL ?? 'postgresql://x/none').pathname.slice(1);
if (!/_test/.test(dbName)) throw new Error(`refusing to run e2e against database "${dbName}" (name must contain _test)`);

const APP = 'https://app.test';
const CSRF = { 'x-stebritra-csrf': '1' };
const SESSION = '__Host-stebritra_session';
const OAUTH = '__Host-stebritra_oauth';

@Controller('test-roles')
class RolesTestController {
  @Get('admin')
  @Authenticated('admin')
  admin(@CurrentUser() u: User) {
    return { id: u.id };
  }
  @Get('arbiter')
  @Authenticated('arbiter', 'admin')
  arbiter() {
    return { ok: true };
  }
}
@Module({ imports: [IdentityModule], controllers: [RolesTestController] })
class RolesTestModule {}

const kekDir = mkdtempSync(join(tmpdir(), 'stebritra-e2e-kek-'));
afterAll(() => rmSync(kekDir, { recursive: true, force: true }));

function testEnv(extra: Partial<Env> = {}): Env {
  return { ...loadEnv(), APP_BASE_URL: APP, COOKIE_SECURE: true, WALLET_KEK_FILE: join(kekDir, 'wallet-kek'), ...extra };
}

async function makeApp(env: Env, googleDeps?: unknown): Promise<INestApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule, RolesTestModule] })
    .overrideProvider(ENV)
    .useValue(env);
  if (googleDeps) builder = builder.overrideProvider(GOOGLE_OIDC_DEPS).useValue(googleDeps);
  const app = (await builder.compile()).createNestApplication({ logger: ['error'] });
  await app.init();
  const limits = app.get(AuthRateLimits);
  Object.assign(limits, {
    emailStart: new RateLimiter(10_000, 60_000),
    verify: new RateLimiter(10_000, 60_000),
    googleStart: new RateLimiter(10_000, 60_000),
  });
  return app;
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as string | string[] | undefined;
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
}
function cookieValue(res: request.Response, name: string): string | undefined {
  const c = setCookies(res).find((s) => s.startsWith(`${name}=`));
  return c ? decodeURIComponent(c.split(';')[0]!.slice(name.length + 1)) : undefined;
}

describe('identity, wallet, notifications (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;

  async function latestToken(email: string): Promise<string> {
    const row = await prisma.emailOutbox.findFirstOrThrow({ where: { toEmail: email }, orderBy: { createdAt: 'desc' } });
    return new URL((row.data as { url: string }).url).searchParams.get('token')!;
  }
  async function signIn(email: string): Promise<{ cookie: string; body: { user: { id: string } } }> {
    await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
    const res = await http.post('/auth/email/verify').set(CSRF).send({ token: await latestToken(email) }).expect(200);
    return { cookie: `${SESSION}=${cookieValue(res, SESSION)}`, body: res.body };
  }

  beforeAll(async () => {
    app = await makeApp(testEnv());
    prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe(
      'TRUNCATE "AuditLog", "EmailOutbox", "MagicLinkToken", "Session", "Wallet", "User" RESTART IDENTITY CASCADE',
    );
    http = request(app.getHttpServer());
  });
  afterAll(async () => app.close());

  describe('email magic link', () => {
    it('answers the same way for any email and stores only the token hash', async () => {
      const a = await http.post('/auth/email/start').set(CSRF).send({ email: '  Alice@Example.com ' }).expect(202);
      const b = await http.post('/auth/email/start').set(CSRF).send({ email: 'nobody@example.com' }).expect(202);
      expect(a.body).toEqual({ ok: true });
      expect(b.body).toEqual(a.body);

      const token = await latestToken('alice@example.com');
      const row = await prisma.magicLinkToken.findFirstOrThrow({ where: { email: 'alice@example.com' } });
      expect(row.tokenHash).toBe(sha256Hex(token));
      expect(JSON.stringify(row)).not.toContain(token);
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(15 * 60_000);
      expect(await prisma.user.count()).toBe(0); // start never creates or looks up users
    });

    it('rejects malformed email with 400 and requests without the CSRF header with 403', async () => {
      await http.post('/auth/email/start').set(CSRF).send({ email: 'nope' }).expect(400);
      await http.post('/auth/email/start').send({ email: 'a@example.com' }).expect(403);
      await http.post('/auth/email/start').set(CSRF).set('Origin', 'https://evil.example').send({ email: 'a@example.com' }).expect(403);
      await http.post('/auth/email/start').set(CSRF).set('Origin', APP).send({ email: 'ok@example.com' }).expect(202);
    });

    it('verifies once: creates user + wallet, sets a hardened cookie, audits', async () => {
      const token = await latestToken('alice@example.com');
      const res = await http.post('/auth/email/verify').set(CSRF).send({ token, next: '/orders/1' }).expect(200);
      expect(res.body.redirect).toBe('/orders/1');
      expect(res.body.user).toMatchObject({ email: 'alice@example.com', displayName: 'alice', role: 'user' });
      expect(res.body.user.wallet.publicKey).toMatch(/^G[A-Z2-7]{55}$/);
      expect(JSON.stringify(res.body)).not.toMatch(/encryptedSecret|secret/i);

      const cookie = setCookies(res).find((c) => c.startsWith(`${SESSION}=`))!;
      expect(cookie).toMatch(/; HttpOnly/);
      expect(cookie).toMatch(/; Secure/);
      expect(cookie).toMatch(/; SameSite=Lax/);
      expect(cookie).toMatch(/; Path=\//);
      expect(cookie).not.toMatch(/Domain=/i);
      const sessionToken = cookieValue(res, SESSION)!;
      const session = await prisma.session.findUniqueOrThrow({ where: { tokenHash: sha256Hex(sessionToken) } });
      expect(session.userId).toBe(res.body.user.id);

      // single use
      await http.post('/auth/email/verify').set(CSRF).send({ token }).expect(400);

      const actions = (await prisma.auditLog.findMany({ where: { entityId: res.body.user.id }, orderBy: { id: 'asc' } })).map(
        (a) => a.action,
      );
      expect(actions).toEqual(['user.created', 'wallet.created', 'auth.sign_in']);
    });

    it('stores the wallet secret encrypted and bound to the user (AAD)', async () => {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'alice@example.com' }, include: { wallet: true } });
      const w = user.wallet!;
      expect(w.provider).toBe('local');
      expect(w.keyVersion).toBe(1);
      const vault = app.get<WalletVault>(WALLET_VAULT);
      const seed = vault.open(user.id, w.encryptedSecret!, w.keyVersion!);
      expect(Keypair.fromRawEd25519Seed(seed).publicKey()).toBe(w.publicKey);
      expect(() => vault.open('00000000-0000-4000-8000-000000000000', w.encryptedSecret!, 1)).toThrow();
    });

    it('lets exactly one of many concurrent verifications win', async () => {
      await http.post('/auth/email/start').set(CSRF).send({ email: 'race@example.com' }).expect(202);
      const token = await latestToken('race@example.com');
      const results = await Promise.all(
        Array.from({ length: 12 }, () => http.post('/auth/email/verify').set(CSRF).send({ token })),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 400)).toHaveLength(11);
      expect(await prisma.session.count({ where: { user: { email: 'race@example.com' } } })).toBe(1);
    });

    it('creates one user and one wallet when two links for a new email are used at once', async () => {
      const email = 'twice@example.com';
      await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      const t1 = await latestToken(email);
      await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      const t2 = await latestToken(email);
      const [r1, r2] = await Promise.all([
        http.post('/auth/email/verify').set(CSRF).send({ token: t1 }),
        http.post('/auth/email/verify').set(CSRF).send({ token: t2 }),
      ]);
      expect([r1.status, r2.status]).toEqual([200, 200]);
      expect(r1.body.user.id).toBe(r2.body.user.id);
      expect(r1.body.user.wallet.publicKey).toBe(r2.body.user.wallet.publicKey);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(await prisma.wallet.count({ where: { user: { email } } })).toBe(1);
    });

    it('refuses an expired token', async () => {
      await http.post('/auth/email/start').set(CSRF).send({ email: 'late@example.com' }).expect(202);
      const token = await latestToken('late@example.com');
      await prisma.magicLinkToken.update({ where: { tokenHash: sha256Hex(token) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await http.post('/auth/email/verify').set(CSRF).send({ token }).expect(400);
    });

    it('GET verify redirects to an allow-listed path only, and to the sign-in page on failure', async () => {
      await http.post('/auth/email/start').set(CSRF).send({ email: 'get@example.com' }).expect(202);
      const ok = await http.get('/auth/email/verify').query({ token: await latestToken('get@example.com'), next: '/sell' }).expect(302);
      expect(ok.headers.location).toBe(`${APP}/sell`);
      expect(ok.headers['cache-control']).toBe('no-store');
      expect(ok.headers['referrer-policy']).toBe('no-referrer');
      expect(cookieValue(ok, SESSION)).toBeTruthy();

      await http.post('/auth/email/start').set(CSRF).send({ email: 'get@example.com' }).expect(202);
      const evil = await http
        .get('/auth/email/verify')
        .query({ token: await latestToken('get@example.com'), next: '//evil.example/x' })
        .expect(302);
      expect(evil.headers.location).toBe(`${APP}/`);

      const bad = await http.get('/auth/email/verify').query({ token: 'A'.repeat(43) }).expect(302);
      expect(bad.headers.location).toBe(`${APP}/signin?error=link`);
      expect(cookieValue(bad, SESSION)).toBeUndefined();
    });

    it('drops requests past the per-email limit but answers the same', async () => {
      const email = 'limit@example.com';
      for (let i = 0; i < 5; i++) await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      expect(await prisma.magicLinkToken.count({ where: { email } })).toBe(3);
      expect(await prisma.emailOutbox.count({ where: { toEmail: email } })).toBe(3);
    });

    it('rate-limits per IP with 429', async () => {
      const limits = app.get(AuthRateLimits);
      const saved = limits.emailStart;
      Object.assign(limits, { emailStart: new RateLimiter(2, 60_000) });
      try {
        await http.post('/auth/email/start').set(CSRF).send({ email: 'ip1@example.com' }).expect(202);
        await http.post('/auth/email/start').set(CSRF).send({ email: 'ip2@example.com' }).expect(202);
        await http.post('/auth/email/start').set(CSRF).send({ email: 'ip3@example.com' }).expect(429);
      } finally {
        Object.assign(limits, { emailStart: saved });
      }
    });

    it('refuses sign-in for a disabled user', async () => {
      await signIn('disabled@example.com');
      await prisma.user.update({ where: { email: 'disabled@example.com' }, data: { disabledAt: new Date() } });
      await http.post('/auth/email/start').set(CSRF).send({ email: 'disabled@example.com' }).expect(202);
      await http.post('/auth/email/verify').set(CSRF).send({ token: await latestToken('disabled@example.com') }).expect(400);
    });
  });

  describe('sessions, roles, logout', () => {
    it('GET /auth/me returns the user with the session cookie, 401 without', async () => {
      const { cookie, body } = await signIn('me@example.com');
      const me = await http.get('/auth/me').set('Cookie', cookie).expect(200);
      expect(me.body.user).toMatchObject({ id: body.user.id, email: 'me@example.com', displayName: 'me' });
      await http.get('/auth/me').expect(401);
      await http.get('/auth/me').set('Cookie', `${SESSION}=${'A'.repeat(43)}`).expect(401);
      // a cookie for a disabled account stops working
      await prisma.user.update({ where: { id: body.user.id }, data: { disabledAt: new Date() } });
      await http.get('/auth/me').set('Cookie', cookie).expect(401);
    });

    it('rejects expired sessions', async () => {
      const { cookie } = await signIn('expired@example.com');
      const token = cookie.split('=')[1]!;
      await prisma.session.update({ where: { tokenHash: sha256Hex(token) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await http.get('/auth/me').set('Cookie', cookie).expect(401);
      expect(await prisma.session.count({ where: { tokenHash: sha256Hex(token) } })).toBe(0);
    });

    it('checks roles', async () => {
      const { cookie, body } = await signIn('roles@example.com');
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(403);
      await http.get('/test-roles/arbiter').set('Cookie', cookie).expect(403);
      await prisma.user.update({ where: { id: body.user.id }, data: { role: 'arbiter' } });
      await http.get('/test-roles/arbiter').set('Cookie', cookie).expect(200);
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(403);
      await prisma.user.update({ where: { id: body.user.id }, data: { role: 'admin' } });
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(200).expect({ id: body.user.id });
    });

    it('replaces the previous session on a new sign-in from the same browser', async () => {
      const first = await signIn('rotate@example.com');
      await http.post('/auth/email/start').set(CSRF).send({ email: 'rotate@example.com' }).expect(202);
      const res = await http
        .post('/auth/email/verify')
        .set(CSRF)
        .set('Cookie', first.cookie)
        .send({ token: await latestToken('rotate@example.com') })
        .expect(200);
      expect(cookieValue(res, SESSION)).not.toBe(first.cookie.split('=')[1]);
      await http.get('/auth/me').set('Cookie', first.cookie).expect(401);
    });

    it('logout needs the CSRF header, revokes the session, clears the cookie and audits', async () => {
      const { cookie, body } = await signIn('logout@example.com');
      await http.post('/auth/logout').set('Cookie', cookie).expect(403);
      const res = await http.post('/auth/logout').set(CSRF).set('Cookie', cookie).expect(204);
      const cleared = setCookies(res).find((c) => c.startsWith(`${SESSION}=`))!;
      expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
      await http.get('/auth/me').set('Cookie', cookie).expect(401);
      await http.post('/auth/logout').set(CSRF).expect(204); // idempotent
      const last = await prisma.auditLog.findFirstOrThrow({ where: { entityId: body.user.id }, orderBy: { id: 'desc' } });
      expect(last.action).toBe('auth.sign_out');
    });

    it('Google routes are 404 while Google is not configured', async () => {
      await http.get('/auth/google/start').expect(404);
      await http.get('/auth/google/callback').query({ code: 'x', state: 'y' }).expect(404);
    });
  });

  describe('wallet', () => {
    it('ensureWallet is idempotent under concurrency', async () => {
      const user = await prisma.user.create({ data: { email: 'conc@example.com', displayName: 'conc' } });
      const wallets = app.get(WalletService);
      const results = await Promise.all(Array.from({ length: 8 }, () => wallets.ensureWallet(user.id)));
      expect(new Set(results.map((r) => r.publicKey)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await prisma.wallet.count({ where: { userId: user.id } })).toBe(1);
      expect(await prisma.auditLog.count({ where: { entityId: user.id, action: 'wallet.created' } })).toBe(1);
      await expect(wallets.getPublicKey(user.id)).resolves.toBe(results[0]!.publicKey);
    });
  });

  describe('email outbox sender (stub transport, no real email)', () => {
    it('claims due rows only, sends, clears data, and backs off on failure', async () => {
      await prisma.emailOutbox.updateMany({ where: { status: 'pending' }, data: { status: 'sent', data: {} } });
      const data = { url: `${APP}/auth/verify?token=x`, expiresAt: new Date(Date.now() + 600_000).toISOString() };
      const due = await prisma.emailOutbox.create({
        data: { toEmail: 'due@example.com', template: 'magic-link', data, sendAfter: new Date(Date.now() - 1000) },
      });
      const later = await prisma.emailOutbox.create({
        data: { toEmail: 'later@example.com', template: 'magic-link', data, sendAfter: new Date(Date.now() + 60_000) },
      });

      const sent: string[] = [];
      const env = app.get<Env>(ENV);
      const ok = new OutboxSender(prisma, { send: async (m) => void sent.push(m.to) }, env);
      await expect(ok.processBatch()).resolves.toEqual({ sent: 1, retried: 0, failed: 0 });
      expect(sent).toEqual(['due@example.com']);
      const dueRow = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: due.id } });
      expect(dueRow).toMatchObject({ status: 'sent', attempts: 1, data: {} });
      expect(dueRow.sentAt).toBeInstanceOf(Date);
      expect((await prisma.emailOutbox.findUniqueOrThrow({ where: { id: later.id } })).status).toBe('pending');

      // failure: retried later, not immediately re-claimed
      await prisma.emailOutbox.update({ where: { id: later.id }, data: { sendAfter: new Date(Date.now() - 1000) } });
      const failing = new OutboxSender(prisma, { send: () => Promise.reject(new Error('451 temporary')) }, env);
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 1, failed: 0 });
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 0 });
      const retried = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: later.id } });
      expect(retried).toMatchObject({ status: 'pending', attempts: 1, lastError: '451 temporary' });
      expect(retried.sendAfter.getTime()).toBeGreaterThan(Date.now() + 20_000);

      // give up after EMAIL_MAX_ATTEMPTS
      await prisma.emailOutbox.update({
        where: { id: later.id },
        data: { attempts: env.EMAIL_MAX_ATTEMPTS - 1, sendAfter: new Date(Date.now() - 1000) },
      });
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 1 });
      expect(await prisma.emailOutbox.findUniqueOrThrow({ where: { id: later.id } })).toMatchObject({ status: 'failed', data: {} });
    });
  });
});

describe('Google sign-in (e2e, mocked token endpoint and JWKS)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: ReturnType<typeof request>;
  let privateKey: CryptoKey;
  let jwk: JWK;
  const fetchMock = vi.fn();
  const clientId = 'test-client.apps.googleusercontent.com';
  let nextClaims: Record<string, unknown> = {};

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256', { extractable: true });
    privateKey = kp.privateKey;
    jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
    const env = testEnv({
      GOOGLE_CLIENT_ID: clientId,
      GOOGLE_CLIENT_SECRET: 'test-secret',
      GOOGLE_REDIRECT_URL: `${APP}/api/auth/google/callback`,
    });
    app = await makeApp(env, { fetch: fetchMock, jwks: createLocalJWKSet({ keys: [jwk] }) });
    prisma = app.get(PrismaService);
    http = request(app.getHttpServer());

    // The token endpoint mock signs an ID token with the nonce from the request's authorization URL.
    fetchMock.mockImplementation(async () => {
      const idToken = await new SignJWT({ email_verified: true, ...nextClaims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer('https://accounts.google.com')
        .setAudience(clientId)
        .setSubject(String(nextClaims.sub))
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      return new Response(JSON.stringify({ id_token: idToken, access_token: 'x' }), { status: 200 });
    });
  });
  afterAll(async () => app.close());

  async function start(next = '/orders') {
    const res = await http.get('/auth/google/start').query({ next }).expect(302);
    const loc = new URL(res.headers.location!);
    return {
      state: loc.searchParams.get('state')!,
      nonce: loc.searchParams.get('nonce')!,
      challenge: loc.searchParams.get('code_challenge')!,
      cookie: `${OAUTH}=${cookieValue(res, OAUTH)}`,
      oauthSetCookie: setCookies(res).find((c) => c.startsWith(`${OAUTH}=`))!,
    };
  }

  it('links by verified email to an existing user, uses PKCE and redirects to next', async () => {
    const existing = await prisma.user.create({ data: { email: 'gl@example.com', displayName: 'gl' } });
    const s = await start('/orders/7');
    expect(s.oauthSetCookie).toMatch(/HttpOnly/);
    expect(s.oauthSetCookie).toMatch(/Secure/);
    nextClaims = { sub: 'g-sub-1', email: 'GL@example.com', nonce: s.nonce };
    fetchMock.mockClear();

    const res = await http.get('/auth/google/callback').query({ code: 'code-1', state: s.state }).set('Cookie', s.cookie).expect(302);
    expect(res.headers.location).toBe(`${APP}/orders/7`);
    expect(cookieValue(res, SESSION)).toBeTruthy();
    const body = new URLSearchParams(fetchMock.mock.calls[0]![1].body as string);
    expect(pkceChallenge(body.get('code_verifier')!)).toBe(s.challenge);
    expect(body.get('redirect_uri')).toBe(`${APP}/api/auth/google/callback`);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: existing.id }, include: { wallet: true } });
    expect(user.googleSub).toBe('g-sub-1');
    expect(user.wallet).not.toBeNull();
    expect(await prisma.user.count({ where: { email: 'gl@example.com' } })).toBe(1);
  });

  it('finds the user by sub next time, creates new users with a wallet', async () => {
    const s1 = await start();
    nextClaims = { sub: 'g-sub-1', email: 'gl@example.com', nonce: s1.nonce };
    await http.get('/auth/google/callback').query({ code: 'c', state: s1.state }).set('Cookie', s1.cookie).expect(302);

    const s2 = await start();
    nextClaims = { sub: 'g-sub-new', email: 'NewG@example.com', nonce: s2.nonce };
    const res = await http.get('/auth/google/callback').query({ code: 'c', state: s2.state }).set('Cookie', s2.cookie).expect(302);
    expect(res.headers.location).toBe(`${APP}/orders`);
    const u = await prisma.user.findUniqueOrThrow({ where: { email: 'newg@example.com' }, include: { wallet: true } });
    expect(u).toMatchObject({ googleSub: 'g-sub-new', displayName: 'newg' });
    expect(u.wallet?.publicKey).toMatch(/^G/);
  });

  it.each([
    ['state mismatch', (s: { state: string }) => ({ state: s.state + 'x' }), {}],
    ['missing oauth cookie', () => ({ noCookie: true }), {}],
    ['nonce mismatch', () => ({}), { nonce: 'other' }],
    ['email not verified', () => ({}), { email_verified: false }],
    ['provider error', () => ({ error: 'access_denied' }), {}],
  ])('fails closed on %s', async (_name, tweak, claims) => {
    const s = await start();
    nextClaims = { sub: 'g-sub-x', email: 'x@example.com', nonce: s.nonce, ...claims };
    const t = tweak(s) as { state?: string; noCookie?: boolean; error?: string };
    const req = http
      .get('/auth/google/callback')
      .query({ code: 'c', state: t.state ?? s.state, ...(t.error ? { error: t.error } : {}) });
    if (!t.noCookie) req.set('Cookie', s.cookie);
    const res = await req.expect(302);
    expect(res.headers.location).toBe(`${APP}/signin?error=google`);
    expect(cookieValue(res, SESSION)).toBeUndefined();
    expect(await prisma.user.count({ where: { email: 'x@example.com' } })).toBe(0);
  });

  it('refuses to relink an account already bound to another Google sub', async () => {
    const s = await start();
    nextClaims = { sub: 'g-sub-other', email: 'gl@example.com', nonce: s.nonce };
    const res = await http.get('/auth/google/callback').query({ code: 'c', state: s.state }).set('Cookie', s.cookie).expect(302);
    expect(res.headers.location).toBe(`${APP}/signin?error=google`);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'gl@example.com' } })).googleSub).toBe('g-sub-1');
  });

  it('ignores a foreign redirect target', async () => {
    const s = await start('https://evil.example/');
    nextClaims = { sub: 'g-sub-1', email: 'gl@example.com', nonce: s.nonce };
    const res = await http.get('/auth/google/callback').query({ code: 'c', state: s.state }).set('Cookie', s.cookie).expect(302);
    expect(res.headers.location).toBe(`${APP}/`);
  });
});
