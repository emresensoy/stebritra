import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TimeoutInfinite,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  TESTNET,
  checkDistributionPolicy,
  escrowContractIdFromDeploy,
  hashUnsignedXdr,
  transactionHash,
  validateUnsignedXdr,
  type ExpectedEscrow,
  type PaymentIntent,
  type TxIntent,
  type ValidationResult,
} from "../src/index.js";
import { fixtures, mutate, nowFor, step, type FixtureStep } from "./helpers.js";

const P = fixtures.parties;
const NET = Networks.TESTNET;
const OTHER = Keypair.random().publicKey();
const OTHER_CONTRACT = "CDXJG2GYP5GZELPOMXPXSX3MRHPCQGRU7KP4KUWHF46JEHZOFFSM5KSJ"; // the dispute escrow

function escrowFor(scenario: FixtureStep["scenario"]): ExpectedEscrow {
  const r = step(scenario, "deploy").request as {
    engagementId: string;
    title: string;
    description: string;
    roles: ExpectedEscrow["roles"];
  };
  return {
    engagementId: r.engagementId,
    title: r.title,
    description: r.description,
    amount: 1_000_000_000n,
    platformFeeBps: 150,
    roles: r.roles,
    tokenContractId: TESTNET.usdcContractId,
    milestones: ["Deliver the item to the buyer"],
  };
}

function intentFor(s: FixtureStep): TxIntent {
  const contractId = fixtures.contractIds[s.scenario];
  const base = { networkPassphrase: NET, source: s.txSource };
  switch (s.action) {
    case "deploy":
      return {
        ...base,
        kind: "tw.deploy",
        factoryContractId: TESTNET.twEscrowFactoryId,
        wasmHash: TESTNET.twEscrowWasmHash,
        escrow: escrowFor(s.scenario),
      };
    case "fund":
      return {
        ...base,
        kind: "tw.fund",
        contractId,
        amount: 1_000_000_000n,
        tokenContractId: TESTNET.usdcContractId,
        escrow: escrowFor(s.scenario),
      };
    case "changeMilestoneStatus":
      return {
        ...base,
        kind: "tw.changeMilestoneStatus",
        contractId,
        milestoneIndex: 0,
        newStatus: "shipped",
        newEvidence: "tracking:TEST123",
      };
    case "approveMilestone":
      return { ...base, kind: "tw.approveMilestone", contractId, milestoneIndex: 0 };
    case "releaseFunds":
      return { ...base, kind: "tw.releaseFunds", contractId, twFeeAddress: TESTNET.twFeeAddress };
    case "dispute":
      return { ...base, kind: "tw.dispute", contractId };
    case "resolveDispute":
      return {
        ...base,
        kind: "tw.resolveDispute",
        contractId,
        twFeeAddress: TESTNET.twFeeAddress,
        distributions: [
          { address: P.buyer, amount: 400_000_000n },
          { address: P.seller, amount: 600_000_000n },
        ],
        parties: { buyer: P.buyer, seller: P.seller },
        escrowBalance: 1_000_000_000n,
      };
  }
}

function validate(s: FixtureStep, patch: Partial<TxIntent> = {}, xdrB64 = s.unsignedTransaction): ValidationResult {
  return validateUnsignedXdr(xdrB64, { ...intentFor(s), ...patch } as TxIntent, { now: nowFor(s.unsignedTransaction) });
}

function expectReason(r: ValidationResult, pattern: RegExp): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.reasons.some((x) => pattern.test(x)), `reasons: ${JSON.stringify(r.reasons)}`).toBe(true);
}

describe("constants", () => {
  it("USDC contract id is the SAC of the testnet USDC asset", () => {
    expect(new Asset(TESTNET.usdcCode, TESTNET.usdcIssuer).contractId(NET)).toBe(TESTNET.usdcContractId);
  });
});

