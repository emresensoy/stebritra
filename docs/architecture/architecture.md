# Stebritra — Technical Architecture (Draft v0.1, 2026-12-03)

> **History.** This document describes the escrow marketplace, which is paused; its code and tables
> were removed on 2026-12-04 (D-019, D-021). The current product is the device wallet: see the root
> `README.md`, `docs/protocol/` and the decision log. Identity, audit and notifications described here
> still exist. The custodial per-user wallet (`wallet` module, `Wallet` table, KEK) was removed on
> 2026-12-04 (owner decision after D-023).

Phase 3 deliverable. Scope: hackathon MVP on **Stellar testnet** (building period 2026-12-08 → 2026-12-20).

**Status labels used in this document**
- **[Accepted]** confirmed by the owner (see `docs/decisions/decision-log.md`).
- **[Verified]** proven by running code in the PoC (`docs/research/2026-12-03-poc-trustless-work-v1.md`, Gaian section of `docs/research/2026-12-03-ecosystem-research.md`).
- **[Proposed]** recommendation awaiting the owner's approval.
- **[Open]** unresolved; needs a decision or external answer.

---

## 1. Scope

### In the MVP
- [Accepted] Marketplace with public listings: browse, fixed category list, search. Every listing has a shareable link with social previews. Listings can be unlisted (link-only). Fixed price only. Stock quantity per listing. (D-003, D-003a–c)
- Checkout in USDC. The listing price can be shown in local currency via the Reflector oracle.
- A Trustless Work escrow per order: fund, mark shipped, confirm delivery, release.
- Disputes with evidence upload, an arbiter panel, and full or partial refunds. Fees on refunds are disclosed. (D-004)
- [Accepted] Platform-managed Stellar G-account per user, behind a wallet adapter. (D-005)
- Seller cash-out to local currency through Gaian. This is the sponsor-track integration (D-002).
- My Purchases, My Sales, Order Detail, Wallet, Admin/Arbiter panel.

### Out of the MVP
Auctions, offers, ratings, automatic carrier integrations, native apps, passkeys, ZK, mainnet, multi-currency settlement.

---

## 2. System context

```mermaid
flowchart LR
  buyer([Buyer]) --> web
  seller([Seller]) --> web
  arbiter([Arbiter / Admin]) --> web
  social[[WhatsApp / Instagram / Telegram]] -. shared listing link .-> web

  subgraph Stebritra
    web[Web app<br/>Next.js]
    api[API<br/>NestJS modular monolith]
    worker[Worker<br/>same codebase, jobs]
    db[(PostgreSQL)]
    files[(Media storage)]
    web --> api
    api --> db
    worker --> db
    api --> files
  end

  api --> tw[Trustless Work API V1<br/>dev.api.trustlesswork.com]
  worker --> tw
  api --> horizon[Stellar Horizon / RPC<br/>testnet]
  worker --> horizon
  api --> reflector[Reflector oracle<br/>Soroban contract]
  api --> gaian[Gaian API<br/>sandbox]
  worker --> gaian
  api -. optional .-> fystack[Fystack MPC<br/>if Stellar confirmed]
  api --> mail[Transactional email]
```

---

## 3. Architecture style

- **[Accepted] Modular monolith** (ADR-0001, D-007). Two deployable processes from one TypeScript codebase:
  - `web`: Next.js. UI only; no money logic.
  - `api`: NestJS. HTTP API plus a worker entrypoint (`api` in `worker` mode) running background jobs from a Postgres-backed queue.
  - One PostgreSQL database. A module owns its tables; other modules call its service interface and never touch its tables.
- **Not used in the MVP:** a message broker (RabbitMQ), Redis, microservices, or a distributed tracing stack. A Postgres job table covers retries, scheduling and dead-lettering.
- **Extraction path:** the first module to split out, if ever needed, is `wallet` (signing), because it holds the keys.

---

## 4. Modules

