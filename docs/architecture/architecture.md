# SteBriTra — Architecture (v0.2, 2026-12-04)

SteBriTra gives a machine its own wallet on Stellar. The device key lives in a secure element, the
wallet is a Soroban smart account, and the owner's limits are enforced by the chain. This document
describes the current system. Earlier drafts (an escrow marketplace with platform-managed user
wallets) are in the git history and in `docs/decisions` (D-019 to D-023 record the change).

Testnet only. Not audited.

## 1. Components

| Component | Path | Runs on | Role |
|---|---|---|---|
| Device wallet contract | `contracts/device-wallet` | Stellar (Soroban) | Smart account. `__check_auth` verifies the device signature (P-256 via `secp256r1_verify`, or Ed25519) and enforces the owner's policy: per-payment cap, daily budget (UTC day), payee allow-list (≤ 20). Owner functions: `set_policy`, `revoke_key`, `rotate_key`, `withdraw`, `propose_owner`/`accept_owner`, `upgrade`. Read-only: `info`, `key`, `preflight`. |
| Gateway daemon | `device/gateway` | LoRa gateway (HT-M2808, ATECC608A) | Reads sensor uplinks from The Things Network (MQTT), buys data storage for each reading, has the secure element sign the Soroban authorization payload, sends it to the relay, and answers the sensor with a LoRa downlink. |
| API | `apps/api` (NestJS) | SteBriTra server | Data hub (`/v1/data/quote`, `/v1/relay`, `/v1/data/declined`, `/v1/data`), owner API (`/v1/owner/*`, `/v1/wallets/*`, `/v1/fx`), sign-in (email link, Google), audit log, email outbox. |
| Web | `apps/web` (Next.js) | SteBriTra server | Owner panel (`/panel`, Freighter) and sign-in pages. |
| Shared packages | `packages/stellar`, `packages/shared` | API, web | Reflector price reads (TRY/CLP → USDC), money helpers. |
| Database | PostgreSQL (Prisma) | SteBriTra server | Devices, invoices, data records, relay attempts, users, sessions, audit log, email outbox. No keys. |

## 2. Payment flow (one sensor reading)

1. The sensor sends a reading over LoRa (FPort 10, `docs/protocol/lora-payload.md`). TTN delivers it
   to the gateway daemon over MQTT. Several gateways can serve one sensor: each daemon gets the same
   uplink, and only the gateway that received it with the strongest signal pays, from its own wallet.
2. The gateway asks the data hub for a quote (`POST /v1/data/quote`): invoice id, payee, USDC token,
   amount, 5-minute expiry. It refuses quotes over its own maximum or for another token.
3. The gateway calls the wallet's `preflight(payee, amount)` by simulation. If the policy would
   refuse the payment, no payment is signed and the sensor gets the reason. After the downlink the
   gateway reports the refusal (`POST /v1/data/declined`, signed by the device), and the service
   re-checks it with its own preflight simulation before showing it as blocked in the owner panel.
4. A recording simulation of `token.transfer(wallet, payee, amount)` yields the authorization entry.
   The gateway checks that it is exactly that one transfer, sets a short expiration (≈ 60 ledgers),
   and computes the SHA-256 authorization payload locally.
5. The secure element signs the payload (P-256, normalized to low-S). The key never leaves the chip.
6. `POST /v1/relay` (`docs/protocol/gateway-api.md`): the service validates the entry (one transfer
   from a registered wallet on the configured token, no sub-invocations, bounded expiration, matching
   invoice), verifies the signature against the registered device key, runs an enforcing
   simulation and submits the transaction from its relayer account. The relayer pays the network
   fee; the device holds no XLM.
7. On chain, the wallet's `__check_auth` verifies the signature and the policy. The result goes back
   to the sensor as a LoRa downlink (FPort 11) and appears in the owner panel.

## 3. Owner flow

The owner signs with Freighter in the browser (D-023). The server never holds an owner key and adds
no signature.

1. The panel lists the wallets whose on-chain owner is the connected address (read by simulation).
2. For an action (limits, payees, revoke or restore the device key, withdraw, accept ownership) the
   API builds and simulates an unsigned transaction with the owner as source (`POST /v1/owner/tx`).
3. Freighter signs it. The API checks that the signed transaction is exactly one allowed owner call
   on a registered wallet and submits it (`POST /v1/owner/submit`). The owner pays the fee.
4. Limits are entered in TRY, CLP or USDC. Local amounts are converted to USDC with the Reflector
   oracle at the time they are set; the chain stores USDC only.

## 4. Who enforces what

| Rule | Enforced by |
|---|---|
| Only the device key can authorize a payment | wallet contract (`__check_auth`) |
| Only `transfer` on the wallet's token, from the wallet | wallet contract |
| Payee allow-list, per-payment cap, daily budget | wallet contract |
| Limits, payees, key revoke/restore, withdraw, ownership | wallet contract, owner signature only |
| Invoice matching, rate limits, early signature check, fee caps | SteBriTra service (convenience and abuse protection, not the security boundary) |
| Quote sanity, preflight before signing, exact-entry check | gateway daemon |

Threat cases covered in the demo (`docs/demo/2026-12-04-first-hardware-run.md`):

- **Hacked gateway software** asks the chip to sign a large transfer to an unknown address: the chain
  rejects it (`PayeeNotAllowed`).
- **Copied SD card** without the chip: the service rejects the signature (`bad_signature`); submitted
  directly, the chain rejects it (`Error(Auth, InvalidAction)`).
- **Stolen device**: the owner revokes the device key and withdraws the funds from the panel.

Known limits: the daily budget resets at 00:00 UTC, so up to twice the daily limit can be spent
around midnight; the ATECC608A has no manufacturer attestation of the key (the NXP SE050 has one);
the relay sees every payment the device makes.

## 5. Deployment

- One server: nginx (TLS) serves the landing page and proxies `app.stebritra.com` to the web app and
  the API (`/api/*`, prefix stripped). The API, a background worker (email outbox) and the web app run
  as systemd services under an unprivileged user (`infra/systemd`, `infra/deploy.sh`,
  `docs/ops/app-host.md`). Secrets are loaded from root-only env files outside the repository.
- The gateway daemon runs as a systemd service on the LoRa gateway under an unprivileged user with
  access to the I2C bus only (`device/gateway/systemd`).
- Network: Stellar testnet (Soroban RPC), Reflector on mainnet for prices (read-only simulation),
  The Things Network (EU1) for LoRaWAN.

## 6. Repository layout

| Path | Contents |
|---|---|
| `contracts/` | Soroban contracts (`device-wallet`) |
| `device/gateway/` | Gateway daemon, systemd unit, clone-attempt demo script |
| `apps/api/` | NestJS API and worker, Prisma schema and migrations |
| `apps/web/` | Next.js owner panel and sign-in |
| `packages/` | Shared TypeScript packages |
| `docs/protocol/` | LoRa payloads, gateway API, owner API, TTN formatter |
| `docs/decisions/`, `docs/adr/` | Decision log and ADRs (history included) |
| `docs/demo/`, `docs/research/` | Demo evidence, research and proofs of concept |
| `infra/` | Deployment scripts and systemd units |
