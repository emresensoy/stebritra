import {
  applyDecorators,
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ENV, type Env } from '../config.js';
import { parseCookies } from '../common/cookies.js';
import type { User, UserRole } from '../generated/prisma/client.js';
import { sessionCookieName } from './cookies.js';
import { SessionsService, type ResolvedSession } from './sessions.service.js';

const ROLES = 'stebritra:roles';

export type AuthedRequest = Request & { auth?: ResolvedSession };

/** Loads the signed-in user from the session cookie (401 if none) and checks roles (403). */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionsService,
    private readonly reflector: Reflector,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    // The guard may run twice (class + method decorator); resolve the session once per request.
    let auth = req.auth;
    if (!auth) {
      const token = parseCookies(req.headers.cookie)[sessionCookieName(this.env.COOKIE_SECURE)];
      auth = (await this.sessions.resolve(token)) ?? undefined;
      if (!auth) throw new UnauthorizedException({ error: 'unauthenticated' });
      req.auth = auth;
    }
    const lists = [
      this.reflector.get<UserRole[] | undefined>(ROLES, ctx.getClass()),
      this.reflector.get<UserRole[] | undefined>(ROLES, ctx.getHandler()),
    ];
    if (!rolesAllow(lists, auth.user.role)) throw new ForbiddenException({ error: 'forbidden' });
    return true;
  }
}

/**
 * Role rule: every non-empty role list (class level and method level) must contain the user's
 * role. An empty list (`@Authenticated()`) adds no constraint, so a method-level
 * `@Authenticated()` keeps the class-level roles. Lists combine with AND, never override.
 */
export function rolesAllow(lists: (readonly UserRole[] | undefined)[], role: UserRole): boolean {
  return lists.every((l) => !l?.length || l.includes(role));
}

/**
 * Requires a signed-in user. With roles, the user's role must be one of them (no implicit
 * hierarchy: write `@Authenticated('arbiter', 'admin')` if admins may also act as arbiters).
 * Class-level and method-level roles must both be satisfied (see `rolesAllow`).
 * Modules using it import IdentityModule.
 */
export const Authenticated = (...roles: UserRole[]) => applyDecorators(SetMetadata(ROLES, roles), UseGuards(SessionGuard));

/** The user loaded by SessionGuard. Only valid on routes with `@Authenticated()`. */
export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): User => {
  const auth = ctx.switchToHttp().getRequest<AuthedRequest>().auth;
  if (!auth) throw new UnauthorizedException({ error: 'unauthenticated' });
  return auth.user;
});
