import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Keypair } from '@stellar/stellar-sdk';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { sha256Hex } from '../src/common/crypto.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import { ENV, loadEnv, type Env } from '../src/config.js';
import type { User } from '../src/generated/prisma/client.js';
import { configureHttp } from '../src/http-setup.js';
import { Authenticated, CurrentUser } from '../src/identity/auth.guard.js';
import { AuthRateLimits } from '../src/identity/auth.service.js';
import { GOOGLE_OIDC_DEPS, pkceChallenge } from '../src/identity/google-oidc.js';
import { IdentityModule } from '../src/identity/identity.module.js';
import { OutboxSender } from '../src/notifications/outbox-sender.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { WalletVault } from '../src/wallet/wallet-vault.js';
import { WALLET_VAULT, WalletService } from '../src/wallet/wallet.service.js';

// Runs against a dedicated test database (checked in setup-e2e.ts); it truncates identity tables.
// The KEK is a throwaway file created by setup-e2e.ts.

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

/** Class-level roles must survive a bare method-level `@Authenticated()`. */
@Controller('test-class-roles')
@Authenticated('admin')
class ClassRolesTestController {
  @Get('inherit')
  @Authenticated()
  inherit() {
    return { ok: true };
  }
}

@Module({ imports: [IdentityModule], controllers: [RolesTestController, ClassRolesTestController] })
class RolesTestModule {}

function testEnv(extra: Partial<Env> = {}): Env {
  return { ...loadEnv(), APP_BASE_URL: APP, COOKIE_SECURE: true, ...extra };
}

