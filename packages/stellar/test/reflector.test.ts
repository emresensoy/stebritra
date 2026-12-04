import { Networks, TransactionBuilder, inspectTransaction, nativeToScVal, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  ContractReadError,
  REFLECTOR_MAINNET,
  ReflectorPriceClient,
  SorobanSimulationReader,
  type ContractReader,
} from "../src/index.js";

const FX = REFLECTOR_MAINNET.forexOracleId;
const USDC = REFLECTOR_MAINNET.usdcOracleId;
// Mainnet values read in the PoC (results/reflector-2026-12-04T08-01-52-266Z.json).
const TS = 1796371200;
const RAW: Record<string, bigint> = {
  TRY: 1960875532923n,
  BRL: 17771467311830n,
  CLP: 97500482291n,
  USDC: 100148135985813n,
};

interface ReadCall {
  contractId: string;
  method: string;
  asset?: string;
}

class FakeReader implements ContractReader {
  calls: ReadCall[] = [];
  decimals: Record<string, number> = { [FX]: 14, [USDC]: 14 };
  prices: Record<string, { price: bigint; timestamp: bigint } | null> = {};
  failNext: Error | null = null;

  constructor() {
    for (const [code, price] of Object.entries(RAW)) {
      this.prices[`${code === "USDC" ? USDC : FX}:${code}`] = { price, timestamp: BigInt(TS) };
    }
  }

  async read(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    const asset = args[0] ? (scValToNative(args[0]) as [string, string]) : undefined;
    const call: ReadCall = { contractId, method };
    if (asset) {
      expect(asset[0]).toBe("Other");
      call.asset = asset[1];
    }
    this.calls.push(call);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    if (method === "decimals") return this.decimals[contractId];
    if (method === "lastprice") return this.prices[`${contractId}:${call.asset}`] ?? null;
    throw new Error(`unexpected ${method}`);
  }
}

function setup(nowSec = TS + 112) {
  const reader = new FakeReader();
  const clock = { ms: nowSec * 1000 };
  const client = new ReflectorPriceClient({ reader, nowMs: () => clock.ms });
  return { reader, clock, client };
}

describe("ReflectorPriceClient.fiatToUsdc", () => {
  it("reproduces the PoC conversions with integer math", async () => {
    const { client } = setup();
    const tr = await client.fiatToUsdc("TRY", 150_000n);
    expect(tr).toEqual({
      ok: true,
      quote: {
        currency: "TRY",
        amountMinor: 150_000n,
        usdcBaseUnits: 293_696_260n,
        fx: { oracleId: FX, asset: "TRY", raw: RAW.TRY, decimals: 14, timestamp: TS },
        usdc: { oracleId: USDC, asset: "USDC", raw: RAW.USDC, decimals: 14, timestamp: TS },
      },
    });
    const br = await client.fiatToUsdc("BRL", 25_000n);
    expect(br.ok && br.quote.usdcBaseUnits).toBe(443_629_507n);
  });

  it("uses ISO minor units (CLP has none) and floors", async () => {
    const { client } = setup();
    const r = await client.fiatToUsdc("CLP", 1000n);
    // 1000 CLP * 0.00097500482291 USD / 1.00148135985813 USD per USDC = 0.97356...
    expect(r.ok && r.quote.usdcBaseUnits).toBe((1000n * RAW.CLP! * 10n ** 7n) / RAW.USDC!);
    expect(r.ok && r.quote.usdcBaseUnits).toBe(9_735_626n);
  });

  it("reads decimals from each oracle instead of assuming 14", async () => {
    const { client, reader } = setup();
    reader.decimals[USDC] = 8;
    reader.prices[`${USDC}:USDC`] = { price: 100148136n, timestamp: BigInt(TS) }; // 1.00148136
    const r = await client.fiatToUsdc("TRY", 150_000n);
    expect(r.ok && r.quote.usdc?.decimals).toBe(8);
    expect(r.ok && r.quote.usdcBaseUnits).toBe(293_696_260n);
  });

  it("passes USDC-priced listings through without any read", async () => {
    const { client, reader } = setup();
    expect(await client.quote("USDC", 12_345_678n)).toEqual({
      ok: true,
      quote: { currency: "USDC", amountMinor: 12_345_678n, usdcBaseUnits: 12_345_678n, fx: null, usdc: null },
    });
    expect(reader.calls).toHaveLength(0);
    const viaQuote = await client.quote("TRY", 150_000n);
    expect(viaQuote.ok && viaQuote.quote.usdcBaseUnits).toBe(293_696_260n);
  });

  it("refuses unsupported currencies and bad amounts", async () => {
    const { client } = setup();
    expect(await client.fiatToUsdc("VND", 1n)).toMatchObject({ ok: false, error: { kind: "unsupported_currency" } });
    expect(await client.fiatToUsdc("USDC", 1n)).toMatchObject({ ok: false, error: { kind: "unsupported_currency" } });
    expect(await client.fiatToUsdc("TRY", -1n)).toMatchObject({ ok: false, error: { kind: "invalid_amount" } });
    expect(await client.quote("USDC", -1n)).toMatchObject({ ok: false, error: { kind: "invalid_amount" } });
  });

  it("refuses a missing price", async () => {
    const { client, reader } = setup();
    reader.prices[`${FX}:TRY`] = null;
    expect(await client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "missing" } });
  });

  it("refuses prices older than 900 s (fx or usdc)", async () => {
    expect(await setup(TS + 900).client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: true });
    expect(await setup(TS + 901).client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "stale" } });
    const { client, reader } = setup();
    reader.prices[`${USDC}:USDC`] = { price: RAW.USDC!, timestamp: BigInt(TS - 1000) };
    const r = await client.fiatToUsdc("TRY", 1n);
    expect(r).toMatchObject({ ok: false, error: { kind: "stale" } });
    expect(!r.ok && r.error.message).toMatch(/USDC price is 1112 s old/);
  });

  it("refuses malformed oracle data", async () => {
    const a = setup();
    a.reader.prices[`${FX}:TRY`] = { price: 0n, timestamp: BigInt(TS) };
    expect(await a.client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "invalid_response" } });
    const b = setup();
    b.reader.decimals[FX] = -1;
    expect(await b.client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "invalid_response" } });
    const c = setup(TS - 3600);
    expect(await c.client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "invalid_response" } });
  });

  it("caches prices for 60 s and decimals for the client's lifetime", async () => {
    const { client, reader, clock } = setup();
    await client.fiatToUsdc("TRY", 1n);
    await client.fiatToUsdc("TRY", 2n);
    clock.ms += 59_000;
    await client.fiatToUsdc("TRY", 3n);
    const count = (m: string) => reader.calls.filter((c) => c.method === m).length;
    expect(count("decimals")).toBe(2);
    expect(count("lastprice")).toBe(2);
    clock.ms += 2_000;
    await client.fiatToUsdc("TRY", 4n);
    expect(count("decimals")).toBe(2);
    expect(count("lastprice")).toBe(4);
  });

  it("returns a typed RPC error and does not cache the failure", async () => {
    const { client, reader } = setup();
    reader.failNext = new ContractReadError("rpc", "decimals: boom"); // the first read is decimals()
    expect(await client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "rpc", message: "decimals: boom" } });
    expect((await client.fiatToUsdc("TRY", 1n)).ok).toBe(true);
    const other = setup();
    other.reader.failNext = new Error("socket hang up");
    expect(await other.client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "rpc", message: "socket hang up" } });
  });
});

