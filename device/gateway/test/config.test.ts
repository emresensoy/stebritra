import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config.ts";

const base = {
  TTN_API_KEY: "NNSXS.secret-value",
  WALLET_ID: StrKey.encodeContract(randomBytes(32)),
  USDC_SAC: StrKey.encodeContract(randomBytes(32)),
  ATTACKER_ACCOUNT: Keypair.random().publicKey(),
  DEVICE_PUBLIC_KEY: `04${"ab".repeat(64)}`,
};

test("defaults and the TTN app/tenant", () => {
  const c = loadConfig({ ...base, TTN_REGION_HOST: "eu1.example" });
  assert.equal(c.TTN_HOST, "eu1.example");
  assert.equal(c.ttnAppFull, "wl55-buton@ttn");
  assert.equal(c.TTN_DEVICE_ID, "heltec-ab02s");
  assert.equal(c.SIGNER, "chip");
  assert.equal(c.HW_SLOT, undefined);
  assert.equal(c.DEDUP_WINDOW_SEC, 600);
  assert.equal(c.AUTH_EXPIRATION_LEDGERS, 60);
  assert.equal(c.simSource, "GAEPX4JTCCF4HNBWWTMCE57NE5YLKRKFW5OMBZ3QGKX7BREMWV6RHTWB");
  assert.equal(loadConfig({ ...base, SIM_SOURCE_ACCOUNT: base.ATTACKER_ACCOUNT }).simSource, base.ATTACKER_ACCOUNT);
  assert.equal(c.dryRun, false);
  assert.equal(loadConfig({ ...base, TTN_APP_ID: "app@tenant" }).ttnAppFull, "app@tenant");
  assert.equal(loadConfig({ ...base, HW_SLOT: "1" }).HW_SLOT, 1);
  assert.equal(loadConfig({ ...base, DEVICE_PUBLIC_KEY: ` 04${"AB".repeat(64)}\n` }).DEVICE_PUBLIC_KEY, `04${"ab".repeat(64)}`);
});

test("invalid values are rejected without echoing secrets", () => {
  const bad: Record<string, string>[] = [
    { TTN_API_KEY: "" },
    { WALLET_ID: base.ATTACKER_ACCOUNT },
    { ATTACKER_ACCOUNT: base.WALLET_ID },
    { DEVICE_PUBLIC_KEY: "02abcd" },
    { AUTH_EXPIRATION_LEDGERS: "121" },
    { SIGNER: "software" },
    { USDC_SAC: base.WALLET_ID },
  ];
  for (const b of bad) {
    assert.throws(() => loadConfig({ ...base, ...b }), (e: Error) => /invalid configuration/.test(e.message) && !e.message.includes("secret-value"), JSON.stringify(b));
  }
});
