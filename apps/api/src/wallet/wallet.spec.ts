import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import { verifyKekCheck } from './kek-check.js';
import { initKek, KekError, kekCheckValue, loadKek } from './kek.js';
import { BLOB_FORMAT_V1, openSecret, sealSecret, walletAad, WalletCryptoError } from './wallet-crypto.js';
import { WalletVault } from './wallet-vault.js';
import { WalletService } from './wallet.service.js';

describe('KEK file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kek-test-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses to start when the file is missing, and does not create it', () => {
    const path = join(dir, 'wallet-kek');
    expect(() => loadKek(path)).toThrow(/does not exist.*kek:init/);
    expect(existsSync(path)).toBe(false);
  });

  it('kek:init creates a 32-byte key with mode 0600 that loadKek accepts', () => {
    const path = join(dir, 'sub', 'wallet-kek');
    initKek(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const k = loadKek(path);
    expect(k).toHaveLength(32);
    expect(readFileSync(path).equals(k)).toBe(true);
  });

  it('kek:init refuses to overwrite an existing key (or a symlink)', () => {
    const path = join(dir, 'wallet-kek');
    initKek(path);
    const before = readFileSync(path);
    expect(() => initKek(path)).toThrow(/already exists; refusing to overwrite/);
    expect(readFileSync(path).equals(before)).toBe(true);
    const link = join(dir, 'link');
    symlinkSync(join(dir, 'elsewhere'), link);
    expect(() => initKek(link)).toThrow(KekError);
    expect(existsSync(join(dir, 'elsewhere'))).toBe(false);
  });

  it.each([0o640, 0o604, 0o644, 0o660])('refuses a key with mode %o', (mode) => {
    const path = join(dir, 'kek');
    writeFileSync(path, randomBytes(32), { mode: 0o600 });
    chmodSync(path, mode);
    expect(() => loadKek(path)).toThrow(KekError);
  });

  it('accepts a root-owned 0440 systemd credential only inside $CREDENTIALS_DIRECTORY', () => {
    const path = join(dir, 'wallet-kek');
    writeFileSync(path, randomBytes(32));
    chmodSync(path, 0o440);
    expect(loadKek(path, dir)).toHaveLength(32);
    expect(() => loadKek(path, join(dir, 'elsewhere'))).toThrow(/mode 440/);
    expect(() => loadKek(path, undefined)).toThrow(/mode 440/);
    for (const mode of [0o444, 0o640, 0o460]) {
      chmodSync(path, mode);
      expect(() => loadKek(path, dir)).toThrow(KekError);
    }
  });

  it('refuses a key of the wrong size', () => {
    const path = join(dir, 'kek');
    writeFileSync(path, randomBytes(31), { mode: 0o600 });
    expect(() => loadKek(path)).toThrow(/exactly 32 bytes/);
  });

  it('refuses a directory', () => {
    expect(() => loadKek(dir)).toThrow(KekError);
  });

  it('never puts key bytes in error messages', () => {
    const path = join(dir, 'kek');
    const key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o644 });
    chmodSync(path, 0o644);
    try {
      loadKek(path);
      expect.unreachable();
    } catch (e) {
      const msg = String((e as Error).message);
      expect(msg).not.toContain(key.toString('hex'));
      expect(msg).not.toContain(key.toString('base64'));
    }
  });
});

