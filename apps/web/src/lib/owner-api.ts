import { apiGet, apiPost, type ApiResult } from "@/lib/api";
import type { FxRate } from "@/lib/panel";

/** Owner panel API (docs/protocol/owner-api.md). */

export interface WalletView {
  walletId: string;
  name: string;
  /** TTN end devices (sensors) this wallet pays for. */
  ttnDeviceIds: string[];
  keyType: "P256" | "Ed25519" | null;
  keyActive: boolean;
  owner: string;
  pendingOwner: string | null;
  pendingOwnerKnown: boolean;
  token: string;
  balance: string | null;
  policy: { perTx: string; daily: string; payees: string[] };
  spentToday: string;
  day: number;
  readAt: string;
}

/** One gateway's reception of a paid press; `gateway` is null for a gateway outside the fleet. */
export interface Reception {
  gateway: string | null;
  rssi: number | null;
  snr: number | null;
  /** This wallet's own gateway: the one that paid. */
  paid: boolean;
}

export interface ActivityItem {
  kind: "paid" | "blocked";
  id: string;
  at: string;
  to: string;
  amount: string;
  result: number;
  reason: string;
  txHash: string | null;
  invoiceId: string | null;
  counter: number | null;
  /** Paid items: the sensor and the gateways that received the press, best first (null: not reported). */
  ttnDeviceId?: string;
  reception?: Reception[] | null;
}

export type OwnerAction =
  | { action: "set_policy"; args: { perTx: string; daily: string; payees: string[] } }
  | { action: "revoke_key" }
  | { action: "withdraw"; args: { amount: string; to?: string } }
  | { action: "accept_owner" }
  | { action: "restore_key" };

export interface BuiltTx {
  xdr: string;
  networkPassphrase: string;
  simulation: { function: string; fee: string; validUntil: string };
}

export interface SubmitResult {
  txHash: string;
  status: "SUCCESS" | "PENDING" | "FAILED";
  ledger?: number;
}

const enc = encodeURIComponent;

export const getOwnedWallets = (address: string) =>
  apiGet<{ wallets: WalletView[]; pending: WalletView[]; unavailable: number; truncated?: boolean }>(`/v1/owner/${enc(address)}/wallets`);

export const getWallet = (walletId: string) => apiGet<{ wallet: WalletView }>(`/v1/wallets/${enc(walletId)}`);

export const getActivity = (walletId: string, limit = 20) =>
  apiGet<{ items: ActivityItem[] }>(`/v1/wallets/${enc(walletId)}/activity?limit=${limit}`);

export const getFx = (currency: "TRY" | "CLP") => apiGet<FxRate>(`/v1/fx?currency=${currency}`);

export const buildOwnerTx = (walletId: string, source: string, a: OwnerAction) =>
  apiPost<BuiltTx>("/v1/owner/tx", { walletId, source, ...a });

export const submitOwnerTx = (signedXdr: string): Promise<ApiResult<SubmitResult>> =>
  apiPost<SubmitResult>("/v1/owner/submit", { signedXdr });
