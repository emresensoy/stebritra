import { describe, expect, it } from "vitest";
import {
  ListingInput, MoneyFormatError, canTransition, formatUnits, mayOpenDispute, minorUnits, parseDecimal,
  sellerNet, shipBy,
} from "../src/index.js";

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

describe("fees (D-009)", () => {
  it("seller pays platform 1.5 % and Trustless Work 0.3 %", () => {
    const f = sellerNet(100_0000000n);
    expect(f.platformFee).toBe(1_5000000n);
    expect(f.trustlessWorkFee).toBe(3000000n);
    expect(f.net).toBe(98_2000000n); // PoC: 100 -> 98.2
  });
});

describe("orders", () => {
  it("allows only the §6.1 transitions", () => {
    expect(canTransition("PENDING_PAYMENT", "FUNDED")).toBe(true);
    expect(canTransition("FUNDED", "COMPLETED")).toBe(false);
    expect(canTransition("COMPLETED", "DISPUTED")).toBe(false);
    expect(canTransition("DISPUTED", "RESOLVED")).toBe(true);
  });
  it("unlocks disputes only for the waiting party after a missed deadline", () => {
    const funded = new Date("2026-12-10T00:00:00Z");
    const sb = shipBy(funded, 5);
    const before = new Date("2026-12-14T00:00:00Z");
    const after = new Date("2026-12-15T00:00:01Z");
    expect(mayOpenDispute("buyer", "FUNDED", before, { shipBy: sb })).toBe(false);
    expect(mayOpenDispute("buyer", "FUNDED", after, { shipBy: sb })).toBe(true);
    expect(mayOpenDispute("seller", "FUNDED", after, { shipBy: sb })).toBe(false);
    expect(mayOpenDispute("buyer", "SHIPPED", before, {})).toBe(true);
    expect(mayOpenDispute("seller", "SHIPPED", before, { confirmBy: after })).toBe(false);
    expect(mayOpenDispute("buyer", "COMPLETED", after, {})).toBe(false);
  });
});

describe("listing input", () => {
  const base = {
    title: "Handmade rug", description: "Wool", category: "handmade", priceAmount: "1500",
    priceCurrency: "TRY", stock: 1, shipFromCountry: "TR",
  };
  it("accepts a valid listing and applies defaults", () => {
    const v = ListingInput.parse(base);
    expect(v.visibility).toBe("public");
    expect(v.shipDays).toBe(5);
  });
  it("respects currency minor units", () => {
    expect(minorUnits("CLP")).toBe(0);
    expect(ListingInput.safeParse({ ...base, priceCurrency: "CLP", priceAmount: "9990.5" }).success).toBe(false);
    expect(ListingInput.safeParse({ ...base, priceCurrency: "USDC", priceAmount: "29.3696260" }).success).toBe(true);
  });
  it("rejects bad input", () => {
    expect(ListingInput.safeParse({ ...base, priceAmount: "0" }).success).toBe(false);
    expect(ListingInput.safeParse({ ...base, priceCurrency: "XAU" }).success).toBe(false);
    expect(ListingInput.safeParse({ ...base, shipDays: 15 }).success).toBe(false);
    expect(ListingInput.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(ListingInput.safeParse({ ...base, shipFromCountry: "tr" }).success).toBe(false);
  });
});
