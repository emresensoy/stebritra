import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

/**
 * Proof that the caller controls a Stellar account, for the cash-out routes (D-024). Linking a
 * Gaian user, opening its KYC link or reading its orders must be limited to the account owner.
 *
 * 1. `challenge(address)` gives a short text, HMAC-tagged by this process.
 * 2. The owner signs it in Freighter (`signMessage`, SEP-53).
 * 3. `session(...)` checks tag, expiry and signature and answers a bearer token for 30 minutes.
 *
 * Stateless: the key is random per process, so tokens end with a restart (the panel asks again).
 */

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 30 * 60_000;
const HEADER = 'SteBriTra cash-out: sign in';
/** Shown in the signed text, so an owner asked to sign it on another site can see whose it is. */
export const CHALLENGE_DOMAIN = 'app.stebritra.com';
/** SEP-53 prefix: Freighter signs SHA-256 of this prefix plus the message. */
const SEP53_PREFIX = 'Stellar Signed Message:\n';

export class CashoutAuthError extends Error {}

function b64url(b: Buffer): string {
  return b.toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Freighter answers base64 (v4) or, from older versions, bytes the panel sends as hex. */
function decodeSignature(sig: string): Buffer | null {
  if (/^[0-9a-f]{128}$/i.test(sig)) return Buffer.from(sig, 'hex');
  const b = Buffer.from(sig, 'base64');
  return b.length === 64 ? b : null;
}

/** True if `signature` is the account's signature of `message`, as SEP-53 or (older wallets) of the raw text. */
export function verifyMessageSignature(address: string, message: string, signature: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(address)) return false;
  const sig = decodeSignature(signature);
  if (!sig) return false;
  const kp = Keypair.fromPublicKey(address);
  const sep53 = createHash('sha256').update(Buffer.concat([Buffer.from(SEP53_PREFIX), Buffer.from(message, 'utf8')])).digest();
  return kp.verify(sep53, sig) || kp.verify(Buffer.from(message, 'utf8'), sig);
}

export class CashoutAuth {
  constructor(
    private readonly key: Buffer = randomBytes(32),
    private readonly now: () => number = Date.now,
  ) {}

  /** Code of each challenge already redeemed → its expiry (ms): a challenge opens one session only. */
  private readonly used = new Map<string, number>();

  private mac(kind: string, payload: string): string {
    return b64url(createHmac('sha256', this.key).update(`${kind}\n${payload}`).digest());
  }

  /** The text the owner signs. Readable in the Freighter prompt; the last line is the tag. */
  challenge(address: string): { message: string; expiresAt: string } {
    const expiresAt = new Date(this.now() + CHALLENGE_TTL_MS).toISOString();
    const body = `${HEADER}\nAccount: ${address}\nExpires: ${expiresAt}\nNonce: ${b64url(randomBytes(12))}\nDomain: ${CHALLENGE_DOMAIN}`;
    return { message: `${body}\nCode: ${this.mac('challenge', body)}`, expiresAt };
  }

  /** Checks the signed challenge and answers a session token for `address`. */
  session(address: string, message: string, signature: string): { token: string; expiresAt: string } {
    const lines = message.split('\n');
    const code = lines.pop() ?? '';
    const body = lines.join('\n');
    if (lines[0] !== HEADER || !code.startsWith('Code: ') || !safeEqual(code.slice(6), this.mac('challenge', body))) {
      throw new CashoutAuthError('not a challenge from this service');
    }
    if (lines[1] !== `Account: ${address}`) throw new CashoutAuthError('the challenge is for another account');
    const exp = Date.parse((lines[2] ?? '').replace(/^Expires: /, ''));
    if (!Number.isFinite(exp) || exp < this.now()) throw new CashoutAuthError('the challenge expired');
    if (!verifyMessageSignature(address, message, signature)) throw new CashoutAuthError('bad signature');
    const t = this.now();
    for (const [c, e] of this.used) if (e < t) this.used.delete(c);
    if (this.used.has(code)) throw new CashoutAuthError('the challenge was already used');
    this.used.set(code, exp);
    const expiresAt = this.now() + SESSION_TTL_MS;
    const payload = b64url(Buffer.from(JSON.stringify({ a: address, e: expiresAt })));
    return { token: `${payload}.${this.mac('session', payload)}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** The account of a valid, unexpired session token; null otherwise. */
  verifyToken(token: string): string | null {
    const [payload, tag, ...rest] = token.split('.');
    if (!payload || !tag || rest.length > 0 || !safeEqual(tag, this.mac('session', payload))) return null;
    try {
      const v = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { a?: unknown; e?: unknown };
      if (typeof v.a !== 'string' || typeof v.e !== 'number' || v.e < this.now()) return null;
      return StrKey.isValidEd25519PublicKey(v.a) ? v.a : null;
    } catch {
      return null;
    }
  }
}
