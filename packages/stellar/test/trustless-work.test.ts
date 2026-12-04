import { describe, expect, it } from "vitest";
import {
  MAX_TW_AMOUNT_BASE_UNITS,
  TESTNET,
  TESTNET_TW,
  TrustlessWorkClient,
  deployIntent,
  expectedEscrowFrom,
  fromTwAmount,
  fundIntent,
  toTwAmount,
  type DeployEscrowInput,
} from "../src/index.js";
import { fixtures } from "./helpers.js";

const P = fixtures.parties;
const BASE = "https://tw.example.test";
const KEY = "test-key-not-a-secret";
const CONTRACT = fixtures.contractIds.happy;
const PARTIES = { buyer: P.buyer, seller: P.seller };

interface Call {
  url: string;
  method: string;
  redirect: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const built = json(201, { status: "SUCCESS", unsignedTransaction: "AAAA-unsigned" });

function client(respond: (call: Call) => Response | Promise<Response>) {
  const m = mockFetch(respond);
  return { tw: new TrustlessWorkClient({ baseUrl: `${BASE}/`, apiKey: KEY, fetch: m.fn }), calls: m.calls };
}

const deployInput: DeployEscrowInput = {
  signer: P.admin,
  engagementId: "order-1",
  title: "Order 1",
  description: "Physical goods",
  roles: {
    approver: P.buyer,
    serviceProvider: P.seller,
    platformAddress: P.platform,
    releaseSigner: P.seller,
    disputeResolver: P.arbiter,
    receiver: P.seller,
  },
  amount: 293_696_260n,
  platformFeeBps: 150,
  milestones: ["Deliver the item to the buyer"],
  trustline: { address: TESTNET.usdcIssuer, symbol: "USDC" },
};

// Indexer response recorded in the PoC (happy scenario, after fund).
const indexerEscrow = {
  contractId: CONTRACT,
  contractBaseId: TESTNET.twEscrowFactoryId,
  signer: P.admin,
  type: "single-release",
  engagementId: "poc-happy-1796333431336",
  title: "Stebritra PoC happy",
  description: "Physical goods trade escrow PoC",
  amount: 100,
  platformFee: 1.5,
  roles: {
    approver: P.buyer,
    serviceProvider: P.seller,
    platformAddress: P.platform,
    releaseSigner: P.seller,
    disputeResolver: P.arbiter,
    receiver: P.seller,
  },
  flags: { disputed: false, released: false, resolved: false },
  trustline: { address: TESTNET.usdcIssuer, contractId: TESTNET.usdcContractId, symbol: "USDC" },
  milestones: [{ description: "Deliver the item to the buyer", status: "pending", evidence: "", approved: false }],
  isActive: true,
  createdAt: { _seconds: 1796333439, _nanoseconds: 305000000 },
  balance: 98.2,
  inconsistencies: { inconsistencyFound: false, message: "No inconsistencies were found in this escrow.", differences: [] },
};

describe("amount conversion", () => {
  it("round-trips base units and TW numbers", () => {
    expect(toTwAmount(1_000_000_000n)).toBe(100);
    expect(toTwAmount(293_696_260n)).toBe(29.369626);
    expect(toTwAmount(1n)).toBe(0.0000001);
    expect(fromTwAmount(98.2)).toBe(982_000_000n);
    expect(fromTwAmount(39.279999999999994)).toBe(392_800_000n);
    expect(fromTwAmount(-1)).toBeNull();
    expect(fromTwAmount(Number.NaN)).toBeNull();
  });
  it("refuses amounts a double cannot carry exactly, and negatives", () => {
    expect(toTwAmount(12_345_678_901_234_567_890n)).toBeNull();
    expect(toTwAmount(MAX_TW_AMOUNT_BASE_UNITS + 1n)).toBeNull();
    expect(toTwAmount(9_000_000_000_000_000n)).toBe(900_000_000);
    expect(toTwAmount(MAX_TW_AMOUNT_BASE_UNITS)).toBeNull(); // 900719925.4740991 does not round-trip
    expect(toTwAmount(-1n)).toBeNull();
    expect(fromTwAmount(1e9)).toBeNull();
    expect(fromTwAmount(900_000_000)).toBe(9_000_000_000_000_000n);
  });
  it("encodes the amount the reviewer flagged exactly (669.2761006)", () => {
    expect(toTwAmount(6_692_761_006n)).toBe(669.2761006);
  });
});

describe("TrustlessWorkClient builds", () => {
  it("deploys with the verified body shape and returns the unsigned XDR", async () => {
    const { tw, calls } = client(() => built);
    const r = await tw.deploySingleRelease(deployInput);
    expect(r).toEqual({ ok: true, value: { unsignedXdr: "AAAA-unsigned" } });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toBe(`${BASE}/deployer/single-release`);
    expect(c.method).toBe("POST");
    expect(c.headers["x-api-key"]).toBe(KEY);
    expect(c.body).toEqual({
      signer: P.admin,
      engagementId: "order-1",
      title: "Order 1",
      description: "Physical goods",
      roles: deployInput.roles,
      amount: 29.369626,
      platformFee: 1.5,
      milestones: [{ description: "Deliver the item to the buyer" }],
      trustline: { address: TESTNET.usdcIssuer, symbol: "USDC" },
    });
  });

  it("maps each escrow action to its route and body", async () => {
    const { tw, calls } = client(() => built);
    await tw.fundEscrow({ contractId: CONTRACT, signer: P.buyer, amount: 1_000_000_000n });
    await tw.changeMilestoneStatus({
      contractId: CONTRACT,
      milestoneIndex: 0,
      newStatus: "shipped",
      newEvidence: "tracking:TEST123",
      serviceProvider: P.seller,
    });
    await tw.approveMilestone({ contractId: CONTRACT, milestoneIndex: 0, approver: P.buyer });
    await tw.releaseFunds({ contractId: CONTRACT, releaseSigner: P.seller });
    await tw.disputeEscrow({ contractId: CONTRACT, signer: P.buyer });
    await tw.resolveDispute({
      contractId: CONTRACT,
      disputeResolver: P.arbiter,
      distributions: [
        { address: P.buyer, amount: 400_000_000n },
        { address: P.seller, amount: 600_000_000n },
      ],
      parties: PARTIES,
      escrowBalance: 1_000_000_000n,
    });
    // Same bodies the PoC sent (results/happy-*.json, results/dispute-*.json).
    expect(calls.map((c) => [c.url.slice(BASE.length), c.body])).toEqual([
      ["/escrow/single-release/fund-escrow", { contractId: CONTRACT, signer: P.buyer, amount: 100 }],
      [
        "/escrow/single-release/change-milestone-status",
        { contractId: CONTRACT, milestoneIndex: "0", newStatus: "shipped", newEvidence: "tracking:TEST123", serviceProvider: P.seller },
      ],
      ["/escrow/single-release/approve-milestone", { contractId: CONTRACT, milestoneIndex: "0", approver: P.buyer }],
      ["/escrow/single-release/release-funds", { contractId: CONTRACT, releaseSigner: P.seller }],
      ["/escrow/single-release/dispute-escrow", { contractId: CONTRACT, signer: P.buyer }],
      [
        "/escrow/single-release/resolve-dispute",
        {
          contractId: CONTRACT,
          disputeResolver: P.arbiter,
          distributions: [
            { address: P.buyer, amount: 40 },
            { address: P.seller, amount: 60 },
          ],
        },
      ],
    ]);
    expect(calls.every((c) => c.method === "POST")).toBe(true);
    expect(calls.every((c) => c.redirect === "error")).toBe(true);
  });

  it("enforces the arbiter guard before calling resolve-dispute", async () => {
    const { tw, calls } = client(() => built);
    const base = { contractId: CONTRACT, disputeResolver: P.arbiter, parties: PARTIES, escrowBalance: 1_000_000_000n };
    const cases = [
      [{ address: P.arbiter, amount: 1_000_000_000n }],
      [{ address: P.buyer, amount: 400_000_000n }, { address: P.seller, amount: 500_000_000n }],
      [{ address: P.buyer, amount: 0n }, { address: P.seller, amount: 1_000_000_000n }],
      [{ address: P.seller, amount: 500_000_000n }, { address: P.seller, amount: 500_000_000n }],
    ];
    for (const distributions of cases) {
      const r = await tw.resolveDispute({ ...base, distributions });
      expect(r).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringMatching(/^arbiter guard/) } });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects invalid input without calling the API", async () => {
    const { tw, calls } = client(() => built);
    const bad = [
      await tw.fundEscrow({ contractId: "nope", signer: P.buyer, amount: 1n }),
      await tw.fundEscrow({ contractId: CONTRACT, signer: TESTNET.usdcContractId, amount: 1n }),
      await tw.fundEscrow({ contractId: CONTRACT, signer: P.buyer, amount: 0n }),
      await tw.approveMilestone({ contractId: CONTRACT, milestoneIndex: -1, approver: P.buyer }),
      await tw.deploySingleRelease({ ...deployInput, platformFeeBps: 1.5 }),
      await tw.deploySingleRelease({ ...deployInput, trustline: { address: TESTNET.usdcIssuer, symbol: "" } }),
      await tw.resolveDispute({
        contractId: CONTRACT,
        disputeResolver: P.arbiter,
        distributions: [],
        parties: PARTIES,
        escrowBalance: 1n,
      }),
    ];
    for (const r of bad) expect(r.ok ? "ok" : r.error.kind).toBe("invalid_input");
    expect(calls).toHaveLength(0);
  });

