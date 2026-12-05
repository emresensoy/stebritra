import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { ServiceClient, type FetchFn } from "../src/service.ts";
import { Result } from "../src/payload.ts";

const token = StrKey.encodeContract(randomBytes(32));
const wallet = StrKey.encodeContract(randomBytes(32));
const payTo = Keypair.random().publicKey();
const txHash = randomBytes(32).toString("hex");

interface Seen {
  url: string;
  body: unknown;
  method: string | undefined;
}
function fakeFetch(status: number, body: unknown, seen: Seen[] = []): FetchFn {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), body: JSON.parse(String(init?.body)), method: init?.method });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as FetchFn;
}
const client = (f: FetchFn) => new ServiceClient({ baseUrl: "https://svc.test/api/", timeoutMs: 200, relayTimeoutMs: 200, fetch: f });

const QA = { issuedAt: 1_800_000_000_000, signature: "ab".repeat(64) };

test("quote: request shape and typed response", async () => {
  const seen: Seen[] = [];
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  const r = await client(fakeFetch(200, { invoiceId: "inv-1", payTo, token, amount: "500000", expiresAt }, seen)).quote(wallet, "telemetry", 12, QA);
  assert.deepEqual(seen, [{ url: "https://svc.test/api/v1/data/quote", method: "POST", body: { wallet, kind: "telemetry", bytes: 12, ...QA } }]);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.quote.amount, 500_000n);
  assert.equal(r.quote.payTo, payTo);
  assert.equal(r.quote.expiresAt.toISOString(), expiresAt);
});

test("quote: errors", async () => {
  assert.deepEqual(await client(fakeFetch(404, { error: "unknown_wallet" })).quote(wallet, "telemetry", 12, QA), { ok: false, status: 404, error: "unknown_wallet" });
  assert.deepEqual(await client(fakeFetch(429, { error: "rate_limited" })).quote(wallet, "telemetry", 12, QA), { ok: false, status: 429, error: "rate_limited" });
  assert.deepEqual(await client(fakeFetch(500, "oops")).quote(wallet, "telemetry", 12, QA), { ok: false, status: 500, error: "http_500" });
  assert.deepEqual(await client(fakeFetch(200, { invoiceId: "x", payTo: "nope", token, amount: "1", expiresAt: new Date().toISOString() })).quote(wallet, "telemetry", 12, QA), { ok: false, status: 200, error: "bad_quote" });
  assert.deepEqual(await client(fakeFetch(200, { invoiceId: "x", payTo, token, amount: "-1", expiresAt: new Date().toISOString() })).quote(wallet, "telemetry", 12, QA), { ok: false, status: 200, error: "bad_quote" });
  const refused = (async () => { throw new TypeError("fetch failed"); }) as unknown as FetchFn;
  assert.deepEqual(await client(refused).quote(wallet, "telemetry", 12, QA), { ok: false, status: 0, error: "network" });
});

