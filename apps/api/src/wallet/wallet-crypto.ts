import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALG = 'aes-256-gcm';
/** First byte of every sealed blob. Bump it (and the AAD label) if the layout ever changes. */
export const BLOB_FORMAT_V1 = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES;

/** Deliberately carries no detail: callers must not learn why decryption failed. */
export class WalletCryptoError extends Error {
  override name = 'WalletCryptoError';
  constructor() {
    super('wallet secret could not be decrypted');
  }
}

/**
 * Additional authenticated data: binds the ciphertext to its owner and its public key, so a row
 * copied onto another user, or paired with another public key, does not decrypt.
 */
export function walletAad(userId: string, publicKey: string): string {
  return `stebritra:wallet:v1:${userId}:${publicKey}`;
}

/** AES-256-GCM. Layout: format (1, = 0x01) ‖ iv (12) ‖ ciphertext ‖ tag (16). */
export function sealSecret(kek: Buffer, plaintext: Uint8Array, aad: string): Buffer {
  if (kek.length !== 32) throw new Error('KEK must be 32 bytes');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, kek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.of(BLOB_FORMAT_V1), iv, ct, cipher.getAuthTag()]);
}

export function openSecret(kek: Buffer, sealed: Buffer, aad: string): Buffer {
  if (kek.length !== 32 || sealed.length <= HEADER_BYTES + TAG_BYTES || sealed[0] !== BLOB_FORMAT_V1) {
    throw new WalletCryptoError();
  }
  const iv = sealed.subarray(1, HEADER_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const ct = sealed.subarray(HEADER_BYTES, sealed.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALG, kek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new WalletCryptoError();
  }
}
