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
  assert.deepEqual(c.ttnDeviceIds, ["heltec-ab02s"]);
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

test("TTN_DEVICE_IDS: a list of served sensors; the old single-device name is refused", () => {
  assert.deepEqual(loadConfig({ ...base, TTN_DEVICE_IDS: "heltec-ab02s, nucleo-wl55-b3" }).ttnDeviceIds, ["heltec-ab02s", "nucleo-wl55-b3"]);
  for (const v of ["", "a,,b", "heltec-ab02s,heltec-ab02s", "Bad_Id"]) {
    assert.throws(() => loadConfig({ ...base, TTN_DEVICE_IDS: v }), /invalid configuration: TTN_DEVICE_IDS/, v);
  }
  assert.throws(() => loadConfig({ ...base, TTN_DEVICE_ID: "heltec-ab02s" }), /renamed to TTN_DEVICE_IDS/);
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

test("fleet mode: off when both keys are unset or empty, parsed when both are set", () => {
  assert.equal(loadConfig(base).fleet, undefined);
  assert.equal(loadConfig({ ...base, TTN_GATEWAY_ID: "", FLEET_GATEWAY_IDS: " " }).fleet, undefined);
  assert.deepEqual(loadConfig({ ...base, TTN_GATEWAY_ID: "emre-gateway-one", FLEET_GATEWAY_IDS: "emre-gateway-one, emre-gateway-ucuncu" }).fleet, {
    self: "emre-gateway-one",
    members: ["emre-gateway-one", "emre-gateway-ucuncu"],
  });
  assert.deepEqual(loadConfig({ ...base, TTN_GATEWAY_ID: "gw1", FLEET_GATEWAY_IDS: "gw1" }).fleet, { self: "gw1", members: ["gw1"] });
  const max = "a".repeat(36);
  assert.equal(loadConfig({ ...base, TTN_GATEWAY_ID: max, FLEET_GATEWAY_IDS: max }).fleet?.self, max);
  const maxDashed = "a-".repeat(17) + "ab"; // 36 chars
  assert.equal(loadConfig({ ...base, TTN_GATEWAY_ID: maxDashed, FLEET_GATEWAY_IDS: maxDashed }).fleet?.self, maxDashed);
});

test("fleet mode: the 36-character limit holds for ids with dashes too", () => {
  const dashed37 = "a-".repeat(18) + "a";
  assert.equal(dashed37.length, 37);
  assert.throws(() => loadConfig({ ...base, TTN_GATEWAY_ID: dashed37, FLEET_GATEWAY_IDS: dashed37 }), /TTN_GATEWAY_ID is not a TTN gateway id/);
  assert.throws(() => loadConfig({ ...base, TTN_GATEWAY_ID: "gw1", FLEET_GATEWAY_IDS: `gw1,${dashed37}` }), /is not a TTN gateway id/);
  assert.throws(() => loadConfig({ ...base, TTN_GATEWAY_ID: "emre-gateway-one-with-a-very-long-name", FLEET_GATEWAY_IDS: "emre-gateway-one-with-a-very-long-name" }), /TTN_GATEWAY_ID is not/);
});

test("fleet mode: inconsistent or malformed keys are refused at startup", () => {
  const bad: [Record<string, string>, RegExp][] = [
    [{ TTN_GATEWAY_ID: "emre-gateway-one" }, /set together/],
    [{ FLEET_GATEWAY_IDS: "emre-gateway-one,emre-gateway-ucuncu" }, /set together/],
    [{ TTN_GATEWAY_ID: "emre-gateway-iki", FLEET_GATEWAY_IDS: "emre-gateway-one,emre-gateway-ucuncu" }, /must include TTN_GATEWAY_ID/],
    [{ TTN_GATEWAY_ID: "emre-gateway-one", FLEET_GATEWAY_IDS: "emre-gateway-one,,emre-gateway-ucuncu" }, /empty entry/],
    [{ TTN_GATEWAY_ID: "emre-gateway-one", FLEET_GATEWAY_IDS: "emre-gateway-one,emre-gateway-ucuncu," }, /empty entry/],
    [{ TTN_GATEWAY_ID: "emre-gateway-one", FLEET_GATEWAY_IDS: "emre-gateway-one,emre-gateway-one" }, /duplicate/],
    [{ TTN_GATEWAY_ID: "Emre-Gateway-One", FLEET_GATEWAY_IDS: "Emre-Gateway-One" }, /TTN_GATEWAY_ID is not a TTN gateway id/],
    [{ TTN_GATEWAY_ID: "gw", FLEET_GATEWAY_IDS: "gw" }, /TTN_GATEWAY_ID is not/],
    [{ TTN_GATEWAY_ID: "a".repeat(37), FLEET_GATEWAY_IDS: "a".repeat(37) }, /TTN_GATEWAY_ID is not/],
    [{ TTN_GATEWAY_ID: "-gw1", FLEET_GATEWAY_IDS: "-gw1" }, /TTN_GATEWAY_ID is not/],
    [{ TTN_GATEWAY_ID: "gw1", FLEET_GATEWAY_IDS: "gw1,gw_2" }, /"gw_2" is not a TTN gateway id/],
    [{ TTN_GATEWAY_ID: "gw1", FLEET_GATEWAY_IDS: "gw1,gw--2" }, /"gw--2" is not/],
    [{ TTN_GATEWAY_ID: "gw1", FLEET_GATEWAY_IDS: "gw1,packetbroker" }, /must not contain packetbroker/],
  ];
  for (const [b, re] of bad) {
    assert.throws(() => loadConfig({ ...base, ...b }), (e: Error) => /^invalid configuration: /.test(e.message) && re.test(e.message) && !e.message.includes("secret-value"), JSON.stringify(b));
  }
});
