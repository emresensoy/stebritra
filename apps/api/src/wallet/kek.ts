import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const KEK_BYTES = 32;
export const DEFAULT_KEK_FILE = '/root/secrets/stebritra/wallet-kek';

export class KekError extends Error {
  override name = 'KekError';
}

/**
 * Loads the wallet key-encryption key (AES-256) from `path`. Never creates it: a missing file is a
 * fatal startup error (create it once with `pnpm --filter @stebritra/api kek:init`). Refuses a key
 * that is not a regular file, is group/other accessible, is owned by another user, or is not
 * exactly 32 bytes. Errors name the path only, never key material.
 *
 * Exception: a systemd credential (`LoadCredential=`, file directly in `$CREDENTIALS_DIRECTORY`)
 * is owned by root and the service's group with mode 0440 on a per-service read-only mount. There
 * the key may be owned by root and group-readable, but never writable or readable by others.
 */
export function loadKek(path: string, credentialsDirectory = process.env.CREDENTIALS_DIRECTORY): Buffer {
  const isCredential = !!credentialsDirectory && dirname(resolve(path)) === resolve(credentialsDirectory);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new KekError(`KEK ${path} does not exist; create it once with \`pnpm --filter @stebritra/api kek:init\``);
    }
    throw new KekError(`KEK ${path} cannot be opened (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new KekError(`KEK ${path} is not a regular file`);
    const mode = st.mode & 0o777;
    if (isCredential ? (mode & ~0o440) !== 0 : (mode & 0o077) !== 0) {
      throw new KekError(`KEK ${path} is accessible by group/other (mode ${mode.toString(8)}); chmod 600`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid() && !(isCredential && st.uid === 0)) {
      throw new KekError(`KEK ${path} is not owned by the current user`);
    }
    if (st.size !== KEK_BYTES) throw new KekError(`KEK ${path} must be exactly ${KEK_BYTES} bytes`);
    const key = Buffer.alloc(KEK_BYTES);
    if (readSync(fd, key, 0, KEK_BYTES, 0) !== KEK_BYTES) throw new KekError(`KEK ${path} could not be read`);
    return key;
  } finally {
    closeSync(fd);
  }
}

/**
 * One-time creation of a new KEK: 32 random bytes, mode 0600, O_CREAT|O_EXCL. Refuses if the file
 * already exists, so an existing key (and every wallet sealed under it) is never overwritten.
 */
export function initKek(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new KekError(`KEK ${path} already exists; refusing to overwrite`);
    throw err;
  }
  const key = randomBytes(KEK_BYTES);
  try {
    writeSync(fd, key);
    fsyncSync(fd);
  } finally {
    key.fill(0);
    closeSync(fd);
  }
}

/** Key check value stored in `KekCheck`: HMAC-SHA256(KEK, "stebritra-kek-check-v<version>"), hex. */
export function kekCheckValue(kek: Buffer, version: number): string {
  return createHmac('sha256', kek).update(`stebritra-kek-check-v${version}`, 'utf8').digest('hex');
}

export function kekCheckMatches(kek: Buffer, version: number, stored: string): boolean {
  const a = Buffer.from(kekCheckValue(kek, version), 'utf8');
  const b = Buffer.from(stored, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