test("quote: timeout", async () => {
  const slow = ((_u: unknown, init?: RequestInit) =>
    new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as FetchFn;
  assert.deepEqual(await client(slow).quote(wallet, "telemetry", 12, QA), { ok: false, status: 0, error: "timeout" });
});

test("relay: request shape and paid result", async () => {
  const seen: Seen[] = [];
  const record = { ttnDeviceId: "heltec-ab02s", counter: 17, lat: 0, lon: 0, fix: false, receivedAt: "2026-12-04T00:00:00Z" };
  const r = await client(fakeFetch(200, { ok: true, txHash: txHash.toUpperCase(), ledger: 123, result: 0 }, seen)).relay({ authEntry: "AAAA", invoiceId: "inv-1", record });
  assert.deepEqual(seen[0], { url: "https://svc.test/api/v1/relay", method: "POST", body: { authEntry: "AAAA", invoiceId: "inv-1", record } });
  assert.deepEqual(r, { ok: true, status: 200, result: 0, txHash, ledger: 123 });
});

test("relay: 422 rejections keep the result code", async () => {
  for (const [result, reason] of [[1, "OverPerTxLimit"], [2, "OverDailyLimit"], [3, "PayeeNotAllowed"], [4, "KeyRevoked"], [5, "insufficient balance"], [6, "other"]] as const) {
    const r = await client(fakeFetch(422, { ok: false, result, reason })).relay({ authEntry: "AAAA" });
    assert.deepEqual(r, { ok: false, status: 422, result, reason, txHash: undefined });
  }
  // A 422 claiming success or an unknown code is treated as an error.
  assert.equal((await client(fakeFetch(422, { ok: false, result: 0 })).relay({ authEntry: "A" })).result, Result.Error);
  assert.equal((await client(fakeFetch(422, { ok: false, result: 9 })).relay({ authEntry: "A" })).result, Result.Error);
});

test("relay: 409 invoice_paid with a tx hash counts as paid; 502 keeps its tx hash", async () => {
  assert.deepEqual(await client(fakeFetch(409, { error: "invoice_paid", txHash: txHash.toUpperCase(), ledger: 9 })).relay({ authEntry: "A" }), { ok: true, status: 409, result: 0, txHash, ledger: 9 });
  assert.deepEqual(await client(fakeFetch(502, { error: "network", txHash })).relay({ authEntry: "A" }), { ok: false, status: 502, result: Result.Error, reason: "network", txHash });
});

test("relay: 400 invalid_entry keeps its detail", async () => {
  assert.deepEqual(await client(fakeFetch(400, { error: "invalid_entry", detail: "bad_signature" })).relay({ authEntry: "A" }), {
    ok: false,
    status: 400,
    result: Result.Error,
    reason: "invalid_entry",
    txHash: undefined,
    detail: "bad_signature",
  });
  const r = await client(fakeFetch(400, { error: "invalid_entry", detail: { nested: true } })).relay({ authEntry: "A" });
  assert.ok(!r.ok && r.detail === undefined);
});

test("relay: other HTTP errors and bad bodies map to ERROR", async () => {
  const cases: [number, unknown, string][] = [
    [400, { error: "invalid_entry", detail: "x" }, "invalid_entry"],
    [404, { error: "unknown_wallet" }, "unknown_wallet"],
    [409, { error: "invoice_paid" }, "invoice_paid"],
    [409, { error: "invoice_expired" }, "invoice_expired"],
    [409, { error: "invoice_pending" }, "invoice_pending"],
    [409, { error: "invoice_paid" }, "invoice_paid"],
    [404, { error: "unknown_invoice" }, "unknown_invoice"],
    [503, { error: "relay_disabled" }, "relay_disabled"],
    [429, { error: "rate_limited" }, "rate_limited"],
    [502, { error: "network" }, "network"],
    [503, "<html>", "http_503"],
    [200, { ok: true }, "bad_relay_response"],
  ];
  for (const [status, body, reason] of cases) {
    const r = await client(fakeFetch(status, body)).relay({ authEntry: "A" });
    assert.equal(r.ok, false);
    assert.equal(r.result, Result.Error);
    if (!r.ok) assert.equal(r.reason, reason, `${status}`);
  }
});

test("declined: request shape and typed response", async () => {
  const seen: Seen[] = [];
  const report = { invoiceId: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", counter: 17, signature: "ab".repeat(64) };
  const r = await client(fakeFetch(200, { result: 2, reason: "OverDailyLimit" }, seen)).declined(report);
  assert.deepEqual(seen, [{ url: "https://svc.test/api/v1/data/declined", method: "POST", body: report }]);
  assert.deepEqual(r, { ok: true, status: 200, result: 2, reason: "OverDailyLimit" });
});

test("declined: errors are returned, never thrown", async () => {
  const report = { invoiceId: "x", counter: 1, signature: "00" };
  assert.deepEqual(await client(fakeFetch(400, { error: "bad_signature" })).declined(report), { ok: false, status: 400, error: "bad_signature" });
  assert.deepEqual(await client(fakeFetch(409, { error: "not_declined" })).declined(report), { ok: false, status: 409, error: "not_declined" });
  assert.deepEqual(await client(fakeFetch(503, "<html>")).declined(report), { ok: false, status: 503, error: "http_503" });
  assert.deepEqual(await client(fakeFetch(200, { result: 9, reason: "x" })).declined(report), { ok: false, status: 200, error: "bad_declined_response" });
  const refused = (async () => { throw new TypeError("fetch failed"); }) as unknown as FetchFn;
  assert.deepEqual(await client(refused).declined(report), { ok: false, status: 0, error: "network" });
  const slow = ((_u: unknown, init?: RequestInit) =>
    new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as FetchFn;
  assert.deepEqual(await client(slow).declined(report), { ok: false, status: 0, error: "timeout" });
});

test("fleet: GET with the wallet; typed view; errors and inconsistent views throw", async () => {
  const urls: string[] = [];
  const get = (status: number, body: unknown): FetchFn =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as FetchFn;
  const view = { wallet, self: "emre-gateway-one", sensors: { "heltec-ab02s": ["emre-gateway-one", "emre-gateway-ucuncu"] } };
  assert.deepEqual(await client(get(200, view)).fleet(wallet), { self: "emre-gateway-one", sensors: view.sensors });
  assert.deepEqual(urls, [`GET https://svc.test/api/v1/fleet?wallet=${wallet}`]);
  assert.deepEqual(await client(get(200, { wallet, self: null, sensors: {} })).fleet(wallet), { self: null, sensors: {} });
  await assert.rejects(client(get(404, { error: "unknown_wallet" })).fleet(wallet), /fleet: unknown_wallet/);
  await assert.rejects(client(get(200, "not json")).fleet(wallet), /bad_fleet_response/);
  await assert.rejects(client(get(200, { self: "Bad Id", sensors: {} })).fleet(wallet), /bad_fleet_response/);
  await assert.rejects(client(get(200, { self: "emre-gateway-one", sensors: { s1: ["emre-gateway-ucuncu"] } })).fleet(wallet), /does not list this gateway/);
  await assert.rejects(client((async () => { throw new TypeError("fetch failed"); }) as FetchFn).fleet(wallet), /fleet: network/);
});

test("relay: 409 duplicate_press keeps its reason and the paying transaction's hash", async () => {
  const r = await client(fakeFetch(409, { error: "duplicate_press", txHash: "AB".repeat(32) })).relay({ authEntry: "x", invoiceId: "inv-1" });
  assert.deepEqual(r, { ok: false, status: 409, result: Result.Error, reason: "duplicate_press", txHash: "ab".repeat(32) });
});