describe('KEK check', () => {
  function db(row: { checkHmac: string } | null) {
    return {
      kekCheck: {
        findUnique: vi.fn().mockResolvedValue(row),
        create: vi.fn().mockResolvedValue({}),
      },
    };
  }
  const kek = randomBytes(32);

  it('is HMAC-SHA256(KEK, "stebritra-kek-check-v<version>") and differs per version', () => {
    expect(kekCheckValue(kek, 1)).toMatch(/^[0-9a-f]{64}$/);
    expect(kekCheckValue(kek, 1)).not.toBe(kekCheckValue(kek, 2));
    expect(kekCheckValue(kek, 1)).not.toContain(kek.toString('hex'));
  });

  it('records the check on first boot for a version', async () => {
    const d = db(null);
    await expect(verifyKekCheck(d as never, kek, 1)).resolves.toBe('recorded');
    expect(d.kekCheck.create).toHaveBeenCalledWith({ data: { version: 1, checkHmac: kekCheckValue(kek, 1) } });
  });

  it('accepts the same KEK on later boots', async () => {
    await expect(verifyKekCheck(db({ checkHmac: kekCheckValue(kek, 1) }) as never, kek, 1)).resolves.toBe('matched');
  });

  it('refuses a different KEK', async () => {
    const d = db({ checkHmac: kekCheckValue(randomBytes(32), 1) });
    await expect(verifyKekCheck(d as never, kek, 1)).rejects.toThrow(/wrong or replaced KEK/);
    expect(d.kekCheck.create).not.toHaveBeenCalled();
  });

  it('compares against the winner when another process records first', async () => {
    const d = db(null);
    d.kekCheck.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    d.kekCheck.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ checkHmac: kekCheckValue(randomBytes(32), 1) });
    await expect(verifyKekCheck(d as never, kek, 1)).rejects.toThrow(KekError);
  });
});

describe('AES-256-GCM sealing', () => {
  const kek = randomBytes(32);
  const seed = randomBytes(32);
  const userId = '7f1c3a1e-0000-4000-8000-000000000001';
  const pub = Keypair.random().publicKey();
  const aad = walletAad(userId, pub);

  it('uses AAD stebritra:wallet:v1:<userId>:<publicKey>', () => {
    expect(aad).toBe(`stebritra:wallet:v1:${userId}:${pub}`);
  });

  it('round-trips with a leading format byte and a fresh IV each time', () => {
    const a = sealSecret(kek, seed, aad);
    const b = sealSecret(kek, seed, aad);
    expect(a).toHaveLength(1 + 12 + 32 + 16);
    expect(a[0]).toBe(BLOB_FORMAT_V1);
    expect(a.equals(b)).toBe(false);
    expect(openSecret(kek, a, aad).equals(seed)).toBe(true);
  });

  it('fails with another user id or another public key in the AAD', () => {
    const sealed = sealSecret(kek, seed, aad);
    expect(() => openSecret(kek, sealed, walletAad('7f1c3a1e-0000-4000-8000-000000000002', pub))).toThrow(WalletCryptoError);
    expect(() => openSecret(kek, sealed, walletAad(userId, Keypair.random().publicKey()))).toThrow(WalletCryptoError);
  });

  it.each([
    ['format byte', 0],
    ['iv', 1],
    ['ciphertext', 13 + 5],
    ['tag', 13 + 32 + 3],
  ])('detects a flipped bit in the %s', (_part, index) => {
    const sealed = sealSecret(kek, seed, aad);
    sealed[index]! ^= 0x01;
    expect(() => openSecret(kek, sealed, aad)).toThrow(WalletCryptoError);
  });

  it('fails with another KEK or a truncated blob, with a generic message', () => {
    const sealed = sealSecret(kek, seed, aad);
    expect(() => openSecret(randomBytes(32), sealed, aad)).toThrow('wallet secret could not be decrypted');
    expect(() => openSecret(kek, sealed.subarray(0, 20), aad)).toThrow(WalletCryptoError);
  });

  it('vault refuses an unknown key version and hides the KEK from inspection', () => {
    const vault = new WalletVault(kek, 1);
    const { encryptedSecret, keyVersion } = vault.seal(userId, pub, seed);
    expect(keyVersion).toBe(1);
    expect(vault.open(userId, pub, encryptedSecret, 1).equals(seed)).toBe(true);
    expect(() => vault.open(userId, pub, encryptedSecret, 2)).toThrow(WalletCryptoError);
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
    const seed = vault.open(userId, res.publicKey, created[0]!.encryptedSecret, 1);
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
