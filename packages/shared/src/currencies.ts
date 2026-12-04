// Currencies the Reflector price client can convert to USDC. Fiat codes are the ones the mainnet
// Reflector Forex oracle publishes (D-017, PoC 2026-12-04). Minor units follow ISO 4217.

export const SETTLEMENT_CURRENCY = "USDC" as const;

export const FIAT_MINOR_UNITS = {
  ARS: 2, BRL: 2, CAD: 2, CDF: 2, CLP: 0, CNY: 2, COP: 2, CRC: 2, EUR: 2, GBP: 2, HKD: 2, INR: 2,
  JPY: 0, KES: 2, KRW: 0, MXN: 2, NGN: 2, PEN: 2, PHP: 2, RUB: 2, TRY: 2, VES: 2, ZAR: 2,
} as const satisfies Record<string, number>;

export type FiatCode = keyof typeof FIAT_MINOR_UNITS;
export type PriceCurrency = FiatCode | typeof SETTLEMENT_CURRENCY;

export const FIAT_CODES = Object.keys(FIAT_MINOR_UNITS) as FiatCode[];
export const PRICE_CURRENCIES: readonly PriceCurrency[] = [SETTLEMENT_CURRENCY, ...FIAT_CODES];

export function isFiat(code: string): code is FiatCode {
  return Object.hasOwn(FIAT_MINOR_UNITS, code);
}

export function minorUnits(code: PriceCurrency): number {
  return code === SETTLEMENT_CURRENCY ? 7 : FIAT_MINOR_UNITS[code];
}
