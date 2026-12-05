# Decision Log

Confirmed decisions only. Architecture-level decisions also get an ADR in `docs/adr/`.

| ID | Date | Decision | Notes |
|---|---|---|---|
| D-001 | 2026-12-03 | Solo participant (team of 1). | Only the owner's Stellar Passport builder profile + GitHub link is required. Development uses Claude Code agents. |
| D-002 | 2026-12-03 | Target both tracks: "Build your Bridge" (Payments & Remittances) and "Stellar Payments with Fystack & Gaian". | Requires a real Fystack and/or Gaian API integration. Open: organizers have not yet confirmed that one project may enter both tracks (form appears to store one track per submission). If only one track is allowed, the owner re-decides. |
| D-003 | 2026-12-03 | Product center is the **Marketplace** (public listings, browse/category/search). Every listing has a shareable link that sellers can post on social channels (WhatsApp, Instagram, Telegram, …). | One data model: Listing → Order → Escrow; the share link is the listing URL with social previews (OG tags). Sub-decisions D-003a–c below. |
| D-003a | 2026-12-03 | Listings can be **unlisted**: reachable only by link, not shown in browse/search. | For private deals agreed on social channels. |
| D-003b | 2026-12-03 | **Fixed price only** in MVP; no offers or bidding. | Negotiation happens off-platform; the seller lists the agreed price. |
| D-003c | 2026-12-03 | Listings have a **stock quantity** that decreases per sale; a one-off item has stock 1. | Stock is reserved at checkout and released if funding does not complete by `payBy` (confirmed in D-010). |
| D-004 | 2026-12-03 | Fees on refunds are **accepted and disclosed**, not compensated off-chain. | Trustless Work deducts the platform fee (1.5%) and its own 0.3% from every dispute distribution, including the buyer's refund (PoC: full refund of 100 returns 98.2). Checkout, terms and the dispute screen must state this before payment. |
| D-005 | 2026-12-03 | Default wallet model: **platform-managed Stellar G-accounts** (one per user; keys generated and held server-side, encrypted). Wallet access goes through an adapter so Fystack MPC can replace it if Fystack confirms Stellar XDR signing. Passkey smart wallets are out of the MVP. | Compatible with Trustless Work (verified) and Gaian (verified). Testnet only: custody on mainnet needs a legal/licensing review first. Open: also allow external wallets (Freighter) for crypto-native users? |
| D-006 | 2026-12-03 | ADR-0002 (Trustless Work V1 single-release), ADR-0004 (chain = money truth, DB = workflow), ADR-0005 (arbiter key protection), ADR-0006 (technology stack) accepted. | ADR-0001 (monolith vs microservices) still under discussion. |
| D-007 | 2026-12-03 | ADR-0001 accepted: **modular monolith** (Next.js web + NestJS api/worker + one PostgreSQL), with module boundary rules so modules can be extracted into services later. | Microservices rejected for the MVP: consistency cost (sagas, broker), 12-day solo timeline, no differing load profiles. |
| D-008 | 2026-12-03 | The app is hosted **on this server**, next to the live landing page. | Server is shared with other projects: SteBriTra gets its own containers, ports, nginx site and secrets; nothing of other projects is touched. Details in architecture §12. |
| D-009 | 2026-12-03 | **Seller pays the fees.** Escrow amount = listing price; the buyer pays exactly the price; on release the seller receives price minus platform fee and Trustless Work 0.3%. | Listing form and seller dashboard show the net payout. On refunds the fees still come out of the distributed amount (D-004). Platform fee rate 1.5% is the owner's initial figure, not yet finalized. |
| D-010 | 2026-12-03 | Deadlines and signing invariant accepted (architecture §6.3, §6.4): `payBy` = checkout + 30 min (stock reserved until then); `shipBy` = funded + seller's ship days (1–14, default 5); `confirmBy` = shipped + 14 days. Missed deadlines never move money automatically; they unlock the dispute path and the arbiter decides. User wallet keys sign only within that user's own authenticated, confirmed action; background jobs never sign with user keys. | |
| D-011 | 2026-12-03 | Deployment layout on this server (architecture §12): Docker Compose project `stebritra` with its own `postgres:16` container; ports bound to 127.0.0.1 — web `3110`, api `3111`, postgres `5442`; app served at `app.stebritra.com` until launch, landing stays at `stebritra.com`; nightly `pg_dump` to `/home/stebritra/backups/`. | Needs a Hetzner DNS record `A app` pointing to this server before deploy. |
| D-012 | 2026-12-03 | Sign-in: **email magic link + Google**; API-issued httpOnly session cookies; wallet created at first sign-in. | Apple sign-in not in MVP. |
| D-013 | 2026-12-03 | External self-custody wallets (Freighter etc. via Stellar Wallets Kit) are a **stretch goal**, chosen per account: all signatures of that account happen in the browser wallet. Scheduled for Dec 16–17 only after escrow, dispute and Gaian flows work; otherwise documented as next step. | The wallet adapter supports both server-side and client-side signing from day 1. Backend validates client-signed XDR with the same checks (§9.2). |
| D-014 | 2026-12-03 | App email (magic-link sign-in, order notifications) is sent **from this server's mail stack** as `SteBriTra <noreply@stebritra.com>` over authenticated SMTP (STARTTLS). No third-party email provider. | SMTP credentials in `/root/secrets/stebritra/smtp.env`. Bounces land in the `noreply@` mailbox. Setup notes are kept outside the public repository. |
| D-015 | 2026-12-04 | Repository layout (architecture §14) and agent organization (§15) accepted: pnpm monorepo `stebritra` (apps/web, apps/api, packages/shared, packages/stellar, e2e, docs, infra, .claude/agents); lead + stellar-dev, backend-dev, frontend-dev, reviewer; no direct pushes to main; signing/key/money changes run end-to-end on testnet before merge. | The Device Agent stays a separate repository. |
| D-016 | 2026-12-04 | The public `stebritra` repository is created on **2026-12-08** (hackathon kickoff), under `emresensoy`. | Avoids pre-kickoff code questions while Rise In has not answered. |
| D-017 | 2026-12-04 | Price quotes read the **mainnet** Reflector Forex and CEX & DEX Pulse oracles by simulation only (testnet forex lacks TRY and CLP); escrow stays on testnet. USD → USDC divides by the oracle USDC/USD price. Quotes older than 900 s are refused. | Reflector PoC 2026-12-04; no mainnet transactions. |
| D-018 | 2026-12-04 | Coding starts before kickoff (owner: pre-kickoff code is acceptable). The repository is local on the server until it is pushed; the public GitHub repo date stays as in D-016 unless the owner changes it. | Owner, 2026-12-04. |
| D-019 | 2026-12-04 | **Pivot.** The hackathon entry is a new concept, **device wallet**: the HT-M2808 gateway's ATECC608A P-256 key is the signer of a Soroban smart wallet (custom account, `secp256r1_verify`), so the gateway pays for or sells services within owner-set limits. LoRa sensors and the gateway radio work (owner). The marketplace code (identity, wallet, `packages/stellar`, deploy) stays and is reused where it fits; the marketplace product is paused. Name, repository and demo story are open. | Owner, 2026-12-04: the marketplace idea may already be built by others; wants an entry that uses the gateway and hardware signing. Chosen over sensor-backed escrow (A) and the combination (C). |
| D-020 | 2026-12-04 | Demo story for the device wallet (D-019): **"the gateway that cannot be cloned or drained"** — a machine's company card. The gateway pays its own costs in USDC from its Soroban wallet, signed by the secure element; the owner sets per-payment, daily and payee limits (shown in local currency via Reflector); a copied SD card cannot sign; over-limit or unknown-payee payments are rejected on-chain; a lost device is revoked with `rotate_key` and emptied with `withdraw`. Bonus tools: Smart Wallets + Reflector. The wallet contract will accept both P-256 (ATECC608A) and Ed25519 signers so the NXP SE050C1 board (arriving next week; Ed25519 and NXP attestation to be verified on the board) can join as a second gateway. A Trustless Work add-on is optional, only if time allows. | Owner, 2026-12-04. Chosen over pay-per-packet relay (chip signs only receipts; overlaps Helium) and cold-chain escrow (TW approver must be a G-account; close to the paused marketplace). Testnet PoC 2026-12-04 already works with the ATECC608A. |
| D-021 | 2026-12-04 | The name stays **SteBriTra** (domain, mail, site ready); the tagline changes to "Wallets for machines". The device wallet lives in the same `stebritra` repository: `contracts/device-wallet` (Soroban), `apps/web` (owner panel), `apps/api`, `device/` (gateway software). Marketplace code is removed; identity and wallet code stay for the panel. | Owner, 2026-12-04. |
| D-022 | 2026-12-04 | Demo flow: Heltec HTCC-AB02S (TTN `wl55-buton/heltec-ab02s`) button → LoRa → HT-M2808 gateway (TTN, not ChirpStack) → the gateway buys storage of the record from the SteBriTra data service, signing the USDC transfer with its ATECC608A; the service relays it (fee sponsor, x402-style) → result downlink to the Heltec screen. Long press = "hacked firmware" asking for a large payment to a stranger, rejected on-chain. Protocols: `docs/protocol/lora-payload.md`, `docs/protocol/gateway-api.md`. The owner keeps the full-scope TTN API key (`/root/secrets/stebritra/ttn.env`) and asked that it be used for everything. | Owner, 2026-12-04. Owner builds the Heltec firmware. |

