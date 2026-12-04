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
    const token = parseCookies(req.headers.cookie)[sessionCookieName(this.env.COOKIE_SECURE)];
    const auth = await this.sessions.resolve(token);
    if (!auth) throw new UnauthorizedException({ error: 'unauthenticated' });
    const roles = this.reflector.getAllAndOverride<UserRole[] | undefined>(ROLES, [ctx.getHandler(), ctx.getClass()]);
    if (roles?.length && !roles.includes(auth.user.role)) throw new ForbiddenException({ error: 'forbidden' });
    req.auth = auth;
    return true;
  }
}

/**
 * Requires a signed-in user. With roles, the user's role must be one of them (no implicit
 * hierarchy: write `@Authenticated('arbiter', 'admin')` if admins may also act as arbiters).
 * Modules using it import IdentityModule.
 */
export const Authenticated = (...roles: UserRole[]) => applyDecorators(SetMetadata(ROLES, roles), UseGuards(SessionGuard));

/** The user loaded by SessionGuard. Only valid on routes with `@Authenticated()`. */
export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): User => {
  const auth = ctx.switchToHttp().getRequest<AuthedRequest>().auth;
  if (!auth) throw new UnauthorizedException({ error: 'unauthenticated' });
  return auth.user;
});
