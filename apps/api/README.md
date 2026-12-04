# @stebritra/api

NestJS modular monolith (ADR-0001): HTTP API (`src/main.ts`) and background worker (`src/worker.ts`)
from one codebase. PostgreSQL via Prisma 7; jobs via pg-boss.

Development (dev database from `infra/docker-compose.yml`; `.env` is a local symlink to
`/root/secrets/stebritra/db.env`):

```sh
pnpm db:migrate        # apply migrations, create new ones from prisma/schema.prisma
pnpm build && pnpm start:prod      # API on 127.0.0.1:3111
pnpm start:worker
pnpm test && pnpm test:e2e
```

E2E tests need a separate database whose name contains `_test` (they truncate tables), e.g.
`DATABASE_URL=…/stebritra_test_identity pnpm test:e2e` after `pnpm db:deploy` against it. They
use a throwaway KEK, never the real one, and a stub mail transport.

## Wallet KEK (one-time setup)

The API refuses to start unless the wallet key-encryption key exists. It is never created
implicitly. Create it once per environment:

```sh
pnpm --filter @stebritra/api kek:init   # WALLET_KEK_FILE or /root/secrets/stebritra/wallet-kek
```

`kek:init` writes 32 random bytes with mode 0600 and refuses if the file already exists. At boot
the API also refuses a KEK that is group/other readable, not owned by its user, or not 32 bytes,
and checks it against `KekCheck` (HMAC-SHA256(KEK, "stebritra-kek-check-v<version>")): the first
boot for a key version records the value, every later boot must match it, so a wrong or replaced
KEK file stops the API before any wallet is created. Back the KEK up offline: without it, no user
wallet can ever be decrypted.

**Deployment:** run `api` and `worker` as separate containers and mount the KEK file only into
`api`. The worker does not import the wallet module and must not be able to read the KEK (jobs
never sign with user keys, architecture §6.4).

## HTTP and proxy

- `HOST` (default `127.0.0.1`) and `PORT` (default 3111). nginx serves the API same-origin at
  `https://app.stebritra.com/api/*`; strip the prefix when proxying (`location /api/ { proxy_pass
  http://127.0.0.1:3111/; }`), so API routes are `/auth/...` internally. The Google redirect URL
  is then `https://app.stebritra.com/api/auth/google/callback`.
- `TRUST_PROXY` (default `loopback`): comma-separated IPs/CIDRs (or `loopback`, `linklocal`,
  `uniquelocal`) whose `X-Forwarded-For` is trusted for `req.ip` (rate limits, audit). Never `true`.
  nginx must **overwrite** the header with the client address, not append to what the client sent:
  `proxy_set_header X-Forwarded-For $remote_addr;`
