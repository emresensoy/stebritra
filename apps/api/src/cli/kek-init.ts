/**
 * One-time creation of the wallet KEK: `pnpm --filter @stebritra/api kek:init`.
 * Path: WALLET_KEK_FILE or /root/secrets/stebritra/wallet-kek. Refuses if the file exists.
 * Prints the path only, never key material. Needs no database or other env.
 */
import { DEFAULT_KEK_FILE, initKek, KekError } from '../wallet/kek.js';

const path = process.env.WALLET_KEK_FILE || DEFAULT_KEK_FILE;
try {
  initKek(path);
  console.log(`created KEK ${path} (32 bytes, mode 0600)`);
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code ?? 'error';
  console.error(err instanceof KekError ? err.message : `failed to create KEK ${path} (${code})`);
  process.exit(1);
}
