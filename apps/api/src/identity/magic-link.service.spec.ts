import { sha256Hex } from '../common/crypto.js';
import { MAGIC_LINK_TTL_MS, MAGIC_LINKS_PER_EMAIL, MagicLinkService } from './magic-link.service.js';

function setup(recent = 0) {
  const tokenCreate = vi.fn().mockResolvedValue({ id: 't1' });
  const tx = { magicLinkToken: { create: tokenCreate } };
  const prisma = {
    magicLinkToken: {
      count: vi.fn().mockResolvedValue(recent),
      updateMany: vi.fn(),
      findUnique: vi.fn().mockResolvedValue({ email: 'a@example.com' }),
    },
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  };
  const outbox = { enqueue: vi.fn().mockResolvedValue('o1') };
  const env = { APP_BASE_URL: 'https://app.example' };
  const svc = new MagicLinkService(prisma as never, outbox as never, env as never);
  return { svc, prisma, outbox, tokenCreate };
}

describe('MagicLinkService.start', () => {
  it('stores only the SHA-256 of the token and emails the raw token', async () => {
    const { svc, tokenCreate, outbox } = setup();
    const before = Date.now();
    await expect(svc.start('a@example.com', '/orders')).resolves.toBe(true);

    const { data } = tokenCreate.mock.calls[0]![0];
    const msg = outbox.enqueue.mock.calls[0]![0];
    const url = new URL(msg.data.url);
    const token = url.searchParams.get('token')!;
    expect(url.origin + url.pathname).toBe('https://app.example/auth/verify');
    expect(url.searchParams.get('next')).toBe('/orders');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(data.tokenHash).toBe(sha256Hex(token));
    expect(JSON.stringify(data)).not.toContain(token);
    expect(data.email).toBe('a@example.com');
    // 15-minute expiry
    const ttl = data.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThanOrEqual(MAGIC_LINK_TTL_MS - 50);
    expect(ttl).toBeLessThanOrEqual(MAGIC_LINK_TTL_MS + 1000);
    expect(msg.data.expiresAt).toBe(data.expiresAt.toISOString());
  });

  it('drops the request silently past the per-email limit', async () => {
    const { svc, tokenCreate, outbox } = setup(MAGIC_LINKS_PER_EMAIL);
    await expect(svc.start('a@example.com', '/')).resolves.toBe(false);
    expect(tokenCreate).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('MagicLinkService.consume', () => {
  it('consumes with one conditional update: unused and unexpired only', async () => {
    const { svc, prisma } = setup();
    prisma.magicLinkToken.updateMany.mockResolvedValue({ count: 1 });
    const token = 'A'.repeat(43);
    await expect(svc.consume(token)).resolves.toBe('a@example.com');
    const arg = prisma.magicLinkToken.updateMany.mock.calls[0]![0];
    expect(arg.where.tokenHash).toBe(sha256Hex(token));
    expect(arg.where.usedAt).toBeNull();
    expect(arg.where.expiresAt.gt).toBeInstanceOf(Date);
    expect(arg.data.usedAt).toBeInstanceOf(Date);
  });

  it('returns null when the update matched nothing (used, expired or unknown)', async () => {
    const { svc, prisma } = setup();
    prisma.magicLinkToken.updateMany.mockResolvedValue({ count: 0 });
    await expect(svc.consume('A'.repeat(43))).resolves.toBeNull();
    expect(prisma.magicLinkToken.findUnique).not.toHaveBeenCalled();
  });

  it('rejects malformed tokens without touching the DB', async () => {
    const { svc, prisma } = setup();
    for (const t of [undefined, '', 'short', 'A'.repeat(44), 'A'.repeat(42) + '=', 42]) {
      await expect(svc.consume(t)).resolves.toBeNull();
    }
    expect(prisma.magicLinkToken.updateMany).not.toHaveBeenCalled();
  });
});
