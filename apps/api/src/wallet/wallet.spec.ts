import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import { KekError, loadOrCreateKek } from './kek.js';
import { openSecret, sealSecret, WalletCryptoError } from './wallet-crypto.js';
import { WalletVault } from './wallet-vault.js';
import { WalletService } from './wallet.service.js';

describe('KEK file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kek-test-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates a 32-byte key with mode 0600 once, then reuses it', () => {
    const path = join(dir, 'sub', 'wallet-kek');
    const k1 = loadOrCreateKek(path);
    expect(k1).toHaveLength(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const k2 = loadOrCreateKek(path);
    expect(k2.equals(k1)).toBe(true);
    expect(readFileSync(path).equals(k1)).toBe(true);
  });

  it.each([0o640, 0o604, 0o644, 0o660])('refuses a key with mode %o', (mode) => {
    const path = join(dir, 'kek');
    writeFileSync(path, randomBytes(32), { mode: 0o600 });
    chmodSync(path, mode);
    expect(() => loadOrCreateKek(path)).toThrow(KekError);
  });

  it('refuses a key of the wrong size', () => {
    const path = join(dir, 'kek');
    writeFileSync(path, randomBytes(31), { mode: 0o600 });
    expect(() => loadOrCreateKek(path)).toThrow(/exactly 32 bytes/);
  });

  it('refuses a directory', () => {
    expect(() => loadOrCreateKek(dir)).toThrow(KekError);
  });

  it('never puts key bytes in error messages', () => {
    const path = join(dir, 'kek');
    const key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o644 });
    chmodSync(path, 0o644);
    try {
      loadOrCreateKek(path);
      expect.unreachable();
    } catch (e) {
      const msg = String((e as Error).message);
      expect(msg).not.toContain(key.toString('hex'));
      expect(msg).not.toContain(key.toString('base64'));
    }
  });
});

describe('AES-256-GCM sealing', () => {
  const kek = randomBytes(32);
  const seed = randomBytes(32);
  const userId = '7f1c3a1e-0000-4000-8000-000000000001';

  it('round-trips and uses a fresh IV each time', () => {
    const a = sealSecret(kek, seed, userId);
    const b = sealSecret(kek, seed, userId);
    expect(a).toHaveLength(12 + 32 + 16);
    expect(a.equals(b)).toBe(false);
    expect(openSecret(kek, a, userId).equals(seed)).toBe(true);
  });

  it('fails with a different AAD (row moved to another user)', () => {
    const sealed = sealSecret(kek, seed, userId);
    expect(() => openSecret(kek, sealed, '7f1c3a1e-0000-4000-8000-000000000002')).toThrow(WalletCryptoError);
  });

  it.each([
    ['iv', 0],
    ['ciphertext', 12 + 5],
    ['tag', 12 + 32 + 3],
  ])('detects a flipped bit in the %s', (_part, index) => {
    const sealed = sealSecret(kek, seed, userId);
    sealed[index]! ^= 0x01;
    expect(() => openSecret(kek, sealed, userId)).toThrow(WalletCryptoError);
  });

  it('fails with another KEK or a truncated blob, with a generic message', () => {
    const sealed = sealSecret(kek, seed, userId);
    expect(() => openSecret(randomBytes(32), sealed, userId)).toThrow('wallet secret could not be decrypted');
    expect(() => openSecret(kek, sealed.subarray(0, 20), userId)).toThrow(WalletCryptoError);
  });

  it('vault refuses an unknown key version and hides the KEK from inspection', () => {
    const vault = new WalletVault(kek, 1);
    const { encryptedSecret, keyVersion } = vault.seal(userId, seed);
    expect(keyVersion).toBe(1);
    expect(vault.open(userId, encryptedSecret, 1).equals(seed)).toBe(true);
    expect(() => vault.open(userId, encryptedSecret, 2)).toThrow(WalletCryptoError);
    expect(inspect(vault, { showHidden: true, depth: 5 })).not.toContain(kek.toString('hex').slice(0, 8));
    expect(JSON.stringify(vault)).toBe('{"keyVersion":1}');
  });
});

describe('WalletService', () => {
  const userId = '7f1c3a1e-0000-4000-8000-000000000001';

  function setup(existing: string | null) {
    const created: { publicKey: string; encryptedSecret: Uint8Array }[] = [];
    const tx = {
      wallet: {
        create: vi.fn(async ({ data }: { data: { publicKey: string; encryptedSecret: Uint8Array } }) => {
          created.push(data);
          return { id: 'w1' };
        }),
      },
    };
    const prisma = {
      wallet: { findUnique: vi.fn().mockResolvedValue(existing ? { publicKey: existing } : null) },
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    };
    const audit = { record: vi.fn() };
    const vault = new WalletVault(randomBytes(32), 1);
    return { svc: new WalletService(prisma as never, audit as never, vault), prisma, audit, vault, created };
  }

  it('creates a Stellar keypair whose sealed secret decrypts to the matching seed', async () => {
    const { svc, created, vault, audit } = setup(null);
    const res = await svc.ensureWallet(userId);
    expect(res.created).toBe(true);
    expect(res.publicKey).toMatch(/^G[A-Z2-7]{55}$/);
    const seed = vault.open(userId, created[0]!.encryptedSecret, 1);
    expect(Keypair.fromRawEd25519Seed(seed).publicKey()).toBe(res.publicKey);
    expect(audit.record.mock.calls[0]![0]).toMatchObject({ action: 'wallet.created', entityId: userId });
    expect(JSON.stringify(audit.record.mock.calls[0]![0])).not.toMatch(/"S[A-Z2-7]{55}"/);
  });

  it('is idempotent: an existing wallet is returned without creating a key', async () => {
    const { svc, prisma } = setup('GEXISTING');
    await expect(svc.ensureWallet(userId)).resolves.toEqual({ publicKey: 'GEXISTING', created: false });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns the winner when a concurrent creation hits the unique index', async () => {
    const { svc, prisma } = setup(null);
    prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    prisma.wallet.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ publicKey: 'GWINNER' });
    await expect(svc.ensureWallet(userId)).resolves.toEqual({ publicKey: 'GWINNER', created: false });
  });

  it('throws a generic error that carries no DB payload', async () => {
    const { svc, prisma } = setup(null);
    prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('Invalid invocation: encryptedSecret=<bytes>'), { code: 'P2000' }));
    await expect(svc.ensureWallet(userId)).rejects.toThrow(/^wallet creation failed$/);
  });
});
