// Amounts are integers in minor/base units, carried as decimal strings across the wire and as
// bigint in code. Floats are never used for money.

export const USDC_DECIMALS = 7;

const DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const UNITS_RE = /^(0|[1-9][0-9]*)$/;

export class MoneyFormatError extends Error {}

/** "12.5" with 2 decimals -> 1250n. Rejects more fractional digits than `decimals`. */
export function parseDecimal(value: string, decimals: number): bigint {
  if (!DECIMAL_RE.test(value)) throw new MoneyFormatError(`not a decimal amount: ${value}`);
  const [whole, frac = ""] = value.split(".") as [string, string?];
  const f = frac.replace(/^\./, "");
  if (f.length > decimals) throw new MoneyFormatError(`more than ${decimals} decimals: ${value}`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
}

/** 1250n with 2 decimals -> "12.5" (trailing zeros trimmed). */
export function formatUnits(units: bigint, decimals: number): string {
  if (units < 0n) throw new MoneyFormatError("negative amount");
  if (decimals === 0) return units.toString();
  const s = units.toString().padStart(decimals + 1, "0");
  const out = `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
  return out.replace(/0+$/, "").replace(/\.$/, "");
}

/** Parses a base-unit string ("293696260"). */
export function parseUnits(value: string): bigint {
  if (!UNITS_RE.test(value)) throw new MoneyFormatError(`not an integer amount: ${value}`);
  return BigInt(value);
}

export const BPS_DENOMINATOR = 10_000n;

/** floor(amount * bps / 10000) */
export function applyBps(amount: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError(`bad bps: ${bps}`);
  return (amount * BigInt(bps)) / BPS_DENOMINATOR;
}
