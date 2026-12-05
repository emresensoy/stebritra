# Owner panel API (D-023)

Base URL: `https://app.stebritra.com/api` (nginx strips `/api`). Testnet only. Amounts are token
base units (7 decimals) as decimal strings.

The wallet owner signs owner actions in the browser with Freighter. The service builds and
simulates an unsigned transaction with the owner as source, Freighter signs it, and the service
submits it. The service holds no owner key and adds no signature. The owner's account pays the fee.

These routes read no cookies or sessions, so they do not need the `X-Stebritra-Csrf` header.
Rate limits (per API process, per IP):
- wallet reads and activity: 120 per minute;
- `GET /v1/fx`: 60 per minute;
- `POST /v1/owner/tx`: 20 per minute;
- `POST /v1/owner/submit`: 10 per minute.

Errors have the form `{ "error": "code", "detail"?: "…" }`. A malformed request is a plain 400.
429 `rate_limited` and 502 `network` (RPC failure) can come from every route.

## Wallet state

```json
{
  "walletId": "C…",
  "name": "HT-M2808 gateway",
  "ttnDeviceIds": ["heltec-ab02s", "nucleo-wl55-b3"],
  "keyType": "P256",
  "keyActive": true,
  "owner": "G…",
  "pendingOwner": "G… or null",
  "pendingOwnerKnown": true,
  "token": "C… (USDC SAC)",
  "balance": "179500000",
  "policy": { "perTx": "10000000", "daily": "50000000", "payees": ["G…"] },
  "spentToday": "20500000",
  "day": 20791,
  "readAt": "ISO-8601"
}
```

- `owner`, `keyActive`, `token`, `policy`, `spentToday` and `day` come from the wallet's `info()`,
  read by simulation.
- `pendingOwner` comes from the contract's instance storage (`DataKey::PendingOwner`, read with
  `getLedgerEntries`), because the contract has no getter for it. If that read fails,
  `pendingOwnerKnown` is false and `pendingOwner` is null.
- `keyType` is the type of the current device key, or the registered key's type after a revoke.
- `balance` is the wallet's balance of `token` (SAC `balance`, by simulation), or null if it
  could not be read.
- State is cached for 15 s per wallet. A submitted owner transaction drops the wallet's cache.

### `GET /v1/owner/:address/wallets`

`address` is a G-address. The service scans the registered devices (table `Device`, at most 200)
and answers:

```json
{ "wallets": [ /* wallet state, owner = address */ ], "pending": [ /* pendingOwner = address */ ], "unavailable": 0, "truncated": false }
```

`unavailable` counts registered wallets whose state could not be read (a failed read is retried
after 5 s, a good one is cached 15 s). `truncated` is true when more devices are registered than
the 200 it scans.

### `GET /v1/wallets/:walletId`

`{ "wallet": { …wallet state } }` for one registered wallet, public. Use it to open a wallet by its
C-address, e.g. one whose ownership is pending. Errors: 404 `unknown_wallet`;
502 `chain_read_failed` (with `detail`).

## Activity: `GET /v1/wallets/:walletId/activity?limit=50`

Paid records and blocked relay attempts, newest first. `limit` is 1–100 (default 50).

```json
{
  "items": [
    { "kind": "blocked", "id": "uuid", "at": "ISO-8601", "to": "G…", "amount": "500000000",
      "result": 3, "reason": "PayeeNotAllowed", "txHash": null, "invoiceId": null, "counter": 3 },
    { "kind": "paid", "id": "uuid", "at": "ISO-8601", "to": "G… (data hub)", "amount": "500000",
      "result": 0, "reason": "Paid", "txHash": "hex", "invoiceId": "uuid", "counter": 2,
      "ttnDeviceId": "heltec-ab02s",
      "reception": [
        { "gateway": "Gateway 1 (HT-M2808)", "rssi": -17, "snr": 11.2, "paid": true },
        { "gateway": null, "rssi": -98, "snr": -3, "paid": false }
      ] }
  ]
}
```

- `paid` items are the stored records (`DataRecord`) with their invoice's recipient and amount.
  Relayed payments without an invoice are not listed. `reception` lists the gateways that received
  the press, best first, as the paying gateway reported them (D-026): `gateway` is the registered
  wallet's name for a fleet gateway and null for any other gateway (its TTN id is not shown);
  `paid` marks this wallet's own gateway. `reception` is null for records without it.
- `blocked` items come from table `RelayAttempt`. The relay writes one row for every 422 answer
  (codes and reasons as in `gateway-api.md`). A payment the gateway's preflight refused is added
  when the gateway reports it and the service has re-checked it (`POST /v1/data/declined`).
  `txHash` is set only when a transaction failed on chain.
  The table keeps at most 60 rows per wallet per hour (a soft cap) and 30 days.
- No coordinates are returned.

Errors: 404 `unknown_wallet`.

## Rates: `GET /v1/fx?currency=TRY|CLP`

