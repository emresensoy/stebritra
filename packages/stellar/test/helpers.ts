import { readFileSync } from "node:fs";
import { Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

export interface FixtureStep {
  scenario: "happy" | "dispute";
  action:
    | "deploy"
    | "fund"
    | "changeMilestoneStatus"
    | "approveMilestone"
    | "releaseFunds"
    | "dispute"
    | "resolveDispute";
  route: string;
  request: Record<string, unknown>;
  txSource: string;
  unsignedTransaction: string;
}

export interface Fixtures {
  parties: { admin: string; buyer: string; seller: string; arbiter: string; platform: string };
  contractIds: { happy: string; dispute: string };
  steps: FixtureStep[];
}

/** Unsigned XDRs returned by the TW V1 testnet API during the PoC (public data, no secrets). */
export const fixtures: Fixtures = JSON.parse(
  readFileSync(new URL("./fixtures/tw-poc-unsigned.json", import.meta.url), "utf8"),
) as Fixtures;

export function step(scenario: FixtureStep["scenario"], action: FixtureStep["action"]): FixtureStep {
  const s = fixtures.steps.find((x) => x.scenario === scenario && x.action === action);
  if (!s) throw new Error(`fixture ${scenario}/${action} missing`);
  return s;
}

/** A moment inside the transaction's validity window (30 s before maxTime). */
export function nowFor(b64: string): Date {
  const tx = TransactionBuilder.fromXDR(b64, Networks.TESTNET);
  if ("innerTransaction" in tx) throw new Error("fee bump");
  return new Date((Number(tx.timeBounds!.maxTime) - 30) * 1000);
}

/** Decode to SEP-51 JSON, let `edit` change it, encode again. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mutate(b64: string, edit: (env: any) => void): string {
  const env = xdr.TransactionEnvelope.fromXDR(b64, "base64");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = env.toJson() as any;
  edit(json);
  return xdr.TransactionEnvelope.fromJson(json).toXDR("base64");
}
