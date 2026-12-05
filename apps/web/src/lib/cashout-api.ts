import { apiGet, apiPost, type ApiResult } from "@/lib/api";

/** Cash-out API (docs/protocol/cashout-api.md, D-024). Every call after the session carries the bearer token. */

export type MarketStatus = "APPROVED" | "PENDING" | "NOT_STARTED" | "REJECTED";

export interface CashoutAccount {
  address: string;
  enabled: boolean;
  usdc: { accountExists: boolean; trustline: boolean; balance: string | null };
  gaian: { linked: false } | { linked: true; kycStatus: string; markets: Record<string, { status: MarketStatus; rejectReason?: string }> } | null;
}

export interface CashoutQuote {
  quoteId: string;
  fiatAmount: number;
  fiatCurrency: string;
  country: string;
  settlementAmount: string;
  exchangeRate: string;
  protocolFeeUsd: string;
  minimumFeeUsd: string;
  beneficiary: { name: string | null; bank: string | null; account: string | null };
  expiresAt: string;
}

export interface CashoutOrder {
  orderId: string;
  amount: string;
  fiatAmount: string;
  fiatCurrency: string;
  country: string;
  status: number;
  statusLabel: string;
  txHash: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface CashoutSubmit {
  txHash: string;
  status: "SUCCESS" | "PENDING" | "FAILED";
  order?: CashoutOrder;
}

/** Gaian order states that do not change any more. */
export const TERMINAL_ORDER = new Set([10, 20, 21, 22]);

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

export const getChallenge = (address: string) => apiPost<{ message: string; expiresAt: string }>("/v1/cashout/challenge", { address });

export const openSession = (address: string, message: string, signature: string) =>
  apiPost<{ token: string; expiresAt: string }>("/v1/cashout/session", { address, message, signature });

export const getCashoutAccount = (token: string) => apiGet<CashoutAccount>("/v1/cashout/account", undefined, auth(token));

export const linkGaian = (token: string) => apiPost<CashoutAccount>("/v1/cashout/link", {}, undefined, auth(token));

export const getKycLink = (token: string) => apiPost<{ url: string }>("/v1/cashout/kyc-link", {}, undefined, auth(token));

export const buildTrustline = (token: string) =>
  apiPost<{ xdr: string; networkPassphrase: string; validUntil: string }>("/v1/cashout/trustline", {}, undefined, auth(token));

export const getQuote = (token: string, q: { qrString: string; amount: number }) => apiPost<CashoutQuote>("/v1/cashout/quote", q, undefined, auth(token));

export const placeOrder = (token: string, quoteId: string) =>
  apiPost<{ order: CashoutOrder; xdr: string; networkPassphrase: string; memo: string; depositAddress: string }>(
    "/v1/cashout/order",
    { quoteId },
    undefined,
    auth(token),
  );

export const submitCashout = (token: string, b: { kind: "trustline" | "payment"; signedXdr: string; orderId?: string }): Promise<ApiResult<CashoutSubmit>> =>
  apiPost<CashoutSubmit>("/v1/cashout/submit", b, undefined, auth(token));

export const getOrders = (token: string) => apiGet<{ orders: CashoutOrder[] }>("/v1/cashout/orders", undefined, auth(token));

export const getOrder = (token: string, orderId: string) =>
  apiGet<{ order: CashoutOrder }>(`/v1/cashout/orders/${encodeURIComponent(orderId)}`, undefined, auth(token));

/** Gaian's sandbox VietQR sample: on the test network Gaian pays this test beneficiary. */
export const SANDBOX_VIETQR = "00020101021238600010A00000072701300006970407011697040000000000180208QRIBFTTA53037045802VN63047A5B";

export function cashoutErrorMessage(error: string, detail?: string): string {
  switch (error) {
    case "session_required":
      return "Your cash-out sign-in ended. Sign in again with Freighter.";
    case "bad_signature":
      return "The sign-in signature was not accepted. Try again.";
    case "cashout_disabled":
      return "Cash-out is not available on this server right now.";
    case "not_linked":
      return "Create your Gaian account first.";
    case "kyc_required":
      return `Gaian needs your identity check before this payment${detail ? ` (${detail})` : ""}.`;
    case "kyc_already_submitted":
      return "Your identity check was already submitted to Gaian; wait for its result.";
    case "bad_qr":
      return `Gaian could not read this payment QR${detail ? ` (${detail})` : ""}.`;
    case "quote_expired":
      return "The quote expired. Get a new quote.";
    case "order_expired":
      return "The order expired before it was paid. Get a new quote.";
    case "not_available":
      return `Gaian cannot pay this right now${detail ? ` (${detail})` : ""}.`;
    case "trustline_exists":
      return "USDC is already enabled on your account.";
    case "source_account_missing":
      return "Your Freighter account does not exist on testnet yet. Fund it with Friendbot first.";
    case "gaian_bad_order":
      return "Gaian's payment did not match the order, so it was not offered for signing.";
    case "gaian_unavailable":
      return "Gaian did not answer. Try again in a moment.";
    case "invalid_tx":
      return "The signed transaction was not accepted.";
    case "tx_failed":
    case "tx_rejected":
      return "The transaction failed on the network.";
    case "rate_limited":
      return "Too many requests. Wait a minute and try again.";
    case "network":
      return "The Stellar network did not answer. Try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}
