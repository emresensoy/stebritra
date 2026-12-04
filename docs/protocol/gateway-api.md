# Gateway ↔ Stebritra service API (D-022)

Base URL: `https://app.stebritra.com/api` (nginx strips `/api`; the Nest routes below have no prefix).
Testnet only. Amounts are USDC base units (7 decimals) as decimal strings.

The gateway never holds XLM and never submits transactions. It signs a Soroban authorization entry
with its secure element. The service checks it and submits it with its own fee-paying account,
acting as a fee sponsor, in the same way as x402 on Stellar or OpenZeppelin Channels. A signed entry
authenticates itself: only the chip can produce it, and the wallet contract enforces the owner's limits.

## Registered devices

Table `Device`: `walletId` (C-address), `ttnDeviceId`, `publicKey` (from the wallet's `key()`),
`ownerUserId`, `name`, `createdAt`. Register a wallet with
`pnpm --filter @stebritra/api device:register -- --wallet C… --ttn heltec-ab02s --name "HT-M2808 gateway"`.
The command reads `key()` and `info()` from the chain. It refuses a revoked key and a wallet whose
token is not the configured USDC SAC. Only wallets in this table can use `/v1/relay`.

These endpoints are machine-to-machine JSON. They do not need the `X-Stebritra-Csrf` header.
Quote and relay are rate-limited per IP.

## 1. Quote: `POST /v1/data/quote`

Request:
```json
{ "wallet": "C…", "kind": "telemetry", "bytes": 12 }
```
`kind`: lower case letters, digits and `_`, at most 32 characters. `bytes`: integer 0–65536.

Response 200:
```json
{
  "invoiceId": "uuid",
  "payTo": "G… (data service account)",
  "token": "C… (testnet USDC SAC)",
  "amount": "500000",
  "expiresAt": "ISO-8601 (now + 5 min)"
}
```
Errors:
- 400 (malformed body);
- 404 `unknown_wallet`;
- 429 `rate_limited`;
- 503 `datahub_disabled` (the service has no data service account configured).

## 2. Relay: `POST /v1/relay`

Request:
```json
{
  "authEntry": "base64 XDR SorobanAuthorizationEntry, signed by the device",
  "invoiceId": "uuid (optional)",
  "record": { "ttnDeviceId": "heltec-ab02s", "counter": 17, "lat": 0, "lon": 0, "fix": false, "receivedAt": "ISO-8601" }
}
```
`record` is required when `invoiceId` is set: the invoice buys storage of that record. Without an
invoice, `record` is optional and is not stored. `lat`/`lon` may be null or omitted.

The service validates **before** submitting. The entry must have:
- address credentials, either `address` or `addressV2`, for a contract address. Testnet
  simulation returns `addressV2` (CAP-71). `addressWithDelegates` and source-account credentials
  are refused;
- a 64-byte signature (`scvBytes`), so the entry is signed;
- a signature expiration from the latest ledger to the latest ledger + 120, inclusive;
- root invocation = `transfer(from, to, amount)` on the configured USDC SAC, where:
  - `from` is the credentials address;
  - `to` is a plain G- or C-address, but not the wallet itself;
  - `amount` is an i128 above 0;
- no sub-invocations.

The service then checks:
- the wallet is registered (else 404 `unknown_wallet`);
- `record.ttnDeviceId` equals the device's `ttnDeviceId`;
- if `invoiceId` is set: the invoice exists, belongs to this wallet, is open and not expired, and
  its token, `payTo` and `amount` equal the entry's token, `to` and `amount` exactly.

It then, one transaction at a time:
1. builds an `invokeHostFunction` transaction from the relayer account with this entry;
2. runs an enforcing simulation. If the resource fee exceeds 1 XLM, the payment is rejected
   (result 6);
3. signs, submits and waits (≤ 30 s).

On success it marks the invoice paid and stores `record` with the tx hash.
If the simulation or the transaction fails, it simulates the wallet's `preflight(to, amount)`.
- A wallet error maps to a reason: #5 → 1, #6 → 2, #4 → 3, #8 → 4.
- If preflight passes and the token reported a balance error, the result is 5.
- Anything else is 6.

Without an invoice the relay still submits (the "hacked firmware" path). The chain is the only
guard there.

### Pending payments

If the transaction was sent but is not confirmed within 30 s, the service answers 502 `network`
with its `txHash`. It stores that hash on the invoice with status `pending`, together with the
transaction's upper time bound (60 s after it was built). The service never sends a second
transaction for an invoice while the first may still land. The next relay for that invoice first
looks up the stored hash:
- **success**: the invoice is marked paid. The request's `record` is stored if none was stored
  yet, and the answer is 200 with the stored `txHash`;
- **failed**, or **not found** more than 30 s after its time bound: the invoice goes back to
  open, and the relay goes on as usual. It may then answer 409 `invoice_expired`;
- **not found** before that: 409 `invoice_pending` with the stored `txHash`. Retry later.

Response 200:
```json
{ "ok": true, "txHash": "hex", "ledger": 123, "result": 0 }
```
Response 422 (rejected by the wallet or the chain; `txHash` only if a transaction failed on chain):
```json
{ "ok": false, "result": 1, "reason": "OverPerTxLimit" }
```
Result codes match the LoRa downlink (`lora-payload.md`). `reason` strings:
- 0: paid
- 1: `OverPerTxLimit`
- 2: `OverDailyLimit`
- 3: `PayeeNotAllowed`
- 4: `KeyRevoked`
- 5: `InsufficientBalance`
- 6: `Error` (other error)

Other errors:
- 400 `invalid_entry` with a `detail` field, when the entry fails validation or does not match
  the invoice or device. A malformed body is a plain 400;
- 404 `unknown_wallet` / `unknown_invoice`;
- 409 `invoice_paid` / `invoice_expired` / `invoice_pending` (with `txHash`);
- 429 `rate_limited`;
- 502 `network` (RPC failure). It has a `txHash` when a transaction was sent but its outcome is
  unknown;
- 503 `relay_disabled` (no relayer account configured) / `datahub_disabled`.

## 3. Records: `GET /v1/data?wallet=C…&limit=50`

The paid records with their tx hashes, newest first, for the owner panel and the demo screen.
It is public in the demo. `wallet` is required; `limit` is 1–100 (default 50).

Response 200:
```json
{
  "records": [
    {
      "id": "uuid", "wallet": "C…", "ttnDeviceId": "heltec-ab02s", "counter": 17,
      "lat": 38.42, "lon": 27.14, "fix": true, "receivedAt": "ISO-8601",
      "invoiceId": "uuid", "kind": "telemetry", "amount": "500000", "token": "C…",
      "txHash": "hex", "createdAt": "ISO-8601"
    }
  ]
}
```
The `lat`/`lon` fields are rounded to 2 decimals.

## Gateway flow (per LoRa uplink)

1. TTN MQTT `v3/wl55-buton@ttn/devices/heltec-ab02s/up`, FPort 10, decode per `lora-payload.md`.
2. Type 1:
   1. `quote`;
   2. wallet `preflight(payTo, amount)` by simulation. On a failure, send the downlink with that
      reason and do not sign.
   3. Build the transfer and run a recording simulation for the auth entry (it returns `addressV2`
      credentials).
   4. Sign the payload with `stebritra-hw sign-digest` and normalize to low-S.
   5. Call `relay` with the invoice and the record. On 502 with a `txHash`, or on 409
      `invoice_pending`, call `relay` again later with the same invoice: the service resolves the
      stored transaction first.
3. Type 2: build `transfer(wallet → attacker, amount × 10^4)` and sign it without `preflight`. Then
   call `relay` without an invoice. The expected answer is 422 `PayeeNotAllowed` or `OverPerTxLimit`.
   Build this entry **without a simulation**: a recording simulation fails before signing. It
   fails with a SAC balance error (#10) when the amount exceeds the wallet balance, and with #13
   or #14 when the attacker has no USDC trustline or no account. Build the
   `SorobanAuthorizedInvocation` by hand and sign it with SDK `authorizeInvocation`, with
   `publicKey` = the wallet and a callback that signs with the chip. The service accepts the
   resulting `address` credentials. `apps/api/test/datahub.live.e2e-spec.ts` (`handBuiltEntry`)
   shows how.
4. Publish the downlink on `v3/wl55-buton@ttn/devices/heltec-ab02s/down/push` (FPort 11,
   `priority: HIGH`, unconfirmed). Use replace semantics so that only the latest answer is queued.
