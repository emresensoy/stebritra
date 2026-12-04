import { describe, expect, it } from "vitest";
import {
  describeAction,
  explorerAccount,
  explorerTx,
  formatAmount,
  formatUnits,
  limitsError,
  localToUsdc,
  parsePayees,
  parseUnits,
  reasonLabel,
  REASON_LABELS,
  shortAddress,
  spentPercent,
  toUsdcBaseUnits,
  usdcToLocalMinor,
  type FxRate,
} from "./panel";

const b = (v: number | string) => BigInt(v);

/** TRY = 0.0283 USD, USDC = 0.9998 USD (14 decimals), as GET /v1/fx returns them. */
const TRY: FxRate = {
  currency: "TRY",
  minorUnits: 2,
  usdcPerUnit: "0.0283056",
  unitsPerUsdc: "35.3286",
  fx: { oracleId: "C1", raw: "2830000000000", decimals: 14, timestamp: 1 },
  usdc: { oracleId: "C2", raw: "99980000000000", decimals: 14, timestamp: 1 },
  asOf: "2026-12-04T12:00:00.000Z",
  maxAgeSeconds: 900,
};
const CLP: FxRate = { ...TRY, currency: "CLP", minorUnits: 0, fx: { ...TRY.fx, raw: "105000000000" } };

const G = "GCNRNDMQZITBTSNTGDDUJGPIY6FO73TOJKHKF5M3ES4N22VLP6DCWC32";
const C = "CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT";

describe("formatUnits / parseUnits", () => {
  it("formats base units with 7 decimals, trims zeros and groups thousands", () => {
    expect(formatUnits("10000000")).toBe("1");
    expect(formatUnits(b(20500000))).toBe("2.05");
    expect(formatUnits(b("12345678900000"))).toBe("1,234,567.89");
    expect(formatUnits(b("12345678900000"), 7, 7, false)).toBe("1234567.89");
    expect(formatUnits(b(1))).toBe("0.0000001");
    expect(formatUnits(b(15), 7, 6)).toBe("0.000001");
    expect(formatUnits(b(4412), 2)).toBe("44.12");
    expect(formatUnits(b(952), 0)).toBe("952");
  });

  it("parses decimals and rounds extra digits down", () => {
    expect(parseUnits("1")).toBe(b(10000000));
    expect(parseUnits("0.05")).toBe(b(500000));
    expect(parseUnits("2,5")).toBe(b(25000000));
    expect(parseUnits(".5")).toBe(b(5000000));
    expect(parseUnits("1.123456789")).toBe(b(11234567));
    expect(parseUnits(" 3 ")).toBe(b(30000000));
    for (const bad of ["", "abc", "-1", "1e5", "1.2.3", "1,000.5"]) expect(parseUnits(bad)).toBeNull();
  });
});

describe("local currency conversion", () => {
  it("converts TRY and CLP to USDC base units, rounded down", () => {
    // 100 TRY × 0.0283 / 0.9998 = 2.83056611… USDC
    expect(localToUsdc("100", TRY)).toBe(b(28305661));
    expect(toUsdcBaseUnits("100", "TRY", TRY)).toBe(b(28305661));
    // 1000 CLP × 0.00105 / 0.9998 = 1.05021004… USDC
    expect(localToUsdc("1000", CLP)).toBe(b(10502100));
    expect(localToUsdc("x", TRY)).toBeNull();
    expect(toUsdcBaseUnits("1", "TRY", null)).toBeNull();
    expect(toUsdcBaseUnits("1.5", "USDC", null)).toBe(b(15000000));
  });

  it("shows USDC in local minor units, rounded down", () => {
    // 1 USDC = 35.3286… TRY
    expect(usdcToLocalMinor(b(10000000), TRY)).toBe(b(3532));
    expect(formatAmount("10000000", "TRY", TRY)).toBe("≈ 35.32 TRY");
    expect(formatAmount("10000000", "CLP", CLP)).toBe("≈ 952 CLP");
    expect(formatAmount("10000000", "USDC", null)).toBe("1 USDC");
    expect(formatAmount("10000000", "TRY", null)).toBe("TRY rate unavailable");
  });

  it("round trip never stores more than was typed", () => {
    for (const v of ["1", "35.33", "100", "12345.67"]) {
      const usdc = localToUsdc(v, TRY)!;
      expect(usdcToLocalMinor(usdc, TRY)).toBeLessThanOrEqual(parseUnits(v, 2)!);
    }
  });
});

