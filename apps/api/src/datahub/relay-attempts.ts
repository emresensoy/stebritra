import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { RelayReason } from './results.js';

export interface RejectedAttempt {
  walletId: string;
  to: string;
  amount: bigint;
  result: number;
  reason: RelayReason;
  invoiceId?: string | null;
  counter?: number | null;
  txHash?: string | null;
}

/** One line of a wallet's activity: a paid record or a blocked (422) relay attempt. */
export type ActivityItem =
  | {
      kind: 'paid';
      id: string;
      at: string;
      to: string;
      amount: string;
      result: 0;
      reason: 'Paid';
      txHash: string;
      invoiceId: string;
      counter: number;
    }
  | {
      kind: 'blocked';
      id: string;
      at: string;
      to: string;
      amount: string;
      result: number;
      reason: string;
      txHash: string | null;
      invoiceId: string | null;
      counter: number | null;
    };

/**
 * Rejected relay attempts (422) for the owner panel, and the merged activity list. The table stays
 * small: at most `maxPerHour` rows per wallet per hour (a soft cap; the relay's per-wallet rate
 * limit bounds it too) and rows older than `retentionDays` are removed when a wallet writes again.
 * A failure to record never changes the relay's answer.
 */
@Injectable()
export class RelayAttemptsService {
  private readonly log = new Logger(RelayAttemptsService.name);
  maxPerHour = 60;
  retentionDays = 30;

  constructor(private readonly prisma: PrismaService) {}

  async record(a: RejectedAttempt): Promise<boolean> {
    try {
      const recent = await this.prisma.relayAttempt.count({
        where: { walletId: a.walletId, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
      });
      if (recent >= this.maxPerHour) return false;
      await this.prisma.relayAttempt.create({
        data: {
          walletId: a.walletId,
          to: a.to,
          amount: a.amount,
          result: a.result,
          reason: a.reason,
          invoiceId: a.invoiceId ?? null,
          counter: a.counter ?? null,
          txHash: a.txHash ?? null,
        },
      });
      await this.prisma.relayAttempt.deleteMany({
        where: { walletId: a.walletId, createdAt: { lt: new Date(Date.now() - this.retentionDays * 86_400_000) } },
      });
      return true;
    } catch (e) {
      this.log.warn(`relay attempt not recorded: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** Paid records and blocked attempts, newest first. No coordinates. */
  async activity(walletId: string, limit: number): Promise<ActivityItem[]> {
    const [paid, blocked] = await Promise.all([
      this.prisma.dataRecord.findMany({
        where: { walletId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: { invoice: { select: { amount: true, payTo: true } } },
      }),
      this.prisma.relayAttempt.findMany({ where: { walletId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit }),
    ]);
    const items: ActivityItem[] = [
      ...paid.map(
        (r): ActivityItem => ({
          kind: 'paid',
          id: r.id,
          at: r.createdAt.toISOString(),
          to: r.invoice.payTo,
          amount: r.invoice.amount.toString(),
          result: 0,
          reason: 'Paid',
          txHash: r.txHash,
          invoiceId: r.invoiceId,
          counter: r.counter,
        }),
      ),
      ...blocked.map(
        (r): ActivityItem => ({
          kind: 'blocked',
          id: r.id,
          at: r.createdAt.toISOString(),
          to: r.to,
          amount: r.amount.toString(),
          result: r.result,
          reason: r.reason,
          txHash: r.txHash,
          invoiceId: r.invoiceId,
          counter: r.counter,
        }),
      ),
    ];
    items.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
    return items.slice(0, limit);
  }
}