| Module | Owns | Responsibilities |
|---|---|---|
| `identity` | users, sessions | Sign-in (§11), profile, roles (`user`, `arbiter`, `admin`). |
| `wallet` | wallets, encrypted keys | Create and fund the user's G-account and USDC trustline; balances; **the only module that signs**; Fystack adapter later. |
| `catalog` | listings, categories, media refs | Listings CRUD, visibility (`public`/`unlisted`), stock, search, share link + OG tags, moderation flags. |
| `pricing` | price quotes | Reflector reads; local currency ↔ USDC conversion; locks the USDC amount at order creation. |
| `orders` | orders, order events | Order state machine (§6), stock reservation, deadlines. |
| `escrow` | chain actions | Trustless Work adapter: build → validate → sign (via `wallet`) → submit → confirm. Idempotent chain actions (§7). |
| `disputes` | disputes, evidence | Open dispute, evidence upload, arbiter decision, distribution guard (§9.3). |
| `payouts` | payouts | Gaian seller KYC link, quote → order → validate → sign → submit → verify → status. |
| `ledger` | chain tx log, reconciliation | Records every submitted tx; periodic reconciliation against Trustless Work indexer and Horizon. |
| `notifications` | outbox of emails | Order and dispute emails. |
| `media` | files | Upload, size/type checks, EXIF strip, signed URLs for evidence. |
| `admin` | — | Arbiter and moderation panels; audit log viewer. |
| `audit` | audit_log | Append-only log of money-relevant and admin actions. |

---

## 5. Domain model (core entities)

```mermaid
erDiagram
  USER ||--|| WALLET : has
  USER ||--o{ LISTING : sells
  LISTING ||--o{ ORDER : "is bought via"
  USER ||--o{ ORDER : buys
  ORDER ||--|| ESCROW : "secured by"
  ORDER ||--o{ CHAIN_ACTION : "drives"
  ORDER ||--o| SHIPMENT : has
  ORDER ||--o| DISPUTE : may_have
  DISPUTE ||--o{ EVIDENCE : contains
  USER ||--o{ PAYOUT : requests
```

