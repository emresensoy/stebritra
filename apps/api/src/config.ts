import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { Asset, Networks, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';

// In development `.env` is a symlink to /root/secrets/stebritra/db.env (never committed).
if (existsSync('.env')) process.loadEnvFile('.env');

const PROXY_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** One TRUST_PROXY entry: an Express subnet name, an IP, or an IP/prefix CIDR. */
export function isProxyEntry(entry: string): boolean {
  if (PROXY_NAMES.has(entry)) return true;
  const [ip, prefix, ...rest] = entry.split('/');
  if (rest.length > 0 || !ip) return false;
  const family = isIP(ip);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** Empty strings count as "unset", so `FOO=` in an env file does not enable a feature by accident. */
const optionalString = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const Env = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3111),
    /** Listen address. Loopback by default; nginx in front terminates TLS (D-011). */
    HOST: z.string().refine((v) => isIP(v) !== 0, 'must be an IP address').default('127.0.0.1'),
    /**
     * Proxies whose X-Forwarded-For is trusted, for `req.ip` (rate limits, audit): comma-separated
     * IPs/CIDRs or Express names (loopback, linklocal, uniquelocal). Never `true` or a hop count.
     */
    TRUST_PROXY: z
      .string()
      .default('loopback')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
      .refine((list) => list.length > 0 && list.every(isProxyEntry), 'IP/CIDR list or loopback/linklocal/uniquelocal'),
    DATABASE_URL: z.string().startsWith('postgresql://'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // ── identity ──
    /** Public origin of the web app. Magic links and post-sign-in redirects point here. Required in production. */
    APP_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Secure flag on cookies. Only turn off for local http development. */
    COOKIE_SECURE: z.stringbool().default(true),
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    /** A session unused for this many days is dead (idle timeout); must not exceed SESSION_TTL_DAYS. */
    SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    /** Google sign-in is enabled only when all three are set. */
    GOOGLE_CLIENT_ID: optionalString,
    GOOGLE_CLIENT_SECRET: optionalString,
    GOOGLE_REDIRECT_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url({ protocol: /^https?$/ }).optional()),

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
    MAIL_FROM: z.string().min(3).default('SteBriTra <noreply@stebritra.com>'),
    EMAIL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    EMAIL_POLL_INTERVAL_MS: z.coerce.number().int().min(250).default(3000),

    // ── stellar / data hub (D-022). Real values: /root/secrets/stebritra/stellar.env ──
    /** Testnet only; there is no mainnet configuration. */
    STELLAR_NETWORK: z.enum(['testnet']).default('testnet'),
    STELLAR_RPC_URL: z.url({ protocol: /^https?$/ }).default('https://soroban-testnet.stellar.org'),
    /** Stellar Asset Contract of the token devices pay with (testnet USDC). */
    USDC_CONTRACT_ID: z
      .string()
      .refine((v) => StrKey.isValidContract(v), 'must be a C-address')
      .default('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'),
    /** Fee-paying account of the relay (S-secret). Unset = `POST /v1/relay` answers 503. */
    RELAYER_SECRET: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), 'must be an S-secret').optional(),
    ),
    /** Data service account that devices pay (G-address). Unset = quote and relay answer 503. */
    DATAHUB_ACCOUNT: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().refine((v) => StrKey.isValidEd25519PublicKey(v), 'must be a G-address').optional(),
    ),
    /**
     * Issuer of the classic USDC asset behind USDC_CONTRACT_ID (Circle testnet USDC). Used for the
     * owner's USDC trustline and to check Gaian payments; must match USDC_CONTRACT_ID.
     */
    USDC_ISSUER: z
      .string()
      .refine((v) => StrKey.isValidEd25519PublicKey(v), 'must be a G-address')
      .default('GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'),

    // ── cash-out with Gaian (D-024). Keys: /root/secrets/stebritra/gaian.env ──
    /** Gaian API v2. Sandbox only: it settles Stellar testnet USDC; production pays out real money. */
    GAIAN_API_URL: z
      .url({ protocol: /^https$/ })
      .refine((v) => new URL(v).hostname.startsWith('sandbox.'), 'must be a Gaian sandbox URL (testnet only)')
      .default('https://sandbox.gaian.network'),
    /** Cash-out is enabled only when both are set; otherwise its routes answer 503. */
    GAIAN_API_KEY: optionalString,
    GAIAN_API_SECRET: optionalString,

    /** Price of storing one record, token base units (7 decimals). Default 0.05 USDC. */
    DATA_PRICE_STROOPS: z.coerce.bigint().min(1n).max(BigInt(Number.MAX_SAFE_INTEGER)).default(500_000n),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.APP_BASE_URL) {
      ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'required in production' });
    }
    if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true in production' });
    }
    if (env.SESSION_IDLE_DAYS > env.SESSION_TTL_DAYS) {
      ctx.addIssue({ code: 'custom', path: ['SESSION_IDLE_DAYS'], message: 'must not exceed SESSION_TTL_DAYS' });
    }
    if (new Asset('USDC', env.USDC_ISSUER).contractId(Networks.TESTNET) !== env.USDC_CONTRACT_ID) {
      ctx.addIssue({ code: 'custom', path: ['USDC_ISSUER'], message: 'USDC:USDC_ISSUER is not the asset of USDC_CONTRACT_ID' });
    }
    if (Boolean(env.GAIAN_API_KEY) !== Boolean(env.GAIAN_API_SECRET)) {
      ctx.addIssue({ code: 'custom', path: ['GAIAN_API_KEY'], message: 'set both GAIAN_API_KEY and GAIAN_API_SECRET or neither' });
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
