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

/**
 * One gateway's reception of a paid press. `gateway` is the registered wallet's name for a fleet
 * gateway, null for any other gateway (its TTN id is not shown). `paid`: this wallet's own gateway.
 */
export interface ReceptionView {
  gateway: string | null;
  rssi: number | null;
  snr: number | null;
  paid: boolean;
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
      /** Sensor that sent the press. */
      ttnDeviceId: string;
      /** Gateways that received the press, best first; null when the gateway did not report it. */
      reception: ReceptionView[] | null;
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

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The stored reception JSON (validated on input); anything malformed reads as not reported. */
function parseReception(raw: unknown): { gatewayId: string; rssi: number | null; snr: number | null }[] | null {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const e of raw as unknown[]) {
    if (typeof e !== 'object' || e === null || typeof (e as { gatewayId?: unknown }).gatewayId !== 'string') return null;
    const x = e as { gatewayId: string; rssi?: unknown; snr?: unknown };
    out.push({ gatewayId: x.gatewayId, rssi: num(x.rssi), snr: num(x.snr) });
  }
  return out;
}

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
    const [paid, blocked, own] = await Promise.all([
      this.prisma.dataRecord.findMany({
        where: { walletId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        include: { invoice: { select: { amount: true, payTo: true } } },
      }),
      this.prisma.relayAttempt.findMany({ where: { walletId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit }),
      this.prisma.device.findUnique({ where: { walletId }, select: { ttnGatewayId: true } }),
    ]);
    const receptions = paid.map((r) => parseReception(r.reception));
    const ids = [...new Set(receptions.flatMap((list) => (list ?? []).map((e) => e.gatewayId)))];
    const names = new Map(
      ids.length === 0
        ? []
        : (await this.prisma.device.findMany({ where: { ttnGatewayId: { in: ids } }, select: { ttnGatewayId: true, name: true } })).map((d) => [d.ttnGatewayId!, d.name]),
    );
    const items: ActivityItem[] = [
      ...paid.map(
        (r, i): ActivityItem => ({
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
          ttnDeviceId: r.ttnDeviceId,
          reception:
            receptions[i]?.map((e) => ({
              gateway: names.get(e.gatewayId) ?? null,
              rssi: e.rssi,
              snr: e.snr,
              paid: own?.ttnGatewayId != null && e.gatewayId === own.ttnGatewayId,
            })) ?? null,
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
