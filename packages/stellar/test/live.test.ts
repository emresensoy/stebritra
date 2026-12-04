// Live, read-only checks. Run with STEBRITRA_LIVE_TESTS=1. Nothing here signs or submits a
// transaction: Reflector reads are simulations.

import { describe, expect, it } from "vitest";
import { ReflectorPriceClient } from "../src/index.js";

const LIVE = process.env.STEBRITRA_LIVE_TESTS === "1";

describe.skipIf(!LIVE)("live: Reflector mainnet (simulation only)", () => {
  it("quotes 1500.00 TRY in USDC from fresh oracle prices", { timeout: 60_000 }, async () => {
    const client = new ReflectorPriceClient();
    const r = await client.fiatToUsdc("TRY", 150_000n);
    if (!r.ok) throw new Error(`quote failed: ${r.error.kind} ${r.error.message}`);
    const { usdcBaseUnits, fx, usdc } = r.quote;
    console.log(
      `live quote: 1500.00 TRY = ${usdcBaseUnits} USDC base units; fx ${fx?.raw}e-${fx?.decimals} @${fx?.timestamp}; usdc ${usdc?.raw}e-${usdc?.decimals} @${usdc?.timestamp}`,
    );
    expect(fx?.decimals).toBe(14);
    expect(usdc?.decimals).toBe(14);
    // Sanity band: 1 USD between 20 and 200 TRY.
    expect(usdcBaseUnits > 7n * 10n ** 7n && usdcBaseUnits < 75n * 10n ** 7n).toBe(true);
    const now = Math.floor(Date.now() / 1000);
    expect(now - fx!.timestamp).toBeLessThanOrEqual(900);
    expect(now - usdc!.timestamp).toBeLessThanOrEqual(900);
  });
});
