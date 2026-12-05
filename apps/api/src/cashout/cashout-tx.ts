import { Asset, BASE_FEE, FeeBumpTransaction, Operation, TransactionBuilder, type Account, type Transaction } from '@stellar/stellar-sdk';

/**
 * Cash-out transactions (D-024), pure helpers. The owner signs two kinds of classic transactions
 * in Freighter, from their own account:
 * - a USDC trustline (`changeTrust`), built here, so the account can hold USDC;
 * - the payment of a Gaian order, built by Gaian and checked here before the owner sees it.
 */

/** Highest fee of a cash-out transaction: 0.1 XLM (the owner pays it). */
export const MAX_CASHOUT_FEE = 1_000_000n;

export class InvalidCashoutTxError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

/** Parses a Stellar amount ("4.0689789") into base units (7 decimals). */
export function toBaseUnits(amount: string): bigint {
  const m = /^([0-9]{1,30})(?:\.([0-9]{1,7}))?$/.exec(amount);
  if (!m) throw new InvalidCashoutTxError(`bad amount ${amount}`);
  return BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
}

function plainTx(tx: Transaction | FeeBumpTransaction): Transaction {
  if (tx instanceof FeeBumpTransaction) throw new InvalidCashoutTxError('fee bump transactions are not accepted');
  return tx;
}

function memoText(tx: Transaction): string | null {
  if (tx.memo.type !== 'text' || tx.memo.value == null) return null;
  // stellar-sdk returns a text memo as bytes (Uint8Array).
  const v: unknown = tx.memo.value;
  if (typeof v === 'string') return v;
  return v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : null;
}

function commonChecks(tx: Transaction, source: string): void {
  if (tx.source !== source) throw new InvalidCashoutTxError('the transaction source is not the connected account');
  if (tx.operations.length !== 1) throw new InvalidCashoutTxError('expected exactly one operation');
  const op = tx.operations[0]!;
  if (op.source && op.source !== source) throw new InvalidCashoutTxError('the operation source is not the connected account');
  if (BigInt(tx.fee) > MAX_CASHOUT_FEE) throw new InvalidCashoutTxError('fee above 0.1 XLM');
  // Without an upper time bound a forgotten signature could land any time later.
  if (!tx.timeBounds || tx.timeBounds.maxTime === '0') throw new InvalidCashoutTxError('the transaction has no expiry');
}

export interface ExpectedPayment {
  source: string;
  depositAddress: string;
  asset: Asset;
  /** Base units. */
  amount: bigint;
  memo: string;
  /** Latest acceptable upper time bound (unix seconds): a signed payment must not stay valid for long. */
  notAfter: number;
}

/**
 * Checks Gaian's unsigned payment before the owner is asked to sign it: one USDC `payment` of the
 * order amount from the owner to Gaian's deposit address, carrying the order memo, with an expiry.
 * Answers the transaction hash (hex), which a signed copy must match.
 */
export function checkGaianPayment(envelope: string, passphrase: string, e: ExpectedPayment): string {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(envelope, passphrase);
  } catch {
    throw new InvalidCashoutTxError('not a transaction envelope');
  }
  const tx = plainTx(parsed);
  commonChecks(tx, e.source);
  const op = tx.operations[0]!;
  if (op.type !== 'payment') throw new InvalidCashoutTxError(`expected a payment, got ${op.type}`);
  if (op.destination !== e.depositAddress) throw new InvalidCashoutTxError('the payment does not go to the order deposit address');
  if (!op.asset.equals(e.asset)) throw new InvalidCashoutTxError('the payment asset is not USDC');
  if (toBaseUnits(op.amount) !== e.amount) throw new InvalidCashoutTxError('the payment amount differs from the order');
  if (memoText(tx) !== e.memo) throw new InvalidCashoutTxError('the memo differs from the order');
  if (tx.signatures.length > 0) throw new InvalidCashoutTxError('the transaction is already signed');
  if (Number(tx.timeBounds!.maxTime) > e.notAfter) throw new InvalidCashoutTxError('the transaction stays valid too long');
  return Buffer.from(tx.hash()).toString('hex');
}

/** The USDC trustline the owner signs (no limit: the maximum). */
export function buildTrustlineTx(account: Account, asset: Asset, passphrase: string, timeoutSeconds: number): Transaction {
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(timeoutSeconds)
    .build();
}

export type SignedCashoutTx = { kind: 'trustline'; tx: Transaction; hash: string } | { kind: 'payment'; tx: Transaction; hash: string };

/**
 * Checks a signed transaction before the service submits it. A trustline must be exactly the USDC
 * `changeTrust` from the connected account; a payment must be the order's transaction (same hash).
 */
export function checkSignedCashoutTx(
  signed: string,
  passphrase: string,
  expect: { source: string; asset: Asset } & ({ kind: 'trustline' } | { kind: 'payment'; hash: string }),
): SignedCashoutTx {
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(signed, passphrase);
  } catch {
    throw new InvalidCashoutTxError('not a transaction envelope');
  }
  const tx = plainTx(parsed);
  if (tx.signatures.length === 0) throw new InvalidCashoutTxError('the transaction is not signed');
  const hash = Buffer.from(tx.hash()).toString('hex');
  if (expect.kind === 'payment') {
    if (hash !== expect.hash) throw new InvalidCashoutTxError('this is not the transaction of the order');
    commonChecks(tx, expect.source);
    return { kind: 'payment', tx, hash };
  }
  commonChecks(tx, expect.source);
  const op = tx.operations[0]!;
  if (op.type !== 'changeTrust') throw new InvalidCashoutTxError(`expected changeTrust, got ${op.type}`);
  if (!(op.line instanceof Asset) || !op.line.equals(expect.asset)) throw new InvalidCashoutTxError('the trustline is not for USDC');
  if (toBaseUnits(op.limit) === 0n) throw new InvalidCashoutTxError('a zero limit would remove the trustline');
  return { kind: 'trustline', tx, hash };
}
