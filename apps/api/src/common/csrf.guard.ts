import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ENV, type Env } from '../config.js';

/**
 * CSRF rule, global guard for every POST/PUT/PATCH/DELETE:
 *
 * 1. The request must carry `X-Stebritra-Csrf: 1`. Browsers cannot add a custom header to a
 *    cross-origin request without a CORS preflight, and the API does not enable CORS, so a
 *    foreign page cannot forge it (forms, <img>, top-level navigation cannot set headers).
 * 2. If the browser sends `Origin`, it must be the web app origin (APP_BASE_URL). `Origin: null` fails.
 * 3. If the browser sends `Sec-Fetch-Site: cross-site`, the request fails.
 *
 * Session cookies are also SameSite=Lax, which blocks cross-site POSTs with cookies in modern
 * browsers; the header check is the defence that does not rely on browser cookie policy.
 * Server-to-server endpoints (future webhooks) opt out with `@SkipCsrf()` and must authenticate
 * by signature instead.
 */
export const CSRF_HEADER = 'x-stebritra-csrf';

const SKIP_CSRF = 'stebritra:skipCsrf';
export const SkipCsrf = () => SetMetadata(SKIP_CSRF, true);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CsrfInput {
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

function header(headers: CsrfInput['headers'], name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Pure rule, unit-tested. Returns true when the request may proceed. */
export function passesCsrf(req: CsrfInput, allowedOrigins: readonly string[]): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
  if (header(req.headers, CSRF_HEADER) !== '1') return false;
  const origin = header(req.headers, 'origin');
  if (origin !== undefined && !allowedOrigins.includes(origin)) return false;
  if (header(req.headers, 'sec-fetch-site') === 'cross-site') return false;
  return true;
}

@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowedOrigins: string[];

  constructor(
    private readonly reflector: Reflector,
    @Inject(ENV) env: Env,
  ) {
    this.allowedOrigins = [new URL(env.APP_BASE_URL).origin];
  }

  canActivate(ctx: ExecutionContext): boolean {
    if (ctx.getType() !== 'http') return true;
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_CSRF, [ctx.getHandler(), ctx.getClass()]);
    if (skip) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    if (!passesCsrf(req, this.allowedOrigins)) throw new ForbiddenException({ error: 'csrf' });
    return true;
  }
}
