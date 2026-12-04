import type { Invoice, InvoiceStatus } from '../generated/prisma/client.js';

/** Quotes are valid for 5 minutes (gateway-api.md §1). */
export const INVOICE_TTL_MS = 5 * 60_000;

/**
 * Invoice state machine: `open → paid` (relay succeeded) or `open → expired` (time passed).
 * `paid` is final. A payment is only started for an open invoice, but it can confirm after the
 * invoice expired (e.g. another request marked it meanwhile), so `expired → paid` is allowed at
 * settlement: the money moved, the record must say so. Expiry is applied lazily: an open invoice
 * past `expiresAt` is expired whatever its stored status says.
 */
export function effectiveStatus(inv: Pick<Invoice, 'status' | 'expiresAt'>, now: Date): InvoiceStatus {
  if (inv.status === 'open' && inv.expiresAt.getTime() <= now.getTime()) return 'expired';
  return inv.status;
}

export function canTransition(from: InvoiceStatus, to: InvoiceStatus): boolean {
  if (from === 'open') return to === 'paid' || to === 'expired';
  return from === 'expired' && to === 'paid';
}

export type InvoiceCheck =
  | { ok: true }
  | { ok: false; error: 'invoice_paid' | 'invoice_expired' }
  | { ok: false; error: 'invalid_entry'; detail: string };

/** Can this entry pay this invoice? (gateway-api.md §2: open, not expired, `to`/`amount` exact.) */
export function checkInvoiceForPayment(
  inv: Pick<Invoice, 'status' | 'expiresAt' | 'walletId' | 'payTo' | 'token' | 'amount'>,
  payment: { wallet: string; to: string; amount: bigint; token: string },
  now: Date,
): InvoiceCheck {
  const status = effectiveStatus(inv, now);
  if (status === 'paid') return { ok: false, error: 'invoice_paid' };
  if (status === 'expired') return { ok: false, error: 'invoice_expired' };
  if (inv.walletId !== payment.wallet) return { ok: false, error: 'invalid_entry', detail: 'invoice belongs to another wallet' };
  if (inv.token !== payment.token) return { ok: false, error: 'invalid_entry', detail: 'invoice token differs' };
  if (inv.payTo !== payment.to) return { ok: false, error: 'invalid_entry', detail: 'to differs from the invoice payTo' };
  if (inv.amount !== payment.amount) return { ok: false, error: 'invalid_entry', detail: 'amount differs from the invoice amount' };
  return { ok: true };
}