- Every response has `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. Request
  logs redact cookies, `Authorization`, `Referer`, `Location`, `Set-Cookie`, and `token`/`code`/
  `state` query parameters.

## Sign-in API (identity module)

All POST requests must send the header `X-Stebritra-Csrf: 1` (global CSRF guard; with `Origin`,
it must be the web app origin). Session cookie: `__Host-stebritra_session` (httpOnly, Secure,
SameSite=Lax, Path=/); `stebritra_session` when `COOKIE_SECURE=false` (local http only).

| Endpoint | Body | Result |
|---|---|---|
| `POST /auth/email/start` | `{ email, next? }` | 202 `{ ok: true }` for any well-formed email (no account enumeration). 429 per IP. |
| `POST /auth/email/peek` | `{ token }` | 200 `{ email: "a***@domain" }` without consuming; 400 `{ error: "invalid_or_expired" }` for unknown, used or expired links. 429 per IP. |
| `POST /auth/email/verify` | `{ token, next? }` | 200 `{ user, redirect }` and sets the session cookie; consumes this link and invalidates the email's other open links. 400 `invalid_or_expired`. |
| `GET /auth/google/start?next=` | | 302 to Google (PKCE, state, nonce). 404 when Google is not configured. |
| `GET /auth/google/callback` | | 302 to `next`, or to `/signin?error=google` / `/signin?error=google_link`. |
| `GET /auth/me` | | 200 `{ user: { id, email, displayName, role, wallet: { publicKey } } }`, 401 without a session. |
| `POST /auth/logout` | | 204, revokes this session (also without one). |
| `POST /auth/logout-all` | | 200 `{ revoked: n }`, revokes all of the user's sessions. 401 without a session. |

**Magic-link page contract (web app).** The email links to `APP_BASE_URL/auth/verify?token=…&next=…`.
There is no GET endpoint that consumes a link (mail scanners and login CSRF). The page:
1. calls `POST /api/auth/email/peek { token }` and shows "Sign in as a***@domain?" (or "This link
   is invalid or expired" on 400);
2. on an explicit click, calls `POST /api/auth/email/verify { token, next }`, then navigates to
   the returned `redirect` (an allow-listed relative path);
3. sends `Referrer-Policy: no-referrer` itself and loads no third-party resources, since its URL
   holds the token.

**Google linking rule.** A Google sign-in matches by Google account id first. If an account with
the same email exists and is not linked yet, it is linked only when Google is authoritative for
the email (`@gmail.com`/`@googlemail.com`, or a Workspace token whose `hd` equals the email
domain); otherwise the callback redirects to `/signin?error=google_link` and the user signs in by
email. If no account has the email, a new one is created.

**Sessions** last `SESSION_TTL_DAYS` (30) at most and die after `SESSION_IDLE_DAYS` (14) without
use; `lastSeenAt` is refreshed at most once per hour.

**Roles** (`@Authenticated(...roles)`): no hierarchy, list every allowed role. Class-level and
method-level lists must both allow the user's role; a bare `@Authenticated()` on a method keeps
the class-level roles.

## Data hub and relay (devices, D-022)

Contract: `docs/protocol/gateway-api.md`. Machine-to-machine JSON, so these routes opt out of the
CSRF header (`@SkipCsrf()`; they read no cookies). Rate limits: quote and relay per IP, relay also
per wallet (30/hour), `GET /v1/data` per IP (`src/datahub/rate-limits.ts`).

| Endpoint | Result |
|---|---|
| `POST /v1/data/quote` | 200 invoice (5 min; at most 20 open per wallet, the oldest expire). 404 `unknown_wallet`, 429, 503 `datahub_disabled` without `DATAHUB_ACCOUNT`. |
| `POST /v1/relay` | 200 `{ ok, txHash, ledger, result: 0 }`; 422 `{ ok: false, result, reason }` (codes as in `lora-payload.md`); 400 `invalid_entry` + `detail`; 404 `unknown_wallet` / `unknown_invoice`; 409 `invoice_paid` / `invoice_expired` / `invoice_pending`; 429; 500 `not_recorded` + `txHash`; 502 `network` (+ `txHash` when sent but unconfirmed after 30 s; see gateway-api.md "Pending payments"); 503 `relay_disabled` without `RELAYER_SECRET`, `busy` when the queue is full. |
| `GET /v1/data?wallet=C…&limit=50` | 200 `{ records: [...] }`, newest first, lat/lon rounded to 2 decimals. |

Settings (zod, `src/config.ts`): `STELLAR_NETWORK` (only `testnet`), `STELLAR_RPC_URL`,
`USDC_CONTRACT_ID`, `RELAYER_SECRET`, `DATAHUB_ACCOUNT`, `DATA_PRICE_STROOPS`. Real values live in
`/root/secrets/stebritra/stellar.env`; load it in the service unit (`EnvironmentFile=`).

The enforcing simulation runs before the queue, so failing entries never wait in it. The queue
holds at most 20 jobs, sends one transaction at a time and tracks the relayer's sequence number.
The invoice is marked `pending` with the signed transaction's hash before sending. A sweep every
30 s settles or reopens pending invoices. On a failed simulation the relayer simulates the wallet's
`preflight(to, amount)` to give the reason (#5→1, #6→2, #4→3, #8→4; token balance errors→5; else
6). The resource fee is capped at 0.1 XLM per payment.

Register a device wallet (reads `key()` and `info()` from the chain, read-only):

```sh
pnpm --filter @stebritra/api device:register -- --wallet C… --ttn heltec-ab02s --name "HT-M2808 gateway"
```

E2E tests mock the RPC. A live testnet test deploys its own throwaway wallet (build the contract
first): `STEBRITRA_LIVE_TESTS=1 DATABASE_URL=…_test… pnpm test:e2e test/datahub.live.e2e-spec.ts`.

## Owner panel (D-023)

Contract: `docs/protocol/owner-api.md`. The owner signs in the browser with Freighter; this API
builds and simulates unsigned transactions and submits signed ones. It holds no owner key and adds
no signature. No cookies are read (`@SkipCsrf()`). Rate limits per IP: `src/owner/owner.controller.ts`.

| Endpoint | Result |
|---|---|
| `GET /v1/owner/:address/wallets` | 200 `{ wallets, pending, unavailable }`: registered wallets whose on-chain owner (or pending owner) is the G-address. |
| `GET /v1/wallets/:walletId` | 200 `{ wallet }` (info, key, pending owner from instance storage, balance; cached 15 s). 404 `unknown_wallet`. |
| `GET /v1/wallets/:walletId/activity?limit=50` | 200 `{ items }`: paid records and blocked relay attempts (`RelayAttempt`, written on every relay 422), newest first. |
| `GET /v1/fx?currency=TRY\|CLP` | 200 Reflector rate (mainnet oracles by simulation, cached 60 s); 503 `fx_stale` (> 900 s). |
| `POST /v1/owner/tx` | 200 `{ xdr, networkPassphrase, simulation }` for `set_policy`, `revoke_key`, `withdraw`, `accept_owner`; 403 `not_owner` / `not_pending_owner`; 409 `no_pending_owner`; 422 `simulation_failed`. |
| `POST /v1/owner/submit` | 200 `{ txHash, status: "SUCCESS", ledger }`; 202 `PENDING` after 30 s; 422 `tx_failed` / `tx_rejected`; 400 `invalid_tx`. |

The API imports `@stebritra/stellar` (Reflector client): build the workspace packages before the
API (`pnpm -r --filter "./packages/**" build`, or the root `pnpm build`).

Live test (throwaway wallet, a `Keypair` signs in place of Freighter; covers `set_policy`,
`withdraw`, a blocked relay, `propose_owner` + `accept_owner` and `revoke_key`):
`STEBRITRA_LIVE_TESTS=1 DATABASE_URL=…_test… pnpm test:e2e test/owner.live.e2e-spec.ts`.
