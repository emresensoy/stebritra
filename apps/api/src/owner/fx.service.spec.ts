import { HttpException } from '@nestjs/common';
import { ReflectorPriceClient, type ContractReader } from '@stebritra/stellar';
import { fixed, FxService, unitsPerUsdc } from './fx.service.js';

const FOREX = 'CFOREX';
const PULSE = 'CPULSE';
const NOW = 1_765_000_000;

/** Fake oracle: 14 decimals; TRY = 0.0283 USD, CLP = 0.00105 USD, USDC = 0.9998 USD. */
function reader(o: { tryTs?: number; usdc?: bigint } = {}): ContractReader & { calls: number } {
  const r = {
    calls: 0,
    async read(contractId: string, method: string, args: unknown[]) {
      r.calls++;
      if (method === 'decimals') return 14;
      const code = (args[0] as { vec?: { sym?: { toString(): string } }[] }).vec?.[1]?.sym?.toString();
      if (contractId === PULSE) return { price: o.usdc ?? 99_980_000_000_000n, timestamp: BigInt(NOW) };
      if (code === 'TRY') return { price: 2_830_000_000_000n, timestamp: BigInt(o.tryTs ?? NOW) };
      if (code === 'CLP') return { price: 105_000_000_000n, timestamp: BigInt(NOW) };
      return null;
    },
  };
  return r;
}

function service(r: ContractReader) {
  const client = new ReflectorPriceClient({ reader: r, forexOracleId: FOREX, usdcOracleId: PULSE, nowMs: () => NOW * 1000 + 5_000 });
  return new FxService(client);
}

describe('fx helpers', () => {
  it('formats fixed-point values', () => {
    expect(fixed(283_056n, 7)).toBe('0.0283056');
    expect(fixed(12_345n, 2)).toBe('123.45');
    expect(fixed(5n, 0)).toBe('5');
    expect(fixed(0n, 4)).toBe('0.0000');
  });

  it('computes units per USDC, rounded down', () => {
    const fx = { oracleId: FOREX, asset: 'TRY', raw: 2_830_000_000_000n, decimals: 14, timestamp: NOW };
    const usdc = { oracleId: PULSE, asset: 'USDC', raw: 99_980_000_000_000n, decimals: 14, timestamp: NOW };
    // 0.9998 / 0.0283 = 35.3286…
    expect(unitsPerUsdc(fx, usdc, 4)).toBe(353_286n);
  });
});

describe('FxService', () => {
  it('returns USDC per unit (floor, 7 decimals), the inverse and the raw oracle prices', async () => {
    const r = reader();
    const fx = service(r);
    const t = await fx.rate('TRY');
    // 0.0283 / 0.9998 = 0.028305661…
    expect(t).toMatchObject({ currency: 'TRY', minorUnits: 2, usdcPerUnit: '0.0283056', unitsPerUsdc: '35.3286', maxAgeSeconds: 900 });
    expect(t.fx).toEqual({ oracleId: FOREX, raw: '2830000000000', decimals: 14, timestamp: NOW });
    expect(t.usdc.raw).toBe('99980000000000');
    expect(t.asOf).toBe(new Date(NOW * 1000).toISOString());
    const c = await fx.rate('CLP');
    expect(c).toMatchObject({ minorUnits: 0, usdcPerUnit: '0.0010502', unitsPerUsdc: '952.1904' });
  });

  it('caches a rate for 60 s', async () => {
    const r = reader();
    const fx = service(r);
    await fx.rate('TRY');
    const calls = r.calls;
    await fx.rate('TRY');
    expect(r.calls).toBe(calls);
  });

  it('answers 503 fx_stale for an old price and 502 for a USDC price out of bounds', async () => {
    const stale = service(reader({ tryTs: NOW - 1_000 }));
    const e = await stale.rate('TRY').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpException);
    expect((e as HttpException).getStatus()).toBe(503);
    expect((e as HttpException).getResponse()).toMatchObject({ error: 'fx_stale', detail: expect.stringMatching(/old/) });

    const off = service(reader({ usdc: 50_000_000_000_000n }));
    const e2 = await off.rate('TRY').catch((x: unknown) => x);
    expect((e2 as HttpException).getStatus()).toBe(502);
    expect((e2 as HttpException).getResponse()).toMatchObject({ error: 'fx_unavailable', kind: 'out_of_bounds' });
  });
});
