import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { CashoutAuth, CashoutAuthError, CHALLENGE_TTL_MS, SESSION_TTL_MS, verifyMessageSignature } from './cashout-auth.js';

const OWNER = Keypair.random();
/** What Freighter's `signMessage` does (SEP-53). */
const sep53 = (kp: Keypair, msg: string) => Buffer.from(kp.sign(createHash('sha256').update(`Stellar Signed Message:\n${msg}`).digest())).toString('base64');

describe('verifyMessageSignature', () => {
  it('accepts SEP-53 and raw-message signatures, base64 or hex', () => {
    expect(verifyMessageSignature(OWNER.publicKey(), 'hello', sep53(OWNER, 'hello'))).toBe(true);
    expect(verifyMessageSignature(OWNER.publicKey(), 'hello', Buffer.from(OWNER.sign(Buffer.from('hello'))).toString('hex'))).toBe(true);
  });
  it('refuses other keys, other messages and garbage', () => {
    expect(verifyMessageSignature(Keypair.random().publicKey(), 'hello', sep53(OWNER, 'hello'))).toBe(false);
    expect(verifyMessageSignature(OWNER.publicKey(), 'hello!', sep53(OWNER, 'hello'))).toBe(false);
    expect(verifyMessageSignature(OWNER.publicKey(), 'hello', 'AAAA')).toBe(false);
    expect(verifyMessageSignature('GNOPE', 'hello', sep53(OWNER, 'hello'))).toBe(false);
  });
});

describe('CashoutAuth', () => {
  let now = 1_800_000_000_000;
  const auth = new CashoutAuth(Buffer.alloc(32, 1), () => now);

  it('turns a signed challenge into a session token for that account', () => {
    const { message } = auth.challenge(OWNER.publicKey());
    expect(message).toContain(`Account: ${OWNER.publicKey()}`);
    expect(message).toContain('Domain: app.stebritra.com');
    const { token } = auth.session(OWNER.publicKey(), message, sep53(OWNER, message));
    expect(auth.verifyToken(token)).toBe(OWNER.publicKey());
    // One session per signed challenge: a relayed copy opens no second one.
    expect(() => auth.session(OWNER.publicKey(), message, sep53(OWNER, message))).toThrow(/already used/);
  });

  it('refuses a forged, foreign, tampered or expired challenge', () => {
    const forged = new CashoutAuth(Buffer.alloc(32, 2), () => now).challenge(OWNER.publicKey()).message;
    expect(() => auth.session(OWNER.publicKey(), forged, sep53(OWNER, forged))).toThrow(CashoutAuthError);

    const other = Keypair.random();
    const theirs = auth.challenge(other.publicKey()).message;
    expect(() => auth.session(OWNER.publicKey(), theirs, sep53(OWNER, theirs))).toThrow(/another account|challenge from/);

    const mine = auth.challenge(OWNER.publicKey()).message;
    const tampered = mine.replace('Nonce: ', 'Nonce: x');
    expect(() => auth.session(OWNER.publicKey(), tampered, sep53(OWNER, tampered))).toThrow(CashoutAuthError);
    expect(() => auth.session(OWNER.publicKey(), mine, sep53(other, mine))).toThrow(/bad signature/);

    const old = auth.challenge(OWNER.publicKey()).message;
    now += CHALLENGE_TTL_MS + 1;
    expect(() => auth.session(OWNER.publicKey(), old, sep53(OWNER, old))).toThrow(/expired/);
  });

  it('refuses expired or altered tokens', () => {
    const { message } = auth.challenge(OWNER.publicKey());
    const { token } = auth.session(OWNER.publicKey(), message, sep53(OWNER, message));
    const [payload, tag] = token.split('.');
    const swapped = Buffer.from(JSON.stringify({ a: Keypair.random().publicKey(), e: now + 1e9 })).toString('base64url');
    expect(auth.verifyToken(`${swapped}.${tag}`)).toBeNull();
    expect(auth.verifyToken(`${payload}.${tag}x`)).toBeNull();
    expect(auth.verifyToken('garbage')).toBeNull();
    now += SESSION_TTL_MS + 1;
    expect(auth.verifyToken(token)).toBeNull();
  });
});
