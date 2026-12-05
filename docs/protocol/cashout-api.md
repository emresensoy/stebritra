# Cash-out API: Gaian (D-024)

Base URL: `https://app.stebritra.com/api` (nginx strips `/api`). Stellar testnet and the Gaian
sandbox only. USDC amounts are base units (7 decimals) as decimal strings.

The owner turns USDC on their own Stellar account into local currency, paid by
[Gaian](https://developer.gaian.network/) to the beneficiary of a payment QR (VietQR, PIX, …). To
cash out a machine's balance, the owner first withdraws it from the device wallet to their own
account (`withdraw` in `owner-api.md`).

- The owner signs every transaction in Freighter: the USDC trustline and the payment of each
  order. The service holds no owner key.
- Gaian's API keys stay on the server (`/root/secrets/stebritra/gaian.env`).
- Gaian does the identity check (KYC) on its own hosted page. The service stores no personal
  data. Gaian's user record (name, ID number, …) is read only for its id and KYC status, then
  dropped.
- Gaian pays out in VN, PH, BR, AR, PE, TH, ID and CO, not in Türkiye or Chile. On the sandbox
  the beneficiary is Gaian's test VietQR and no real money moves.

Without `GAIAN_API_KEY`/`GAIAN_API_SECRET` the Gaian routes answer 503 `cashout_disabled`; the
trustline still works.

## Sign-in

Linking a Gaian user, its KYC link and its orders belong to the account owner, so every route
except these two needs `Authorization: Bearer <token>`. Routes read no cookies, so they do not
need the CSRF header.

1. `POST /v1/cashout/challenge` `{ "address": "G…" }` → `{ "message", "expiresAt" }`. The message
   is plain text, valid 5 minutes and tagged by the server:
   ```
   SteBriTra cash-out: sign in
   Account: G…
   Expires: 2026-12-05T03:10:00.000Z
   Nonce: …
   Domain: app.stebritra.com
   Code: …
   ```
   The `Domain` line lets an owner who is asked to sign it on another site see whose text it is.
2. Freighter `signMessage(message, { address })` (SEP-53: ed25519 over
   `SHA-256("Stellar Signed Message:\n" + message)`). A signature of the raw message is also
   accepted (older wallets).
3. `POST /v1/cashout/session` `{ "address", "message", "signature" (base64) }` →
   `{ "token", "expiresAt" }`, valid 30 minutes. 401 `bad_signature` with `detail` otherwise.
   A challenge opens one session only: a second `session` with the same message is refused.

Tokens are HMAC-signed with a key made at process start: a restart ends all sessions.

## Account: `GET /v1/cashout/account`

```json
{
  "address": "G…",
  "enabled": true,
  "usdc": { "accountExists": true, "trustline": true, "balance": "155051021" },
  "gaian": { "linked": true, "kycStatus": "APPROVED", "markets": { "VN": { "status": "APPROVED" } } }
}
```

`gaian` is `{ "linked": false }` when no Gaian user has this account as a wallet, and null when
cash-out is disabled. Payments need `markets[country].status === "APPROVED"`.

## Gaian user and KYC

- `POST /v1/cashout/link` finds the Gaian user of the account (`GET /api/v2/users/wallet/:address`)
  or creates one and links the account as its Stellar wallet. Answers the account.
- `POST /v1/cashout/kyc-link` → `{ "url" }`, Gaian's hosted identity check (Didit); it returns to
  `/panel?cashout=kyc`. 409 `not_linked` (no Gaian user yet) or `kyc_already_submitted`.

## USDC trustline

- `POST /v1/cashout/trustline` → `{ "xdr", "networkPassphrase", "validUntil" }`: an unsigned
  `changeTrust` to `USDC:USDC_ISSUER` from the account, valid 5 minutes. 409 `trustline_exists`,
  400 `source_account_missing`.
- Submit it with `POST /v1/cashout/submit` `{ "kind": "trustline", "signedXdr" }`.

## Quote, order, payment

1. `POST /v1/cashout/quote` `{ "qrString", "amount" (local currency, number), "country"? }` →
   ```json
   { "quoteId": "…", "fiatAmount": 50000, "fiatCurrency": "VND", "country": "VN",
     "settlementAmount": "2.0344894", "exchangeRate": "25804.9999", "protocolFeeUsd": "0.0000000",
     "minimumFeeUsd": "0.0968804",
     "beneficiary": { "name": "NGUYEN VAN A", "bank": "…", "account": "…0018" },
     "expiresAt": "ISO-8601" }
   ```
   `settlementAmount` is the USDC to pay, Gaian's fee included. The account number is masked.
   Errors: 409 `not_linked`, 403 `kyc_required`, 400 `bad_qr` (with Gaian's `code`).
2. `POST /v1/cashout/order` `{ "quoteId" }`. Only a quote this account asked for in the last
   5 minutes (409 `quote_expired`). The service places the order with Gaian and checks its unsigned
   transaction before anyone sees it:
   - one `payment` from the account to the order's deposit address;
   - asset `USDC:USDC_ISSUER`, amount = the order amount = the quote's `settlementAmount` (what the
     owner accepted), text memo = the order memo;
   - an expiry (time bound) at most 24 hours ahead, a fee of at most 0.1 XLM, no signatures.

   Anything else is 502 `gaian_bad_order` and nothing is stored (also when Gaian answers an order
   id that is already stored). The order is stored with the
   transaction's hash. Response: `{ "order", "xdr", "networkPassphrase", "memo", "depositAddress" }`.
3. Freighter signs `xdr`, then `POST /v1/cashout/submit`
   `{ "kind": "payment", "orderId", "signedXdr" }`. The signed transaction must have the stored
   hash (400 `invalid_tx`), the order must be this account's (404 `unknown_order`) and not expired
   (409 `order_expired`) or ended by Gaian (409 `order_closed` with the status label, e.g. a
   cancelled order: a payment would not be paid out). The service submits it and waits up to 30 s. After success it calls
   Gaian's verify, again while Gaian answers "pending" (at most 6 times, 2 s apart). Then it stores
   Gaian's order status.

Submit answers like `owner-api.md`: 200 `{ "txHash", "status": "SUCCESS", "ledger", "order"? }`,
202 `PENDING`, 422 `tx_failed` / `tx_rejected`, 503 `try_again_later`, 502 `network`.

## Orders

- `GET /v1/cashout/orders` → `{ "orders": [ … ] }`, the account's last 20.
- `GET /v1/cashout/orders/:orderId` → `{ "order" }` with Gaian's current status. A paid order Gaian
  has not verified yet is verified again.

```json
{ "orderId": "…", "amount": "20344894", "fiatAmount": "50000", "fiatCurrency": "VND", "country": "VN",
  "status": 10, "statusLabel": "completed", "txHash": "hex or null", "expiresAt": "…", "createdAt": "…" }
```

Gaian status codes: 1 awaiting deposit, 2 payment received, 3 queued, 4 processing; final: 10
completed, 20 failed, 21 cancelled, 22 expired.

## Rate limits (per API process, per IP)

- challenge and session: 20 per minute;
- account and order reads: 60 per minute;
- link, KYC link, trustline, quote and order: 20 per minute;
- submit: 10 per minute.

## Errors from Gaian

| API error | Gaian |
|---|---|
| 403 `kyc_required` | `USER_NOT_ELIGIBLE`, `NATIONALITY_REQUIRED` |
| 400 `bad_qr` | `QR_*`, `COUNTRY_INVALID` |
| 409 `quote_expired` | `CONFLICT` (quote expired or used) |
| 422 `not_available` | `DESTINATION_NOT_AVAILABLE`, `ERR_*` limit codes |
| 400 `invalid_request` | other 400 |
| 502 `gaian_unavailable` | network errors, 5xx |