describe("limits and spending", () => {
  it("validates new limits", () => {
    expect(limitsError(b(10), b(50))).toBeNull();
    expect(limitsError(b(50), b(50))).toBeNull();
    expect(limitsError(b(51), b(50))).toMatch(/not be above/);
    expect(limitsError(b(0), b(50))).toMatch(/above zero/);
    expect(limitsError(null, b(50))).toMatch(/numbers/);
  });

  it("computes the share of the daily limit spent", () => {
    expect(spentPercent("20500000", "50000000")).toBe(41);
    expect(spentPercent("0", "50000000")).toBe(0);
    expect(spentPercent("60000000", "50000000")).toBe(100);
    expect(spentPercent("1", "0")).toBe(0);
  });
});

describe("addresses and labels", () => {
  it("parses a payee list", () => {
    expect(parsePayees(`${G}\n${C.toLowerCase()}, ${G}`)).toEqual({ payees: [G, C], invalid: [] });
    expect(parsePayees("GABC\n")).toEqual({ payees: [], invalid: ["GABC"] });
    expect(parsePayees("  ")).toEqual({ payees: [], invalid: [] });
  });

  it("builds explorer links and short labels", () => {
    expect(explorerTx("ab12")).toBe("https://stellar.expert/explorer/testnet/tx/ab12");
    expect(explorerAccount(G)).toBe(`https://stellar.expert/explorer/testnet/account/${G}`);
    expect(explorerAccount(C)).toBe(`https://stellar.expert/explorer/testnet/contract/${C}`);
    expect(shortAddress(G)).toBe("GCNR…WC32");
    expect(reasonLabel("PayeeNotAllowed")).toBe("Recipient not on the payee list");
    expect(reasonLabel("Unknown")).toBe("Unknown");
  });

  it("labels every refusal the relay or a gateway preflight report can store", () => {
    const reasons = ["OverPerTxLimit", "OverDailyLimit", "PayeeNotAllowed", "KeyRevoked", "InsufficientBalance", "Error"];
    for (const r of reasons) {
      expect(REASON_LABELS[r], r).toBeTruthy();
      expect(reasonLabel(r)).not.toBe(r);
    }
  });
});

describe("describeAction", () => {
  const W = "C" + "A".repeat(55);
  const G = "G" + "B".repeat(55);
  it("summarises the call and its key arguments", () => {
    expect(describeAction({ action: "set_policy", args: { perTx: "5000000", daily: "20000000", payees: [G] } }, W)).toBe(
      `set_policy on ${shortAddress(W)}: 0.5 USDC per payment, 2 USDC per day, payees ${shortAddress(G)}`,
    );
    expect(describeAction({ action: "withdraw", args: { amount: "10000000" } }, W)).toBe(`withdraw from ${shortAddress(W)}: 1 USDC to you (the owner)`);
    expect(describeAction({ action: "withdraw", args: { amount: "10000000", to: G } }, W)).toContain(`to ${shortAddress(G)}`);
    expect(describeAction({ action: "revoke_key" }, W)).toMatch(/^revoke_key on /);
    expect(describeAction({ action: "accept_owner" }, W)).toMatch(/^accept_owner on .*you become the owner$/);
    expect(describeAction({ action: "restore_key" }, W)).toMatch(/^rotate_key on .*sign payments again$/);
  });
});
