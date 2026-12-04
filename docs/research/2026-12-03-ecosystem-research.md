# Ecosystem Research — 2026-12-03

Status: research notes (Phase 1). Nothing here is a decision.
Legend: **[V]** verified on the cited source · **[I]** inferred from verified facts · **[U]** unverified / not found.

## 1. Hackathon "Build Your Bridge"

Sources: https://www.risein.com/programs/build-your-bridge-hackathon (A),
https://demo.stellarpassport.xyz/hackathons/build-your-bridge-hackathon (B, primary),
API: https://demo.stellarpassport.xyz/api/hackathons/build-your-bridge-hackathon

- [V] Organizer on Passport: Stellar Chile. Status `registration_open`, 131 participants (2026-12-03).
- [V] Main track "Build your Bridge": $1,100 USDC ($600/$300/$200). Themes (Payments & Remittances, DeFi & Savings, Open/Builder Tools) are areas inside one track, not separate prize tracks.
- [V] Sponsor track "Stellar Payments with Fystack & Gaian": $400 USDC ($250/$150). "Your project must integrate at least one of these APIs."
- [V] Bonus: "Using two or more ecosystem tools (Reflector, Trustless Work, Passkey Kit / Smart Wallets, ZK on Soroban) earns a bonus." How the bonus is applied: [U]. Fystack/Gaian are not in the bonus list.
- [U] Entering both tracks: no written rule. Passport submission stores a single `track_id` per team submission [I: one track per submission]. Ask organizers.
- [U] Pre-existing work / repo creation date / commit history rules: not found.
- [V] Submission opens 2026-12-08T13:00Z, deadline 2026-12-21T02:59Z (Dec 20 23:59 Chile). Rise In header shows "End date Dec 23" (discrepancy).
- [V] Eligibility: every member needs own Stellar Passport builder profile with GitHub connected (else auto-disqualified); repo public and linked on Passport.
- [V] Required form fields: project name, repository URL, "What does it do?", "How does it use Stellar?", builder profile URL. Optional: live demo, demo video ("Two to four minutes… Most judges watch this first").
- [V] Recommendations (not rules): working demo, clear README, real problem.
- [U] README language, testnet/mainnet, deployed contract, AI tool usage: no rules found.
- [V] Team 1–5 members, solo allowed.
- [V] Judges: Stellar Chile, Rise In, SDF, Trustless Work. Criteria/weights not published.

## 2. Stellar brand policy

Source: https://stellar.org/brand-policy (effective 2025-01-21)

- [V] Allowed: "Powered by Stellar" / "Built on Stellar".
- [V] Required disclaimer: "This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation." and "'Stellar' is a trademark of the Stellar Development Foundation."
- [V] Prohibited without SDF written consent: Brand Assets in any product/trade/domain/social account name; implying SDF endorsement. Logo unaltered, not most prominent.
- [I] "Stebritra" is fine. Tagline "Stellar Bridge for Trade" risks reading as part of the product name. Contact: trademark@stellar.org.

## 3. Trustless Work (TW)

Docs: https://docs.trustlesswork.com

- [V] V1 (production): `https://api.trustlesswork.com` (mainnet), `https://dev.api.trustlesswork.com` (testnet). 50 req / 60 s. One address per role. Only Approver or Service Provider can open a dispute.
- [V] V2 Core API: Beta, testnet only, not externally audited, `https://beta.api.trustlesswork.com`. Mainnet Core API not public. V1/V2 keys and endpoints not interchangeable.
- [V] Escrow types: single-release (one amount, one receiver, milestones gate one payout), multi-release (per-milestone amount/receiver/approval/dispute).
- [V] V2 roles: Service Providers, Approvers, Release Signers, Dispute Resolvers, Observers (up to 5 addresses each, `approvalsTarget`); Admin, Platform, Receiver single. Funder has no role.
- [V] Separation: Admin distinct from all roles; Dispute Resolver cannot overlap Approver, Service Provider, Release Signer, Platform, Receiver.
- [V] Signers: fund = any holder; change milestone status/evidence = Service Provider; approve = Approver; release = Release Signer (all approved, no open dispute); open dispute = any role except resolver (V2); resolve = Dispute Resolver; withdraw remaining = Dispute Resolver; update = Admin (milestones frozen while funded).
- [V] "The API never signs anything": build endpoint returns `unsignedXdr` → sign locally (exactly as returned) → `POST /stellar/send-transaction`.
- [V] SDK types annotate roles as "G… wallets"; error `TOKEN_ACCOUNT_NOT_CLASSIC`; deploy checks receiver (and platform if fee > 0) trustlines. [U] C-address (smart wallet) roles — likely blocked by API checks. Passkeys: "We are figuring out how this can work with passkeys".
- [V] Fees: `platformFee` percent (bps on-chain) to `platform` address; TW protocol fee 0.30% on-chain at settlement (`TRUSTLESS_WORK_FEE_BPS = 30`). Both fees also apply on dispute resolution (including refunds to buyer) and withdraw-remaining. Testnet free.
- [V] Disputes: reason ≤ 500 chars on-chain; resolver distributes address→amount (sum = full balance in single-release) → partial refunds possible. [U] whether distribution addresses are restricted to escrow participants.
- [V] No on-chain timeouts / deadlines / auto-release / cancel. Refund only via dispute + resolver.
- [V] Assets: any Stellar asset (SAC contractId or code+issuer). USDC testnet issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, mainnet `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`. Funder needs trustline.
- [V] Auth: `x-api-key: <id>.<secret>` or wallet JWT; keys from https://backoffice.trustlesswork.com (shown once). Mainnet keys "post-audit".
- [V] npm: `@trustless-work/escrow` (React, 3.0.5 / 5.0.0-beta.3 for V2), `@trustless-work/escrow-js`, `@trustless-work/blocks`. Indexer: `GET /escrows?participant=G…&role=…`, `/escrows/{id}/events`, `POST /graphql`. No webhooks; read model eventually consistent (`STELLAR_TX_SUBMITTED_INDEXER_LAGGING`).
- [V] Audit: Runtime Verification, Aug–Sep 2025, 19 critical/high findings; remediation status [U]. V2 unaudited. Contract repo has no license on GitHub; SDKs MIT.
- [V] Evidence ≤ 500 chars (URL/hash), status ≤ 50 chars.