  it("returns typed errors for HTTP, network, non-JSON, unknown shapes and FAILED", async () => {
    const cases: [() => Response | Promise<Response>, string][] = [
      [() => json(400, { message: "trustline.symbol should not be empty" }), "http"],
      [() => Promise.reject(new TypeError("fetch failed")), "network"],
      [() => new Response("<html>gateway</html>", { status: 200 }), "invalid_response"],
      [() => json(201, { foo: "bar" }), "invalid_response"],
      [() => json(201, { status: "SUCCESS" }), "failed"],
      [() => json(201, { status: "FAILED", message: "simulation failed" }), "failed"],
    ];
    for (const [respond, kind] of cases) {
      const { tw } = client(respond);
      const r = await tw.releaseFunds({ contractId: CONTRACT, releaseSigner: P.seller });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.kind).toBe(kind);
        expect(JSON.stringify(r.error)).not.toContain(KEY);
      }
    }
    const { tw } = client(() => json(400, { message: "trustline.symbol should not be empty" }));
    const r = await tw.releaseFunds({ contractId: CONTRACT, releaseSigner: P.seller });
    expect(r).toMatchObject({ ok: false, error: { kind: "http", status: 400, message: "HTTP 400: trustline.symbol should not be empty" } });
  });

  it("does not expose the API key on the instance", () => {
    const { tw } = client(() => built);
    expect(JSON.stringify(tw)).not.toContain(KEY);
    expect(Object.values(tw)).not.toContain(KEY);
  });

  it("refuses a non-https base URL and an empty key", () => {
    expect(() => new TrustlessWorkClient({ baseUrl: "http://tw.example.test", apiKey: KEY })).toThrow(/https/);
    expect(() => new TrustlessWorkClient({ baseUrl: BASE, apiKey: "" })).toThrow(/key/);
  });
});

