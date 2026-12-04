import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { ENV, type Env } from '../config.js';
import { DevicesService } from '../devices/devices.service.js';
import type { Invoice } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { InvalidEntryError, validateAuthEntry, type ValidEntry } from './entry-validation.js';
import { checkInvoiceForPayment, effectiveStatus, INVOICE_TTL_MS } from './invoice-state.js';
import { NetworkError, RelayerService } from './relayer.service.js';
import type { RelayReason } from './results.js';

export interface QuoteInput {
  wallet: string;
  kind: string;
  bytes: number;
}

export interface RecordInput {
  ttnDeviceId: string;
  counter: number;
  lat?: number | null;
  lon?: number | null;
  fix: boolean;
  receivedAt: string;
}

export interface RelayInput {
  authEntry: string;
  invoiceId?: string;
  record?: RecordInput;
}

export type RelayResponse =
  | { status: 200; body: { ok: true; txHash: string; ledger: number; result: 0 } }
  | { status: 422; body: { ok: false; result: number; reason: RelayReason; txHash?: string } };

function httpError(status: HttpStatus, error: string, extra: Record<string, unknown> = {}): HttpException {
  return new HttpException({ error, ...extra }, status);
}

const round2 = (x: number | null) => (x === null ? null : Math.round(x * 100) / 100);

/** Data hub: quotes, relayed device payments, paid records (docs/protocol/gateway-api.md). */
@Injectable()
export class DatahubService {
  private readonly log = new Logger(DatahubService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesService,
    private readonly relayer: RelayerService,
    private readonly audit: AuditService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async quote(q: QuoteInput) {
    const payTo = this.requirePayTo();
    if (!(await this.devices.findByWallet(q.wallet))) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    const inv = await this.prisma.invoice.create({
      data: {
        walletId: q.wallet,
        payTo,
        token: this.env.USDC_CONTRACT_ID,
        amount: this.env.DATA_PRICE_STROOPS,
        kind: q.kind,
        expiresAt: new Date(Date.now() + INVOICE_TTL_MS),
      },
    });
    return { invoiceId: inv.id, payTo: inv.payTo, token: inv.token, amount: inv.amount.toString(), expiresAt: inv.expiresAt.toISOString() };
  }

  async relay(input: RelayInput): Promise<RelayResponse> {
    this.requirePayTo();
    if (!this.relayer.enabled) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'relay_disabled');

    const latestLedger = await this.network(() => this.relayer.latestLedger());
    let p: ValidEntry;
    try {
      p = validateAuthEntry(input.authEntry, { token: this.env.USDC_CONTRACT_ID, latestLedger });
    } catch (e) {
      if (e instanceof InvalidEntryError) throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: e.detail });
      throw e;
    }
    const device = await this.devices.findByWallet(p.wallet);
    if (!device) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    if (input.record && input.record.ttnDeviceId !== device.ttnDeviceId) {
      throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: 'record.ttnDeviceId is not this wallet’s device' });
    }
    // Early answer before queueing; checked again inside the queue.
    if (input.invoiceId) await this.payableInvoice(input.invoiceId, p);

    const outcome = await this.network(() =>
      this.relayer.exclusive(async () => {
        const invoice = input.invoiceId ? await this.payableInvoice(input.invoiceId, p) : null;
        const res = await this.relayer.pay(p);
        if (res.ok) await this.settle(p, res.txHash, invoice, input.record);
        return res;
      }),
    );
    if (outcome.ok) return { status: 200, body: { ok: true, txHash: outcome.txHash, ledger: outcome.ledger, result: 0 } };
    return {
      status: 422,
      body: { ok: false, result: outcome.result, reason: outcome.reason, ...(outcome.txHash ? { txHash: outcome.txHash } : {}) },
    };
  }

  async records(wallet: string, limit: number) {
    const rows = await this.prisma.dataRecord.findMany({
      where: { walletId: wallet },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { invoice: { select: { amount: true, token: true, kind: true } } },
    });
    return {
      records: rows.map((r) => ({
        id: r.id,
        wallet: r.walletId,
        ttnDeviceId: r.ttnDeviceId,
        counter: r.counter,
        lat: round2(r.lat),
        lon: round2(r.lon),
        fix: r.fix,
        receivedAt: r.receivedAt.toISOString(),
        invoiceId: r.invoiceId,
        kind: r.invoice.kind,
        amount: r.invoice.amount.toString(),
        token: r.invoice.token,
        txHash: r.txHash,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  private requirePayTo(): string {
    if (!this.env.DATAHUB_ACCOUNT) throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'datahub_disabled');
    return this.env.DATAHUB_ACCOUNT;
  }

  /** The invoice if this payment may pay it now; otherwise the HTTP error. Marks expired invoices. */
  private async payableInvoice(id: string, p: ValidEntry): Promise<Invoice> {
    const inv = await this.prisma.invoice.findUnique({ where: { id } });
    if (!inv) throw httpError(HttpStatus.NOT_FOUND, 'unknown_invoice');
    const now = new Date();
    if (inv.status === 'open' && effectiveStatus(inv, now) === 'expired') {
      await this.prisma.invoice.updateMany({ where: { id, status: 'open' }, data: { status: 'expired' } });
    }
    const check = checkInvoiceForPayment(inv, { wallet: p.wallet, to: p.to, amount: p.amount, token: this.env.USDC_CONTRACT_ID }, now);
    if (check.ok) return inv;
    if (check.error === 'invalid_entry') throw httpError(HttpStatus.BAD_REQUEST, 'invalid_entry', { detail: check.detail });
    throw httpError(HttpStatus.CONFLICT, check.error);
  }

  /** After a confirmed payment: invoice open → paid and the record, in one DB transaction. */
  private async settle(p: ValidEntry, txHash: string, invoice: Invoice | null, record: RecordInput | undefined) {
    try {
      await this.prisma.$transaction(async (db) => {
        if (invoice) {
          const { count } = await db.invoice.updateMany({
            // `expired → paid` too: the payment started while the invoice was open (invoice-state.ts).
            where: { id: invoice.id, status: { in: ['open', 'expired'] } },
            data: { status: 'paid', txHash, paidAt: new Date() },
          });
          if (count !== 1) throw new Error(`invoice ${invoice.id} was not payable at settlement`);
          if (record) {
            await db.dataRecord.create({
              data: {
                walletId: p.wallet,
                ttnDeviceId: record.ttnDeviceId,
                counter: record.counter,
                lat: record.lat ?? null,
                lon: record.lon ?? null,
                fix: record.fix,
                receivedAt: new Date(record.receivedAt),
                invoiceId: invoice.id,
                txHash,
              },
            });
          }
        }
        await this.audit.record(
          {
            actorKind: 'system',
            action: 'datahub.relay_paid',
            entityType: 'device_wallet',
            entityId: p.wallet,
            data: { txHash, to: p.to, amount: p.amount.toString(), invoiceId: invoice?.id ?? null },
          },
          db,
        );
      });
    } catch (e) {
      // The money moved on-chain; never answer as if it had not.
      this.log.error(`payment ${txHash} confirmed but not recorded: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async network<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NetworkError) {
        this.log.warn(`relay network error: ${e.message}`);
        throw httpError(HttpStatus.BAD_GATEWAY, 'network', e.txHash ? { txHash: e.txHash } : {});
      }
      throw e;
    }
  }
}
