/**
 * Pure helpers of the owner panel: amounts, local-currency conversion with Reflector rates,
 * addresses and labels. Amounts on chain are token base units with 7 decimals (USDC).
 * (BigInt() instead of literals: the web tsconfig targets ES2017.)
 */

import type { OwnerAction } from "@/lib/owner-api";

export const USDC_DECIMALS = 7;
export const MAX_PAYEES = 20;
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

const ZERO = BigInt(0);
const TEN = BigInt(10);
const pow10 = (n: number) => TEN ** BigInt(n);

export type DisplayCurrency = "USDC" | "TRY" | "CLP";
export const DISPLAY_CURRENCIES: DisplayCurrency[] = ["USDC", "TRY", "CLP"];

/** `GET /v1/fx` answer (apps/api FxRate). */
export interface FxRate {
  currency: "TRY" | "CLP";
  minorUnits: number;
  usdcPerUnit: string;
  unitsPerUsdc: string;
  fx: { oracleId: string; raw: string; decimals: number; timestamp: number };
  usdc: { oracleId: string; raw: string; decimals: number; timestamp: number };
  asOf: string;
  maxAgeSeconds: number;
}

/**
 * Base units → decimal string, trailing zeros trimmed, at most `maxFraction` decimals (rounded
 * down), thousands grouped with commas unless `group` is false (input fields).
 */
export function formatUnits(value: bigint | string, decimals = USDC_DECIMALS, maxFraction = decimals, group = true): string {
  let v = typeof value === "bigint" ? value : BigInt(value);
  const negative = v < ZERO;
  if (negative) v = -v;
  const s = v.toString().padStart(decimals + 1, "0");
  const whole = decimals === 0 ? s : s.slice(0, -decimals);
  let frac = decimals === 0 ? "" : s.slice(-decimals).slice(0, maxFraction);
  frac = frac.replace(/0+$/, "");
  const grouped = group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : whole;
  return (negative ? "-" : "") + grouped + (frac ? "." + frac : "");
}

/**
 * A decimal input (dot or comma as decimal separator, no thousands separators) → base units with
 * `decimals` places. Extra decimals are dropped, which rounds down. Null when it is not a number.
 */
