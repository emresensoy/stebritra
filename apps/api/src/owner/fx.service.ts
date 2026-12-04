import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { minorUnits } from '@stebritra/shared';
import { ReflectorPriceClient, type OraclePrice, type PriceError } from '@stebritra/stellar';

/** Currencies the owner panel shows limits in (D-020, D-023). */
export const FX_CURRENCIES = ['TRY', 'CLP'] as const;
export type FxCurrency = (typeof FX_CURRENCIES)[number];

/** Nest token of the Reflector client (mainnet oracles, read by simulation only; D-017). */
export const PRICE_CLIENT = Symbol('PRICE_CLIENT');

export const FX_MAX_AGE_SECONDS = 900;

export interface FxRate {
  currency: FxCurrency;
  /** Minor units of the currency (TRY 2, CLP 0). */
  minorUnits: number;
  /** USDC for one unit of the currency, 7 decimals, rounded down. */
  usdcPerUnit: string;
  /** Units of the currency for one USDC, 4 decimals, rounded down. */
  unitsPerUsdc: string;
  /** Raw oracle prices (USD per unit, `raw / 10^decimals`), so clients can convert exactly. */
  fx: PriceJson;
  usdc: PriceJson;
  /** The older of the two oracle timestamps. */
  asOf: string;
  maxAgeSeconds: number;
}

interface PriceJson {
  oracleId: string;
  raw: string;
  decimals: number;
  timestamp: number;
}

const priceJson = (p: OraclePrice): PriceJson => ({ oracleId: p.oracleId, raw: p.raw.toString(), decimals: p.decimals, timestamp: p.timestamp });

/** `v / 10^d` as a decimal string with exactly `d` decimals (v ≥ 0). */
export function fixed(v: bigint, d: number): string {
  if (d === 0) return v.toString();
  const s = v.toString().padStart(d + 1, '0');
  return `${s.slice(0, -d)}.${s.slice(-d)}`;
}

/** Units of currency per USDC, `scale` decimals, rounded down: (usdc USD price) / (fx USD price). */
export function unitsPerUsdc(fx: OraclePrice, usdc: OraclePrice, scale: number): bigint {
  return (usdc.raw * 10n ** BigInt(fx.decimals) * 10n ** BigInt(scale)) / (fx.raw * 10n ** BigInt(usdc.decimals));
}

function priceError(e: PriceError): HttpException {
  if (e.kind === 'stale') {
    return new HttpException({ error: 'fx_stale', detail: `${e.message}; limits cannot be converted now` }, HttpStatus.SERVICE_UNAVAILABLE);
  }
  return new HttpException({ error: 'fx_unavailable', kind: e.kind, detail: e.message.slice(0, 200) }, HttpStatus.BAD_GATEWAY);
}

/** Reflector rates for the panel's currency toggle, cached for `ttlMs` (errors are not cached). */
@Injectable()
export class FxService {
  ttlMs = 60_000;
  private readonly cache = new Map<FxCurrency, { at: number; value: Promise<FxRate> }>();

  constructor(@Inject(PRICE_CLIENT) private readonly prices: ReflectorPriceClient) {}

  rate(currency: FxCurrency): Promise<FxRate> {
    const hit = this.cache.get(currency);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = this.read(currency);
    this.cache.set(currency, { at: Date.now(), value });
    value.catch(() => {
      if (this.cache.get(currency)?.value === value) this.cache.delete(currency);
    });
    return value;
  }

  private async read(currency: FxCurrency): Promise<FxRate> {
    const d = minorUnits(currency);
    const q = await this.prices.fiatToUsdc(currency, 10n ** BigInt(d));
    if (!q.ok) throw priceError(q.error);
    const { fx, usdc } = q.quote;
    if (!fx || !usdc) throw new HttpException({ error: 'fx_unavailable', detail: 'no oracle prices' }, HttpStatus.BAD_GATEWAY);
    return {
      currency,
      minorUnits: d,
      usdcPerUnit: fixed(q.quote.usdcBaseUnits, 7),
      unitsPerUsdc: fixed(unitsPerUsdc(fx, usdc, 4), 4),
      fx: priceJson(fx),
      usdc: priceJson(usdc),
      asOf: new Date(Math.min(fx.timestamp, usdc.timestamp) * 1000).toISOString(),
      maxAgeSeconds: FX_MAX_AGE_SECONDS,
    };
  }
}
