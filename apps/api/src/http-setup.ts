import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import type { Env } from './config.js';

/**
 * HTTP-level settings shared by `main.ts` and the e2e tests.
 * - `trust proxy` is an explicit IP/CIDR list (TRUST_PROXY, default loopback), never `true`:
 *   only those proxies may set `req.ip` via X-Forwarded-For. nginx must overwrite the header
 *   (`proxy_set_header X-Forwarded-For $remote_addr;`), not append to a client-supplied one.
 * - Every response carries `Referrer-Policy: no-referrer` (URLs may carry tokens) and `nosniff`.
 */
export function configureHttp(app: NestExpressApplication, env: Pick<Env, 'TRUST_PROXY'>): void {
  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
}