describe("TrustlessWorkClient helpers", () => {
  it("sendTransaction returns the deploy contract id", async () => {
    const { tw, calls } = client(() =>
      json(201, { status: "SUCCESS", message: "The transaction has been successfully sent to the Stellar network.", contractId: CONTRACT, escrow: {} }),
    );
    const r = await tw.sendTransaction("AAAA-signed");
    expect(r).toEqual({
      ok: true,
      value: { status: "SUCCESS", message: "The transaction has been successfully sent to the Stellar network.", contractId: CONTRACT },
    });
    expect(calls[0]!.url).toBe(`${BASE}/helper/send-transaction`);
    expect(calls[0]!.body).toEqual({ signedXdr: "AAAA-signed" });
  });

  it("sendTransaction refuses a contract id other than the derived one", async () => {
    const other = fixtures.contractIds.dispute;
    const { tw } = client(() => json(201, { status: "SUCCESS", message: "sent", contractId: other }));
    expect(await tw.sendTransaction("AAAA", { expectedContractId: CONTRACT })).toMatchObject({
      ok: false,
      error: { kind: "mismatch", details: { status: "SUCCESS", contractId: other } },
    });
    expect((await tw.sendTransaction("AAAA", { expectedContractId: other })).ok).toBe(true);
  });

  it("sendTransaction maps FAILED to a typed error", async () => {
    const { tw } = client(() => json(201, { status: "FAILED", message: "tx_bad_seq" }));
    expect(await tw.sendTransaction("AAAA")).toMatchObject({ ok: false, error: { kind: "failed", message: "tx_bad_seq" } });
  });

  it("getEscrowsByContractIds parses the indexer response", async () => {
    const { tw, calls } = client(() => json(200, [indexerEscrow]));
    const r = await tw.getEscrowsByContractIds([CONTRACT]);
    expect(calls[0]!.method).toBe("GET");
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/helper/get-escrow-by-contract-ids");
    expect(url.searchParams.getAll("contractIds[]")).toEqual([CONTRACT]);
    expect(url.searchParams.get("validateOnChain")).toBe("true");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const e = r.value[0]!;
    expect(e).toMatchObject({
      contractId: CONTRACT,
      amount: 1_000_000_000n,
      balance: 982_000_000n,
      platformFeeBps: 150,
      flags: { disputed: false, released: false, resolved: false },
      trustline: { address: TESTNET.usdcIssuer, symbol: "USDC", contractId: TESTNET.usdcContractId },
      milestones: [{ description: "Deliver the item to the buyer", status: "pending", evidence: "", approved: false }],
      inconsistencyFound: false,
    });
    expect(e.roles.disputeResolver).toBe(P.arbiter);
  });

  it("getEscrowsByContractIds reports an unknown response shape", async () => {
    const { amount: _drop, ...noAmount } = indexerEscrow;
    for (const body of [{ data: [] }, [noAmount], [{ ...indexerEscrow, amount: "100" }]]) {
      const { tw } = client(() => json(200, body));
      const r = await tw.getEscrowsByContractIds([CONTRACT]);
      expect(r.ok ? "ok" : r.error.kind).toBe("invalid_response");
    }
  });

  it("getEscrowsByContractIds drops escrows that were not requested", async () => {
    const stranger = { ...indexerEscrow, contractId: fixtures.contractIds.dispute, roles: { ...indexerEscrow.roles, receiver: "junk" } };
    const { tw } = client(() => json(200, [stranger, indexerEscrow]));
    const r = await tw.getEscrowsByContractIds([CONTRACT]);
    expect(r.ok && r.value.map((e) => e.contractId)).toEqual([CONTRACT]);
  });

  it("getEscrowsByContractIds refuses role and trustline values that are not Stellar addresses", async () => {
    const bad = [
      { ...indexerEscrow, roles: { ...indexerEscrow.roles, receiver: "evil" } },
      { ...indexerEscrow, trustline: { ...indexerEscrow.trustline, address: "USDC" } },
      { ...indexerEscrow, trustline: { ...indexerEscrow.trustline, contractId: P.buyer } },
    ];
    for (const e of bad) {
      const { tw } = client(() => json(200, [e]));
      const r = await tw.getEscrowsByContractIds([CONTRACT]);
      expect(r.ok ? "ok" : r.error.kind).toBe("invalid_response");
    }
  });

  it("deployIntent and fundIntent pin the wasm hash and carry the full terms", () => {
    const d = deployIntent(deployInput, TESTNET_TW);
    expect(d).toMatchObject({
      kind: "tw.deploy",
      source: P.admin,
      factoryContractId: TESTNET.twEscrowFactoryId,
      wasmHash: TESTNET.twEscrowWasmHash,
      escrow: expectedEscrowFrom(deployInput, TESTNET.usdcContractId),
    });
    expect(fundIntent(deployInput, CONTRACT, TESTNET_TW)).toEqual({
      kind: "tw.fund",
      networkPassphrase: TESTNET.networkPassphrase,
      source: P.buyer,
      contractId: CONTRACT,
      amount: 293_696_260n,
      tokenContractId: TESTNET.usdcContractId,
      escrow: expectedEscrowFrom(deployInput, TESTNET.usdcContractId),
    });
  });

  it("expectedEscrowFrom mirrors the deploy input", () => {
    expect(expectedEscrowFrom(deployInput, TESTNET.usdcContractId)).toEqual({
      engagementId: "order-1",
      title: "Order 1",
      description: "Physical goods",
      amount: 293_696_260n,
      platformFeeBps: 150,
      roles: deployInput.roles,
      tokenContractId: TESTNET.usdcContractId,
      milestones: ["Deliver the item to the buyer"],
    });
  });
});
