import { openSecret, sealSecret, WalletCryptoError } from './wallet-crypto.js';

/**
 * Holds the KEK and seals/opens wallet secrets. Not exported from WalletModule: only the wallet
 * module may decrypt, and only its future `sign()` (architecture §9.1) may call `open()`.
 * The key sits in a private field so it never shows up in `util.inspect`/logs of this object.
 */
export class WalletVault {
  readonly #kek: Buffer;

  constructor(
    kek: Buffer,
    readonly keyVersion: number,
  ) {
    this.#kek = kek;
  }

  /** Encrypts an Ed25519 seed for `userId` (AAD = user id). */
  seal(userId: string, seed: Uint8Array): { encryptedSecret: Buffer; keyVersion: number } {
    return { encryptedSecret: sealSecret(this.#kek, seed, userId), keyVersion: this.keyVersion };
  }

  /** Decrypts a sealed seed. The caller must zero the returned buffer after use. */
  open(userId: string, encryptedSecret: Uint8Array, keyVersion: number): Buffer {
    // Only one KEK version exists in the MVP; rotation adds a version → key map here.
    if (keyVersion !== this.keyVersion) throw new WalletCryptoError();
    return openSecret(this.#kek, Buffer.from(encryptedSecret), userId);
  }

  toJSON() {
    return { keyVersion: this.keyVersion };
  }
}
