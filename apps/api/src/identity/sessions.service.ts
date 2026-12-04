import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { randomToken, sha256Hex } from '../common/crypto.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** `lastSeenAt` is refreshed at most this often, to avoid a write on every request. */
export const TOUCH_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface ResolvedSession {
  sessionId: string;
  user: User;
}

/** Server-side sessions. The cookie holds a 256-bit random token; the DB stores only its SHA-256. */
@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Absolute lifetime of a session (and the cookie's Max-Age). */
  get ttlMs(): number {
    return this.env.SESSION_TTL_DAYS * DAY_MS;
  }

  /** A session unused for this long is dead, even before `expiresAt`. */
  get idleMs(): number {
    return this.env.SESSION_IDLE_DAYS * DAY_MS;
  }

  async create(userId: string, userAgent: string | undefined): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + this.ttlMs);
    await this.prisma.session.create({
      data: { userId, tokenHash: sha256Hex(token), expiresAt, userAgent: userAgent?.slice(0, 256) },
      select: { id: true },
    });
    return { token, expiresAt };
  }

  /** Returns the live session for a cookie token, or null (unknown, expired, idle too long, or user disabled). */
  async resolve(token: string | undefined): Promise<ResolvedSession | null> {
    if (!token || !TOKEN_RE.test(token)) return null;
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { user: true },
    });
    if (!session) return null;
    const now = Date.now();
    if (session.expiresAt.getTime() <= now || now - session.lastSeenAt.getTime() > this.idleMs) {
      await this.prisma.session.deleteMany({ where: { id: session.id } });
      return null;
    }
    if (session.user.disabledAt) return null;
    if (now - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await this.prisma.session.updateMany({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    return { sessionId: session.id, user: session.user };
  }

  /** Deletes the session for a cookie token. Returns its user id if one was revoked. */
  async revoke(token: string | undefined): Promise<string | null> {
    if (!token || !TOKEN_RE.test(token)) return null;
    try {
      const row = await this.prisma.session.delete({ where: { tokenHash: sha256Hex(token) }, select: { userId: true } });
      return row.userId;
    } catch (err) {
      if ((err as { code?: unknown }).code === 'P2025') return null; // already gone
      throw err;
    }
  }

  /** Deletes every session of a user. Returns how many were revoked. */
  async revokeAll(userId: string): Promise<number> {
    const res = await this.prisma.session.deleteMany({ where: { userId } });
    return res.count;
  }
}
