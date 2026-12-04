import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALG = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Deliberately carries no detail: callers must not learn why decryption failed. */
export class WalletCryptoError extends Error {
  override name = 'WalletCryptoError';
  constructor() {
    super('wallet secret could not be decrypted');
  }
}

/**
 * AES-256-GCM. Output layout: iv (12) ‖ ciphertext ‖ tag (16). `aad` binds the ciphertext to its
 * owner (the user id), so a row copied onto another user does not decrypt.
 */
export function sealSecret(kek: Buffer, plaintext: Uint8Array, aad: string): Buffer {
  if (kek.length !== 32) throw new Error('KEK must be 32 bytes');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, kek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

export function openSecret(kek: Buffer, sealed: Buffer, aad: string): Buffer {
  if (kek.length !== 32 || sealed.length <= IV_BYTES + TAG_BYTES) throw new WalletCryptoError();
  const iv = sealed.subarray(0, IV_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const ct = sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALG, kek, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new WalletCryptoError();
  }
}