Reflector rates (D-017): the mainnet Forex and CEX & DEX Pulse oracles, read by simulation only.
Cached for 60 s.

```json
{
  "currency": "TRY",
  "minorUnits": 2,
  "usdcPerUnit": "0.0283056",
  "unitsPerUsdc": "35.3286",
  "fx":   { "oracleId": "C…", "raw": "2830000000000",  "decimals": 14, "timestamp": 1765000000 },
  "usdc": { "oracleId": "C…", "raw": "99980000000000", "decimals": 14, "timestamp": 1765000000 },
  "asOf": "ISO-8601 (older of the two timestamps)",
  "maxAgeSeconds": 900
}
```

`usdcPerUnit` (7 decimals) and `unitsPerUsdc` (4 decimals) are rounded down and are for display.
To convert exactly, use the raw prices (USD per unit = `raw / 10^decimals`):
`usdc = floor(amount × fx.raw × 10^usdc.decimals / (10^fx.decimals × usdc.raw))`.
The panel rounds limits down to whole base units.

Errors:
- 503 `fx_stale` when a price is older than 900 s (the `detail` says which one);
- 502 `fx_unavailable` with `kind` (`rpc`, `missing`, `out_of_bounds`, `price_jump`, …).

## Build an owner transaction: `POST /v1/owner/tx`

Request:
```json
{ "walletId": "C…", "source": "G… (Freighter address)", "action": "set_policy", "args": { … } }
```

| `action` | `args` |
|---|---|
| `set_policy` | `{ "perTx": "10000000", "daily": "50000000", "payees": ["G…", "C…"] }`: positive i128 strings, `perTx` ≤ `daily`, at most 20 distinct plain G/C addresses (empty = any recipient). |
| `revoke_key` | none. Permanent until the owner restores the key (`restore_key`). |
| `restore_key` | none. Calls `rotate_key` with the device key registered with the service (`Device.publicKey`). `/v1/owner/submit` refuses a `rotate_key` to any other key, because the relay checks signatures against the registered key. |
| `withdraw` | `{ "amount": "1000000", "to": "G… or C… (optional, default: source)" }` |
| `accept_owner` | none |

Checks:
- the wallet is registered (404 `unknown_wallet`);
- the wallet's state is read fresh. For `accept_owner`, the source must be the pending owner (403
  `not_pending_owner`), and there must be one (409 `no_pending_owner`). If the pending owner cannot
  be read, the simulation decides. For the other actions, the source must be the on-chain owner
  (403 `not_owner`);
- the source account must exist (400 `source_account_missing`);
- the simulation must pass (422 `simulation_failed` with `reason`, e.g. `InvalidPolicy`,
  `InsufficientBalance`, `NotAuthorized`, `NoPendingOwner`, and `detail`);
- the assembled transaction must pass the submit checks below (422 `unsupported_tx`) and cost at
  most 1 XLM (422 `fee_too_high`).

Response 200:
```json
{
  "xdr": "base64 TransactionEnvelope (unsigned)",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "simulation": {
    "walletId": "C…", "function": "set_policy", "args": { … }, "source": "G…",
    "fee": "118488", "resourceFee": "108488", "latestLedger": 6072770,
    "validUntil": "ISO-8601 (5 minutes to sign)"
  }
}
```

## Submit: `POST /v1/owner/submit`

Request: `{ "signedXdr": "base64 TransactionEnvelope" }`.

The service accepts only:
- a transaction (not a fee bump) with exactly one `invokeHostFunction` operation, with no other
  operation source than the transaction source (a G-address);
- a call of `set_policy`, `revoke_key`, `rotate_key` (registered key only), `withdraw` or `accept_owner` on a registered device wallet;
- only source-account authorization entries, each for that same call and without sub-invocations;
- a fee of at most 1 XLM, and at least one signature.

It submits the transaction and waits up to 30 s:
- 200 `{ "txHash", "status": "SUCCESS", "ledger" }`;
- 202 `{ "txHash", "status": "PENDING" }`: not confirmed in 30 s (also when the RPC hangs; each RPC
  call has a 10 s timeout); check the hash later;
- a resubmission of the same transaction (RPC `DUPLICATE`) gets the same answers with
  `"duplicate": true`, from its current status; it is audited only once;
- 422 `{ "error": "tx_failed", "txHash", "status": "FAILED" }`, or `tx_rejected` (status `ERROR`)
  when the RPC refused it.

Other errors: 400 `invalid_tx` with `detail`; 404 `unknown_wallet`; 503 `try_again_later`;
502 `network` (with `txHash` if it may have been sent).

## Panel flow

1. Connect Freighter; the network must be TESTNET.
2. `GET /v1/owner/:address/wallets`; or open a wallet by C-address with `GET /v1/wallets/:walletId`.
3. `POST /v1/owner/tx` → Freighter `signTransaction(xdr, { networkPassphrase, address })` →
   `POST /v1/owner/submit` → refresh.

Ownership hand-over: the current owner calls `propose_owner` (not offered in the panel), then the
new owner accepts it in the panel.