describe("SorobanSimulationReader", () => {
  function fakeServer(script: ((tx: Transaction) => unknown)[]) {
    const txs: Transaction[] = [];
    let i = 0;
    return {
      txs,
      server: {
        async simulateTransaction(tx: Transaction) {
          txs.push(tx);
          const step = script[Math.min(i++, script.length - 1)]!;
          return step(tx);
        },
      },
    };
  }
  function clockAndSleep() {
    const c = { ms: 1_000_000, sleeps: [] as number[] };
    return {
      c,
      nowMs: () => c.ms,
      sleep: async (ms: number) => {
        c.sleeps.push(ms);
        c.ms += ms;
      },
    };
  }
  const priceVal = nativeToScVal(
    { price: 123n, timestamp: 456n },
    { type: { price: ["symbol", "i128"], timestamp: ["symbol", "u64"] } },
  );

  it("simulates an unsigned mainnet call from a random source and decodes the result", async () => {
    const { server, txs } = fakeServer([() => ({ result: { retval: priceVal } })]);
    const t = clockAndSleep();
    const reader = new SorobanSimulationReader({ server, nowMs: t.nowMs, sleep: t.sleep });
    const asset = nativeToScVal(["Other", "TRY"].map((s) => nativeToScVal(s, { type: "symbol" })));
    expect(await reader.read(FX, "lastprice", [asset])).toEqual({ price: 123n, timestamp: 456n });
    const tx = txs[0]!;
    expect(tx.networkPassphrase).toBe(Networks.PUBLIC);
    expect(tx.signatures).toHaveLength(0);
    const s = inspectTransaction(tx);
    expect("inner" in s).toBe(false);
    if ("inner" in s) return;
    expect(s.operations[0]!.invocation).toMatchObject({ type: "execute", args: { source: FX, function: "lastprice" } });
    expect(s.source).toMatch(/^G/);
    expect(TransactionBuilder.fromXDR(tx.toXDR(), Networks.PUBLIC).toXDR()).toBe(tx.toXDR());
  });

  it("spaces calls by at least 700 ms", async () => {
    const { server } = fakeServer([() => ({ result: { retval: nativeToScVal(14, { type: "u32" }) } })]);
    const t = clockAndSleep();
    const reader = new SorobanSimulationReader({ server, nowMs: t.nowMs, sleep: t.sleep });
    await Promise.all([reader.read(FX, "decimals", []), reader.read(USDC, "decimals", []), reader.read(FX, "decimals", [])]);
    expect(t.c.sleeps).toEqual([700, 700]);
  });

  it("retries HTTP 429 with exponential backoff", async () => {
    const tooMany = () => {
      throw Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });
    };
    const { server, txs } = fakeServer([tooMany, tooMany, () => ({ result: { retval: nativeToScVal(14, { type: "u32" }) } })]);
    const t = clockAndSleep();
    const reader = new SorobanSimulationReader({ server, nowMs: t.nowMs, sleep: t.sleep });
    expect(await reader.read(FX, "decimals", [])).toBe(14);
    expect(txs).toHaveLength(3);
    expect(t.c.sleeps).toEqual([2000, 4000]);
  });

  it("gives up after maxRetries and reports a typed error", async () => {
    const { server } = fakeServer([
      () => {
        throw new Error("Request failed with status code 429");
      },
    ]);
    const t = clockAndSleep();
    const reader = new SorobanSimulationReader({ server, nowMs: t.nowMs, sleep: t.sleep, maxRetries: 2 });
    await expect(reader.read(FX, "decimals", [])).rejects.toMatchObject({ name: "ContractReadError", kind: "rpc" });
  });

  it("reports simulation errors and empty results", async () => {
    const t = clockAndSleep();
    const a = new SorobanSimulationReader({ server: fakeServer([() => ({ error: "HostError: bad" })]).server, ...t });
    await expect(a.read(FX, "decimals", [])).rejects.toMatchObject({ kind: "rpc", message: "decimals: HostError: bad" });
    const b = new SorobanSimulationReader({ server: fakeServer([() => ({ latestLedger: 1 })]).server, ...t });
    await expect(b.read(FX, "decimals", [])).rejects.toMatchObject({ kind: "invalid_response" });
  });
});

