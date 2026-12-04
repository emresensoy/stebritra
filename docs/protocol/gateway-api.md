# Gateway ↔ Stebritra service API (D-022)

Base URL: `https://app.stebritra.com/api` (nginx strips `/api`; the Nest routes below have no prefix).
Testnet only. Amounts are USDC base units (7 decimals) as decimal strings.

The gateway never holds XLM and never submits transactions. It signs a Soroban authorization entry
with its secure element. The service checks it and submits it with its own fee-paying account,
acting as a fee sponsor, in the same way as x402 on Stellar or OpenZeppelin Channels. A signed entry
authenticates itself: only the chip can produce it, and the wallet contract enforces the owner's limits.

## Registered devices

Table `Device`: `walletId` (C-address), `ttnDeviceId`, `publicKey` (from the wallet's `key()`),
`ownerUserId`, `name`, `createdAt`. A demo seed command registers the Heltec + HT-M2808 pair.
Only wallets in this table can use `/v1/relay`.

## 1. Quote: `POST /v1/data/quote`

Request:
```json
{ "wallet": "C…", "kind": "telemetry", "bytes": 12 }
```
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
Errors: 404 `unknown_wallet`, 429 `rate_limited`.

## 2. Relay: `POST /v1/relay`

Request:
```json
{
  "authEntry": "base64 XDR SorobanAuthorizationEntry, signed by the device",
  "invoiceId": "uuid (optional)",
  "record": { "ttnDeviceId": "heltec-ab02s", "counter": 17, "lat": 0, "lon": 0, "fix": false, "receivedAt": "ISO-8601" }
}
```

The service validates **before** submitting:
- address credentials for a registered wallet;
- root invocation = `transfer(from = wallet, to, amount)` on the configured USDC SAC;
- no sub-invocations;
- signature expiration ≤ current ledger + 120;
- if `invoiceId` is set: the invoice is open and not expired, and `to` / `amount` equal it exactly.

It then:
1. builds an `invokeHostFunction` transaction from the relayer account with this entry;
2. runs an enforcing simulation;
3. signs, submits and waits (≤ 30 s).

On success it marks the invoice paid and stores `record` with the tx hash.
If the simulation fails, it calls the wallet's `preflight(to, amount)` and maps the contract
error to a reason. Without an invoice the relay still submits (the "hacked firmware" path). The
chain is the only guard there.

Response 200:
```json
{ "ok": true, "txHash": "hex", "ledger": 123, "result": 0 }
```
Response 422 (rejected by the wallet or the chain):
```json
{ "ok": false, "result": 1, "reason": "OverPerTxLimit" }
```
Result codes match the LoRa downlink (`lora-payload.md`):
- 0: paid
- 1: OverPerTxLimit
- 2: OverDailyLimit
- 3: PayeeNotAllowed
- 4: KeyRevoked
- 5: insufficient balance
- 6: other error

Other errors:
- 400 `invalid_entry` (with a detail field) when the entry fails validation;
- 404 `unknown_wallet`;
- 409 `invoice_paid` / `invoice_expired`;
- 429 `rate_limited`;
- 502 `network` (RPC failure).

## 3. Records: `GET /v1/data?wallet=C…&limit=50`

The paid records with their tx hashes, newest first, for the owner panel and the demo screen.
It is public in the demo. The `lat`/`lon` fields are rounded to 2 decimals in the response.

## Gateway flow (per LoRa uplink)

1. TTN MQTT `v3/wl55-buton@ttn/devices/heltec-ab02s/up`, FPort 10, decode per `lora-payload.md`.
2. Type 1:
   1. `quote`;
   2. wallet `preflight(payTo, amount)` by simulation. On a failure, send the downlink with that
      reason and do not sign.
   3. Build the transfer and run a recording simulation for the auth entry.
   4. Sign the payload with `stebritra-hw sign-digest` and normalize to low-S.
   5. Call `relay` with the invoice and the record.
3. Type 2: build `transfer(wallet → attacker, amount × 10^4)` and sign it without `preflight`. Then
   call `relay` without an invoice. The expected answer is 422 `PayeeNotAllowed` or `OverPerTxLimit`.
4. Publish the downlink on `v3/wl55-buton@ttn/devices/heltec-ab02s/down/push` (FPort 11,
   `priority: HIGH`, unconfirmed). Use replace semantics so that only the latest answer is queued.
