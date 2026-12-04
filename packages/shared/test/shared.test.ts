import { describe, expect, it } from "vitest";
import { MoneyFormatError, PRICE_CURRENCIES, formatUnits, isFiat, minorUnits, parseDecimal, parseUnits } from "../src/index.js";

describe("money", () => {
  it("parses and formats without floats", () => {
    expect(parseDecimal("12.5", 2)).toBe(1250n);
    expect(parseDecimal("1500", 0)).toBe(1500n);
    expect(parseDecimal("29.369626", 7)).toBe(293696260n);
    expect(formatUnits(293696260n, 7)).toBe("29.369626");
    expect(formatUnits(5n, 7)).toBe("0.0000005");
    expect(formatUnits(100n, 0)).toBe("100");
  });
  it("rejects malformed amounts", () => {
    for (const bad of ["", "-1", "1e5", "01", "1.", ".5", "1,5", " 1"]) {
      expect(() => parseDecimal(bad, 2)).toThrow(MoneyFormatError);
    }
    expect(() => parseDecimal("1.234", 2)).toThrow(/more than 2 decimals/);
    expect(() => parseDecimal("1.5", 0)).toThrow(MoneyFormatError);
  });
});

describe("currencies", () => {
  it("uses ISO 4217 minor units and 7 decimals for USDC", () => {
    expect(minorUnits("USDC")).toBe(7);
    expect(minorUnits("TRY")).toBe(2);
    expect(minorUnits("CLP")).toBe(0);
    expect(PRICE_CURRENCIES[0]).toBe("USDC");
    expect(isFiat("TRY")).toBe(true);
    expect(isFiat("USDC")).toBe(false);
    expect(isFiat("XAU")).toBe(false);
  });
  it("parses base-unit strings", () => {
    expect(parseUnits("293696260")).toBe(293696260n);
    expect(() => parseUnits("1.5")).toThrow(MoneyFormatError);
  });
});