## D-023 Owner panel signs with Freighter (2026-12-04)

Decision (owner): the wallet owner signs owner actions in the browser with Freighter. The server
never holds the device wallet's owner key.

- Ownership is on-chain. The panel lists the device wallets whose `info().owner` is the connected
  Freighter address. The demo wallet moves from the PoC owner key to the owner's Freighter address with
  `propose_owner` (PoC key) and `accept_owner` (signed in the panel).
- Owner actions: `set_policy`, `revoke_key`, `withdraw`, `accept_owner`. The server builds and
  simulates an unsigned transaction with the owner as source, Freighter signs, and the server
  submits it. The owner's account pays the fee. The server adds no signature.
- Limits are entered in TRY or CLP and converted to USDC with Reflector (D-017) when they are set.
  The chain stores USDC only.
- The service records rejected relay attempts, so the panel can show blocked payments next to
  paid ones.
- Rejected: custodial owner key on the server (simpler demo, but the server could drain wallets).
- 2026-12-04: custodial per-user wallet and KEK removed (owner decision).
- 2026-12-04: payments the gateway refuses at preflight (nothing signed) are shown too. The gateway
  signs `"stebritra/declined/v1:" + invoiceId + ":" + counter` with the device key (domain-separated
  from Soroban auth payloads); the service verifies it, re-runs preflight itself and stores only
  wallet policy refusals, at most 20 per wallet per hour (owner request; `gateway-api.md` §4).
