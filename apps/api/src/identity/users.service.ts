import { ConflictException, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { displayNameFromEmail, normalizeEmail } from './email.js';
import { googleIsAuthoritativeFor, type GoogleIdentity } from './google-oidc.js';

/** An account with this email exists, and Google is not authoritative for the email: no auto-link. */
export class GoogleLinkRefusedError extends Error {
  override name = 'GoogleLinkRefusedError';
  constructor() {
    super('existing account not linked: Google is not authoritative for this email');
  }
}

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
  async findOrCreateByEmail(
    rawEmail: string,
    method: 'email' | 'google',
    google?: { sub: string; authoritative: boolean },
  ): Promise<FoundUser> {
    const email = normalizeEmail(rawEmail);
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) return { user: method === 'email' ? await this.dropUnprovenGoogle(existing) : existing, created: false };
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const u = await tx.user.create({
          data: {
            email,
            displayName: displayNameFromEmail(email),
            googleSub: google?.sub ?? null,
            googleLinkAuthoritative: google ? google.authoritative : null,
          },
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
   * Google sign-in: match by `sub` first. Otherwise, if no account has the email, create one.
   * If an account has the email, link it only when Google is authoritative for that email
   * (Gmail, or a Workspace account whose `hd` is the email's domain); otherwise throw
   * GoogleLinkRefusedError (the user signs in by email instead). An account already linked to a
   * different Google `sub` is never relinked.
   */
  async findOrCreateForGoogle(identity: GoogleIdentity): Promise<FoundUser> {
    const bySub = await this.prisma.user.findUnique({ where: { googleSub: identity.sub } });
    if (bySub) return { user: bySub, created: false };

    const email = normalizeEmail(identity.email);
    const byEmail = await this.prisma.user.findUnique({ where: { email } });
    const found = byEmail
      ? { user: byEmail, created: false }
      : await this.findOrCreateByEmail(email, 'google', { sub: identity.sub, authoritative: googleIsAuthoritativeFor(identity) });
    if (found.created || found.user.googleSub === identity.sub) return found;
    if (!googleIsAuthoritativeFor(identity)) throw new GoogleLinkRefusedError();
    return this.link(found.user, identity.sub);
  }

  /**
   * An email sign-in proves control of the mailbox. A Google account linked while Google was not
   * authoritative for that address (e.g. a recycled company address, a consumer Google account
   * made with it) is unlinked, and its sessions end: the mailbox owner wins.
   */
  private async dropUnprovenGoogle(user: User): Promise<User> {
    if (!user.googleSub || user.googleLinkAuthoritative !== false) return user;
    const res = await this.prisma.user.updateMany({
      where: { id: user.id, googleSub: user.googleSub, googleLinkAuthoritative: false },
      data: { googleSub: null, googleLinkAuthoritative: null },
    });
    if (res.count === 1) {
      await this.prisma.session.deleteMany({ where: { userId: user.id } });
      await this.audit.record({ actorKind: 'user', actorId: user.id, action: 'user.google_unlinked', entityType: 'user', entityId: user.id, data: { reason: 'email_sign_in' } });
    }
    return this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  }

  private async link(user: User, sub: string): Promise<FoundUser> {
    if (user.googleSub === sub) return { user, created: false };
    if (user.googleSub) throw new ConflictException({ error: 'google_account_mismatch' });
    // Only reached when Google is authoritative for the email (see findOrCreateForGoogle).
    const res = await this.prisma.user.updateMany({ where: { id: user.id, googleSub: null }, data: { googleSub: sub, googleLinkAuthoritative: true } });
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
