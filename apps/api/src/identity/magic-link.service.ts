import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { randomToken, sha256Hex } from '../common/crypto.js';
import { OutboxService } from '../notifications/outbox.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const MAGIC_LINK_TTL_MS = 15 * 60_000;
/** At most this many links per email per TTL window; further requests are silently dropped. */
export const MAGIC_LINKS_PER_EMAIL = 3;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

@Injectable()
export class MagicLinkService {
  private readonly log = new Logger(MagicLinkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Issues a sign-in link for `email` (already normalized) and enqueues the email. Does not look
   * up the user, so the result and timing do not depend on whether an account exists.
   * Returns false when the per-email limit dropped the request (the caller answers the same way).
   */
  async start(email: string, next: string): Promise<boolean> {
    const now = Date.now();
    const recent = await this.prisma.magicLinkToken.count({
      where: { email, createdAt: { gt: new Date(now - MAGIC_LINK_TTL_MS) } },
    });
    if (recent >= MAGIC_LINKS_PER_EMAIL) {
      this.log.warn('magic link request dropped: per-email limit');
      return false;
    }

    const token = randomToken();
    const expiresAt = new Date(now + MAGIC_LINK_TTL_MS);
    const url = new URL('/auth/verify', this.env.APP_BASE_URL);
    url.searchParams.set('token', token);
    if (next !== '/') url.searchParams.set('next', next);

    await this.prisma.$transaction(async (tx) => {
      await tx.magicLinkToken.create({
        data: { email, tokenHash: sha256Hex(token), createdAt: new Date(now), expiresAt },
        select: { id: true },
      });
      await this.outbox.enqueue(
        { toEmail: email, template: 'magic-link', data: { url: url.toString(), expiresAt: expiresAt.toISOString() } },
        tx,
      );
    });
    return true;
  }

  /**
   * Consumes a token atomically: the conditional UPDATE matches only an unused, unexpired row, and
   * Postgres row locking lets exactly one concurrent caller win. Returns the email or null.
   */
  async consume(token: unknown): Promise<string | null> {
    if (!isWellFormedToken(token)) return null;
    const tokenHash = sha256Hex(token);
    const now = new Date();
    const res = await this.prisma.magicLinkToken.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (res.count !== 1) return null;
    const row = await this.prisma.magicLinkToken.findUnique({ where: { tokenHash }, select: { email: true } });
    return row?.email ?? null;
  }
}
