import { backoffMs, describeError, OutboxSender, SEND_TIMEOUT_MS } from './outbox-sender.js';
import { isExpired, renderEmail } from './templates.js';

const future = () => new Date(Date.now() + 10 * 60_000).toISOString();
const linkData = (expiresAt = future()) => ({ url: 'https://app.example/auth/verify?token=abc', expiresAt });

describe('templates', () => {
  it('renders the magic-link email as short plain English text with the link', () => {
    const { subject, text } = renderEmail('magic-link', linkData());
    expect(subject).toBe('Your Stebritra sign-in link');
    expect(text).toContain('https://app.example/auth/verify?token=abc');
    expect(text).toContain('15 minutes');
    expect(text).not.toMatch(/<[a-z]/i);
  });
  it('rejects unknown templates and bad data', () => {
    expect(() => renderEmail('nope', {})).toThrow('unknown email template');
    expect(() => renderEmail('magic-link', {})).toThrow();
  });
  it('knows when a sign-in link has expired', () => {
    expect(isExpired('magic-link', linkData(new Date(Date.now() - 1000).toISOString()), new Date())).toBe(true);
    expect(isExpired('magic-link', linkData(), new Date())).toBe(false);
  });
});

describe('backoff', () => {
  it('doubles from 30 s and caps at 30 min', () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(backoffMs(20)).toBe(30 * 60_000);
  });
  it('keeps errors to one short line', () => {
    expect(describeError(new Error('a\n  b'))).toBe('a b');
    expect(describeError(new Error('x'.repeat(1000)))).toHaveLength(300);
  });
});

describe('OutboxSender', () => {
  function setup(rows: object[], send = vi.fn().mockResolvedValue(undefined)) {
    // claimOne() leases one row per query; then the queue is empty.
    const $queryRaw = vi.fn().mockResolvedValue([]);
    for (const r of rows) $queryRaw.mockResolvedValueOnce([r]);
    const prisma = { $queryRaw, emailOutbox: { update: vi.fn().mockResolvedValue({}) } };
    const env = { MAIL_FROM: 'Stebritra <noreply@stebritra.com>', EMAIL_MAX_ATTEMPTS: 3, EMAIL_POLL_INTERVAL_MS: 1000 };
    const sender = new OutboxSender(prisma as never, { send }, env as never);
    return { sender, prisma, send };
  }
  const row = (attempts: number, data: object = linkData()) => ({
    id: 'e1',
    toEmail: 'a@example.com',
    template: 'magic-link',
    data,
    attempts,
  });

  it('sends, marks sent and clears the data (no live link left in the DB)', async () => {
    const { sender, prisma, send } = setup([row(1)]);
    await expect(sender.processBatch()).resolves.toEqual({ sent: 1, retried: 0, failed: 0 });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'Stebritra <noreply@stebritra.com>', to: 'a@example.com', subject: 'Your Stebritra sign-in link' }),
    );
    const upd = prisma.emailOutbox.update.mock.calls[0]![0];
    expect(upd.data).toMatchObject({ status: 'sent', data: {}, lastError: null });
    expect(upd.data.sentAt).toBeInstanceOf(Date);
  });

  it('retries with backoff while attempts remain', async () => {
    const { sender, prisma } = setup([row(1)], vi.fn().mockRejectedValue(new Error('421 try later')));
    const t0 = Date.now();
    await expect(sender.processBatch()).resolves.toEqual({ sent: 0, retried: 1, failed: 0 });
    const upd = prisma.emailOutbox.update.mock.calls[0]![0];
    expect(upd.data.lastError).toBe('421 try later');
    expect(upd.data.status).toBeUndefined();
    expect(upd.data.sendAfter.getTime() - t0).toBeGreaterThanOrEqual(29_000);
  });

  it('marks failed after the last attempt and clears the data', async () => {
    const { sender, prisma } = setup([row(3)], vi.fn().mockRejectedValue(new Error('550 no such user')));
    await expect(sender.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(prisma.emailOutbox.update.mock.calls[0]![0].data).toMatchObject({ status: 'failed', data: {}, lastError: '550 no such user' });
  });

  it('leases rows one at a time and stops when the queue is empty', async () => {
    const { sender, prisma, send } = setup([row(1), { ...row(1), id: 'e2' }]);
    await expect(sender.processBatch()).resolves.toEqual({ sent: 2, retried: 0, failed: 0 });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('gives up on a send that hangs past the timeout and retries later', async () => {
    vi.useFakeTimers();
    try {
      const { sender, prisma } = setup([row(1)], vi.fn(() => new Promise<void>(() => {})));
      const done = sender.processBatch();
      await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 1);
      await expect(done).resolves.toEqual({ sent: 0, retried: 1, failed: 0 });
      expect(prisma.emailOutbox.update.mock.calls[0]![0].data.lastError).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send an expired sign-in link', async () => {
    const { sender, prisma, send } = setup([row(1, linkData(new Date(Date.now() - 1000).toISOString()))]);
    await expect(sender.processBatch()).resolves.toEqual({ sent: 0, retried: 0, failed: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(prisma.emailOutbox.update.mock.calls[0]![0].data.status).toBe('failed');
  });
});
