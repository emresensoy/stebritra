import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MAIL_TRANSPORT, type MailTransport } from './mail-transport.js';
import { isExpired, renderEmail } from './templates.js';

interface ClaimedRow {
  id: string;
  toEmail: string;
  template: string;
  data: unknown;
  attempts: number;
}

/**
 * Rows are claimed one at a time, right before sending, and hidden from other workers for
 * LEASE_SECONDS. A send is aborted after SEND_TIMEOUT_MS, so the lease (2x) always outlives it
 * and a second worker cannot pick up a row that is still being sent.
 */
const LEASE_SECONDS = 120;
export const SEND_TIMEOUT_MS = 60_000;
const BATCH = 20;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;

/** 30 s, 60 s, 2 min, 4 min, ... capped at 30 min. `attempts` counts the attempt that just failed. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`send timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Short, single-line error text for `lastError`. SMTP errors carry no credentials or message bodies. */
export function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * Worker job: delivers pending EmailOutbox rows. The outbox table is the queue (status, attempts,
 * sendAfter), so this is a polling loop rather than a pg-boss queue: each row is leased with
 * `FOR UPDATE SKIP LOCKED` right before it is sent, which is safe with several workers. After a
 * row is sent or given up, its `data` is cleared, because a magic-link row contains a live
 * sign-in URL.
 */
@Injectable()
export class OutboxSender {
  private readonly log = new Logger(OutboxSender.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;
  private stopped = true;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MAIL_TRANSPORT) private readonly transport: MailTransport,
    @Inject(ENV) private readonly env: Env,
  ) {}

  start(): void {
    this.stopped = false;
    const tick = () => {
      this.running = this.processBatch()
        .catch((err: unknown) => this.log.error(`outbox batch failed: ${describeError(err)}`))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, this.env.EMAIL_POLL_INTERVAL_MS);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  /** Claims and processes up to BATCH due rows, one lease at a time. Returns how many were sent / retried / failed. */
  async processBatch(): Promise<{ sent: number; retried: number; failed: number }> {
    const result = { sent: 0, retried: 0, failed: 0 };
    for (let i = 0; i < BATCH; i++) {
      const row = await this.claimOne();
      if (!row) break;
      result[await this.deliver(row)]++;
    }
    return result;
  }

  /** Leases the next due row (attempts + 1, hidden for LEASE_SECONDS). Safe with several workers. */
  private async claimOne(): Promise<ClaimedRow | undefined> {
    const rows = await this.prisma.$queryRaw<ClaimedRow[]>`
      UPDATE "EmailOutbox"
         SET "attempts" = "attempts" + 1,
             "sendAfter" = (now() AT TIME ZONE 'UTC') + make_interval(secs => ${LEASE_SECONDS})
       WHERE "id" = (
         SELECT "id" FROM "EmailOutbox"
          WHERE "status" = 'pending' AND "sendAfter" <= (now() AT TIME ZONE 'UTC')
          ORDER BY "sendAfter"
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING "id", "toEmail", "template", "data", "attempts"`;
    return rows[0];
  }

  private async deliver(row: ClaimedRow): Promise<'sent' | 'retried' | 'failed'> {
    if (isExpired(row.template, row.data, new Date())) {
      await this.finish(row.id, 'failed', 'expired before delivery');
      this.log.warn(`email ${row.id} (${row.template}) expired before delivery`);
      return 'failed';
    }
    try {
      const { subject, text } = renderEmail(row.template, row.data);
      await withTimeout(this.transport.send({ from: this.env.MAIL_FROM, to: row.toEmail, subject, text }), SEND_TIMEOUT_MS);
    } catch (err) {
      const reason = describeError(err);
      if (row.attempts >= this.env.EMAIL_MAX_ATTEMPTS) {
        await this.finish(row.id, 'failed', reason);
        this.log.error(`email ${row.id} (${row.template}) failed after ${row.attempts} attempts: ${reason}`);
        return 'failed';
      }
      await this.prisma.emailOutbox.update({
        where: { id: row.id },
        data: { lastError: reason, sendAfter: new Date(Date.now() + backoffMs(row.attempts)) },
      });
      this.log.warn(`email ${row.id} (${row.template}) attempt ${row.attempts} failed: ${reason}`);
      return 'retried';
    }
    await this.finish(row.id, 'sent', null);
    this.log.log(`email ${row.id} (${row.template}) sent`);
    return 'sent';
  }

  private async finish(id: string, status: 'sent' | 'failed', lastError: string | null) {
    await this.prisma.emailOutbox.update({
      where: { id },
      data: { status, lastError, data: {}, ...(status === 'sent' ? { sentAt: new Date() } : {}) },
    });
  }
}