## 4. Fystack

Docs: https://docs.fystack.io/

- [V] MPC wallet API, treasury, policy engine, Checkout (`POST /checkouts` → hosted URL). Managed or self-hosted; MPC engine `mpcium` open source (Apache-2.0).
- [V] Marketing lists Stellar; hosted API docs (networks, Web3 Sign) do NOT list Stellar; no "stellar/soroban/xdr" in llms-full.txt. Web3 Sign is EVM/Solana only.
- [V] `fystack/stellar-wallet`: reference Stellar wallet on mpcium, "Unaudited — testnet only"; payments, trustlines, DEX swap; signs tx hash. No Soroban/arbitrary XDR mention. 2026-11-21 blog: production via demo request.
- [V] Auth: `ACCESS-API-KEY`, `ACCESS-TIMESTAMP`, `ACCESS-SIGN` (HMAC-SHA256 or Ed25519). Sandbox `https://api.enterprise-sandbox.fystack.io/api/v1`. Webhooks Ed25519 `x-webhook-signature`.
- [V] Pricing: Basic free; "Sandbox / testnet access" from Pro ($199/mo) or by contact.
- [U] Stellar on Fystack Cloud/sandbox, Stellar XDR signing, hackathon access. → Ask Fystack.

## 5. Gaian

Docs: https://developer.gaian.network/v2/introduction

