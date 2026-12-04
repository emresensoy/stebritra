import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config.js';
import { parseCookies } from '../common/cookies.js';
import { RateLimiter } from '../common/rate-limiter.js';
import type { User } from '../generated/prisma/client.js';
import { WalletService } from '../wallet/wallet.service.js';
import { clearCookieOptions, cookieOptions, sessionCookieName } from './cookies.js';
import { SessionsService } from './sessions.service.js';

const WINDOW_MS = 15 * 60_000;

/** Per-IP limits (in memory, per API process). Per-email limits live in MagicLinkService (DB). */
@Injectable()
export class AuthRateLimits {
  readonly emailStart = new RateLimiter(10, WINDOW_MS);
  readonly verify = new RateLimiter(30, WINDOW_MS);
  readonly peek = new RateLimiter(30, WINDOW_MS);
  readonly googleStart = new RateLimiter(30, WINDOW_MS);
}

export type SignInMethod = 'email' | 'google';

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: string;
  wallet: { publicKey: string } | null;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly sessions: SessionsService,
    private readonly wallets: WalletService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Finishes any sign-in: refuses disabled users, makes sure the wallet exists (created at first
   * sign-in, ADR-0003), replaces any session the browser already had, sets the cookie, audits.
   */
  async completeSignIn(user: User, method: SignInMethod, newUser: boolean, req: Request, res: Response) {
    if (user.disabledAt) throw new ForbiddenException({ error: 'account_disabled' });
    const wallet = await this.wallets.ensureWallet(user.id);

    const name = sessionCookieName(this.env.COOKIE_SECURE);
    await this.sessions.revoke(parseCookies(req.headers.cookie)[name]);
    const { token } = await this.sessions.create(user.id, req.headers['user-agent']);
    res.cookie(name, token, cookieOptions(this.env.COOKIE_SECURE, this.sessions.ttlMs));

    await this.audit.record({
      actorKind: 'user',
      actorId: user.id,
      action: 'auth.sign_in',
      entityType: 'user',
      entityId: user.id,
      data: { method, newUser, ip: req.ip ?? null },
    });
    return this.toPublic(user, wallet.publicKey);
  }

  async signOut(req: Request, res: Response): Promise<void> {
    const name = sessionCookieName(this.env.COOKIE_SECURE);
    const userId = await this.sessions.revoke(parseCookies(req.headers.cookie)[name]);
    res.clearCookie(name, clearCookieOptions(this.env.COOKIE_SECURE));
    if (userId) {
      await this.audit.record({ actorKind: 'user', actorId: userId, action: 'auth.sign_out', entityType: 'user', entityId: userId });
    }
  }

  /** Revokes every session of the user (all devices) and clears this browser's cookie. */
  async signOutEverywhere(user: User, res: Response): Promise<number> {
    const count = await this.sessions.revokeAll(user.id);
    res.clearCookie(sessionCookieName(this.env.COOKIE_SECURE), clearCookieOptions(this.env.COOKIE_SECURE));
    await this.audit.record({
      actorKind: 'user',
      actorId: user.id,
      action: 'auth.sign_out_all',
      entityType: 'user',
      entityId: user.id,
      data: { sessions: count },
    });
    return count;
  }

  async describe(user: User): Promise<PublicUser> {
    return this.toPublic(user, await this.wallets.getPublicKey(user.id));
  }

  private toPublic(user: User, publicKey: string | null): PublicUser {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      wallet: publicKey ? { publicKey } : null,
    };
  }
}