describe("validateUnsignedXdr: Trustless Work PoC fixtures", () => {
  it.each(fixtures.steps.map((s) => [`${s.scenario}/${s.action}`, s] as const))("accepts %s", (_n, s) => {
    const r = validate(s);
    expect(r.ok ? "ok" : r.reasons).toBe("ok");
    if (!r.ok) return;
    // The checked transaction and its hash are returned for signing.
    expect(r.hash).toBe(transactionHash(s.unsignedTransaction, NET));
    expect(r.tx.toXDR()).toBe(s.unsignedTransaction);
    expect(r.tx.networkPassphrase).toBe(NET);
  });

  const fund = step("happy", "fund");
  const deploy = step("happy", "deploy");
  const resolve = step("dispute", "resolveDispute");

  it("rejects a network passphrase outside the allow list (mainnet)", () => {
    expectReason(validate(fund, { networkPassphrase: Networks.PUBLIC }), /network passphrase not allowed/);
  });
  it("accepts mainnet only when explicitly allowed", () => {
    const r = validateUnsignedXdr(fund.unsignedTransaction, { ...intentFor(fund), networkPassphrase: Networks.PUBLIC }, {
      now: nowFor(fund.unsignedTransaction),
      allowedNetworks: [Networks.PUBLIC],
    });
    expect(r.ok).toBe(true);
    expect(r.ok && r.hash).toBe(transactionHash(fund.unsignedTransaction, Networks.PUBLIC));
  });
  it("rejects a different source account", () => {
    expectReason(validate(fund, { source: P.seller }), /source account is GBAC.*expected GC3U/);
  });
  it("rejects a different contract id", () => {
    expectReason(validate(fund, { contractId: OTHER_CONTRACT } as Partial<TxIntent>), /contract is CBU4.*expected CDXJ/);
  });
  it("rejects a different deployer contract", () => {
    expectReason(validate(deploy, { factoryContractId: OTHER_CONTRACT } as Partial<TxIntent>), /contract is CDHB/);
  });
  it("rejects a different function", () => {
    const approve = step("happy", "approveMilestone");
    const r = validateUnsignedXdr(
      approve.unsignedTransaction,
      { networkPassphrase: NET, source: P.buyer, kind: "tw.dispute", contractId: fixtures.contractIds.happy },
      { now: nowFor(approve.unsignedTransaction) },
    );
    expectReason(r, /function is approve_milestone, expected dispute_escrow/);
  });
  it("rejects a different fund amount (argument and nested transfer)", () => {
    const escrow = { ...escrowFor("happy"), amount: 999_000_000n };
    const r = validate(fund, { amount: 999_000_000n, escrow } as Partial<TxIntent>);
    expectReason(r, /^amount is 1000000000, expected 999000000$/);
    expectReason(r, /^escrow.amount is 1000000000, expected 999000000$/);
    expectReason(r, /unexpected nested calls/);
  });
  it("rejects a fund intent whose amount differs from its escrow terms", () => {
    expectReason(validate(fund, { amount: 999_000_000n } as Partial<TxIntent>), /intent amount differs/);
  });
  it("rejects a different token in fund", () => {
    const escrow = { ...escrowFor("happy"), tokenContractId: OTHER_CONTRACT };
    const r = validate(fund, { tokenContractId: OTHER_CONTRACT, escrow } as Partial<TxIntent>);
    expectReason(r, /escrow.trustline.address/);
    expectReason(r, /unexpected nested calls/);
  });
  it("rejects different escrow terms passed to fund_escrow", () => {
    const escrow = { ...escrowFor("happy"), roles: { ...escrowFor("happy").roles, receiver: OTHER } };
    expectReason(validate(fund, { escrow } as Partial<TxIntent>), /escrow.roles.receiver/);
  });
  it("rejects ScVals of the wrong type (reviewer probe2: u64 amount, string receiver)", () => {
    const forged = mutate(deploy.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      for (const a of [op.host_function.invoke_contract.args, op.auth[0].root_invocation.function.contract_fn.args]) {
        const st = a[4].vec[0].map;
        st.find((e: { key: { symbol: string } }) => e.key.symbol === "amount").val = { u64: "1000000000" };
        const roles = st.find((e: { key: { symbol: string } }) => e.key.symbol === "roles").val.map;
        const rc = roles.find((e: { key: { symbol: string } }) => e.key.symbol === "receiver");
        rc.val = { string: rc.val.address };
      }
    });
    const r = validate(deploy, {}, forged);
    expectReason(r, /escrow.amount has type u64, expected i128/);
    expectReason(r, /escrow.roles.receiver has type string, expected address/);
  });
  it("rejects a forged wasm hash (reviewer probe1)", () => {
    const evil = "ff".repeat(32);
    const forged = mutate(deploy.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      op.host_function.invoke_contract.args[1] = { bytes: evil };
      op.auth[0].root_invocation.function.contract_fn.args[1] = { bytes: evil };
    });
    expectReason(validate(deploy, {}, forged), new RegExp(`wasm hash is ${evil}, expected ${TESTNET.twEscrowWasmHash}`));
  });
  it("rejects a milestone index of the wrong integer type", () => {
    const s = step("happy", "approveMilestone");
    const forged = mutate(s.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      op.host_function.invoke_contract.args[0] = { i128: "0" };
      op.auth[0].root_invocation.function.contract_fn.args[0] = { i128: "0" };
    });
    expectReason(validate(s, {}, forged), /milestone index has type i128, expected u32/);
  });
  it("rejects a forged nested transfer to another recipient", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      const sub = env.tx.tx.operations[0].body.invoke_host_function.auth[0].root_invocation.sub_invocations[0];
      sub.function.contract_fn.args[1] = { address: OTHER };
    });
    expectReason(validate(fund, {}, forged), /authorization entry 0 has unexpected nested calls/);
  });
  it("rejects an auth root that differs from the invoked call", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.operations[0].body.invoke_host_function.auth[0].root_invocation.function.contract_fn.args[2] = {
        i128: "5000000000",
      };
    });
    expectReason(validate(fund, {}, forged), /does not authorize the invoked call/);
  });
  it("rejects an extra authorization entry", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      op.auth.push(structuredClone(op.auth[0]));
    });
    expectReason(validate(fund, {}, forged), /expected exactly 1 authorization entry, got 2/);
  });
  it("rejects address credentials on an authorization entry", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.operations[0].body.invoke_host_function.auth[0].credentials = {
        address: { address: OTHER, nonce: "1", signature_expiration_ledger: 100, signature: "void" },
      };
    });
    expectReason(validate(fund, {}, forged), /uses address credentials/);
  });
  it("rejects an operation-level source account", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.operations[0].source_account = OTHER;
    });
    expectReason(validate(fund, {}, forged), /operation has its own source account/);
  });
  it("rejects more than one operation", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.operations.push(structuredClone(env.tx.tx.operations[0]));
    });
    expectReason(validate(fund, {}, forged), /expected exactly 1 operation, got 2/);
  });
  it("rejects a memo on a Soroban transaction", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.memo = { text: "hi" };
    });
    expectReason(validate(fund, {}, forged), /unexpected memo of type text/);
  });
  it("rejects missing time bounds", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.cond = "none";
    });
    expectReason(validate(fund, {}, forged), /time bounds missing/);
  });
  it("rejects time bounds without an upper limit", () => {
    const forged = mutate(fund.unsignedTransaction, (env) => {
      env.tx.tx.cond = { time: { min_time: "0", max_time: "0" } };
    });
    expectReason(validate(fund, {}, forged), /no upper limit/);
  });
  it("rejects maxTime too far in the future", () => {
    const now = nowFor(fund.unsignedTransaction);
    const r = validateUnsignedXdr(fund.unsignedTransaction, intentFor(fund), {
      now: new Date(now.getTime() - 3600_000),
    });
    expectReason(r, /more than 600 s in the future/);
  });
  it("rejects an expired transaction", () => {
    const now = nowFor(fund.unsignedTransaction);
    const r = validateUnsignedXdr(fund.unsignedTransaction, intentFor(fund), { now: new Date(now.getTime() + 60_000) });
    expectReason(r, /transaction expired/);
  });
  it("rejects a fee above the limit", () => {
    const r = validateUnsignedXdr(fund.unsignedTransaction, intentFor(fund), {
      now: nowFor(fund.unsignedTransaction),
      maxFeeStroops: 100_000n,
    });
    expectReason(r, /fee 531290 stroops exceeds limit 100000/);
  });
  it("rejects an envelope that already carries a signature", () => {
    const tx = TransactionBuilder.fromXDR(fund.unsignedTransaction, NET);
    tx.sign(Keypair.random());
    expectReason(validate(fund, {}, tx.toXDR()), /already has 1 signature/);
  });
  it("rejects a fee bump envelope", () => {
    const inner = TransactionBuilder.fromXDR(fund.unsignedTransaction, NET);
    if ("innerTransaction" in inner) throw new Error("unexpected");
    const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "1000000", inner, NET);
    expectReason(validate(fund, {}, bump.toXDR()), /fee bump envelope/);
  });
  it("rejects garbage", () => {
    expectReason(validate(fund, {}, "not-an-xdr"), /cannot decode XDR/);
  });

  it("deploy: rejects a different role", () => {
    const escrow = { ...escrowFor("happy"), roles: { ...escrowFor("happy").roles, disputeResolver: OTHER } };
    expectReason(validate(deploy, { escrow } as Partial<TxIntent>), /escrow.roles.dispute_resolver is GD4H/);
  });
  it("deploy: rejects a different receiver", () => {
    const escrow = { ...escrowFor("happy"), roles: { ...escrowFor("happy").roles, receiver: OTHER } };
    expectReason(validate(deploy, { escrow } as Partial<TxIntent>), /escrow.roles.receiver/);
  });
  it("deploy: rejects a different amount", () => {
    const escrow = { ...escrowFor("happy"), amount: 1n };
    expectReason(validate(deploy, { escrow } as Partial<TxIntent>), /escrow.amount is 1000000000, expected 1$/);
  });
  it("deploy: rejects a different platform fee", () => {
    const escrow = { ...escrowFor("happy"), platformFeeBps: 100 };
    expectReason(validate(deploy, { escrow } as Partial<TxIntent>), /escrow.platform_fee is 150, expected 100/);
  });
  it("deploy: rejects a different token (trustline)", () => {
    const escrow = { ...escrowFor("happy"), tokenContractId: OTHER_CONTRACT };
    expectReason(validate(deploy, { escrow } as Partial<TxIntent>), /escrow.trustline.address/);
  });
  it("deploy: rejects a different engagement id and milestone list", () => {
    const escrow = { ...escrowFor("happy"), engagementId: "x", milestones: ["a", "b"] };
    const r = validate(deploy, { escrow } as Partial<TxIntent>);
    expectReason(r, /escrow.engagement_id/);
    expectReason(r, /escrow has 1 milestones, expected 2/);
  });
  it("deploy: rejects a different wasm hash", () => {
    expectReason(validate(deploy, { wasmHash: "00".repeat(32) } as Partial<TxIntent>), /wasm hash/);
  });
  it("deploy: rejects a different deployer argument", () => {
    const forged = mutate(deploy.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      op.host_function.invoke_contract.args[0] = { address: OTHER };
      op.auth[0].root_invocation.function.contract_fn.args[0] = { address: OTHER };
    });
    expectReason(validate(deploy, {}, forged), /deployer is G/);
  });
  it("deploy: rejects an unexpected escrow field", () => {
    const forged = mutate(deploy.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      for (const args of [op.host_function.invoke_contract.args, op.auth[0].root_invocation.function.contract_fn.args]) {
        args[4].vec[0].map.push({ key: { symbol: "zz_extra" }, val: { bool: true } });
      }
    });
    expectReason(validate(deploy, {}, forged), /unexpected escrow fields: zz_extra/);
  });

  it("changeMilestoneStatus: rejects different status, evidence and index", () => {
    const s = step("happy", "changeMilestoneStatus");
    const r = validate(s, { newStatus: "delivered", newEvidence: "x", milestoneIndex: 1 } as Partial<TxIntent>);
    expectReason(r, /new status is shipped, expected delivered/);
    expectReason(r, /new evidence/);
    expectReason(r, /milestone index is 0, expected 1/);
  });
  it("approveMilestone: rejects a different milestone index", () => {
    expectReason(validate(step("happy", "approveMilestone"), { milestoneIndex: 2 } as Partial<TxIntent>), /milestone index/);
  });
  it("releaseFunds: rejects a different Trustless Work address", () => {
    expectReason(validate(step("happy", "releaseFunds"), { twFeeAddress: OTHER } as Partial<TxIntent>), /trustless work address/);
  });
  it("dispute: rejects a different signer argument", () => {
    const s = step("dispute", "dispute");
    const forged = mutate(s.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      op.host_function.invoke_contract.args[0] = { address: P.seller };
      op.auth[0].root_invocation.function.contract_fn.args[0] = { address: P.seller };
    });
    expectReason(validate(s, {}, forged), /signer is GC3U.*expected GBAC/);
  });
  it("resolveDispute: rejects different amounts, extra and missing recipients", () => {
    expectReason(
      validate(resolve, {
        distributions: [
          { address: P.buyer, amount: 500_000_000n },
          { address: P.seller, amount: 500_000_000n },
        ],
      } as Partial<TxIntent>),
      /distribution to GBAC.* is 400000000, expected 500000000/,
    );
    const r = validate(resolve, {
      distributions: [
        { address: P.buyer, amount: 400_000_000n },
        { address: P.arbiter, amount: 600_000_000n },
      ],
    } as Partial<TxIntent>);
    expectReason(r, /unexpected distribution to GC3U/);
    expectReason(r, /distribution to GD4H.* missing/);
    expectReason(r, /arbiter guard: recipient GD4H.* is neither buyer nor seller/);
  });
  it("resolveDispute: arbiter guard refuses a payout to the arbiter even if the XDR matches", () => {
    const forged = mutate(resolve.unsignedTransaction, (env) => {
      const op = env.tx.tx.operations[0].body.invoke_host_function;
      for (const a of [op.host_function.invoke_contract.args, op.auth[0].root_invocation.function.contract_fn.args]) {
        a[2] = { map: [{ key: { address: P.arbiter }, val: { i128: "1000000000" } }] };
      }
    });
    const r = validate(resolve, { distributions: [{ address: P.arbiter, amount: 1_000_000_000n }] } as Partial<TxIntent>, forged);
    expectReason(r, /arbiter guard: recipient GD4H/);
    expect(r.ok ? [] : r.reasons.filter((x) => !x.startsWith("arbiter guard"))).toEqual([]);
  });
  it("resolveDispute: arbiter guard checks the sum against the on-chain balance", () => {
    expectReason(validate(resolve, { escrowBalance: 982_000_000n } as Partial<TxIntent>), /sum to 1000000000, escrow balance is 982000000/);
  });
  it("resolveDispute: arbiter guard refuses zero amounts and duplicates", () => {
    const r = validate(resolve, {
      distributions: [
        { address: P.buyer, amount: 0n },
        { address: P.seller, amount: 500_000_000n },
        { address: P.seller, amount: 500_000_000n },
      ],
    } as Partial<TxIntent>);
    expectReason(r, /amount for GBAC.* must be positive/);
    expectReason(r, /recipient GC3U.* listed twice/);
  });
});