- 2026-12-04: Stellar testnet RPC relay at `app.stebritra.com/rpc/testnet` for gateways whose
  network reaches Cloudflare slowly (owner decision; `docs/ops/app-host.md`).
- 2026-12-05: the `emresensoy/stebritra` GitHub repository was created **private** and `main` was pushed;
  it becomes public on 2026-12-08 as in D-016, after a fresh privacy scan (owner decision).
- 2026-12-05: the owner moved the date forward; the repository was made **public** on 2026-12-05 after a
  fresh privacy scan of the whole history (no secrets, private hosts or personal data found).

## D-024 Cash-out with Gaian (2026-12-05)

Decision (owner): the owner panel gets a Gaian cash-out, so SteBriTra also integrates a sponsor
API of the "Stellar Payments with Fystack & Gaian" track (D-002). Protocol:
`docs/protocol/cashout-api.md`.

- Flow: withdraw USDC from a device wallet to the owner's Freighter account (existing `withdraw`),
  then pay a Gaian order from that account. Gaian pays local currency to the beneficiary of a
  payment QR. Two Freighter signatures; the server holds no owner key.
- Generic QR screen (owner choice): any QR Gaian supports. Gaian pays out in VN, PH, BR, AR, PE, TH,
  ID and CO, not in Türkiye or Chile; the panel says so. The demo uses Gaian's sandbox VietQR on
  Stellar testnet: no real money moves.
- Full onboarding (owner choice): the account is proven with a Freighter `signMessage` (SEP-53)
  sign-in, then the service finds or creates the Gaian user with that account as its wallet and
  hands out Gaian's hosted KYC link. The owner's Freighter account was linked once to their
  existing KYC-approved sandbox user (2026-12-05), so the demo needs no new KYC.