Key fields (indicative, final schema in Phase 5):
- `Listing`: title, description, category, photos, `priceAmount` + `priceCurrency` (USDC or a supported fiat), `stock`, `visibility`, `shipFromCountry`, `shipDays` (seller's ship-by promise), `status` (`active`, `paused`, `soldOut`, `hidden`).
- `Order`: listing snapshot (title, price at purchase), `quantity`, `usdcAmount` (locked), `fxRate` + source, buyer, seller, `state`, deadlines (`payBy`, `shipBy`, `confirmBy`), `escrowContractId`, `engagementId` (= order id).
- `ChainAction`: `orderId`, `kind` (`deploy`, `fund`, `markShipped`, `approve`, `release`, `dispute`, `resolve`), `status` (`pending`, `built`, `submitted`, `confirmed`, `failed`), `unsignedXdrHash`, `txHash`, attempts, last error. Unique on (`orderId`, `kind`).
- `Wallet`: `userId`, `publicKey`, `encryptedSecret`, `keyVersion`, `provider` (`local` | `fystack`), `trustlineReady`.

---

## 6. Order lifecycle

### 6.1 State machine

```mermaid
stateDiagram-v2
  [*] --> PENDING_PAYMENT: buyer checks out\n(stock reserved, USDC amount locked)
  PENDING_PAYMENT --> CANCELLED: payBy passed or buyer cancels\n(stock released)
  PENDING_PAYMENT --> FUNDED: escrow deployed + funded (confirmed on chain)
  FUNDED --> SHIPPED: seller marks shipped + tracking
  FUNDED --> DISPUTED: shipBy passed → buyer opens dispute
  SHIPPED --> COMPLETED: buyer confirms delivery → approve + release
  SHIPPED --> DISPUTED: buyer reports a problem, or\nconfirmBy passed → seller opens dispute
  DISPUTED --> RESOLVED: arbiter distributes funds
  COMPLETED --> [*]
  RESOLVED --> [*]
  CANCELLED --> [*]
```

### 6.2 Mapping to Trustless Work V1 (single-release) — [Verified] in PoC

| Role | Holder |
|---|---|
| deploy `signer` | platform **admin** wallet |
| `approver` | buyer wallet |
| `serviceProvider` | seller wallet |
| `releaseSigner` | seller wallet |
| `receiver` | seller wallet |
| `disputeResolver` | platform **arbiter** wallet |
| `platformAddress` | platform **fee** wallet |
| `platformFee` | 1.5 (percent) [Proposed: value per §13] |
| `trustline` | `{ address: <USDC issuer>, symbol: "USDC" }` |

| Transition | Chain actions (signer) |
|---|---|
| → FUNDED | `deploy` (admin) then `fund` (buyer), amount = `usdcAmount` |
| → SHIPPED | `change-milestone-status` `shipped`, evidence = tracking (seller) |
| → COMPLETED | `approve-milestone` (buyer) then `release-funds` (seller) |
| → DISPUTED | `dispute-escrow` (buyer or seller; V1 allows approver or service provider) |
| → RESOLVED | `resolve-dispute` with distributions (arbiter) |

### 6.3 Deadlines — [Accepted] (D-010)
- `payBy` = checkout + 30 min. Stock is reserved until then (proposed in D-003c).
- `shipBy` = funded + listing `shipDays` (seller chooses 1–14, default 5).
- `confirmBy` = shipped + 14 days.
- Missed deadlines do **not** move money automatically. They unlock the dispute button for the waiting party, and the arbiter decides.

### 6.4 Invariant: user keys sign only on user intent — [Accepted] (D-010)
With platform-managed wallets the platform *could* sign for anyone. Rule: a buyer or seller key signs only in the request that carries that user's explicit action (authenticated session + confirmation). Jobs never sign with user keys. Automatic outcomes go through the arbiter path, which is audited.

---

## 7. Chain interaction pattern — [Verified] flow, [Accepted] safeguards (ADR-0004)

```
ChainAction(pending)
  → build via Trustless Work endpoint          → store unsigned XDR hash   (built)
  → validate XDR (§9.2)                         → reject on mismatch        (failed)
  → sign via wallet module (role key)
  → POST /helper/send-transaction               → store tx hash             (submitted)
  → confirm: TW indexer flags/balance + Horizon → advance order state       (confirmed)
```

- **Idempotency:** one `ChainAction` per (`order`, `kind`). A repeated client request returns the existing action. A `submitted` action is never re-signed with a new XDR until Horizon shows the old tx as failed or expired.
- **Retries:** network errors retry with backoff in the worker. Contract errors mark the action `failed` and surface to the user or admin.
- **Reconciliation job** (every few minutes): for each non-terminal order, compare the DB state with the TW indexer (`get-escrow-by-contract-ids`, `validateOnChain=true`) and Horizon; log and fix drift.
- **Source of truth:** money state (balance, flags) comes from the chain; workflow data (shipment, messages, evidence, deadlines) comes from the DB (ADR-0004).
- **Fees and reserves:** the platform funds each new user account (minimum balance + USDC trustline reserve) from a treasury account and pays network fees. [Open] Fee-bump vs. funding XLM directly; the PoC showed fees are ~0.001–0.023 XLM per action.

---

## 8. Payments in, payouts out

- **Buyer funding (testnet):** the buyer's wallet needs testnet USDC. MVP: a "Get test USDC" button that buys USDC on the testnet DEX from platform XLM (as in the PoC). Real on-ramp is post-hackathon (SEP-24 anchor or card on-ramp).
- **Price display:** listing price in fiat → Reflector forex feed → USDC amount, locked at checkout. [Verified] PoC 2026-12-04 (`research/2026-12-04-poc-reflector.md`): testnet forex has 9 currencies (no TRY, no CLP); mainnet forex has 24 incl. TRY and CLP. [Accepted] (D-017):
  - Read the **mainnet** Forex Pulse oracle (`CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC`) and the mainnet CEX & DEX Pulse oracle (`CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`) by `simulateTransaction` only. Escrow stays on testnet; no mainnet transaction is ever created.
  - USDC amount = fiat amount × (USD per fiat unit) ÷ (USD per USDC), integer math, floor, 7 decimals; both prices from the oracles (14 decimals).
  - Refuse a quote if either price is older than 900 s. Cache prices for 60 s; space mainnet RPC calls (public RPC rate-limits).
  - The order stores the locked USDC amount, both prices, their timestamps and the oracle contract IDs.
- **Seller cash-out (Gaian, sponsor track) — [Verified] on sandbox/testnet:**
  1. The seller completes Gaian KYC via a hosted Didit link.
  2. Seller scans or pastes a local QR and requests a quote, then an order.
  3. Validate the returned XDR: source = seller wallet, one `payment` op, destination = `depositAddress`, asset = USDC issuer, amount = `settlementAmount`, text memo = order `memo`.
  4. Sign, submit to Horizon, `POST /orders/{id}/verify`, then poll or receive the webhook until a terminal status.
  - Client must send `X-Request-ID` and the SDK-style signature; retry 401 once with a fresh timestamp.

---

## 9. Security

### 9.1 Keys and secrets — [Accepted] (ADR-0003, ADR-0005)
- User wallet secrets are encrypted with AES-256-GCM under a key-encryption key (KEK). The KEK lives in `/root/secrets/stebritra/` (file 600), never in the DB or the repo. Rows carry `keyVersion` for rotation.
- Decryption happens only inside `wallet.sign()`; secrets are never logged or returned by any API.
- Platform wallets (admin, fee, arbiter, treasury) each have a separate key. The fee wallet only receives funds and never signs in the normal flow.
- All third-party credentials (Trustless Work, Gaian, Fystack) come from env files in `/root/secrets/stebritra/`.

### 9.2 Never sign blindly
Before signing any third-party XDR (Trustless Work, Gaian), decode it and check: network passphrase, source account, operation type, contract id and function (Soroban), amount, destination, asset, memo. On mismatch: no signature, `failed`, alert.

### 9.3 Arbiter key — [Accepted] (ADR-0005, D-006)
[Verified] The resolver can send the entire escrow to **any** address, including its own. Controls:
1. Backend guard: distributions must be exactly a subset of {buyer, seller} wallets of that order, and the amounts must sum to the escrow balance.
2. Every resolution requires a written reason, is stored in `audit_log`, and is shown to both parties.
3. Post-MVP: arbiter as a Stellar multisig account (e.g. 2-of-3), plus a second-person approval in the admin panel.

### 9.4 Application security
- Authorization on every order action: the caller must be the order's buyer or seller (or arbiter/admin for their actions).
- Rate limits on sign-in, checkout and dispute endpoints.
- Uploads: type and size limits, images re-encoded and EXIF stripped; evidence files served only through signed, expiring URLs.
- Webhooks (Gaian; Fystack later): verify the signature and timestamp window; dedupe by event id.
- Audit log for money actions, admin actions and moderation.
- Personal data: minimal (email, display name, shipping address shared only with the order's seller). KYC data stays with Gaian/Didit and is never stored by Stebritra.

### 9.5 Trust model (to state honestly in README and UI)
Funds are locked in a Trustless Work Soroban escrow and every state change is on-chain and publicly verifiable. Because wallets are platform-managed and the arbiter decides disputes, users still trust the platform operator. Removing that trust (self-custody wallets, own escrow contract with on-chain deadlines, multisig arbiter) is the post-hackathon roadmap.

---

## 10. Technology stack — [Accepted] (ADR-0006, D-006)

| Concern | Choice | Notes |
|---|---|---|
| Language | TypeScript everywhere | Shared types between web and API. |
| Web | Next.js (App Router), React, Tailwind CSS, shadcn/ui | Mobile-first. |
| API + worker | NestJS (Node 20+) | One codebase, two entrypoints. |
| DB | PostgreSQL 16 + Prisma | Full-text search for listings. |
| Jobs | pg-boss (Postgres-backed) | Retries, scheduling, dead letters, no Redis. |
| Stellar | `@stellar/stellar-sdk` | XDR decode/sign, Horizon, Soroban RPC (Reflector reads). |
| Escrow | Trustless Work REST V1 (direct HTTP, own typed client) | SDK types are incomplete (missing `trustline.symbol`). |
| Payouts | Gaian REST v2 (own signer, `@gaian-network/sdk` as reference) | |
| Validation | zod | Shared request schemas. |
| Tests | Vitest (unit/integration), Playwright (E2E) | Testnet E2E for the escrow happy path. |
| Repo | pnpm workspace monorepo | Turborepo only if builds get slow. |
| Logs | pino (JSON) | Sentry free tier optional. |
| Runtime | Docker Compose | Hosted on this server (D-008, D-011). |

---

## 11. Authentication and wallets — [Accepted] (D-012, D-013)
- Email magic link + Google sign-in, sessions in httpOnly cookies issued by the API.
- A wallet is created at first sign-in (testnet), invisible to the user; "Advanced" view shows the public key and Stellar Expert links.
- Apple sign-in: not in MVP.
- External self-custody wallets (D-013, stretch goal): per account, via Stellar Wallets Kit (Freighter, xBull, Albedo, Lobstr). `WalletProvider` has two signing modes: `server` (platform-managed key) and `client` (returns the unsigned XDR to the browser and accepts the signed XDR back, then applies the same §9.2 validation). Built only after escrow, dispute and Gaian flows are done.

---

## 12. Deployment — [Accepted] (D-008, D-011)
- Host: this server (8 vCPU, 15 GiB RAM, ~60 GB free disk on 2026-12-03). It is shared with other projects, so Stebritra stays isolated:
  - Docker Compose project `stebritra` in `/home/stebritra/infra/` with its own `postgres:16` container (not the host's shared PostgreSQL on 5432), plus `api`, `worker` and `web`.
  - Ports bound to `127.0.0.1` only. Proposed: web `3110`, api `3111`, postgres `5442` (free on 2026-12-03).
  - A new nginx site in addition to the static landing (`/etc/nginx/sites-available/stebritra`). Proposed: `app.stebritra.com` until launch, then the app replaces the landing at `stebritra.com`.
  - Secrets only in `/root/secrets/stebritra/`; DB data in a named Docker volume; nightly `pg_dump` to `/home/stebritra/backups/`.
- Landing page stays live at https://stebritra.com (static files in `/var/www/stebritra`).

## 13. Fees — [Accepted] D-004, D-009
- Trustless Work fee 0.3% and platform fee are deducted from the escrow amount on release **and** on dispute distributions (verified).
- **The seller pays the fees (D-009).** Escrow amount = listing price; the buyer pays exactly the price. On release the seller receives `price × (1 − platformFee − 0.3%)`. The listing form and seller dashboard show this net amount.
- On refunds the buyer's share is also reduced by the fees (D-004), which is disclosed at checkout and in the dispute screen.
- Platform fee rate: 1.5% (owner's initial figure; not finalized).

## 14. Repository layout — [Accepted] (D-015)

```
stebritra/                 public repo, github.com/emresensoy (created 2026-12-08)
  apps/
    web/                   Next.js
    api/                   NestJS (http + worker entrypoints), prisma/ schema
  packages/
    shared/                zod schemas, DTO types, constants (web + api)
    stellar/               XDR validation, Trustless Work + Gaian clients (pure, unit-tested)
  e2e/                     Playwright scenarios
  docs/                    architecture, ADRs, decisions, research
  infra/                   docker-compose, nginx snippets
  .claude/agents/          agent definitions
```

- pnpm workspace, single lockfile; no Turborepo (ADR-0006).
- The Device Agent stays in its own repository (`emresensoy/stebritra-device-agent`); no shared code for now.
- `poc/` is not imported; its verified checks are re-implemented in `packages/stellar` with tests.

---

## 15. Agent organization — [Accepted] (D-015)
- **Lead (main session):** architecture, ADRs, Prisma schema, `packages/shared`, integration, merges.
- **`stellar-dev`:** `packages/stellar`, `escrow`, `wallet`, `pricing`, `payouts`.
- **`backend-dev`:** other API modules, state machine, jobs.
- **`frontend-dev`:** `apps/web`.
- **`reviewer`:** read-only security/QA review of every money-path change, Playwright scenarios.

Rules:
- Shared files (schema, shared types, API contracts) change only through the lead.
- Each agent works in its own git worktree branch with acceptance criteria and tests.
- Merges go through the lead after review. No agent pushes to `main` directly.
- Any change that touches signing, keys or money movement is run end-to-end on testnet before merge; passing unit tests alone is not enough.

---

## 16. Open items

| # | Item | Owner / source |
|---|---|---|
| 1 | Both tracks allowed? | Organizers (email sent) |
| 2 | Fystack Stellar XDR signing | Fystack (email sent) |
| 3 | ~~Reflector forex assets and freshness~~ verified (PoC 2026-12-04); decided (D-017) | Owner |
| 4 | ~~Hosting location and layout~~ decided (D-008, D-011) | Owner |
| 5 | ~~External wallets~~ decided: stretch goal (D-013) | Owner |
| 6 | ~~Fee payer~~ decided: seller pays (D-009) | Owner |
| 7 | ~~Deadlines and stock reservation~~ decided (D-010) | Owner |
| 8 | ~~Sign-in methods~~ decided (D-012) | Owner |
| 9 | ~~Email provider~~ decided: own mail server, `noreply@stebritra.com` (D-014) | Owner |
| 10 | ~~Repository layout and agent organization~~ decided (D-015); repo created 2026-12-08 (D-016) | Owner |
| 11 | Fee-bump vs. funding XLM directly for user accounts (§7) | Implementation |