describe("ReflectorPriceClient safety bounds", () => {
  /** Makes both fake prices fresh for the current fake clock. */
  function refresh(reader: FakeReader, clockMs: number, tryRaw: bigint = RAW.TRY!): void {
    const ts = BigInt(Math.floor(clockMs / 1000) - 5);
    reader.prices[`${FX}:TRY`] = { price: tryRaw, timestamp: ts };
    reader.prices[`${FX}:BRL`] = { price: RAW.BRL!, timestamp: ts };
    reader.prices[`${USDC}:USDC`] = { price: RAW.USDC!, timestamp: ts };
  }

  it("re-reads oracle decimals after 1 h", async () => {
    const { client, reader, clock } = setup();
    await client.fiatToUsdc("TRY", 1n);
    clock.ms += 3_599_000;
    refresh(reader, clock.ms);
    await client.fiatToUsdc("TRY", 1n);
    expect(reader.calls.filter((c) => c.method === "decimals")).toHaveLength(2);
    clock.ms += 61_000; // past both the 60 s price cache and the 1 h decimals cache
    refresh(reader, clock.ms);
    await client.fiatToUsdc("TRY", 1n);
    expect(reader.calls.filter((c) => c.method === "decimals")).toHaveLength(4);
  });

  it("refuses a quote when USDC/USD is outside 0.95-1.05", async () => {
    for (const [raw, ok] of [
      [94_999_999_999_999n, false],
      [95_000_000_000_000n, true],
      [105_000_000_000_000n, true],
      [105_000_000_000_001n, false],
    ] as const) {
      const { client, reader } = setup();
      reader.prices[`${USDC}:USDC`] = { price: raw, timestamp: BigInt(TS) };
      const r = await client.fiatToUsdc("TRY", 150_000n);
      expect(r.ok ? "ok" : r.error.kind).toBe(ok ? "ok" : "out_of_bounds");
    }
  });

  it("refuses a fiat price that moved more than 10 % within 1 h of the last accepted one", async () => {
    const { client, reader, clock } = setup();
    expect((await client.fiatToUsdc("TRY", 1n)).ok).toBe(true);
    clock.ms += 61_000; // past the 60 s price cache
    const up10 = (RAW.TRY! * 110n) / 100n;
    refresh(reader, clock.ms, up10);
    expect((await client.fiatToUsdc("TRY", 1n)).ok).toBe(true); // +10 % (rounded down) is accepted
    clock.ms += 61_000;
    refresh(reader, clock.ms, (up10 * 89n) / 100n); // -11 % from the accepted price
    expect(await client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "price_jump" } });
    expect((await client.fiatToUsdc("BRL", 1n)).ok).toBe(true); // other currencies are unaffected
  });

  it("accepts the new level once the reference is older than the (configurable) window", async () => {
    const reader = new FakeReader();
    const clock = { ms: (TS + 112) * 1000 };
    const client = new ReflectorPriceClient({ reader, nowMs: () => clock.ms, maxFxMoveBps: 100, fxMoveWindowMs: 600_000 });
    expect((await client.fiatToUsdc("TRY", 1n)).ok).toBe(true);
    clock.ms += 120_000;
    refresh(reader, clock.ms, (RAW.TRY! * 102n) / 100n);
    expect(await client.fiatToUsdc("TRY", 1n)).toMatchObject({ ok: false, error: { kind: "price_jump" } });
    clock.ms += 600_000;
    refresh(reader, clock.ms, (RAW.TRY! * 102n) / 100n);
    expect((await client.fiatToUsdc("TRY", 1n)).ok).toBe(true);
  });
});
