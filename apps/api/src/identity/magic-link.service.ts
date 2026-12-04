import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { randomToken, sha256Hex } from '../common/crypto.js';
import type { Prisma } from '../generated/prisma/client.js';
import { OutboxService } from '../notifications/outbox.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const MAGIC_LINK_TTL_MS = 15 * 60_000;
/** At most this many links per email per TTL window; further requests are silently dropped. */
export const MAGIC_LINKS_PER_EMAIL = 3;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

/** `alice@example.com` → `a***@example.com`. Shown on the confirm page before the user clicks. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/**
 * Serializes all magic-link work for one email (count+insert in `start`, consume+invalidate in
 * `consume`) with a transaction-scoped advisory lock, so concurrent requests cannot race.
 */
async function lockEmail(tx: Prisma.TransactionClient, email: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`stebritra:magic-link:${email}`}, 0))`;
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
    const token = randomToken();
    const issued = await this.prisma.$transaction(async (tx) => {
      await lockEmail(tx, email);
      const now = Date.now();
      const recent = await tx.magicLinkToken.count({
        where: { email, createdAt: { gt: new Date(now - MAGIC_LINK_TTL_MS) } },
      });
      if (recent >= MAGIC_LINKS_PER_EMAIL) return false;

      const expiresAt = new Date(now + MAGIC_LINK_TTL_MS);
      const url = new URL('/auth/verify', this.env.APP_BASE_URL);
      url.searchParams.set('token', token);
      if (next !== '/') url.searchParams.set('next', next);
      await tx.magicLinkToken.create({
        data: { email, tokenHash: sha256Hex(token), createdAt: new Date(now), expiresAt },
        select: { id: true },
      });
      await this.outbox.enqueue(
        { toEmail: email, template: 'magic-link', data: { url: url.toString(), expiresAt: expiresAt.toISOString() } },
        tx,
      );
      return true;
    });
    if (!issued) this.log.warn('magic link request dropped: per-email limit');
    return issued;
  }

  /**
   * Returns the masked email for a live (unused, unexpired) token without consuming it, or null.
   * Lets the confirm page show "Sign in as a***@domain?" before the user clicks.
   */
  async peek(token: unknown): Promise<string | null> {
    if (!isWellFormedToken(token)) return null;
    const row = await this.prisma.magicLinkToken.findFirst({
      where: { tokenHash: sha256Hex(token), usedAt: null, expiresAt: { gt: new Date() } },
      select: { email: true },
    });
    return row ? maskEmail(row.email) : null;
  }

  /**
   * Consumes a token: exactly one caller can win (conditional UPDATE on an unused, unexpired row),
   * and on success every other unused link for the same email is invalidated too. Returns the
   * email or null.
   */
  async consume(token: unknown): Promise<string | null> {
    if (!isWellFormedToken(token)) return null;
    const tokenHash = sha256Hex(token);
    const candidate = await this.prisma.magicLinkToken.findUnique({ where: { tokenHash }, select: { email: true } });
    if (!candidate) return null;
    return this.prisma.$transaction(async (tx) => {
      await lockEmail(tx, candidate.email);
      const now = new Date();
      const res = await tx.magicLinkToken.updateMany({
        where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (res.count !== 1) return null;
      await tx.magicLinkToken.updateMany({ where: { email: candidate.email, usedAt: null }, data: { usedAt: now } });
      return candidate.email;
    });
  }
}
