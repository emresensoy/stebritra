// Live, read-only checks. Run with STEBRITRA_LIVE_TESTS=1. Nothing here signs or submits a
// transaction: Reflector reads are simulations, and the TW test only builds an unsigned deploy
// transaction and reads the indexer.

import { existsSync, readFileSync } from "node:fs";
import { Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  ReflectorPriceClient,
  TESTNET,
  TrustlessWorkClient,
  expectedEscrowFrom,
  validateUnsignedXdr,
  type DeployEscrowInput,
} from "../src/index.js";
import { fixtures } from "./helpers.js";

const LIVE = process.env.STEBRITRA_LIVE_TESTS === "1";
const TW_ENV_FILE = "/root/secrets/stebritra/tw.env";

function twConfig(): { baseUrl: string; apiKey: string } | null {
  let key = process.env.TW_API_KEY;
  let url = process.env.TW_API_URL;
  if ((!key || !url) && existsSync(TW_ENV_FILE)) {
    for (const line of readFileSync(TW_ENV_FILE, "utf8").split("\n")) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
      if (m?.[1] === "TW_API_KEY") key ??= m[2];
      if (m?.[1] === "TW_API_URL") url ??= m[2];
    }
  }
  return key && url ? { baseUrl: url, apiKey: key } : null;
}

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

describe.skipIf(!LIVE)("live: Trustless Work testnet (build and read only)", () => {
  const cfg = twConfig();
  const P = fixtures.parties;

  it("reads the PoC escrows from the indexer", { timeout: 60_000 }, async () => {
    if (!cfg) throw new Error("TW config missing");
    const tw = new TrustlessWorkClient(cfg);
    const r = await tw.getEscrowsByContractIds([fixtures.contractIds.happy, fixtures.contractIds.dispute]);
    if (!r.ok) throw new Error(`indexer read failed: ${r.error.kind} ${r.error.message}`);
    const byId = new Map(r.value.map((e) => [e.contractId, e]));
    expect(byId.get(fixtures.contractIds.happy)?.flags.released).toBe(true);
    expect(byId.get(fixtures.contractIds.dispute)?.flags.resolved).toBe(true);
    expect(byId.get(fixtures.contractIds.happy)?.platformFeeBps).toBe(150);
  });

  it("builds an unsigned deploy that passes validation (not signed, not submitted)", { timeout: 60_000 }, async () => {
    if (!cfg) throw new Error("TW config missing");
    const tw = new TrustlessWorkClient(cfg);
    const input: DeployEscrowInput = {
      signer: P.admin,
      engagementId: `stebritra-live-build-${Date.now()}`,
      title: "Stebritra live build check",
      description: "Build-only check; never submitted",
      roles: {
        approver: P.buyer,
        serviceProvider: P.seller,
        platformAddress: P.platform,
        releaseSigner: P.seller,
        disputeResolver: P.arbiter,
        receiver: P.seller,
      },
      amount: 12_345_678n,
      platformFeeBps: 150,
      milestones: ["Deliver the item to the buyer"],
      trustline: { address: TESTNET.usdcIssuer, symbol: "USDC" },
    };
    const built = await tw.deploySingleRelease(input);
    if (!built.ok) throw new Error(`build failed: ${built.error.kind} ${built.error.message}`);
    const result = validateUnsignedXdr(built.value.unsignedXdr, {
      kind: "tw.deploy",
      networkPassphrase: Networks.TESTNET,
      source: P.admin,
      factoryContractId: TESTNET.twEscrowFactoryId,
      wasmHash: TESTNET.twEscrowWasmHash,
      escrow: expectedEscrowFrom(input, TESTNET.usdcContractId),
    });
    expect(result).toEqual({ ok: true });
  });
});
