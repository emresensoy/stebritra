import { readFileSync } from "node:fs";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  ContractReadError,
  TESTNET,
  confirmTransaction,
  readTokenBalance,
  verifyEscrowInstance,
  type ContractReader,
} from "../src/index.js";
import { fixtures } from "./helpers.js";

/** Instances read from testnet with getContractInstance (read-only), see the fixture's `source`. */
const instances = JSON.parse(readFileSync(new URL("./fixtures/contract-instances.json", import.meta.url), "utf8")) as {
  escrowHappy: string;
  usdcSac: string;
};
const escrowInstance = xdr.ScContractInstance.fromXDR(instances.escrowHappy, "base64");
const sacInstance = xdr.ScContractInstance.fromXDR(instances.usdcSac, "base64");
const HAPPY = fixtures.contractIds.happy;

describe("verifyEscrowInstance", () => {
  const source = (instance: xdr.ScContractInstance | Error) => ({
    calls: [] as string[],
    async getContractInstance(id: string) {
      this.calls.push(id);
      if (instance instanceof Error) throw instance;
      return instance;
    },
  });

  it("accepts the PoC escrow, whose executable is the pinned wasm hash", async () => {
    const s = source(escrowInstance);
    expect(await verifyEscrowInstance(s, HAPPY, TESTNET.twEscrowWasmHash)).toEqual({ ok: true });
    expect(await verifyEscrowInstance(s, HAPPY, TESTNET.twEscrowWasmHash.toUpperCase())).toEqual({ ok: true });
    expect(s.calls).toEqual([HAPPY, HAPPY]);
  });
  it("refuses another wasm hash", async () => {
    expect(await verifyEscrowInstance(source(escrowInstance), HAPPY, "00".repeat(32))).toMatchObject({
      ok: false,
      kind: "wrong_executable",
      message: expect.stringContaining(TESTNET.twEscrowWasmHash),
    });
  });
  it("refuses a contract that is not wasm (the USDC SAC)", async () => {
    expect(await verifyEscrowInstance(source(sacInstance), TESTNET.usdcContractId, TESTNET.twEscrowWasmHash)).toMatchObject({
      ok: false,
      kind: "wrong_executable",
    });
  });
  it("reports an unreadable instance and bad input", async () => {
    expect(await verifyEscrowInstance(source(new Error("Contract not found")), HAPPY, TESTNET.twEscrowWasmHash)).toMatchObject({
      ok: false,
      kind: "unavailable",
    });
    expect(await verifyEscrowInstance(source(escrowInstance), "nope", TESTNET.twEscrowWasmHash)).toMatchObject({
      kind: "invalid_input",
    });
    expect(await verifyEscrowInstance(source(escrowInstance), HAPPY, "xyz")).toMatchObject({ kind: "invalid_input" });
  });
});

describe("confirmTransaction", () => {
  const H = "70024488b2dec117021910f81ebd22ef4f312549d1d67707049cf2189e24cde2"; // PoC fund tx
  const src = (r: { status: string; ledger?: number } | Error) => ({
    seen: [] as string[],
    async getTransaction(hash: string) {
      this.seen.push(hash);
      if (r instanceof Error) throw r;
      return r;
    },
  });
  it("maps RPC statuses", async () => {
    expect(await confirmTransaction(src({ status: "SUCCESS", ledger: 6061961 }), H)).toEqual({ status: "success", ledger: 6061961 });
    expect(await confirmTransaction(src({ status: "FAILED", ledger: 7 }), H)).toEqual({ status: "failed", ledger: 7 });
    expect(await confirmTransaction(src({ status: "NOT_FOUND" }), H)).toEqual({ status: "not_found" });
    expect(await confirmTransaction(src({ status: "WEIRD" }), H)).toMatchObject({ status: "error" });
    expect(await confirmTransaction(src(new Error("timeout")), H)).toEqual({ status: "error", message: "timeout" });
  });
  it("asks for our own hash only and refuses malformed hashes", async () => {
    const s = src({ status: "NOT_FOUND" });
    await confirmTransaction(s, H.toUpperCase());
    expect(s.seen).toEqual([H]);
    expect(await confirmTransaction(s, "abc")).toMatchObject({ status: "error" });
    expect(s.seen).toHaveLength(1);
  });
});

describe("readTokenBalance", () => {
  class Reader implements ContractReader {
    calls: { contractId: string; method: string; arg: unknown }[] = [];
    constructor(private value: unknown) {}
    async read(contractId: string, method: string, args: xdr.ScVal[]) {
      this.calls.push({ contractId, method, arg: args[0] ? scValToNative(args[0]) : undefined });
      return this.value;
    }
  }
  it("calls balance(holder) on the token contract", async () => {
    const r = new Reader(1_000_000_000n);
    expect(await readTokenBalance(r, TESTNET.usdcContractId, HAPPY)).toBe(1_000_000_000n);
    expect(r.calls).toEqual([{ contractId: TESTNET.usdcContractId, method: "balance", arg: HAPPY }]);
    expect(Address.fromString(HAPPY).toString()).toBe(HAPPY);
  });
  it("refuses malformed values", async () => {
    await expect(readTokenBalance(new Reader(5), TESTNET.usdcContractId, HAPPY)).rejects.toBeInstanceOf(ContractReadError);
    await expect(readTokenBalance(new Reader(-1n), TESTNET.usdcContractId, HAPPY)).rejects.toBeInstanceOf(ContractReadError);
    await expect(readTokenBalance(new Reader(1n), "nope", HAPPY)).rejects.toBeInstanceOf(ContractReadError);
  });
});