async function makeApp(env: Env, googleDeps?: unknown): Promise<NestExpressApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule, RolesTestModule] })
    .overrideProvider(ENV)
    .useValue(env);
  if (googleDeps) builder = builder.overrideProvider(GOOGLE_OIDC_DEPS).useValue(googleDeps);
  const app = (await builder.compile()).createNestApplication<NestExpressApplication>({ logger: ['error'] });
  configureHttp(app, env);
  await app.init();
  const limits = app.get(AuthRateLimits);
  Object.assign(limits, {
    emailStart: new RateLimiter(10_000, 60_000),
    verify: new RateLimiter(10_000, 60_000),
    peek: new RateLimiter(10_000, 60_000),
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
  let app: NestExpressApplication;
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

  describe('KEK at boot', () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'stebritra-e2e-kek2-'));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('the running app recorded the key check for version 1', async () => {
      await expect(prisma.kekCheck.findUnique({ where: { version: 1 } })).resolves.toMatchObject({ version: 1 });
    });

    it('refuses to start when the KEK file is missing, and does not create it', async () => {
      const path = join(dir, 'missing-kek');
      await expect(makeApp(testEnv({ WALLET_KEK_FILE: path }))).rejects.toThrow(/does not exist/);
      await expect(import('node:fs').then((fs) => fs.existsSync(path))).resolves.toBe(false);
    });

    it('refuses to start with a different KEK than the one recorded', async () => {
      const path = join(dir, 'other-kek');
      writeFileSync(path, randomBytes(32), { mode: 0o600 });
      await expect(makeApp(testEnv({ WALLET_KEK_FILE: path }))).rejects.toThrow(/wrong or replaced KEK/);
    });
  });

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

    it('has no GET that consumes a link (login CSRF)', async () => {
      const token = await latestToken('alice@example.com');
      await http.get('/auth/email/verify').query({ token }).expect(404);
      expect((await prisma.magicLinkToken.findUniqueOrThrow({ where: { tokenHash: sha256Hex(token) } })).usedAt).toBeNull();
    });

    it('peek shows the masked email without consuming; same 400 for unknown/used/expired', async () => {
      const token = await latestToken('alice@example.com');
      await http.post('/auth/email/peek').send({ token }).expect(403); // CSRF header required
      const res = await http.post('/auth/email/peek').set(CSRF).send({ token }).expect(200);
      expect(res.body).toEqual({ email: 'a***@example.com' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect((await prisma.magicLinkToken.findUniqueOrThrow({ where: { tokenHash: sha256Hex(token) } })).usedAt).toBeNull();
      const unknown = await http.post('/auth/email/peek').set(CSRF).send({ token: 'A'.repeat(43) }).expect(400);
      expect(unknown.body).toEqual({ error: 'invalid_or_expired' });
    });

    it('peek is rate-limited per IP', async () => {
      const limits = app.get(AuthRateLimits);
      const saved = limits.peek;
      Object.assign(limits, { peek: new RateLimiter(1, 60_000) });
      try {
        await http.post('/auth/email/peek').set(CSRF).send({ token: 'A'.repeat(43) }).expect(400);
        await http.post('/auth/email/peek').set(CSRF).send({ token: 'A'.repeat(43) }).expect(429);
      } finally {
        Object.assign(limits, { peek: saved });
      }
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

      // single use, and peek no longer shows it
      await http.post('/auth/email/verify').set(CSRF).send({ token }).expect(400);
      await http.post('/auth/email/peek').set(CSRF).send({ token }).expect(400);

      const actions = (await prisma.auditLog.findMany({ where: { entityId: res.body.user.id }, orderBy: { id: 'asc' } })).map(
        (a) => a.action,
      );
      expect(actions).toEqual(['user.created', 'wallet.created', 'auth.sign_in']);
    });

    it('stores the wallet secret versioned, encrypted and bound to user + public key', async () => {
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'alice@example.com' }, include: { wallet: true } });
      const w = user.wallet!;
      expect(w.provider).toBe('local');
      expect(w.keyVersion).toBe(1);
      expect(w.encryptedSecret![0]).toBe(0x01);
      const vault = app.get<WalletVault>(WALLET_VAULT);
      const seed = vault.open(user.id, w.publicKey, w.encryptedSecret!, w.keyVersion!);
      expect(Keypair.fromRawEd25519Seed(seed).publicKey()).toBe(w.publicKey);
      expect(() => vault.open('00000000-0000-4000-8000-000000000000', w.publicKey, w.encryptedSecret!, 1)).toThrow();
      expect(() => vault.open(user.id, Keypair.random().publicKey(), w.encryptedSecret!, 1)).toThrow();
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

    it('using one link invalidates the email’s other links, even when used at the same time', async () => {
      const email = 'twice@example.com';
      await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      const t1 = await latestToken(email);
      await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      const t2 = await latestToken(email);
      expect(t2).not.toBe(t1);
      const results = await Promise.all([
        http.post('/auth/email/verify').set(CSRF).send({ token: t1 }),
        http.post('/auth/email/verify').set(CSRF).send({ token: t2 }),
      ]);
      expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([200, 400]);
      expect(await prisma.user.count({ where: { email } })).toBe(1);
      expect(await prisma.wallet.count({ where: { user: { email } } })).toBe(1);
      expect(await prisma.magicLinkToken.count({ where: { email, usedAt: null } })).toBe(0);
    });

    it('refuses an expired token', async () => {
      await http.post('/auth/email/start').set(CSRF).send({ email: 'late@example.com' }).expect(202);
      const token = await latestToken('late@example.com');
      await prisma.magicLinkToken.update({ where: { tokenHash: sha256Hex(token) }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await http.post('/auth/email/peek').set(CSRF).send({ token }).expect(400);
      await http.post('/auth/email/verify').set(CSRF).send({ token }).expect(400);
    });

    it('drops requests past the per-email limit but answers the same', async () => {
      const email = 'limit@example.com';
      for (let i = 0; i < 5; i++) await http.post('/auth/email/start').set(CSRF).send({ email }).expect(202);
      expect(await prisma.magicLinkToken.count({ where: { email } })).toBe(3);
      expect(await prisma.emailOutbox.count({ where: { toEmail: email } })).toBe(3);
    });

    it('keeps the per-email limit under concurrent requests', async () => {
      const email = 'burst@example.com';
      const results = await Promise.all(Array.from({ length: 10 }, () => http.post('/auth/email/start').set(CSRF).send({ email })));
      expect(results.every((r) => r.status === 202)).toBe(true);
      expect(await prisma.magicLinkToken.count({ where: { email } })).toBe(3);
    });

    it('rate-limits per IP with 429, keyed by the X-Forwarded-For of a trusted proxy only', async () => {
      const limits = app.get(AuthRateLimits);
      const saved = limits.emailStart;
      Object.assign(limits, { emailStart: new RateLimiter(2, 60_000) });
      const express = app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void };
      try {
        const from = (ip: string, email: string) => http.post('/auth/email/start').set(CSRF).set('X-Forwarded-For', ip).send({ email });
        await from('198.51.100.1', 'ip1@example.com').expect(202);
        await from('198.51.100.1', 'ip2@example.com').expect(202);
        await from('198.51.100.1', 'ip3@example.com').expect(429);
        await from('198.51.100.2', 'ip4@example.com').expect(202); // loopback proxy is trusted: other client
        // IPv6 clients are limited per /64
        await from('2001:db8:1:2::1', 'ip5@example.com').expect(202);
        await from('2001:db8:1:2::ffff', 'ip6@example.com').expect(202);
        await from('2001:db8:1:2:abcd::7', 'ip7@example.com').expect(429);
        // An untrusted peer's X-Forwarded-For is ignored: everything counts against the socket address.
        express.set('trust proxy', ['10.9.9.9']);
        Object.assign(limits, { emailStart: new RateLimiter(2, 60_000) });
        await from('203.0.113.1', 'ip8@example.com').expect(202);
        await from('203.0.113.2', 'ip9@example.com').expect(202);
        await from('203.0.113.3', 'ip10@example.com').expect(429);
      } finally {
        express.set('trust proxy', ['loopback']);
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

    it('enforces the 14-day idle timeout and refreshes lastSeenAt at most hourly', async () => {
      const { cookie } = await signIn('idle@example.com');
      const where = { tokenHash: sha256Hex(cookie.split('=')[1]!) };
      const halfHourAgo = new Date(Date.now() - 30 * 60_000);
      await prisma.session.update({ where, data: { lastSeenAt: halfHourAgo } });
      await http.get('/auth/me').set('Cookie', cookie).expect(200);
      expect((await prisma.session.findUniqueOrThrow({ where })).lastSeenAt.getTime()).toBe(halfHourAgo.getTime());

      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
      await prisma.session.update({ where, data: { lastSeenAt: twoHoursAgo } });
      await http.get('/auth/me').set('Cookie', cookie).expect(200);
      expect((await prisma.session.findUniqueOrThrow({ where })).lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000);

      await prisma.session.update({ where, data: { lastSeenAt: new Date(Date.now() - 15 * 24 * 60 * 60_000) } });
      await http.get('/auth/me').set('Cookie', cookie).expect(401);
      expect(await prisma.session.count({ where })).toBe(0);
    });

    it('checks roles', async () => {
      const { cookie, body } = await signIn('roles@example.com');
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(403);
      await http.get('/test-roles/arbiter').set('Cookie', cookie).expect(403);
      await http.get('/test-class-roles/inherit').set('Cookie', cookie).expect(403);
      await prisma.user.update({ where: { id: body.user.id }, data: { role: 'arbiter' } });
      await http.get('/test-roles/arbiter').set('Cookie', cookie).expect(200);
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(403);
      await http.get('/test-class-roles/inherit').set('Cookie', cookie).expect(403);
      await prisma.user.update({ where: { id: body.user.id }, data: { role: 'admin' } });
      await http.get('/test-roles/admin').set('Cookie', cookie).expect(200).expect({ id: body.user.id });
      await http.get('/test-class-roles/inherit').set('Cookie', cookie).expect(200);
      await http.get('/test-class-roles/inherit').expect(401);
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

    it('logout-all revokes every session of the user only', async () => {
      const a = await signIn('all@example.com');
      const b = await signIn('all@example.com');
      const other = await signIn('bystander@example.com');
      await http.post('/auth/logout-all').set('Cookie', a.cookie).expect(403); // CSRF
      await http.post('/auth/logout-all').set(CSRF).expect(401);
      const res = await http.post('/auth/logout-all').set(CSRF).set('Cookie', a.cookie).expect(200);
      expect(res.body).toEqual({ revoked: 2 });
      await http.get('/auth/me').set('Cookie', a.cookie).expect(401);
      await http.get('/auth/me').set('Cookie', b.cookie).expect(401);
      await http.get('/auth/me').set('Cookie', other.cookie).expect(200);
      const last = await prisma.auditLog.findFirstOrThrow({ where: { entityId: a.body.user.id }, orderBy: { id: 'desc' } });
      expect(last).toMatchObject({ action: 'auth.sign_out_all', data: { sessions: 2 } });
    });

    it('sends Referrer-Policy: no-referrer on every response', async () => {
      for (const res of [await http.get('/health'), await http.get('/no-such-route'), await http.post('/auth/email/start')]) {
        expect(res.headers['referrer-policy']).toBe('no-referrer');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      }
    });

    it('Google start goes back to /signin?error=google and the callback is 404 while Google is not configured', async () => {
      const res = await http.get('/auth/google/start').expect(302);
      expect(res.headers.location).toMatch(/\/signin\?error=google$/);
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
    const data = () => ({ url: `${APP}/auth/verify?token=x`, expiresAt: new Date(Date.now() + 600_000).toISOString() });

    it('claims due rows only, sends, clears data, and backs off on failure', async () => {
      await prisma.emailOutbox.updateMany({ where: { status: 'pending' }, data: { status: 'sent', data: {} } });
      const due = await prisma.emailOutbox.create({
        data: { toEmail: 'due@example.com', template: 'magic-link', data: data(), sendAfter: new Date(Date.now() - 1000) },
      });
      const later = await prisma.emailOutbox.create({
        data: { toEmail: 'later@example.com', template: 'magic-link', data: data(), sendAfter: new Date(Date.now() + 60_000) },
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

      await prisma.emailOutbox.update({ where: { id: later.id }, data: { sendAfter: new Date(Date.now() - 1000) } });
      const failing = new OutboxSender(prisma, { send: () => Promise.reject(new Error('451 temporary')) }, env);
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 1, failed: 0 });
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 0 });
      const retried = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: later.id } });
      expect(retried).toMatchObject({ status: 'pending', attempts: 1, lastError: '451 temporary' });
      expect(retried.sendAfter.getTime()).toBeGreaterThan(Date.now() + 20_000);

      await prisma.emailOutbox.update({
        where: { id: later.id },
        data: { attempts: env.EMAIL_MAX_ATTEMPTS - 1, sendAfter: new Date(Date.now() - 1000) },
      });
      await expect(failing.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 1 });
      expect(await prisma.emailOutbox.findUniqueOrThrow({ where: { id: later.id } })).toMatchObject({ status: 'failed', data: {} });
    });

    it('two workers running at once never send the same row twice', async () => {
      await prisma.emailOutbox.updateMany({ where: { status: 'pending' }, data: { status: 'sent', data: {} } });
      const ids = await Promise.all(
        Array.from({ length: 15 }, (_, i) =>
          prisma.emailOutbox
            .create({ data: { toEmail: `w${i}@example.com`, template: 'magic-link', data: data(), sendAfter: new Date(Date.now() - 1000) } })
            .then((r) => r.id),
        ),
      );
      const sends: string[] = [];
      const slow = { send: async (m: { to: string }) => void (await new Promise((r) => setTimeout(r, 20)), sends.push(m.to)) };
      const env = app.get<Env>(ENV);
      const w1 = new OutboxSender(prisma, slow, env);
      const w2 = new OutboxSender(prisma, slow, env);
      const [r1, r2] = await Promise.all([w1.processBatch(), w2.processBatch()]);
      expect(r1.sent + r2.sent).toBe(15);
      expect(r1.sent).toBeGreaterThan(0);
      expect(r2.sent).toBeGreaterThan(0);
      expect(sends).toHaveLength(15);
      expect(new Set(sends).size).toBe(15);
      const rows = await prisma.emailOutbox.findMany({ where: { id: { in: ids } } });
      expect(rows.every((r) => r.status === 'sent' && r.attempts === 1)).toBe(true);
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
  async function callback(claims: Record<string, unknown>, next?: string) {
    const s = await start(next);
    nextClaims = { ...claims, nonce: claims.nonce ?? s.nonce };
    return http.get('/auth/google/callback').query({ code: 'c', state: s.state }).set('Cookie', s.cookie).expect(302);
  }

  it('links a Gmail address to the existing account, uses PKCE and redirects to next', async () => {
    const existing = await prisma.user.create({ data: { email: 'gl@gmail.com', displayName: 'gl' } });
    const s = await start('/orders/7');
    expect(s.oauthSetCookie).toMatch(/HttpOnly/);
    expect(s.oauthSetCookie).toMatch(/Secure/);
    nextClaims = { sub: 'g-sub-1', email: 'GL@gmail.com', nonce: s.nonce };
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
    expect(await prisma.user.count({ where: { email: 'gl@gmail.com' } })).toBe(1);
  });

  it('links a Workspace account whose hd is the email domain', async () => {
    await prisma.user.create({ data: { email: 'ws@corp.example', displayName: 'ws' } });
    const res = await callback({ sub: 'g-sub-ws', email: 'ws@corp.example', hd: 'corp.example' });
    expect(res.headers.location).toBe(`${APP}/orders`);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'ws@corp.example' } })).googleSub).toBe('g-sub-ws');
  });

  it('does not link a non-Google email to an existing account (error=google_link)', async () => {
    await prisma.user.create({ data: { email: 'plain@example.com', displayName: 'plain' } });
    for (const claims of [
      { sub: 'g-sub-plain', email: 'plain@example.com' },
      { sub: 'g-sub-plain', email: 'plain@example.com', hd: 'other.example' },
    ]) {
      const res = await callback(claims);
      expect(res.headers.location).toBe(`${APP}/signin?error=google_link`);
      expect(cookieValue(res, SESSION)).toBeUndefined();
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'plain@example.com' } })).googleSub).toBeNull();
  });

  it('finds the user by sub next time, and creates new users (any domain) with a wallet', async () => {
    await callback({ sub: 'g-sub-1', email: 'gl@gmail.com' }).then((r) => expect(r.headers.location).toBe(`${APP}/orders`));
    const res = await callback({ sub: 'g-sub-new', email: 'NewG@example.com' });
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
    ['azp of another client', () => ({}), { azp: 'other-client' }],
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
    const res = await callback({ sub: 'g-sub-other', email: 'gl@gmail.com' });
    expect(res.headers.location).toBe(`${APP}/signin?error=google`);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'gl@gmail.com' } })).googleSub).toBe('g-sub-1');
  });

  it('ignores a foreign redirect target', async () => {
    const res = await callback({ sub: 'g-sub-1', email: 'gl@gmail.com' }, 'https://evil.example/');
    expect(res.headers.location).toBe(`${APP}/`);
  });
});
