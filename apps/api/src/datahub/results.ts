/**
 * Relay result codes, shared with the LoRa downlink (`docs/protocol/lora-payload.md`).
 * 0 is success; 1–6 are rejections.
 */
export const RelayResult = {
  Paid: 0,
  OverPerTxLimit: 1,
  OverDailyLimit: 2,
  PayeeNotAllowed: 3,
  KeyRevoked: 4,
  InsufficientBalance: 5,
  Error: 6,
} as const;
export type RelayResultCode = (typeof RelayResult)[keyof typeof RelayResult];
export type RelayReason = Exclude<keyof typeof RelayResult, 'Paid'>;

export interface Rejection {
  result: Exclude<RelayResultCode, 0>;
  reason: RelayReason;
}

/** Device wallet contract errors (`contracts/device-wallet/src/lib.rs`, enum Error) that have a code. */
const WALLET_ERRORS: Record<number, Rejection> = {
  5: { result: 1, reason: 'OverPerTxLimit' },
  6: { result: 2, reason: 'OverDailyLimit' },
  4: { result: 3, reason: 'PayeeNotAllowed' },
  8: { result: 4, reason: 'KeyRevoked' },
};

const OTHER: Rejection = { result: 6, reason: 'Error' };
const NO_FUNDS: Rejection = { result: 5, reason: 'InsufficientBalance' };

/** `Error(Contract, #N)` in a simulation or host error string; the first one is the cause. */
export function contractErrorCode(message: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(message);
  return m ? Number(m[1]) : null;
}

/**
 * SAC balance failures: `BalanceError` (#10) or the host's balance messages. Only meaningful for an
 * error of the token call, never for the wallet's own errors (the wallet also has an error #10).
 */
export function isBalanceError(message: string): boolean {
  return /Error\(Contract, #10\)|balance is not sufficient|resulting balance is not within the allowed range/i.test(message);
}

/**
 * Maps a failed payment to a result code.
 * - `preflightError`: the error string of the wallet's `preflight(to, amount)` simulation, or null
 *   if preflight passed (or could not be run).
 * - `paymentError`: the error of the payment simulation / transaction itself.
 * A wallet policy error from preflight wins; otherwise a token balance error is 5; anything else 6.
 */
export function mapPaymentFailure(preflightError: string | null, paymentError: string): Rejection {
  const policy = preflightError === null ? null : walletPolicyRejection(preflightError);
  if (policy) return policy;
  if (isBalanceError(paymentError)) return NO_FUNDS;
  return OTHER;
}

/**
 * The wallet policy refusal (codes 1–4) carried by a `preflight` simulation error, or null for any
 * other failure (archived state, no result, a non-contract host error, another contract error).
 */
export function walletPolicyRejection(preflightError: string): Rejection | null {
  const code = contractErrorCode(preflightError);
  return (code !== null && WALLET_ERRORS[code]) || null;
}
