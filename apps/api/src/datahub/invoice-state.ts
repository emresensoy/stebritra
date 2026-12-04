import type { Invoice, InvoiceStatus } from '../generated/prisma/client.js';

/** Quotes are valid for 5 minutes (gateway-api.md §1). */
export const INVOICE_TTL_MS = 5 * 60_000;

/**
 * A pending transaction that the RPC does not know is treated as dead only this long after its
 * upper time bound (ledger close times lag the wall clock a little).
 */
export const PENDING_GRACE_MS = 30_000;

/**
 * Invoice state machine:
 * - `open → paid`: the relay confirmed the payment.
 * - `open → expired`: time passed (applied lazily: an open invoice past `expiresAt` is expired
 *   whatever its stored status says).
 * - `open → pending`: a transaction was sent but not confirmed within 30 s; its hash is stored and
 *   no second transaction is sent while it may still land.
 * - `pending → paid`: the stored transaction succeeded.
 * - `pending → open`: the stored transaction failed, or is unknown after its time bound (then the
 *   lazy expiry applies again).
 * - `expired → paid`: a payment started while open can confirm after expiry; the money moved, so
 *   the record must say so.
 * `paid` is final. A pending invoice does not expire lazily: it must be resolved first.
 */
export function effectiveStatus(inv: Pick<Invoice, 'status' | 'expiresAt'>, now: Date): InvoiceStatus {
  if (inv.status === 'open' && inv.expiresAt.getTime() <= now.getTime()) return 'expired';
  return inv.status;
}

const TRANSITIONS: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
  open: ['paid', 'expired', 'pending'],
  pending: ['paid', 'open'],
  expired: ['paid'],
  paid: [],
};

export function canTransition(from: InvoiceStatus, to: InvoiceStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Statuses from which a confirmed payment settles the invoice as paid. */
export const SETTLEABLE: InvoiceStatus[] = (Object.keys(TRANSITIONS) as InvoiceStatus[]).filter((s) => canTransition(s, 'paid'));

export type PendingTxStatus = { status: 'SUCCESS'; ledger: number } | { status: 'FAILED' } | { status: 'NOT_FOUND' };

/**
 * What to do with a pending invoice given its stored transaction's status:
 * `paid` (it landed), `reopen` (it failed, or cannot land any more), `wait` (it may still land).
 */
export function resolvePending(tx: PendingTxStatus, txExpiresAt: Date | null, now: Date): 'paid' | 'reopen' | 'wait' {
  if (tx.status === 'SUCCESS') return 'paid';
  if (tx.status === 'FAILED') return 'reopen';
  if (txExpiresAt && now.getTime() > txExpiresAt.getTime() + PENDING_GRACE_MS) return 'reopen';
  return 'wait';
}

export type InvoiceCheck =
  | { ok: true }
  | { ok: false; error: 'invoice_paid' | 'invoice_expired' | 'invoice_pending' }
  | { ok: false; error: 'invalid_entry'; detail: string };

/**
 * Can this entry pay this invoice? (gateway-api.md §2: open, not expired, `to`/`amount` exact.)
 * A pending invoice is reported after the match checks, so the caller can resolve it first.
 */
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
  if (status === 'pending') return { ok: false, error: 'invoice_pending' };
  return { ok: true };
}
