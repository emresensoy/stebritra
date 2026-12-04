import type { Options } from 'pino-http';
import { redactRequest } from './common/redact.js';
import type { Env } from './config.js';

/**
 * Headers that can carry credentials: auth and session cookies, the Referer (the web page URL
 * may hold a magic-link token), and Location (OAuth redirects carry state/nonce; sign-in
 * redirects may carry paths). They are replaced with "[Redacted]" in request logs.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers.referer',
  'req.headers["proxy-authorization"]',
  'res.headers["set-cookie"]',
  'res.headers.location',
];

export function pinoHttpOptions(env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>): Options {
  return {
    level: env.LOG_LEVEL,
    redact: REDACT_PATHS,
    serializers: {
      // Receives pino's serialized request; strip sign-in tokens and OAuth codes from URL and query.
      req: redactRequest,
    },
    transport: env.NODE_ENV === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
  };
}