- [V] Crypto→fiat only: local QR (VietQR, PIX, …), bank transfer, cards. Countries: VN, PH, BR, AR, PE, TH, ID, CO. Turkey not served. No fiat→crypto on-ramp documented.
- [V] Stellar: chainId `148`, USDC; returns unsigned XDR to pay a shared deposit address with `MEMO_TEXT`; expires at `expiresAt`.
- [V] Mandatory KYC (Didit). HMAC auth `X-Gaian-Key/Signature/Timestamp`; keys self-serve at https://client-admin.gaian.network/. Webhooks `order.status.updated`. SDK `@gaian-network/sdk`.
- [V] Sandbox `https://sandbox.gaian.network` documents Ethereum Sepolia; bank transfer production-only. A Stellar dev meeting (https://developers.stellar.org/meetings/2026/06/25) described Gaian as mainnet-only. [U] Stellar testnet in sandbox.
- [I] Fits seller cash-out, not buyer fiat payment.

## 6. Passkey Kit / Smart wallets

- [V] `kalepail/passkey-kit` archived 2026-07-31 → https://github.com/stellar/passkey-kit. "Unaudited software"; excluded from SDF bug bounty.
- [V] Launchtube discontinued → OpenZeppelin Relayer "Channels" (testnet `https://channels.openzeppelin.com/testnet`, free fair use; `submitTransaction({xdr})` wraps in fee bump).
- [V] Stellar docs recommend `smart-account-kit` (OpenZeppelin Smart Accounts, audited v0.7.0 RC) for new projects; contract accounts cannot pay own fees; exchanges do not support transfers from contracts.
- [V] C-addresses hold USDC via SAC without trustline.
- [I] C-address cannot sign a classic tx envelope → TW's unsigned XDR is not directly signable by a passkey wallet.

## 7. Reflector

- [V] Testnet contracts: DEX `CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP`, CEX&DEX `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, Forex `CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`. SEP-40 interface. Pulse reads free (5 min).
- [V] 2026-12-04 PoC: testnet forex 9 assets (no TRY/CLP), mainnet forex 24 (incl. TRY, CLP); both fresh (5 min). See `2026-12-04-poc-reflector.md`.

## 8. Stellar costs, ZK, SEPs

- [V] Base fee 100 stroops; Soroban fee = resource + inclusion (simulate for exact). Reserves: 1 XLM account min, +0.5 XLM per trustline; sponsored reserves possible.
- [V] Testnet: Friendbot XLM, Circle faucet USDC (1/24 h).
- [V] ZK: BLS12-381 (P22), BN254 + Poseidon (P25), BN254 MSM (P26, mainnet 2026-05-06). Building blocks only; examples "P25 Preview".
- [V] Ramps: SEP-24/6/31/38; SEP-10 auth (G), SEP-45 auth (C). [I] Few anchors support SEP-45.

## Open questions to external parties

1. Organizers: one project in main + sponsor track? Pre-kickoff code allowed? Bonus mechanics?
2. Fystack: Stellar enabled on Cloud/sandbox? Sign arbitrary Stellar XDR / raw hash? Hackathon sandbox access?
3. Trustless Work: C-address roles supported? Resolver distribution limited to participants? V2 mainnet timeline? Audit remediation status?
4. Gaian: Stellar testnet in sandbox?

## 9. Gaian sandbox probe (2026-12-03, verified by running code)

- Self-serve key from https://client-admin.gaian.network/ works against `https://sandbox.gaian.network` (`GET /api/v2/exchange-rate` → 200). Key format here is `gaian_…` (not `gaian_pub_…` as in docs).
- Docs vs. reality:
  - `X-Request-ID` is required: sandbox returns 400 "missing required header: X-Request-ID". Docs call it optional.
  - Signature must be base64 with `+/` replaced by `-_` and **keeping `=` padding**, as `@gaian-network/sdk@2.0.0` `sign()` does. The docs' "no padding" recipe fails with 401 "Signature verification failed".
- Sandbox indicative USDC rates are available for VN, PH, BR, TH, ID, AR, PE, BO, CO. BO is not in the docs' country table.
- [U] Stellar (chainId 148) in sandbox is still unverified. Testing it needs user creation + KYC + quote.
- Stellar sandbox probe (`poc/gaian-stellar.mjs`). Nothing was signed or ordered.
  - `POST /api/v2/users` → 200. `POST /users/{id}/wallets {address: G…, chain: "stellar"}` → 200, primary wallet.
  - `POST /users/{id}/kyc-url` → hosted Didit session URL.
  - `POST /api/v2/quote` with VietQR sample, `chainId: 148`, `settlementCurrency: USDC`, `fromAddress: G…` → 403 `NATIONALITY_REQUIRED` ("KYC nationality is required to transact"). Chain and address validation passed. For contrast, `chainId: 1` with a G-address → 400 "source wallet is not a valid address for chainId 1".
  - [I] The sandbox accepts Stellar at the validation layer. A full quote/order still needs a KYC'd user. [U] Test KYC profiles for sandbox (asked Gaian by email).
- **Stellar testnet works on the Gaian sandbox (verified 2026-12-03, `poc/gaian-order.mjs`).** After the owner completed the hosted Didit KYC on the sandbox user (`kycStatus: APPROVED`, all 8 markets `APPROVED`):
  - `POST /api/v2/quote` with VietQR sample, 100,000 VND, `chainId 148` → 200. Settlement 4.0689789 USDC; `minimumFeeUsd` 0.19 (≈5%), `protocolFeeUsd` 0.
  - `POST /api/v2/orders` → 200, `awaiting_deposit`. `depositAddress` `GCE3JK7N6WXBDEHGL3NCNPWAW7CWKFTZRIBQG4BFPHXAS6WIST2PWRUD` exists on **testnet** (404 on mainnet). Token is Circle **testnet** USDC (`GBBD47…`). Memo is set; expiry ≈3 min after order.
  - The decoded `encodedTransaction` is a classic `payment` op (USDC to the deposit address) with source = our G-account and a `MEMO_TEXT`. It can be signed by any G-account key. Not signed in this test.
  - [I] The sandbox QR beneficiary is a test VietQR, so a sandbox payout is simulated. A real fiat payout needs production.
- **End-to-end Gaian payout on Stellar testnet completed (2026-12-03, `poc/gaian-pay.mjs`):**
  1. Quote → order.
  2. Validate the XDR before signing: source, single payment op, destination = `depositAddress`, asset = testnet USDC, amount = `settlementAmount`, text memo = order `memo`.
  3. Sign with the PoC seller key and submit to Horizon testnet. Tx `10a61cb786656db5f62b4dc685bf3f2989378d3c8d888fe22011f9b42675a4e1`.
  4. `POST /orders/{id}/verify` → `verified and dispatched`.
  5. Order status `10 completed` within ~10 s. Seller paid 4.0689789 testnet USDC.
  - Notes:
    - stellar-sdk 17 returns a text memo as bytes; decode before comparing.
    - One transient 401 "Signature verification failed" occurred on an otherwise identical request; a retry succeeded. Production code needs retry with a fresh timestamp.
    - The first poll right after verify returned no `status`.