describe("escrowContractIdFromDeploy", () => {
  it("derives the escrow ids of both PoC deploys", () => {
    expect(escrowContractIdFromDeploy(step("happy", "deploy").unsignedTransaction, NET)).toBe(fixtures.contractIds.happy);
    expect(escrowContractIdFromDeploy(step("dispute", "deploy").unsignedTransaction, NET)).toBe(fixtures.contractIds.dispute);
  });
  it("is network-bound and refuses non-deploy transactions", () => {
    expect(escrowContractIdFromDeploy(step("happy", "deploy").unsignedTransaction, Networks.PUBLIC)).not.toBe(
      fixtures.contractIds.happy,
    );
    expect(() => escrowContractIdFromDeploy(step("happy", "fund").unsignedTransaction, NET)).toThrow(/not a tw_new_single_release_escrow/);
  });
});

describe("checkDistributionPolicy", () => {
  const parties = { buyer: P.buyer, seller: P.seller };
  it("accepts full refund, full release and splits that sum to the balance", () => {
    expect(checkDistributionPolicy([{ address: P.buyer, amount: 10n }], parties, 10n)).toEqual([]);
    expect(checkDistributionPolicy([{ address: P.seller, amount: 10n }], parties, 10n)).toEqual([]);
    expect(checkDistributionPolicy([{ address: P.buyer, amount: 3n }, { address: P.seller, amount: 7n }], parties, 10n)).toEqual([]);
  });
  it("refuses empty lists, strangers, negative amounts and a zero balance", () => {
    expect(checkDistributionPolicy([], parties, 10n)).toContain("no distributions");
    expect(checkDistributionPolicy([{ address: P.arbiter, amount: 10n }], parties, 10n).join()).toMatch(/neither buyer nor seller/);
    expect(checkDistributionPolicy([{ address: P.buyer, amount: -1n }], parties, -1n).join()).toMatch(/must be positive/);
    expect(checkDistributionPolicy([{ address: P.buyer, amount: 1n }], parties, 0n).join()).toMatch(/balance must be positive/);
  });
});

