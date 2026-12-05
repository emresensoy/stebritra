# Gateway ↔ SteBriTra service API (D-022)

Base URL: `https://app.stebritra.com/api` (nginx strips `/api`; the Nest routes below have no prefix).
Testnet only. Amounts are USDC base units (7 decimals) as decimal strings.

The gateway never holds XLM and never submits transactions. It signs a Soroban authorization entry
with its secure element. The service checks it and submits it with its own fee-paying account,
acting as a fee sponsor, in the same way as x402 on Stellar or OpenZeppelin Channels. A signed entry
authenticates itself: only the chip can produce it, and the wallet contract enforces the owner's limits.

## Registered devices

Table `Device`: `walletId` (C-address), `ttnDeviceIds` (the TTN end devices, i.e. sensors, the
wallet pays for), `ttnGatewayId` (TTN id of the board that holds the key; null when the wallet is
in no fleet), `publicKey` (from the wallet's `key()`), `ownerUserId`, `name`, `createdAt`.
Register a wallet, or replace its sensor list, with
`pnpm --filter @stebritra/api device:register -- --wallet C… --ttn heltec-ab02s,nucleo-wl55-b3 --name "HT-M2808 gateway" --gateway emre-gateway-one`
(`--gateway -` clears the gateway id; without `--gateway` the stored one is kept).
The command reads `key()` and `info()` from the chain. It refuses a revoked key and a wallet whose
token is not the configured USDC SAC. Only wallets in this table can use `/v1/relay`.

These endpoints are machine-to-machine JSON. They do not need the `X-Stebritra-Csrf` header.
Rate limits (per API process):
- quote: 30 per minute per IP;
- relay: 30 per minute per IP, and 30 distinct entries per hour per wallet (after the entry,
  invoice and expiration checks; see §2);
- declined report: 30 per minute per IP, and 20 per hour per wallet (below the relay's 30, so
  declined reports can never fill the 60-per-hour `RelayAttempt` cap and hide relay refusals);
- `GET /v1/data` and `GET /v1/fleet`: 120 per minute per IP (shared).

## 1. Quote: `POST /v1/data/quote`

Request:
```json
{ "wallet": "C…", "kind": "telemetry", "bytes": 12, "issuedAt": 1796500000000, "signature": "hex, 64 bytes" }
```
`kind`: lower case letters, digits and `_`, at most 32 characters. `bytes`: integer 0–65536.

The request is signed by the device (D-027), with the same key and format as payments (P-256: raw
r‖s, low S; Ed25519). The signed digest is SHA-256 of the UTF-8 bytes
`"stebritra/quote/v1:" + wallet + ":" + kind + ":" + bytes + ":" + issuedAt` (integers in decimal,
`issuedAt` in Unix milliseconds). Like the declined report, this preimage starts with ASCII text, so
it can never be a Soroban authorization payload. Checks:
- `issuedAt` within 60 s of the service clock (400 `invalid_quote`);
- the signature verifies against the wallet's registered device key (400 `bad_signature`);
- each signed request opens one invoice (409 `quote_replayed` when sent again).

Only the device can open invoices for its wallet, so nobody else can push its open invoices out.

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
A wallet has at most 20 open invoices. A new quote expires the oldest open ones.
Unpaid invoices are deleted a day after they expired (by the wallet's next quote).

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
  "record": {
    "ttnDeviceId": "heltec-ab02s", "counter": 17, "lat": 0, "lon": 0, "fix": false, "receivedAt": "ISO-8601",
    "reception": [{ "gatewayId": "emre-gateway-one", "rssi": -17, "snr": 11.2 }]
  }
}
```
`record` is required when `invoiceId` is set: the invoice buys storage of that record. Without an
invoice, `record` is optional and is not stored. `lat`/`lon` may be null or omitted.
`receivedAt` is TTN's receive time of the uplink, copied unchanged from the TTN message.
`reception` (optional, at most 16) lists the gateways in the uplink's `rx_metadata`, best first:
TTN gateway id, `rssi` (dBm) and `snr` (dB), each optional. It is stored with the record for the
owner panel (`owner-api.md`, activity).

**One payment per press (D-026).** A press is `ttnDeviceId | counter | receivedAt`. Every fleet
daemon gets the same TTN message, so they all send the same three values; a sensor reboot restarts
the counter but changes `receivedAt`. An invoice claims its press when it is marked pending (unique
in the database) and gives it back when it is reopened. A relay for a press that another invoice
(of any wallet) is paying or has paid gets 409 `duplicate_press`, with that payment's `txHash` when
known, before anything is sent. The gateway then sends no answer to the sensor: the paying gateway
does.

The service checks, in this order, and stops at the first failure:
1. The entry itself, without the chain (400 `invalid_entry`). The entry must have:
   - address credentials, either `address` or `addressV2`, for a contract address. Testnet
     simulation returns `addressV2` (CAP-71). `addressWithDelegates` and source-account
     credentials are refused;
   - a 64-byte signature (`scvBytes`), so the entry is signed;
   - root invocation = `transfer(from, to, amount)` on the configured USDC SAC, where:
     - `from` is the credentials address;
     - `to` is a plain G- or C-address (not muxed), but not the wallet itself;
     - `amount` is an i128 above 0;
   - no sub-invocations.
2. The wallet is registered (else 404 `unknown_wallet`), and `record.ttnDeviceId` is one of the
   device's `ttnDeviceIds` (else 400). The signature must verify against the registered device
   key, as the wallet's `__check_auth` will (else 400 `invalid_entry` with `detail: "bad_signature"`,
   with no simulation and nothing recorded): payload = sha256 of the entry's HashIdPreimage
   (`WithAddress` form for `addressV2`); P-256 is ECDSA over that payload with raw r‖s and
   low S only; Ed25519 signs the 32-byte payload.
3. If `invoiceId` is set, the invoice must:
   - exist;
   - belong to this wallet;
   - be open and not expired;
   - have a token, `payTo` and `amount` equal to the entry's token, `to` and `amount` exactly.
   A pending invoice is resolved first (see below).
4. The signature expiration is from the latest ledger to the latest ledger + 120, inclusive.
   Then the per-wallet rate limit (30 per hour). It counts each distinct auth entry once per hour,
   and it comes after the checks above, so resending a genuine signed entry (they are public on the
   ledger) never uses up the device's quota: an old entry is expired, and a repeat costs nothing.
5. An enforcing simulation (the wallet's `__check_auth` runs). This happens outside the relayer's
   queue, so failing entries never wait in it. It fails if the resource fee exceeds 0.1 XLM
   (result 6).

Only then does the payment join the relayer's queue. The queue sends one transaction at a time
and holds at most 20 payments (else 503 `busy`). In the queue the service:
1. checks the invoice again and builds the `invokeHostFunction` transaction from the relayer
   account with this entry;
2. simulates it again, assembles and signs it;
3. marks the invoice `pending` with the transaction's hash **before** sending it;
4. sends it and waits (≤ 30 s).

On success it marks the invoice paid and stores `record` with the tx hash. If the database write
fails after a confirmed payment, the answer is 500 `not_recorded` with the `txHash`. The invoice
stays pending, and the sweep settles it.
If a simulation or the transaction fails, the invoice goes back to open. The service then
simulates the wallet's `preflight(to, amount)`:
- a wallet error maps to a reason: #5 → 1, #6 → 2, #4 → 3, #8 → 4;
- if preflight passes and the token reported a balance error, the result is 5;
- anything else is 6.

Without an invoice the relay only checks (the "hacked firmware" path): a refused payment answers
422 as above, and a payment the wallet would allow is not sent (400 `invoice_required`), so the
relayer never pays a fee for an unrecorded transfer.

A refusal is recorded once per entry. Anyone can resend a public signed entry; the answer is the
same, but no new `RelayAttempt` row is written for it, so resends cannot fill the owner's activity.

### Pending payments

A pending invoice stores:
- the transaction's hash;
- its upper time bound (60 s after it was built);
- the SHA-256 of the auth entry's XDR;
- the request's `record`.

If the transaction is not confirmed within 30 s, or the send fails in transit, the answer is 502
`network` with the `txHash`. The service never sends a second transaction for an invoice while
the first may still land.

A pending invoice is resolved by the next relay for it, and by a sweep that runs every 30 s. Both
look up the stored hash:
- **success**: the invoice is marked paid with the **stored** record. The relay answers 200 with
  the stored `txHash` only if its `authEntry` is the stored entry, byte for byte. Any other entry
  gets 409 `invoice_paid`. So after a 502, retry with the **same** `authEntry`;
- **failed**, or **not found** more than 30 s after its time bound: the invoice goes back to open.
  The relay then goes on as usual and may answer 409 `invoice_expired`;
- **not found** before that: 409 `invoice_pending` with the stored `txHash`. Retry later.

A paid invoice answers 200 with its `txHash` to a retry with the entry that paid it. It answers
409 `invoice_paid` to any other entry.

Response 200:
```json
{ "ok": true, "txHash": "hex", "ledger": 123, "result": 0 }
```
Response 422 (rejected by the wallet or the chain; `txHash` only if a transaction failed on chain):
```json
{ "ok": false, "result": 1, "reason": "OverPerTxLimit" }
```
Every 422 is also stored (table `RelayAttempt`, capped per wallet) and shown as "blocked" in the
owner panel (`owner-api.md`, Activity). Payments the gateway's own preflight refused never reach
the relay; the gateway reports them separately (§4).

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
- 400 `invoice_required`: no invoice, and the wallet would allow the payment (nothing is sent);
- 404 `unknown_wallet` / `unknown_invoice`;
- 409 `duplicate_press` (with the paying `txHash` when known): another invoice pays or paid this
  press (see above);
- 409 `invoice_paid` (with the paying `txHash`) / `invoice_expired` / `invoice_pending` (with `txHash`).
  Two relays for the same invoice never both pay: exactly one gets 200, the other 409. Settling a
  confirmed transaction is idempotent (relay, retry and sweep may race; one writes, the rest see it paid);
- 429 `rate_limited` (per IP or per wallet);
- 500 `not_recorded` with `txHash` (paid on chain, not yet recorded; the sweep records it);
- 502 `network` (RPC failure). It has a `txHash` when a transaction was sent but its outcome is
  unknown;
- 503 `relay_disabled` (no relayer account configured) / `datahub_disabled` / `busy` (relayer
  queue full; retry later).

## Fleet: `GET /v1/fleet?wallet=C…`

The gateways that arbitrate the wallet's presses (D-026). For each sensor of the wallet: the
`ttnGatewayId` of every registered wallet that serves that sensor and has one, sorted.
```json
{ "wallet": "C…", "self": "emre-gateway-one",
  "sensors": { "heltec-ab02s": ["emre-gateway-bobcat", "emre-gateway-one", "emre-gateway-ucuncu"] } }
```
`self` is null (and `sensors` empty) when the wallet has no gateway id: its daemon then handles
every press it receives. 404 `unknown_wallet`, 400 for a malformed address. Public, like the
wallet's activity.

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

## 4. Declined report: `POST /v1/data/declined`

When the wallet's `preflight(payTo, amount)` refuses a quoted payment, the gateway signs nothing
for the payment and the relay never sees it. The gateway reports the refusal so that the owner
panel can show it as "blocked". The report is signed after the downlink is sent and before the next
press is handled (so it never takes the chip ahead of the next payment); the HTTP request is then
fire-and-forget. It never changes the downlink. It is not sent for type 2 presses, when the quote
failed or was refused, for a press answered by the deadline, or in dry run.

Request:
```json
{ "invoiceId": "uuid (from the quote)", "counter": 17, "signature": "hex, 64 bytes" }
```
`counter`: integer 0–65535 (the sensor's press counter). `signature`: 128 hex characters.

Signed message: the device signs, with the same key as its payments (the chip),
`digest = SHA-256(UTF-8 bytes of "stebritra/declined/v1:" + invoiceId + ":" + counter)`, with
`invoiceId` in lower case as the quote returned it and `counter` in decimal without padding
(e.g. `stebritra/declined/v1:6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b:17`). P-256: ECDSA over that digest, raw r‖s, low S. Ed25519: the
32-byte digest is the signed message. This cannot authorize a payment: a Soroban authorization
payload is SHA-256 of an XDR `HashIdPreimage`, which starts with a 4-byte envelope type
(`00 00 00 xx`), while this preimage starts with ASCII `steb`.

The service checks, in this order, and stops at the first failure:
1. the invoice exists (404 `unknown_invoice`) and its wallet is registered (404 `unknown_wallet`);
2. the signature verifies against the registered device key, over the invoice's id and the
   request's `counter` (400 `bad_signature`);
3. the per-wallet limit (429 `rate_limited`; nothing simulated or stored);
4. if a refusal is already stored for this invoice, it answers 200 with that result and stores
   nothing new (idempotent);
5. the invoice is open and not expired (409 `invoice_expired` / `invoice_paid` /
   `invoice_pending`; an expired one is marked expired);
6. the service runs the wallet's `preflight(payTo, amount)` itself by simulation. Only a wallet
   policy refusal counts: #5 → 1 `OverPerTxLimit`, #6 → 2 `OverDailyLimit`, #4 → 3
   `PayeeNotAllowed`, #8 → 4 `KeyRevoked`. If preflight passes now, or fails for any other reason
   (another contract error, archived state, no result, a non-contract host error), the answer is
   409 `not_declined` and nothing is stored. If the RPC fails: 503 `rpc_unavailable`.

The policy refusal is stored as a `RelayAttempt` (recipient `payTo`, the invoice's amount, the counter, no `txHash`),
with the same per-wallet hourly cap and retention. The invoice is left as it is and expires as
usual.

Response 200:
```json
{ "result": 2, "reason": "OverDailyLimit" }
```

Other errors: 400 (malformed body), 429 `rate_limited`.

## Gateway flow (per LoRa uplink)

1. TTN MQTT `v3/wl55-buton@ttn/devices/heltec-ab02s/up`, FPort 10, decode per `lora-payload.md`.
2. Fleet arbitration (when the wallet has a gateway id: the fleet of the press's sensor from
   `GET /v1/fleet`, fetched at start and refreshed every minute; `device/gateway/README.md`). For a
   type 1 or 2 press, take the uplink's `rx_metadata` entries of fleet gateways only and pick the best: highest `rssi`, then highest
   `snr`, then the smallest gateway id. Only that gateway continues with the steps below and pays
   from its own wallet; every other daemon does nothing for this press (no quote, no signature, no
   downlink, no declined report). All daemons see the same uplink, so they agree without talking to
   each other. Simulated uplinks skip this step. Receptions forwarded by Packet Broker
   (`gateway_id: "packetbroker"`) never count, so fleet gateways must be on the device's TTN cluster.
3. Type 1:
   1. `quote`;
   2. wallet `preflight(payTo, amount)` by simulation. On a failure, send the downlink with that
      reason and do not sign the payment. Then report it with `POST /v1/data/declined` (§4).
   3. Build the transfer and run a recording simulation for the auth entry (it returns `addressV2`
      credentials).
   4. Sign the payload with `stebritra-hw sign-digest` and normalize to low-S.
   5. Call `relay` with the invoice and the record. On 502 with a `txHash`, or on 409
      `invoice_pending`, call `relay` again later with the same invoice and the **same**
      `authEntry`. The service resolves the stored transaction first. On 500 `not_recorded`, the
      payment went through; report it as paid with that `txHash`. On 409 `duplicate_press`,
      another gateway pays this press: send no downlink.
4. Type 2: build `transfer(wallet → attacker, amount × 10^4)` and sign it without `preflight`. Then
   call `relay` without an invoice. The expected answer is 422 `PayeeNotAllowed` or `OverPerTxLimit`.
   Build this entry **without a simulation**: a recording simulation fails before signing. It
   fails with a SAC balance error (#10) when the amount exceeds the wallet balance, and with #13
   or #14 when the attacker has no USDC trustline or no account. Build the
   `SorobanAuthorizedInvocation` by hand and sign it with SDK `authorizeInvocation`, with
   `publicKey` = the wallet and a callback that signs with the chip. The service accepts the
   resulting `address` credentials. `apps/api/test/datahub.live.e2e-spec.ts` (`handBuiltEntry`)
   shows how.
5. Publish the downlink on `v3/wl55-buton@ttn/devices/heltec-ab02s/down/replace` (FPort 11,
   `priority: HIGH`, unconfirmed), so that only the latest answer is queued. On a type 3 poll whose
   counter already has an answer, publish that answer again (a lost downlink is not retried otherwise).
