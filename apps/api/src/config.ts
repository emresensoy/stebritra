import { existsSync } from 'node:fs';
import { z } from 'zod';

// In development `.env` is a symlink to /root/secrets/stebritra/db.env (never committed).
if (existsSync('.env')) process.loadEnvFile('.env');

/** Empty strings count as "unset", so `FOO=` in an env file does not enable a feature by accident. */
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const Env = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3111),
    DATABASE_URL: z.string().startsWith('postgresql://'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // ── identity ──
    /** Public origin of the web app. Magic links and post-sign-in redirects point here. Required in production. */
    APP_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Secure flag on cookies. Only turn off for local http development. */
    COOKIE_SECURE: z.stringbool().default(true),
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    /** Google sign-in is enabled only when all three are set. */
    GOOGLE_CLIENT_ID: optionalString,
    GOOGLE_CLIENT_SECRET: optionalString,
    GOOGLE_REDIRECT_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url({ protocol: /^https?$/ }).optional()),

    // ── wallet ──
    WALLET_KEK_FILE: z.string().min(1).default('/root/secrets/stebritra/wallet-kek'),
    WALLET_KEK_VERSION: z.coerce.number().int().min(1).default(1),

    // ── notifications (worker) ──
    SMTP_HOST: optionalString,
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    /** `tls`/`ssl`/`true` = implicit TLS (465); `starttls`/`false` = STARTTLS, which is then required. */
    SMTP_SECURE: z
      .enum(['true', 'false', 'tls', 'ssl', 'starttls', '1', '0'])
      .default('starttls')
      .transform((v) => ['true', 'tls', 'ssl', '1'].includes(v)),
    SMTP_USER: optionalString,
    SMTP_PASS: optionalString,
    MAIL_FROM: z.string().min(3).default('Stebritra <noreply@stebritra.com>'),
    EMAIL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    EMAIL_POLL_INTERVAL_MS: z.coerce.number().int().min(250).default(3000),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.APP_BASE_URL) {
      ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'required in production' });
    }
    if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true in production' });
    }
    const google = [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_REDIRECT_URL];
    if (google.some(Boolean) && !google.every(Boolean)) {
      ctx.addIssue({ code: 'custom', path: ['GOOGLE_CLIENT_ID'], message: 'set all of GOOGLE_* or none' });
    }
  })
  .transform((env) => ({
    ...env,
    // Local default only; production is required to set it (above).
    APP_BASE_URL: (env.APP_BASE_URL ?? 'http://localhost:3110').replace(/\/+$/, ''),
  }));
export type Env = z.infer<typeof Env>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    // Print field names only; values may be secrets.
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`invalid environment: ${fields}`);
  }
  return parsed.data;
}

/** Nest injection token for the parsed environment (see ConfigModule). */
export const ENV = Symbol('ENV');
