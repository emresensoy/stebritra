import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// E2E tests never use the real wallet KEK (/root/secrets/stebritra/wallet-kek): every test file
// that boots AppModule gets a throwaway KEK path unless it sets its own.
process.env.WALLET_KEK_FILE ??= join(mkdtempSync(join(tmpdir(), 'stebritra-e2e-')), 'wallet-kek');
process.env.NODE_ENV ??= 'test';
