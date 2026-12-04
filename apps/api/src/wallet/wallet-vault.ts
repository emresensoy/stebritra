import { openSecret, sealSecret, walletAad, WalletCryptoError } from './wallet-crypto.js';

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

  /** Encrypts an Ed25519 seed (AAD = `stebritra:wallet:v1:<userId>:<publicKey>`). */
  seal(userId: string, publicKey: string, seed: Uint8Array): { encryptedSecret: Buffer; keyVersion: number } {
    return { encryptedSecret: sealSecret(this.#kek, seed, walletAad(userId, publicKey)), keyVersion: this.keyVersion };
  }

  /** Decrypts a sealed seed. The caller must zero the returned buffer after use. */
  open(userId: string, publicKey: string, encryptedSecret: Uint8Array, keyVersion: number): Buffer {
    // Only one KEK version exists in the MVP; rotation adds a version → key map here.
    if (keyVersion !== this.keyVersion) throw new WalletCryptoError();
    return openSecret(this.#kek, Buffer.from(encryptedSecret), walletAad(userId, publicKey));
  }

  toJSON() {
    return { keyVersion: this.keyVersion };
  }
}
