import { sha256Hex } from '../common/crypto.js';
import { MAGIC_LINK_TTL_MS, MAGIC_LINKS_PER_EMAIL, MagicLinkService, maskEmail } from './magic-link.service.js';

function setup(recent = 0) {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    magicLinkToken: {
      count: vi.fn().mockResolvedValue(recent),
      create: vi.fn().mockResolvedValue({ id: 't1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    magicLinkToken: {
      findUnique: vi.fn().mockResolvedValue({ email: 'a@example.com' }),
      findFirst: vi.fn().mockResolvedValue({ email: 'alice@example.com' }),
    },
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  };
  const outbox = { enqueue: vi.fn().mockResolvedValue('o1') };
  const env = { APP_BASE_URL: 'https://app.example' };
  const svc = new MagicLinkService(prisma as never, outbox as never, env as never);
  return { svc, prisma, tx, outbox };
}

describe('MagicLinkService.start', () => {
  it('stores only the SHA-256 of the token and emails the raw token', async () => {
    const { svc, tx, outbox } = setup();
    const before = Date.now();
    await expect(svc.start('a@example.com', '/orders')).resolves.toBe(true);

    const { data } = tx.magicLinkToken.create.mock.calls[0]![0];
    const msg = outbox.enqueue.mock.calls[0]![0];
    const url = new URL(msg.data.url);
    const token = url.searchParams.get('token')!;
    expect(url.origin + url.pathname).toBe('https://app.example/auth/verify');
    expect(url.searchParams.get('next')).toBe('/orders');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(data.tokenHash).toBe(sha256Hex(token));
    expect(JSON.stringify(data)).not.toContain(token);
    expect(data.email).toBe('a@example.com');
    const ttl = data.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(MAGIC_LINK_TTL_MS - 50);
    expect(ttl).toBeLessThanOrEqual(MAGIC_LINK_TTL_MS + 1000);
    expect(msg.data.expiresAt).toBe(data.expiresAt.toISOString());
  });

  it('takes the per-email advisory lock before counting (race-free limit)', async () => {
    const { svc, tx } = setup();
    await svc.start('a@example.com', '/');
    const lockOrder = tx.$executeRaw.mock.invocationCallOrder[0]!;
    expect(lockOrder).toBeLessThan(tx.magicLinkToken.count.mock.invocationCallOrder[0]!);
    expect(tx.$executeRaw.mock.calls[0]!.join(' ')).toContain('pg_advisory_xact_lock');
  });

  it('drops the request silently past the per-email limit', async () => {
    const { svc, tx, outbox } = setup(MAGIC_LINKS_PER_EMAIL);
    await expect(svc.start('a@example.com', '/')).resolves.toBe(false);
    expect(tx.magicLinkToken.create).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('MagicLinkService.consume', () => {
  it('consumes with one conditional update, then invalidates the email’s other links', async () => {
    const { svc, tx } = setup();
    const token = 'A'.repeat(43);
    await expect(svc.consume(token)).resolves.toBe('a@example.com');
    const first = tx.magicLinkToken.updateMany.mock.calls[0]![0];
    expect(first.where.tokenHash).toBe(sha256Hex(token));
    expect(first.where.usedAt).toBeNull();
    expect(first.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(first.data.usedAt).toBeInstanceOf(Date);
    const second = tx.magicLinkToken.updateMany.mock.calls[1]![0];
    expect(second.where).toEqual({ email: 'a@example.com', usedAt: null });
  });

  it('returns null when the update matched nothing (used, expired or unknown)', async () => {
    const { svc, tx } = setup();
    tx.magicLinkToken.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(svc.consume('A'.repeat(43))).resolves.toBeNull();
    expect(tx.magicLinkToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it('returns null for an unknown token without a transaction', async () => {
    const { svc, prisma } = setup();
    prisma.magicLinkToken.findUnique.mockResolvedValueOnce(null);
    await expect(svc.consume('A'.repeat(43))).resolves.toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects malformed tokens without touching the DB', async () => {
    const { svc, prisma } = setup();
    for (const t of [undefined, '', 'short', 'A'.repeat(44), 'A'.repeat(42) + '=', 42]) {
      await expect(svc.consume(t)).resolves.toBeNull();
      await expect(svc.peek(t)).resolves.toBeNull();
    }
    expect(prisma.magicLinkToken.findUnique).not.toHaveBeenCalled();
    expect(prisma.magicLinkToken.findFirst).not.toHaveBeenCalled();
  });
});

describe('MagicLinkService.peek', () => {
  it('returns the masked email of a live token and never updates it', async () => {
    const { svc, prisma, tx } = setup();
    await expect(svc.peek('A'.repeat(43))).resolves.toBe('a***@example.com');
    const where = prisma.magicLinkToken.findFirst.mock.calls[0]![0].where;
    expect(where).toMatchObject({ tokenHash: sha256Hex('A'.repeat(43)), usedAt: null });
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
    expect(tx.magicLinkToken.updateMany).not.toHaveBeenCalled();
  });
  it('masks emails', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@example.com');
    expect(maskEmail('b@x.io')).toBe('b***@x.io');
  });
});