export function parseUnits(input: string, decimals = USDC_DECIMALS): bigint | null {
  const t = input.trim().replace(",", ".");
  const m = /^(\d{1,30})(?:\.(\d*))?$|^\.(\d+)$/.exec(t);
  if (!m) return null;
  const whole = m[1] ?? "0";
  const frac = (m[2] ?? m[3] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(whole) * pow10(decimals) + (decimals ? BigInt(frac) : ZERO);
}

/**
 * An amount of the local currency (as typed) → USDC base units, rounded down:
 * floor(amount × fx.raw × 10^usdc.decimals × 10^7 / (10^fx.decimals × usdc.raw)).
 */
export function localToUsdc(input: string, rate: FxRate): bigint | null {
  const scaled = parseUnits(input, USDC_DECIMALS); // amount × 10^7
  if (scaled === null) return null;
  const num = scaled * BigInt(rate.fx.raw) * pow10(rate.usdc.decimals);
  const den = pow10(rate.fx.decimals) * BigInt(rate.usdc.raw);
  return num / den;
}

/** USDC base units → minor units of the local currency, rounded down. */
export function usdcToLocalMinor(base: bigint, rate: FxRate): bigint {
  const num = base * pow10(rate.fx.decimals) * BigInt(rate.usdc.raw) * pow10(rate.minorUnits);
  const den = BigInt(rate.fx.raw) * pow10(rate.usdc.decimals) * pow10(USDC_DECIMALS);
  return num / den;
}

/** "12.5 USDC", or "≈ 441.6 TRY" for a local currency (null rate: unknown). */
export function formatAmount(base: bigint | string, currency: DisplayCurrency, rate: FxRate | null): string {
  const b = typeof base === "bigint" ? base : BigInt(base);
  if (currency === "USDC") return `${formatUnits(b)} USDC`;
  if (!rate) return `${currency} rate unavailable`;
  return `≈ ${formatUnits(usdcToLocalMinor(b, rate), rate.minorUnits)} ${currency}`;
}

/** The input of a limit field → USDC base units, from USDC or a local currency. */
export function toUsdcBaseUnits(input: string, currency: DisplayCurrency, rate: FxRate | null): bigint | null {
  if (currency === "USDC") return parseUnits(input);
  return rate ? localToUsdc(input, rate) : null;
}

/** Share of the daily limit already spent, 0–100. */
export function spentPercent(spent: bigint | string, daily: bigint | string): number {
  const s = BigInt(spent);
  const d = BigInt(daily);
  if (d <= ZERO) return 0;
  if (s >= d) return 100;
  return Number((s * BigInt(10_000)) / d) / 100;
}

/** Validation of new limits (base units). Null when fine. */
export function limitsError(perTx: bigint | null, daily: bigint | null): string | null {
  if (perTx === null || daily === null) return "Enter both limits as numbers.";
  if (perTx <= ZERO || daily <= ZERO) return "Limits must be above zero after conversion to USDC.";
  if (perTx > daily) return "The per-payment limit must not be above the daily limit.";
  return null;
}

const BASE32 = "[A-Z2-7]";
export const isAccountId = (v: string) => new RegExp(`^G${BASE32}{55}$`).test(v);
export const isContractId = (v: string) => new RegExp(`^C${BASE32}{55}$`).test(v);
/** Shape check only (the API checks the checksum). */
export const isAddress = (v: string) => isAccountId(v) || isContractId(v);

/** One address per line (or separated by commas/spaces), duplicates dropped. */
export function parsePayees(text: string): { payees: string[]; invalid: string[] } {
  const parts = text
    .split(/[\s,;]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const payees: string[] = [];
  const invalid: string[] = [];
  for (const p of parts) {
    if (!isAddress(p)) invalid.push(p);
    else if (!payees.includes(p)) payees.push(p);
  }
  return { payees, invalid };
}

export function shortAddress(a: string): string {
  return a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

const EXPERT = "https://stellar.expert/explorer/testnet";
export const explorerTx = (hash: string) => `${EXPERT}/tx/${encodeURIComponent(hash)}`;
export const explorerAccount = (a: string) => `${EXPERT}/${isContractId(a) ? "contract" : "account"}/${encodeURIComponent(a)}`;

/** Relay `reason` (gateway-api.md) → text for the activity list. */
export const REASON_LABELS: Record<string, string> = {
  Paid: "Paid",
  OverPerTxLimit: "Over the per-payment limit",
  OverDailyLimit: "Over the daily limit",
  PayeeNotAllowed: "Recipient not on the payee list",
  KeyRevoked: "Device key revoked",
  InsufficientBalance: "Not enough balance",
  Error: "Refused (other error)",
};

export const reasonLabel = (r: string) => REASON_LABELS[r] ?? r;

/** API error codes of the owner routes → a message for the owner. */
export function ownerErrorMessage(error: string, reason?: string): string {
  switch (error) {
    case "not_owner":
      return "The connected Freighter account is not the owner of this wallet.";
    case "not_pending_owner":
      return "The connected Freighter account is not the proposed new owner.";
    case "no_pending_owner":
      return "There is no ownership hand-over waiting for this wallet.";
    case "source_account_missing":
      return "Your Freighter account does not exist on testnet yet. Fund it with Friendbot first.";
    case "simulation_failed":
      return `The network would refuse this action${reason ? ` (${reason})` : ""}.`;
    case "tx_failed":
    case "tx_rejected":
      return "The transaction failed on the network.";
    case "rate_limited":
      return "Too many requests. Wait a minute and try again.";
    case "network":
      return "The Stellar network did not answer. Try again.";
    case "unknown_wallet":
      return "This wallet is not registered with Stebritra.";
    case "fx_stale":
      return "The exchange rate is too old to use right now.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}

/** A short human summary of the call the owner is about to sign (shown next to the Freighter prompt). */
export function describeAction(a: OwnerAction, walletId: string): string {
  const w = shortAddress(walletId);
  switch (a.action) {
    case "set_policy": {
      const payees = a.args.payees.length === 0 ? "any payee" : a.args.payees.map(shortAddress).join(", ");
      return `set_policy on ${w}: ${formatUnits(a.args.perTx)} USDC per payment, ${formatUnits(a.args.daily)} USDC per day, payees ${payees}`;
    }
    case "revoke_key":
      return `revoke_key on ${w}: the device key stops signing payments`;
    case "withdraw":
      return `withdraw from ${w}: ${formatUnits(a.args.amount)} USDC to ${a.args.to ? shortAddress(a.args.to) : "you (the owner)"}`;
    case "accept_owner":
      return `accept_owner on ${w}: you become the owner`;
    case "restore_key":
      return `rotate_key on ${w}: the registered device key can sign payments again`;
  }
}
