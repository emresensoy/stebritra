import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { initKek } from '../src/wallet/kek.js';

// E2E tests run against a dedicated test database and never use the real wallet KEK
// (/root/secrets/stebritra/wallet-kek). Each test file gets a fresh throwaway KEK, so the
// database's key check is cleared first (otherwise the API would rightly refuse to start).
const url = process.env.DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.slice(1) : '';
if (!/_test/.test(dbName)) throw new Error(`refusing to run e2e against database "${dbName}" (name must contain _test)`);

process.env.NODE_ENV ??= 'test';
const kekDir = mkdtempSync(join(tmpdir(), 'stebritra-e2e-'));
const kekFile = join(kekDir, 'wallet-kek');
initKek(kekFile);
afterAll(() => rmSync(kekDir, { recursive: true, force: true }));
process.env.WALLET_KEK_FILE = kekFile;

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('DELETE FROM "KekCheck"');
} finally {
  await client.end();
}