- Gaian's unsigned payment is checked before the owner sees it (one USDC payment of the order
  amount to the deposit address, with the order memo and an expiry); the signed transaction must
  have the same hash. The panel also builds the USDC trustline the owner's account needs.
- No personal data is stored: only Gaian's user id and KYC status are read; orders keep amounts,
  currency, country, status and the transaction hash (table `CashoutOrder`).
- Rejected: Fystack (custodial wallets, against "SteBriTra never holds keys"); paying Gaian
  directly from the device wallet (Gaian needs a classic payment with a memo from a G-account).

## D-025 Several sensors per gateway (2026-12-05)

Decision (owner): LoRa end devices of different kinds work together. A gateway serves every sensor in
its `TTN_DEVICE_IDS`, and its wallet pays for every sensor on its `ttnDeviceIds` list in the service
(`device:register --ttn a,b`). Presses, counters, de-duplication and downlinks are per TTN end device;
a new devAddr of a device starts a new session like a smaller fCnt. Fleet arbitration is unchanged:
per uplink, among fleet gateways only. First second sensor: `nucleo-wl55-b3` (NUCLEO-WL55JC1).

## D-026 Fleet in the service, one payment per press, reception in the panel (2026-12-05)

Decision (owner): with a third gateway (a reused Helium miner, "Gateway Bobcat") the fleet list in
every `gateway.env` was fragile. Changing it meant stopping all daemons together, and one daemon
that could not be reached (a dropped tunnel) blocked the change.

- Fleet membership moves to the service: `Device.ttnGatewayId` (`device:register --gateway`). Daemons
  read `GET /v1/fleet` at start and every minute. The fleet of a sensor is every registered wallet
  serving it with a gateway id. `TTN_GATEWAY_ID` / `FLEET_GATEWAY_IDS` are refused at start.
- The service pays a press at most once, whatever the daemons decide. A press is
  `ttnDeviceId | counter | receivedAt` (TTN's receive time, identical in every daemon's copy of the
  uplink; a sensor reboot restarts the counter, not the time). An invoice claims the press when it is
  marked pending (unique `Invoice.pressKey`) and frees it on reopen. A second claim gets 409
  `duplicate_press` before anything is sent, and that daemon stays silent on the radio, so the
  payer's downlink is not replaced.
- The paying gateway sends the uplink's receivers with the record (`reception`). The owner panel shows
  them under each payment: fleet gateways by wallet name with RSSI, the payer marked, other gateways
  only counted (their TTN ids are not published).

## D-027 Device-signed quotes and security review fixes (2026-12-05)

The owner asked for the site to be tested against every kind of attack, then for all open items to
be fixed. A code review (sign-in, payments, cash-out, web and hosting) and harmless live checks
found no critical or high issue. Decisions:
- **Quotes are signed by the device.** Wallet ids are public, so anonymous quotes could expire a
  wallet's open invoices (at most 20) between the gateway's quote and its relay. The quote request
  now carries `issuedAt` and the device's signature (`stebritra/quote/v1:…`, see
  `docs/protocol/gateway-api.md` §1), checked within 60 s and used once. The clone attempt script
  now stops at the quote (400 `bad_signature`).
- Unpaid invoices are deleted a day after they expired.
- Without an invoice the relay only answers refusals; a payment the wallet would allow is not
  sponsored (400 `invoice_required`). A resent entry's refusal is recorded once.
- The RPC relay `/rpc/testnet` needs the gateway header `X-Stebritra-Rpc` (a shared token in
  `/root/secrets/stebritra/rpc-relay.env` and the gateways' env, `STELLAR_RPC_TOKEN`).
- Sign-in: the confirm page shows the full email; a global cap on sign-in mail; an email sign-in
  unlinks a Google account that was linked while Google was not authoritative for the address
  (`User.googleLinkAuthoritative = false`) and ends its sessions.
- Cash-out: domain line and single use for the sign-in challenge, order amount = accepted quote,
  payment validity at most 24 h, no payment for an order Gaian ended.
- Hosting: HSTS, `frame-ancestors 'none'`, nosniff, no version banners; services see only this
  project under /home.

