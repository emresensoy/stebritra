import { ConflictException, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { displayNameFromEmail, normalizeEmail } from './email.js';

export interface FoundUser {
  user: User;
  created: boolean;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Finds the user for a verified email, creating it on first sign-in. Safe under concurrent calls. */
  async findOrCreateByEmail(rawEmail: string, method: 'email' | 'google', googleSub?: string): Promise<FoundUser> {
    const email = normalizeEmail(rawEmail);
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) return { user: existing, created: false };
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const u = await tx.user.create({
          data: { email, displayName: displayNameFromEmail(email), googleSub: googleSub ?? null },
        });
        await this.audit.record(
          { actorKind: 'user', actorId: u.id, action: 'user.created', entityType: 'user', entityId: u.id, data: { method } },
          tx,
        );
        return u;
      });
      return { user, created: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent sign-in created the user first.
      const winner = await this.prisma.user.findUnique({ where: { email } });
      if (!winner) throw err;
      return { user: winner, created: false };
    }
  }

  /**
   * Google sign-in: match by `sub` first; otherwise link to the user with the same (Google-verified)
   * email; otherwise create. An account already linked to a different Google `sub` is never relinked.
   */
  async findOrCreateForGoogle(sub: string, rawEmail: string): Promise<FoundUser> {
    const bySub = await this.prisma.user.findUnique({ where: { googleSub: sub } });
    if (bySub) return { user: bySub, created: false };

    const email = normalizeEmail(rawEmail);
    const byEmail = await this.prisma.user.findUnique({ where: { email } });
    if (!byEmail) {
      const found = await this.findOrCreateByEmail(email, 'google', sub);
      if (found.created || found.user.googleSub === sub) return found;
      return this.link(found.user, sub);
    }
    return this.link(byEmail, sub);
  }

  private async link(user: User, sub: string): Promise<FoundUser> {
    if (user.googleSub === sub) return { user, created: false };
    if (user.googleSub) throw new ConflictException({ error: 'google_account_mismatch' });
    const res = await this.prisma.user.updateMany({ where: { id: user.id, googleSub: null }, data: { googleSub: sub } });
    const fresh = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (res.count !== 1 && fresh.googleSub !== sub) throw new ConflictException({ error: 'google_account_mismatch' });
    if (res.count === 1) {
      await this.audit.record({
        actorKind: 'user',
        actorId: user.id,
        action: 'user.google_linked',
        entityType: 'user',
        entityId: user.id,
      });
    }
    return { user: fresh, created: false };
  }
}
