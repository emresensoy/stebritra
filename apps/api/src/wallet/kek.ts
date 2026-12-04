import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export const KEK_BYTES = 32;

export class KekError extends Error {
  override name = 'KekError';
}

/**
 * Loads the wallet key-encryption key (AES-256) from `path`. If the file does not exist it is
 * created once with 32 random bytes, mode 0600, O_EXCL (a concurrent creator loses and reads the
 * winner's key). Refuses a key that is not a regular file, is group/other accessible, is owned by
 * another user, or is not exactly 32 bytes. Errors name the path only, never key material.
 */
export function loadOrCreateKek(path: string): Buffer {
  try {
    return readKek(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  createKek(path);
  return readKek(path);
}

function createKek(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return; // another process created it first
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

function readKek(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new KekError(`KEK ${path} is not a regular file`);
    if ((st.mode & 0o077) !== 0) {
      throw new KekError(`KEK ${path} is accessible by group/other (mode ${(st.mode & 0o777).toString(8)}); chmod 600`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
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