describe("validateUnsignedXdr: classic payment (Gaian payout)", () => {
  const seller = P.seller;
  const deposit = "GCE3JK7N6WXBDEHGL3NCNPWAW7CWKFTZRIBQG4BFPHXAS6WIST2PWRUD";
  const usdc = new Asset(TESTNET.usdcCode, TESTNET.usdcIssuer);
  const now = new Date("2026-12-03T21:55:00Z");
  const nowSec = Math.floor(now.getTime() / 1000);

  // Same shape as the Gaian sandbox order decoded in the PoC (gaian-order-2026-12-03T21-55-00-159Z.json).
  function build(opts: {
    source?: string;
    memo?: Memo;
    ops?: ReturnType<typeof Operation.payment>[];
    maxTime?: number;
    fee?: string;
  } = {}): string {
    const b = new TransactionBuilder(new Account(opts.source ?? seller, "26035821165412354"), {
      fee: opts.fee ?? "100",
      networkPassphrase: NET,
      memo: opts.memo ?? Memo.text("fa3308a7b85e"),
    });
    for (const op of opts.ops ?? [Operation.payment({ destination: deposit, asset: usdc, amount: "4.0689789" })]) {
      b.addOperation(op);
    }
    if (opts.maxTime === 0) b.setTimeout(TimeoutInfinite);
    else b.setTimebounds(0, opts.maxTime ?? nowSec + 180);
    return b.build().toXDR();
  }

  const intent: PaymentIntent = {
    kind: "payment",
    networkPassphrase: NET,
    source: seller,
    destination: deposit,
    asset: { code: "USDC", issuer: TESTNET.usdcIssuer },
    amount: 40_689_789n,
    memoText: "fa3308a7b85e",
  };
  const v = (x: string, patch: Partial<PaymentIntent> = {}) => validateUnsignedXdr(x, { ...intent, ...patch }, { now });

  it("accepts the expected payment", () => {
    const r = v(build());
    expect(r.ok ? "ok" : r.reasons).toBe("ok");
  });
  it("rejects a different source", () => {
    expectReason(v(build({ source: OTHER })), /source account/);
  });
  it("rejects a different destination", () => {
    expectReason(v(build(), { destination: OTHER }), /destination is GCE3/);
  });
  it("rejects a different asset code", () => {
    expectReason(v(build(), { asset: { code: "EURC", issuer: TESTNET.usdcIssuer } }), /asset code is USDC, expected EURC/);
  });
  it("rejects a different asset issuer", () => {
    expectReason(v(build(), { asset: { code: "USDC", issuer: OTHER } }), /asset issuer/);
  });
  it("rejects native XLM", () => {
    const x = build({ ops: [Operation.payment({ destination: deposit, asset: Asset.native(), amount: "4.0689789" })] });
    expectReason(v(x), /native XLM/);
  });
  it("rejects a different amount", () => {
    expectReason(v(build(), { amount: 40_689_788n }), /amount is 40689789 base units, expected 40689788/);
  });
  it("rejects a different memo text", () => {
    expectReason(v(build(), { memoText: "other" }), /memo is "fa3308a7b85e", expected "other"/);
  });
  it("rejects a memo of the wrong type", () => {
    expectReason(v(build({ memo: Memo.id("12345") })), /memo type is id, expected text/);
  });
  it("rejects a missing memo", () => {
    expectReason(v(build({ memo: Memo.none() })), /memo type is none/);
  });
  it("rejects two operations", () => {
    const op = Operation.payment({ destination: deposit, asset: usdc, amount: "4.0689789" });
    expectReason(v(build({ ops: [op, op] })), /expected exactly 1 operation, got 2/);
  });
  it("rejects an operation-level source", () => {
    const op = Operation.payment({ destination: deposit, asset: usdc, amount: "4.0689789", source: OTHER });
    expectReason(v(build({ ops: [op] })), /operation has its own source account/);
  });
  it("rejects a different operation type", () => {
    const op = Operation.changeTrust({ asset: usdc });
    expectReason(v(build({ ops: [op as unknown as ReturnType<typeof Operation.payment>] })), /operation type is changeTrust/);
  });
  it("rejects infinite and too-long time bounds", () => {
    expectReason(v(build({ maxTime: 0 })), /no upper limit/);
    expectReason(v(build({ maxTime: nowSec + 7200 })), /more than 600 s/);
  });
  it("rejects a high fee", () => {
    expectReason(v(build({ fee: "10000000" })), /exceeds limit/);
  });
});

describe("hashes", () => {
  const fund = step("happy", "fund");
  it("hashUnsignedXdr is sha256 of the envelope bytes", () => {
    const h = hashUnsignedXdr(fund.unsignedTransaction);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(hashUnsignedXdr(` ${fund.unsignedTransaction}\n`)).toBe(h);
    expect(hashUnsignedXdr(step("happy", "approveMilestone").unsignedTransaction)).not.toBe(h);
  });
  it("transactionHash is network-bound and unchanged by signing", () => {
    const h = transactionHash(fund.unsignedTransaction, NET);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(transactionHash(fund.unsignedTransaction, Networks.PUBLIC)).not.toBe(h);
    const tx = TransactionBuilder.fromXDR(fund.unsignedTransaction, NET);
    tx.sign(Keypair.random());
    expect(transactionHash(tx.toXDR(), NET)).toBe(h);
  });
});
