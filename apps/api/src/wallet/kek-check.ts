import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { KekError, kekCheckMatches, kekCheckValue } from './kek.js';

type Db = Pick<Prisma.TransactionClient, 'kekCheck'>;

/**
 * Boot-time check that the KEK file is the key this database was set up with. The first boot for a
 * key version records HMAC-SHA256(KEK, "stebritra-kek-check-v<version>"); every later boot must
 * reproduce it, otherwise the API refuses to start (wrong or replaced KEK file).
 */
export async function verifyKekCheck(db: Db, kek: Buffer, version: number): Promise<'recorded' | 'matched'> {
  let row = await db.kekCheck.findUnique({ where: { version } });
  if (!row) {
    try {
      await db.kekCheck.create({ data: { version, checkHmac: kekCheckValue(kek, version) } });
      return 'recorded';
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      row = await db.kekCheck.findUnique({ where: { version } }); // another process recorded it first
      if (!row) throw err;
    }
  }
  if (!kekCheckMatches(kek, version, row.checkHmac)) {
    throw new KekError(`KEK does not match the recorded key check for version ${version}: wrong or replaced KEK file`);
  }
  return 'matched';
}
