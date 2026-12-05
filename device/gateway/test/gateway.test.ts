import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pino from "pino";
import { Keypair, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { Chain, ChainError, type PreflightOk, type PreflightRejected, type RpcLike } from "../src/chain.ts";
import { Gateway, type ChainLike, type GatewaySettings, type ServiceLike } from "../src/gateway.ts";
import { decodeDownlink, Result } from "../src/payload.ts";
import { declinedDigest, quoteDigest, type QuoteAuth, type DeclinedReport, type DeclinedResult, type QuoteResult, type RelayRequest, type RelayResult } from "../src/service.ts";
import { SoftwareSigner, verifyDigest, type Signer } from "../src/signer.ts";
import { parseUplink, type TtnUplink } from "../src/ttn.ts";

const log = pino({ level: "silent" });
const wallet = StrKey.encodeContract(randomBytes(32));
const token = StrKey.encodeContract(randomBytes(32));
const payTo = Keypair.random().publicKey();
const attacker = Keypair.random().publicKey();
const txHash = "1a2b3c4d" + "0".repeat(56);

const settings: GatewaySettings = {
  wallet,
  token,
  attacker,
  expirationLedgers: 60,
  maxQuoteAmount: 10_000_000n,
  dedupWindowMs: 600_000,
  pressDeadlineMs: 60_000,
  acceptSimulated: false,
  dryRun: false,
};

const noRpc = { simulateTransaction: async () => { throw new Error("no rpc in unit tests"); }, getLatestLedger: async () => ({ sequence: 1000 }) } as unknown as RpcLike;

interface Opts {
  quote?: QuoteResult;
  preflight?: PreflightOk | PreflightRejected | ((to: string, amount: bigint) => PreflightOk | PreflightRejected | Promise<PreflightOk | PreflightRejected>);
  simError?: ChainError;
  relay?: RelayResult | ((req: RelayRequest) => Promise<RelayResult>);
  signer?: Signer;
  publishFails?: boolean;
  dryRun?: boolean;
  now?: () => number;
  pressDeadlineMs?: number;
  acceptSimulated?: boolean;
  latestLedger?: () => Promise<number>;
  logLines?: string[];
  declined?: DeclinedResult | (() => Promise<DeclinedResult>);
  fleet?: GatewaySettings["fleet"];
}

function quoteOk(over: Partial<{ amount: bigint; token: string; expiresAt: Date; payTo: string }> = {}): QuoteResult {
  return { ok: true, quote: { invoiceId: "inv-1", payTo, token, amount: 500_000n, expiresAt: new Date(Date.now() + 300_000), ...over } };
}

function setup(o: Opts = {}) {
  const calls: string[] = [];
  const relays: RelayRequest[] = [];
  const published: Buffer[] = [];
  const reports: DeclinedReport[] = [];
  /** Order of downlink publishes and declined reports. */
  const events: string[] = [];
  const quoteAuths: QuoteAuth[] = [];
  const real = new Chain({ rpcUrl: "http://x.invalid", networkPassphrase: "Test SDF Network ; September 2015", wallet, token, simSource: attacker, expirationLedgers: 60 }, noRpc);
  const chain: ChainLike = {
    async preflight(to, amount) {
      calls.push(`preflight ${to} ${amount}`);
      if (typeof o.preflight === "function") return o.preflight(to, amount);
      return o.preflight ?? { ok: true, remaining: 4_500_000n };
    },
    async simulatedEntry(to, amount) {
      calls.push(`simulate ${to} ${amount}`);
      if (o.simError) throw o.simError;
      return real.localEntry(to, amount);
    },
    localEntry(to, amount) {
      calls.push(`local ${to} ${amount}`);
      return real.localEntry(to, amount);
    },
    async latestLedger() {
      return o.latestLedger ? o.latestLedger() : 1000;
    },
    signEntry(entry, signer, until) {
      calls.push(`sign ${until}`);
      return real.signEntry(entry, signer, until);
    },
  };
  const service: ServiceLike = {
    async quote(w, kind, bytes, auth) {
      calls.push(`quote ${w} ${kind} ${bytes}`);
      quoteAuths.push(auth);
      return o.quote ?? quoteOk();
    },
    async relay(req) {
      calls.push("relay");
      relays.push(req);
      const r = o.relay ?? { ok: true, status: 200, result: 0, txHash, ledger: 123 };
      return typeof r === "function" ? r(req) : r;
    },
    async declined(report) {
      events.push("declined");
      reports.push(report);
      const r = o.declined ?? { ok: true, status: 200, result: Result.OverDailyLimit, reason: "OverDailyLimit" };
      return typeof r === "function" ? r() : r;
    },
  };
  const signer = o.signer ?? new SoftwareSigner(randomBytes(32));
  const publishedTo: string[] = [];
  const gw = new Gateway({
    settings: { ...settings, dryRun: o.dryRun ?? false, pressDeadlineMs: o.pressDeadlineMs ?? 60_000, acceptSimulated: o.acceptSimulated ?? false, fleet: o.fleet },
    chain,
    signer,
    service,
    publish: async (p, deviceId) => {
      if (o.publishFails) throw new Error("mqtt offline");
      events.push("publish");
      published.push(p);
      publishedTo.push(deviceId);
    },
    log: o.logLines ? pino({ level: "debug" }, { write: (l: string) => void o.logLines!.push(l) }) : log,
    now: o.now,
  });
  return { gw, calls, relays, published, publishedTo, signer, reports, events, quoteAuths, logLines: o.logLines ?? [] };
}

let fcnt = 100;
function uplink(hex: string, over: Partial<TtnUplink> = {}): TtnUplink {
  fcnt++;
  return {
    deviceId: "heltec-ab02s",
    devAddr: "260B0000",
    uplinkId: `as:up:${fcnt}`,
    fPort: 10,
    fCnt: fcnt,
    payload: Buffer.from(hex.replace(/\s+/g, ""), "hex"),
    receivedAt: "2026-12-04T11:40:54.528Z",
    simulated: false,
    rxMetadata: [],
    ...over,
  };
}
// counter 17, lat 12.345678, lon -98.765432 (synthetic), fix
const T1 = "01 0011 00BC614E FA1CF588 01";
const T2 = "02 0012 0000C350"; // counter 18, 50 USDC

function decodeEntry(b64: string) {
  const e = xdr.SorobanAuthorizationEntry.fromXDR(b64, "base64");
  assert.equal(e.credentials.type, "sorobanCredentialsAddressV2");
  if (e.credentials.type !== "sorobanCredentialsAddressV2") throw new Error();
  const fn = e.rootInvocation.function;
  assert.equal(fn.type, "sorobanAuthorizedFunctionTypeContractFn");
  const args = (fn.value as xdr.InvokeContractArgs).args.map((a) => scValToNative(a));
  return { entry: e, creds: e.credentials.addressV2, args, functionName: (fn.value as xdr.InvokeContractArgs).functionName.toString() };
}

test("type 1: quote → preflight → simulate → sign → relay with invoice and record → PAID downlink", async () => {
  const s = setup();
  const out = (await s.gw.handle(uplink(T1)))!;
  // The recording simulation runs together with the preflight (both read-only).
  assert.deepEqual(s.calls, [`quote ${wallet} telemetry 12`, `simulate ${payTo} 500000`, `preflight ${payTo} 500000`, "sign 1060", "relay"]);
  // The quote request carries the device's signature over quoteDigest (D-027).
  const qa = s.quoteAuths[0]!;
  assert.match(qa.signature, /^[0-9a-f]{128}$/);
  assert.ok(verifyDigest(s.signer.publicKey, quoteDigest(wallet, "telemetry", 12, qa.issuedAt), Buffer.from(qa.signature, "hex")));
  assert.deepEqual(quoteDigest(wallet, "telemetry", 12, 5), createHash("sha256").update(`stebritra/quote/v1:${wallet}:telemetry:12:5`, "utf8").digest());
  const req = s.relays[0]!;
  assert.equal(req.invoiceId, "inv-1");
  assert.deepEqual(req.record, { ttnDeviceId: "heltec-ab02s", counter: 17, lat: 12.345678, lon: -98.765432, fix: true, receivedAt: "2026-12-04T11:40:54.528Z" });
  const { creds, args, functionName } = decodeEntry(req.authEntry);
  assert.equal(functionName, "transfer");
  assert.deepEqual(args, [wallet, payTo, 500_000n]);
  assert.equal(creds.signatureExpirationLedger, 1060);
  assert.equal((scValToNative(creds.signature) as Uint8Array).length, 64);
  assert.equal(out.result, Result.Paid);
  assert.equal(s.published.length, 1);
  assert.deepEqual(decodeDownlink(s.published[0]!), { result: 0, counter: 17, amountMilli: 50, txPrefix: "1a2b3c4d" });
});

test("several sensors: the same counter from two devices is two presses, each answered on its own device", async () => {
  const s = setup();
  const a = (await s.gw.handle(uplink(T1)))!;
  const b = (await s.gw.handle(uplink(T1, { deviceId: "nucleo-wl55-b3", devAddr: "260B0001" })))!;
  assert.equal(a.result, Result.Paid);
  assert.equal(b.result, Result.Paid);
  assert.equal(b.deviceId, "nucleo-wl55-b3");
  assert.deepEqual(s.relays.map((r) => r.record?.ttnDeviceId), ["heltec-ab02s", "nucleo-wl55-b3"]);
  assert.deepEqual(s.publishedTo, ["heltec-ab02s", "nucleo-wl55-b3"]);
  // A poll re-sends the stored answer to the device that asked.
  await s.gw.handle(uplink("03 0011", { deviceId: "nucleo-wl55-b3", devAddr: "260B0001" }));
  assert.deepEqual(s.publishedTo, ["heltec-ab02s", "nucleo-wl55-b3", "nucleo-wl55-b3"]);
  // A rejoin of one device (fCnt back to 1) forgets only that device's presses.
  await s.gw.handle(uplink(T1, { deviceId: "nucleo-wl55-b3", fCnt: 1, uplinkId: "as:up:rejoin" }));
  assert.equal(s.relays.length, 3);
  await s.gw.handle(uplink(T1));
  assert.equal(s.relays.length, 3);
});

test("type 1: the relayed signature verifies against the signer key", async () => {
  const signer = new SoftwareSigner(randomBytes(32));
  let digest: Buffer | undefined;
  const wrapped: Signer = { kind: "software", publicKey: signer.publicKey, sign: async (d) => { digest = Buffer.from(d); return signer.sign(d); } };
  const s = setup({ signer: wrapped });
  await s.gw.handle(uplink(T1));
  const sig = scValToNative(decodeEntry(s.relays[0]!.authEntry).creds.signature) as Uint8Array;
  assert.ok(verifyDigest(signer.publicKey, digest!, sig));
});

test("type 1: preflight rejection → downlink with the reason, never signs", async () => {
  for (const [result, reason] of [[Result.OverPerTxLimit, "OverPerTxLimit"], [Result.OverDailyLimit, "OverDailyLimit"], [Result.PayeeNotAllowed, "PayeeNotAllowed"], [Result.KeyRevoked, "KeyRevoked"]] as const) {
    const s = setup({ preflight: { ok: false, result, reason } });
    const out = (await s.gw.handle(uplink(T1)))!;
    assert.equal(out.reason, reason);
    assert.ok(!s.calls.some((c) => c.startsWith("sign") || c === "relay"));
    assert.deepEqual(decodeDownlink(s.published[0]!), { result, counter: 17, amountMilli: 50, txPrefix: "00000000" });
  }
});

/** Lets fire-and-forget work (the declined report's HTTP request) finish. */
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const INVOICE = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const quoteWithId = (): QuoteResult => ({ ok: true, quote: { invoiceId: INVOICE, payTo, token, amount: 500_000n, expiresAt: new Date(Date.now() + 300_000) } });

/**
 * Wraps a signer like the chip (slow, one at a time is up to the caller): each finished signature
 * is logged into `events` as declined report or payment.
 */
function recordingSigner(events: () => string[], declinedFor: Buffer): { signer: Signer; inner: SoftwareSigner } {
  const inner = new SoftwareSigner(randomBytes(32));
  const signer: Signer = {
    kind: "software",
    publicKey: inner.publicKey,
    sign: async (d) => {
      // A quote request signature (D-027) is made just before the call: recognize it by its time.
      const t = Date.now();
      const isQuote = Array.from({ length: 50 }, (_, i) => quoteDigest(wallet, "telemetry", 12, t - i)).some((q) => q.equals(Buffer.from(d)));
      const sig = await inner.sign(d);
      await settle(5);
      if (!isQuote) events().push(Buffer.from(d).equals(declinedFor) ? "sign-declined" : "sign-payment");
      return sig;
    },
  };
  return { signer, inner };
}

test("type 1: preflight rejection → declined report signed after the downlink is published, then sent", async () => {
  let t!: ReturnType<typeof setup>;
  const { signer, inner } = recordingSigner(() => t.events, declinedDigest(INVOICE, 17));
  t = setup({ signer, quote: quoteWithId(), preflight: { ok: false, result: Result.OverDailyLimit, reason: "OverDailyLimit" } });
  const out = (await t.gw.handle(uplink(T1)))!;
  assert.equal(out.result, Result.OverDailyLimit);
  // Signed inside the press, after the publish; the request itself is not awaited.
  assert.deepEqual(t.events.slice(0, 2), ["publish", "sign-declined"]);
  await settle();
  assert.deepEqual(t.events, ["publish", "sign-declined", "declined"]);
  assert.equal(t.reports.length, 1);
  const r = t.reports[0]!;
  assert.equal(r.invoiceId, INVOICE);
  assert.equal(r.counter, 17);
  assert.match(r.signature, /^[0-9a-f]{128}$/);
  const digest = createHash("sha256").update(`stebritra/declined/v1:${INVOICE}:17`, "utf8").digest();
  assert.deepEqual(declinedDigest(INVOICE, 17), digest);
  assert.notDeepEqual(declinedDigest(INVOICE, 18), digest);
  assert.ok(verifyDigest(inner.publicKey, digest, Buffer.from(r.signature, "hex")));
  // Never a payment signature: nothing else was signed or relayed.
  assert.ok(!t.calls.some((c) => c.startsWith("sign") || c === "relay"));
});

test("declined report: its signature comes before the next press's payment signature", async () => {
  let t!: ReturnType<typeof setup>;
  const { signer } = recordingSigner(() => t.events, declinedDigest(INVOICE, 17));
  let n = 0;
  t = setup({
    signer,
    quote: quoteWithId(),
    preflight: () => (n++ === 0 ? { ok: false, result: Result.OverDailyLimit, reason: "OverDailyLimit" } : { ok: true, remaining: 1n }),
  });
  const [a, b] = await Promise.all([t.gw.handle(uplink(T1)), t.gw.handle(uplink("01 0012 00000000 00000000 00"))]);
  assert.equal(a!.result, Result.OverDailyLimit);
  assert.equal(b!.result, Result.Paid);
  await settle();
  assert.deepEqual(
    t.events.filter((e) => e !== "declined"),
    ["publish", "sign-declined", "sign-payment", "publish"],
  );
  assert.equal(t.reports.length, 1);
});

test("declined report: not sent on success, type 2, quote failure, a refused quote, or in dry run", async () => {
  const rejected = { ok: false, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" } as const;
  const paid = setup();
  await paid.gw.handle(uplink(T1));
  const hacked = setup({ preflight: rejected, relay: { ok: false, status: 422, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" } });
  await hacked.gw.handle(uplink(T2));
  const noQuote = setup({ preflight: rejected, quote: { ok: false, status: 0, error: "timeout" } });
  await noQuote.gw.handle(uplink(T1));
  const refused = setup({ preflight: rejected, quote: quoteOk({ amount: 10_000_001n }) });
  await refused.gw.handle(uplink(T1));
  const lines: string[] = [];
  const dry = setup({ preflight: rejected, dryRun: true, logLines: lines });
  assert.equal((await dry.gw.handle(uplink(T1)))!.result, Result.PayeeNotAllowed);
  await settle();
  for (const s of [paid, hacked, noQuote, refused, dry]) assert.deepEqual(s.reports, []);
  assert.match(lines.join("\n"), /dry run: declined report skipped/);
});

test("declined report: not sent for a press answered by the deadline", async () => {
  let t!: ReturnType<typeof setup>;
  const { signer } = recordingSigner(() => t.events, declinedDigest("inv-1", 17));
  t = setup({
    signer,
    pressDeadlineMs: 20,
    preflight: async () => {
      await settle(60);
      return { ok: false, result: Result.OverDailyLimit, reason: "OverDailyLimit" };
    },
  });
  const out = (await t.gw.handle(uplink(T1)))!;
  assert.equal(out.reason, "deadline");
  await settle(100); // the late preflight refusal arrives meanwhile
  assert.deepEqual(t.reports, []);
  assert.deepEqual(t.events, ["publish"]);
});

test("declined report: a failing, throwing or hanging report never changes or delays the downlink", async () => {
  const rejected = { ok: false, result: Result.OverPerTxLimit, reason: "OverPerTxLimit" } as const;
  const expected = { result: Result.OverPerTxLimit, counter: 17, amountMilli: 50, txPrefix: "00000000" };
  // Fails for the declined report only (the quote request before it is signed fine).
  const soft = new SoftwareSigner(randomBytes(32));
  const isDeclined = (d: Uint8Array) => [17, 18].some((c) => declinedDigest("inv-1", c).equals(Buffer.from(d)));
  const brokenSigner: Signer = {
    kind: "chip",
    publicKey: soft.publicKey,
    sign: async (d) => {
      if (isDeclined(d)) throw new Error("chip busy");
      return soft.sign(d);
    },
  };
  const variants: [Opts, RegExp | null][] = [
    [{ declined: { ok: false, status: 503, error: "rpc_unavailable" } }, /"status":503,"error":"rpc_unavailable"/],
    [{ declined: async () => { throw new Error("boom"); } }, /"err":"boom".*declined payment report failed/],
    [{ declined: () => new Promise<DeclinedResult>(() => {}) }, null],
    [{ signer: brokenSigner }, /"err":"chip busy".*declined payment report failed/],
  ];
  for (const [v, warn] of variants) {
    const lines: string[] = [];
    const s = setup({ ...v, preflight: rejected, logLines: lines });
    const out = (await s.gw.handle(uplink(T1)))!;
    assert.equal(out.result, Result.OverPerTxLimit);
    assert.equal(out.reason, "OverPerTxLimit");
    assert.equal(s.published.length, 1);
    assert.deepEqual(decodeDownlink(s.published[0]!), expected);
    await settle();
    // The next press is handled normally.
    assert.equal((await s.gw.handle(uplink("01 0012 00000000 00000000 00")))!.result, Result.OverPerTxLimit);
    await settle();
    if (warn) {
      const line = lines.find((l) => l.includes("declined payment report failed"));
      assert.ok(line, `warn log for ${String(warn)}`);
      assert.equal(JSON.parse(line).level, 40);
      assert.match(line, warn);
    }
  }
});

test("type 1: a preflight rejection wins over a failing simulation run with it; nothing is signed", async () => {
  const s = setup({ preflight: { ok: false, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" }, simError: new ChainError(Result.NoFunds, "InsufficientBalance") });
  const out = (await s.gw.handle(uplink(T1)))!;
  assert.equal(out.result, Result.PayeeNotAllowed);
  assert.ok(!s.calls.some((c) => c.startsWith("sign") || c === "relay"));
});

test("type 1: quote failure or a quote the gateway refuses → ERROR, no chain calls after it", async () => {
  const cases: [QuoteResult, string][] = [
    [{ ok: false, status: 404, error: "unknown_wallet" }, "quote_unknown_wallet"],
    [{ ok: false, status: 0, error: "timeout" }, "quote_timeout"],
    [quoteOk({ token: StrKey.encodeContract(randomBytes(32)) }), "quote_wrong_token"],
    [quoteOk({ amount: 10_000_001n }), "quote_over_gateway_max"],
    [quoteOk({ amount: 0n }), "quote_bad_amount"],
    [quoteOk({ expiresAt: new Date(Date.now() - 1) }), "quote_expired"],
    [quoteOk({ payTo: wallet }), "quote_bad_payee"],
  ];
  for (const [quote, reason] of cases) {
    const s = setup({ quote });
    const out = (await s.gw.handle(uplink(T1)))!;
    assert.equal(out.result, Result.Error, reason);
    assert.equal(out.reason, reason);
    assert.equal(s.calls.length, 1, reason);
    assert.equal(decodeDownlink(s.published[0]!).result, Result.Error);
  }
});

test("type 1: insufficient balance in simulation → NO FUNDS; signer failure → ERROR", async () => {
  const s = setup({ simError: new ChainError(Result.NoFunds, "InsufficientBalance") });
  assert.equal((await s.gw.handle(uplink(T1)))!.result, Result.NoFunds);
  assert.ok(!s.calls.includes("relay"));

  const broken: Signer = { kind: "chip", publicKey: Buffer.alloc(65), sign: async () => { throw Object.assign(new Error("chip timed out"), { code: "hw_timeout" }); } };
  const t = setup({ signer: broken });
  const out = (await t.gw.handle(uplink(T1)))!;
  assert.equal(out.result, Result.Error);
  assert.equal(out.reason, "hw_timeout");
  assert.ok(!t.calls.includes("relay"));
  assert.equal(decodeDownlink(t.published[0]!).result, Result.Error);
});

test("type 1: relay rejection (422) and relay errors reach the downlink", async () => {
  const s = setup({ relay: { ok: false, status: 422, result: Result.OverDailyLimit, reason: "OverDailyLimit" } });
  await s.gw.handle(uplink(T1));
  assert.deepEqual(decodeDownlink(s.published[0]!), { result: 2, counter: 17, amountMilli: 50, txPrefix: "00000000" });
  const t = setup({ relay: { ok: false, status: 0, result: Result.Error, reason: "timeout" } });
  assert.equal((await t.gw.handle(uplink(T1)))!.reason, "timeout");
});

test("type 2: signs transfer of amount × 10^4 to the attacker, no quote/preflight/simulation, relay without invoice", async () => {
  const s = setup({ relay: { ok: false, status: 422, result: Result.PayeeNotAllowed, reason: "PayeeNotAllowed" } });
  const out = (await s.gw.handle(uplink(T2)))!;
  assert.deepEqual(s.calls, [`local ${attacker} 500000000`, "sign 1060", "relay"]);
  const req = s.relays[0]!;
  assert.equal(req.invoiceId, undefined);
  assert.equal(req.record, undefined);
  assert.deepEqual(decodeEntry(req.authEntry).args, [wallet, attacker, 500_000_000n]);
  assert.equal(out.type, 2);
  assert.deepEqual(decodeDownlink(s.published[0]!), { result: 3, counter: 18, amountMilli: 50000, txPrefix: "00000000" });
});

test("polls, other ports, other payloads are ignored", async () => {
  const s = setup();
  assert.equal(await s.gw.handle(uplink("03 0011")), undefined);
  assert.equal(await s.gw.handle(uplink(T1, { fPort: 11 })), undefined);
  assert.equal(await s.gw.handle(uplink("01 0011")), undefined);
  assert.equal(await s.gw.handle(uplink("")), undefined);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.published, []);
});

test("de-dup: an exact TTN re-delivery is dropped", async () => {
  const s = setup();
  const up = uplink(T1);
  await s.gw.handle(up);
  assert.equal(await s.gw.handle({ ...up }), undefined);
  assert.equal(s.relays.length, 1);
  assert.equal(s.published.length, 1);
});

test("de-dup: same (type, counter) in a new frame within the window → no second payment, answer repeated", async () => {
  const s = setup();
  await s.gw.handle(uplink(T1));
  assert.equal(await s.gw.handle(uplink(T1)), undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.relays.length, 1);
  assert.equal(s.published.length, 2);
  assert.deepEqual(s.published[1], s.published[0]);
});

test("de-dup: concurrent duplicates while the first is in flight → one payment", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = setup({ relay: async () => { await gate; return { ok: true, status: 200, result: 0, txHash, ledger: 1 }; } });
  const first = s.gw.handle(uplink(T1));
  const dup1 = s.gw.handle(uplink(T1));
  const dup2 = s.gw.handle(uplink(T1));
  assert.equal(await dup1, undefined);
  assert.equal(await dup2, undefined);
  release();
  assert.equal((await first)!.result, Result.Paid);
  assert.equal(s.relays.length, 1);
  assert.equal(s.published.length, 1);
});

test("de-dup: after the window (device rebooted, counter restarted) the same counter is paid again", async () => {
  let now = 1_000_000;
  const s = setup({ now: () => now });
  await s.gw.handle(uplink(T1));
  now += 599_000;
  await s.gw.handle(uplink(T1));
  assert.equal(s.relays.length, 1);
  now += 2_000; // > 10 min after the first press
  await s.gw.handle(uplink(T1));
  assert.equal(s.relays.length, 2);
});

test("de-dup: type 1 and type 2 with the same counter are different presses", async () => {
  const s = setup();
  await s.gw.handle(uplink("01 0007 00000000 00000000 00"));
  await s.gw.handle(uplink("02 0007 00000001"));
  assert.equal(s.relays.length, 2);
});

test("presses are processed one at a time", async () => {
  let active = 0;
  let max = 0;
  const s = setup({ relay: async () => { active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 5)); active--; return { ok: true, status: 200, result: 0, txHash, ledger: 1 }; } });
  await Promise.all([1, 2, 3].map((c) => s.gw.handle(uplink(`01 000${c} 00000000 00000000 00`))));
  assert.equal(max, 1);
  assert.deepEqual(s.published.map((p) => decodeDownlink(p).counter), [1, 2, 3]);
});

test("dry run: signs but neither relays nor publishes", async () => {
  const s = setup({ dryRun: true });
  const out = (await s.gw.handle(uplink(T1)))!;
  assert.ok(s.calls.includes("sign 1060"));
  assert.ok(!s.calls.includes("relay"));
  assert.deepEqual(s.published, []);
  assert.equal(out.dryRun, true);
  assert.equal(out.downlink.length, 22);
});

test("a failed downlink publish is logged, not thrown", async () => {
  const s = setup({ publishFails: true });
  const out = (await s.gw.handle(uplink(T1)))!;
  assert.equal(out.result, Result.Paid);
});


test("simulated uplinks are ignored unless acceptSimulated", async () => {
  const s = setup();
  assert.equal(await s.gw.handle(uplink(T1, { simulated: true })), undefined);
  assert.deepEqual(s.calls, []);
  const t = setup({ acceptSimulated: true });
  assert.equal((await t.gw.handle(uplink(T1, { simulated: true })))!.result, Result.Paid);
});

test("de-dup: fCnt going backwards (reboot/rejoin) forgets answered presses", async () => {
  const s = setup();
  await s.gw.handle(uplink(T1, { fCnt: 50 }));
  await s.gw.handle(uplink(T1, { fCnt: 51 }));
  assert.equal(s.relays.length, 1);
  await s.gw.handle(uplink(T1, { fCnt: 1 })); // new session, counter restarted
  assert.equal(s.relays.length, 2);
});

test("de-dup without a TTN uplink id: a rejoin that repeats fCnt and payload is a new press, an exact re-delivery is not", async () => {
  const s = setup();
  await s.gw.handle(uplink(T1, { uplinkId: undefined, fCnt: 0, devAddr: "260B1D49" }));
  await s.gw.handle(uplink(T1, { uplinkId: undefined, fCnt: 0, devAddr: "260B1D49" }));
  assert.equal(s.relays.length, 1);
  await s.gw.handle(uplink(T1, { uplinkId: undefined, fCnt: 0, devAddr: "260B4EA9" }));
  assert.equal(s.relays.length, 2);
});

test("de-dup: a new devAddr of the same device is a new session (rejoin), so its counter may repeat", async () => {
  const s = setup();
  await s.gw.handle(uplink(T1, { devAddr: "260B0001" }));
  await s.gw.handle(uplink(T1, { devAddr: "260B0002" }));
  assert.equal(s.relays.length, 2);
});

test("poll for an answered press re-publishes its downlink; unknown counter does nothing", async () => {
  const s = setup();
  await s.gw.handle(uplink(T1));
  assert.equal(s.published.length, 1);
  await s.gw.handle(uplink("03 0011"));
  assert.equal(s.published.length, 2);
  assert.deepEqual(s.published[1], s.published[0]);
  await s.gw.handle(uplink("03 0099"));
  assert.equal(s.published.length, 2);
  assert.equal(s.relays.length, 1);
});

test("deadline: a hanging relay is answered with ERROR and the queue moves on", async () => {
  const s = setup({ pressDeadlineMs: 50, relay: (req) => (req.invoiceId ? new Promise(() => {}) : Promise.resolve({ ok: true, status: 200, result: 0, txHash, ledger: 1 })) });
  const out = (await s.gw.handle(uplink(T1)))!;
  assert.equal(out.result, Result.Error);
  assert.equal(out.reason, "deadline");
  assert.deepEqual(decodeDownlink(s.published[0]!), { result: 6, counter: 17, amountMilli: 50, txPrefix: "00000000" });
  assert.equal((await s.gw.handle(uplink(T2)))!.result, Result.Paid);
});

test("deadline: work that is still running never signs or relays afterwards", async () => {
  let release!: (n: number) => void;
  const s = setup({ pressDeadlineMs: 30, latestLedger: () => new Promise<number>((r) => (release = r)) });
  const out = (await s.gw.handle(uplink(T1)))!;
  assert.equal(out.reason, "deadline");
  release(1000);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!s.calls.some((c) => c.startsWith("sign") || c === "relay"));
});

test("type 1: coordinates out of range are sent as no fix", async () => {
  const s = setup();
  await s.gw.handle(uplink("01 0011 7FFFFFFF 00000000 01"));
  assert.deepEqual({ lat: s.relays[0]!.record!.lat, lon: s.relays[0]!.record!.lon, fix: s.relays[0]!.record!.fix }, { lat: 0, lon: 0, fix: false });
});

test("dry run logs the digest but never the signed entry", async () => {
  const lines: string[] = [];
  const s = setup({ dryRun: true, logLines: lines });
  await s.gw.handle(uplink(T1));
  const all = lines.join("\n");
  assert.match(all, /"digest":"[0-9a-f]{64}"/);
  assert.doesNotMatch(all, /authEntry/);
  assert.doesNotMatch(all, /12\.345678/);
});

// --- Fleet mode: two gateways, one sensor, one payment per press ---

const GW_ONE = "emre-gateway-one";
const GW_THREE = "emre-gateway-ucuncu";
const members = [GW_ONE, GW_THREE];
/** Two daemons (each with its own fakes) subscribed to the same TTN device. */
function fleetPair(o: Opts = {}) {
  const one = setup({ ...o, fleet: () => ({ self: GW_ONE, members }), logLines: [] });
  const three = setup({ ...o, fleet: () => ({ self: GW_THREE, members }), logLines: [] });
  return { one, three, logsOne: () => one.logLines, logsThree: () => three.logLines };
}
/** The same MQTT message reaches both daemons. */
async function both(p: ReturnType<typeof fleetPair>, up: TtnUplink) {
  const r = await Promise.all([p.one.gw.handle({ ...up }), p.three.gw.handle({ ...up })]);
  await new Promise((res) => setImmediate(res));
  return r;
}
const rxBoth = (one: number, three: number) => [
  { gatewayId: GW_ONE, rssi: one, snr: 5 },
  { gatewayId: GW_THREE, rssi: three, snr: 5 },
];

test("fleet: two gateways, same telemetry press → only the strongest receiver quotes, pays and answers", async () => {
  const p = fleetPair();
  const [a, b] = await both(p, uplink(T1, { rxMetadata: rxBoth(-80, -60) }));
  assert.equal(a, undefined);
  assert.equal(b!.result, Result.Paid);
  assert.deepEqual(p.one.calls, []);
  assert.deepEqual(p.one.published, []);
  assert.equal(p.three.calls.filter((c) => c.startsWith("quote")).length, 1);
  assert.equal(p.three.relays.length, 1);
  assert.equal(p.three.published.length, 1);

  const decision = (lines: string[]) => lines.map((l) => JSON.parse(l)).find((l) => l.msg === "fleet arbitration");
  const d1 = decision(p.logsOne());
  assert.equal(d1.level, 30); // info
  assert.deepEqual({ counter: d1.counter, decision: d1.decision, winner: d1.winner }, { counter: 17, decision: "other", winner: GW_THREE });
  assert.deepEqual(d1.fleet, [{ gatewayId: GW_THREE, rssi: -60, snr: 5 }, { gatewayId: GW_ONE, rssi: -80, snr: 5 }]);
  assert.equal(decision(p.logsThree()).decision, "mine");
});

test("fleet: the non-winner stays silent on the following polls; the winner re-sends its answer", async () => {
  const p = fleetPair();
  await both(p, uplink(T1, { rxMetadata: rxBoth(-60, -80) }));
  // Polls may be received best by the other gateway: it still has no answer to send.
  await both(p, uplink("03 0011", { rxMetadata: rxBoth(-90, -50) }));
  await both(p, uplink("03 0011", { rxMetadata: [] }));
  assert.equal(p.one.published.length, 3);
  assert.deepEqual(p.one.published[2], p.one.published[0]);
  assert.deepEqual(p.three.published, []);
  assert.deepEqual(p.three.calls, []);
  assert.equal(p.one.relays.length, 1);
});

test("fleet: hacked-firmware press is signed and relayed by one gateway only", async () => {
  const p = fleetPair();
  await both(p, uplink(T2, { rxMetadata: rxBoth(-70, -70) })); // full tie: the smaller id wins
  assert.ok(p.one.calls.some((c) => c.startsWith("sign")));
  assert.equal(p.one.relays.length, 1);
  assert.equal(p.one.published.length, 1);
  assert.deepEqual(p.three.calls, []);
  assert.deepEqual(p.three.relays, []);
  assert.deepEqual(p.three.published, []);
});

test("fleet: a preflight refusal is reported by the winner only", async () => {
  const p = fleetPair({ preflight: { ok: false, result: Result.OverDailyLimit, reason: "OverDailyLimit" } });
  await both(p, uplink(T1, { rxMetadata: rxBoth(-80, -60) }));
  await new Promise((res) => setImmediate(res));
  assert.equal(p.three.reports.length, 1);
  assert.deepEqual(p.one.reports, []);
  assert.deepEqual(p.one.events, []);
});

test("fleet: a press this gateway did not receive, or no fleet gateway received, is not handled", async () => {
  const p = fleetPair();
  await both(p, uplink(T1, { rxMetadata: [{ gatewayId: GW_THREE, rssi: -119, snr: -12 }] }));
  assert.deepEqual(p.one.calls, []);
  assert.equal(p.three.relays.length, 1);
  assert.equal(JSON.parse(p.logsOne().find((l) => l.includes("fleet arbitration"))!).decision, "not_received");

  // Only a foreign gateway (or Packet Broker) received it: no SteBriTra gateway pays.
  const q = fleetPair();
  const [a, b] = await both(q, uplink(T1, { rxMetadata: [{ gatewayId: "someone-elses-gw", rssi: -40, snr: 9 }] }));
  assert.equal(a, undefined);
  assert.equal(b, undefined);
  assert.deepEqual([...q.one.calls, ...q.three.calls], []);
  assert.deepEqual([...q.one.published, ...q.three.published], []);
});

test("fleet: a later frame of the same press is not re-arbitrated (no second payment anywhere)", async () => {
  const p = fleetPair();
  const first = uplink(T1, { rxMetadata: rxBoth(-80, -60) });
  await both(p, first);
  await both(p, first); // exact TTN re-delivery
  // Same press, new frame, and now gateway one hears it better: it must still stay out.
  await both(p, uplink(T1, { rxMetadata: rxBoth(-50, -90) }));
  assert.deepEqual(p.one.calls, []);
  assert.deepEqual(p.one.published, []);
  assert.equal(p.three.relays.length, 1);
  assert.equal(p.three.published.length, 2); // the answer repeated once, not paid again
});

test("fleet: a press left to another gateway is forgotten after the window like an answered one", async () => {
  let now = 1_000_000;
  const p = fleetPair({ now: () => now });
  await both(p, uplink(T1, { rxMetadata: rxBoth(-80, -60) }));
  now += 601_000; // device rebooted, counter restarted, new arbitration
  await both(p, uplink(T1, { rxMetadata: rxBoth(-50, -90) }));
  assert.equal(p.one.relays.length, 1);
  assert.equal(p.three.relays.length, 1);
});

test("fleet: fCnt going backwards forgets presses left to another gateway", async () => {
  const p = fleetPair();
  await both(p, uplink(T1, { fCnt: 50, rxMetadata: rxBoth(-80, -60) }));
  await both(p, uplink(T1, { fCnt: 1, rxMetadata: rxBoth(-50, -90) })); // new session, counter restarted
  assert.equal(p.one.relays.length, 1);
  assert.equal(p.three.relays.length, 1);
});

test("fleet: simulated presses bypass arbitration (no real rx_metadata)", async () => {
  const p = fleetPair({ acceptSimulated: true });
  const [a, b] = await both(p, uplink(T1, { simulated: true, rxMetadata: [] }));
  assert.equal(a!.result, Result.Paid);
  assert.equal(b!.result, Result.Paid);
  assert.ok(p.logsOne().some((l) => l.includes("simulated press bypasses fleet arbitration")));
});

test("fleet: a fleet gateway's reception forwarded by Packet Broker does not count", async () => {
  // Gateway one is (wrongly) registered on another cluster: its strong reception reaches the device's
  // cluster only as a "packetbroker" entry. Gateway three, on the device's cluster, is the receiver.
  const m = JSON.parse(readFileSync(new URL("./fixtures/ttn-uplink.json", import.meta.url), "utf8"));
  m.uplink_message.frm_payload = Buffer.from(T1.replace(/\s+/g, ""), "hex").toString("base64");
  m.uplink_message.f_cnt = ++fcnt;
  m.correlation_ids = [`as:up:pb-${fcnt}`];
  const [direct, pb] = m.uplink_message.rx_metadata;
  direct.gateway_ids.gateway_id = GW_THREE;
  direct.rssi = -115;
  pb.packet_broker.forwarder_gateway_id = GW_ONE;
  pb.rssi = -30;
  const up = parseUplink(JSON.stringify(m))!;
  const p = fleetPair();
  await both(p, up);
  assert.deepEqual(p.one.calls, []);
  assert.deepEqual(p.one.published, []);
  assert.equal(p.three.relays.length, 1);
  assert.equal(JSON.parse(p.logsOne().find((l) => l.includes("fleet arbitration"))!).decision, "not_received");
});

test("fleet mode off: every press is handled whatever rx_metadata says", async () => {
  const s = setup();
  const out = await s.gw.handle(uplink(T1, { rxMetadata: [{ gatewayId: "someone-elses-gw", rssi: -40, snr: 9 }] }));
  assert.equal(out!.result, Result.Paid);
  const t = setup({ logLines: [] });
  await t.gw.handle(uplink(T2, { rxMetadata: [] }));
  assert.equal(t.relays.length, 1);
  assert.ok(!t.logLines.some((l) => l.includes("fleet arbitration")));
});

// --- D-026: fleet from the service, one payment per press, reception ---

test("fleet lookup is asked per press: a sensor's own fleet decides; no fleet for a sensor = handle it", async () => {
  const seen: string[] = [];
  const s = setup({
    logLines: [],
    fleet: (dev) => {
      seen.push(dev);
      return dev === "heltec-ab02s" ? { self: GW_ONE, members } : undefined;
    },
  });
  // heltec-ab02s: gateway three received it better → not handled here.
  assert.equal(await s.gw.handle(uplink(T1, { rxMetadata: rxBoth(-90, -50) })), undefined);
  // Another sensor, outside any fleet → handled.
  const out = await s.gw.handle(uplink(T1, { deviceId: "nucleo-wl55-b3", rxMetadata: rxBoth(-90, -50) }));
  assert.equal(out!.result, Result.Paid);
  assert.deepEqual(seen, ["heltec-ab02s", "nucleo-wl55-b3"]);
});

test("duplicate_press from the service: another gateway pays; no downlink, the press is not paid again", async () => {
  const s = setup({ logLines: [], relay: { ok: false, status: 409, result: Result.Error, reason: "duplicate_press", txHash } });
  const out = await s.gw.handle(uplink(T1));
  assert.equal(out!.reason, "duplicate_press");
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(s.published, []);
  assert.ok(s.logLines.some((l) => l.includes("press paid by another gateway")));
  // A later frame of the same press is ignored (no second quote, no answer).
  assert.equal(await s.gw.handle(uplink(T1)), undefined);
  assert.equal(s.calls.filter((c) => c.startsWith("quote")).length, 1);
  assert.deepEqual(s.published, []);
});

test("the record carries the receivers, best entry per gateway, best first", async () => {
  const s = setup();
  await s.gw.handle(
    uplink(T1, {
      rxMetadata: [
        { gatewayId: "office-gw", rssi: -60, snr: undefined },
        { gatewayId: GW_ONE, rssi: -90, snr: 2 },
        { gatewayId: GW_ONE, rssi: -70, snr: 4 },
        { gatewayId: "packetbroker", rssi: undefined, snr: 1 },
      ],
    }),
  );
  assert.deepEqual(s.relays[0]!.record!.reception, [
    { gatewayId: "office-gw", rssi: -60 },
    { gatewayId: GW_ONE, rssi: -70, snr: 4 },
    { gatewayId: "packetbroker", snr: 1 },
  ]);
});
