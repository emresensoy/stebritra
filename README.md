# SteBriTra — Wallets for machines

A machine gets its own Soroban smart wallet on Stellar. The demo machine is a LoRaWAN gateway
(Heltec HT-M2808) with an ATECC608A secure element: its P-256 key lives only in the chip and is the
wallet's signer. The gateway pays for its own costs in USDC (here: 0.05 USDC to store each sensor
reading), and a relay sponsors the network fee, so the device never holds XLM.

The owner sets limits in local currency (TRY or CLP, converted to USDC with the Reflector oracle):
a cap per payment, a cap per day and a list of allowed payees. The wallet enforces them in its own
`__check_auth`, so hacked gateway software or a copied SD card cannot drain it. The owner manages
the wallet from a non-custodial panel with Freighter; the server never holds owner keys.

The owner can also cash out: USDC withdrawn from a machine's wallet is paid out as local currency
through [Gaian](https://gaian.network/) to the beneficiary of a payment QR, signed in Freighter
(Gaian sandbox on testnet).

Built for the Stellar "Build Your Bridge" hackathon (Rise In, Chile and Türkiye).
**Stellar testnet only. Not audited.**

[![SteBriTra demo video (2:30)](https://img.youtube.com/vi/FUDSZvGoj7E/maxresdefault.jpg)](https://youtu.be/FUDSZvGoj7E)

- Demo video (2:30): https://youtu.be/FUDSZvGoj7E
- Website: https://stebritra.com
- Owner panel: https://app.stebritra.com/panel
- Demo wallet contract:
  [`CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT`](https://stellar.expert/explorer/testnet/contract/CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT)

## Why

Machines buy storage, data and connectivity in tiny amounts, all day. A software key on the device
can be copied with the SD card, and compromised software spends whatever it can reach. SteBriTra
splits the problem in two:

- **the key** never leaves the secure element, so a clone cannot sign;
- **the limits** live in the wallet contract, so even the real chip, driven by hacked software,
  can only sign payments the owner allows.

Neither is enough alone. We found no prior project that uses a secure-element P-256 key directly as
a Soroban smart-account signer; OpenZeppelin smart accounts and Passkey Kit support P-256 only
through WebAuthn passkeys, plus Ed25519
([research notes](docs/research/2026-12-04-device-wallet-research.md)).

## Demo (testnet, real hardware)

Heltec HTCC-AB02S LoRa button → HT-M2808 gateway (ATECC608A) → The Things Network → gateway daemon
→ SteBriTra relay → Stellar testnet. Wallet policy: 1 USDC per payment, 5 USDC per day, payees =
the data service only. Full log: [docs/demo/2026-12-04-first-hardware-run.md](docs/demo/2026-12-04-first-hardware-run.md).

| Scene | What happens | Result | Evidence |
|---|---|---|---|
| 1. Paid storage | Short press. The gateway buys storage of the reading for 0.05 USDC; the chip signs, the relay submits. | `PAID 0.050 USDC` on the device screen | [882a705d…](https://stellar.expert/explorer/testnet/tx/882a705d2f81859f97d80a1272160a9242d39be2d715a92e75ae59de9909003f), [3da4ce61…](https://stellar.expert/explorer/testnet/tx/3da4ce61f0668bf57c9b84dacd1c0c45a80523908fae4b118d489a6530723143) |
| 2. "Hacked firmware" | Long press. The real chip signs 50 USDC to an address that is not on the payee list. | `REJECTED: PAYEE NOT ALLOWED` | The wallet's `__check_auth` fails with `PayeeNotAllowed` in the relay's enforcing simulation; nothing is submitted; attacker balance stays 0. Shown as "blocked" in the panel. |
| 3. Cloned gateway | The gateway's software and config are copied to another machine, which signs with its own P-256 key. | Both attempts rejected | Through the service: `400 invalid_entry / bad_signature`. Around the service, with its own fee account: enforcing simulation fails with `Error(Auth, InvalidAction)`; nothing submitted. Script: [`device/gateway/scripts/clone-attempt.ts`](device/gateway/scripts/clone-attempt.ts). |

Timings: button press → paid ≈ 6 s; chip signature ≈ 0.3 s (274–323 ms). Each payment cost the fee
sponsor 0.0012930 XLM.

## Architecture

```mermaid
flowchart LR
  S["LoRa sensor<br/>(Heltec button)"] -- "LoRa uplink<br/>(via TTN)" --> G
  subgraph G["Gateway (HT-M2808)"]
    D["stebritra-gateway<br/>daemon"] -- "sign SHA-256 digest" --> SE["ATECC608A<br/>P-256 key"]
  end
  G -- "quote, signed auth entry" --> R["SteBriTra API<br/>data service + relay<br/>(fee sponsor)"]
  R -- "invokeHostFunction<br/>(relay pays fee)" --> W["Device wallet<br/>(Soroban custom account)<br/>__check_auth: key + limits"]
  W -- "USDC transfer" --> P["Payee<br/>(data service)"]
  R -. "LoRa downlink: result" .-> S
  O["Owner<br/>(Freighter)"] -- "signs owner tx" --> PN["Owner panel<br/>app.stebritra.com/panel"]
  PN -- "unsigned tx / signed tx" --> R
  R -- "submit (owner pays fee)" --> W
  RF["Reflector oracle<br/>TRY/CLP → USD → USDC"] -. "rates" .-> R
  R -- "quote, order, verify<br/>(API keys on the server)" --> GA["Gaian (sandbox)<br/>USDC → local currency"]
  O -- "USDC payment of a Gaian order<br/>(signed in Freighter)" --> GA
```

The result travels back to the sensor through the gateway daemon and TTN as an 11-byte LoRa downlink.

## Repository layout

```
contracts/device-wallet  Soroban smart wallet: custom account, P-256 or Ed25519 device key, owner limits
device/gateway           gateway daemon for the HT-M2808 (own npm package, not in the pnpm workspace)
apps/api                 NestJS API + worker (PostgreSQL, Prisma): data service and relay (/v1/data, /v1/relay),
                         owner panel API (/v1/owner, /v1/wallets, /v1/fx), Gaian cash-out (/v1/cashout), sign-in
apps/web                 Next.js owner panel (/panel, signs with Freighter)
packages/shared          money and currency helpers
packages/stellar         Reflector price client
infra                    docker-compose (PostgreSQL 16), systemd units, deploy script
docs/protocol            gateway API, LoRa payload and owner API specifications
docs/demo                hardware run logs
docs/decisions           decision log
docs/research            research notes
```

The chip CLI the daemon calls (`stebritra-hw sign-digest`, a read/sign-only tool for the ATECC608A)
comes from the separate SteBriTra Device Agent project and is not part of this repository.
SteBriTra started as an escrow marketplace; that product was dropped and its code removed. Its
design is kept in `docs/architecture/` and `docs/adr/`.

## How it works

### Device payment (per reading)

Protocol: [docs/protocol/gateway-api.md](docs/protocol/gateway-api.md),
[docs/protocol/lora-payload.md](docs/protocol/lora-payload.md).

1. **Quote.** The gateway asks the data service the price of storing the reading:
   `POST /v1/data/quote` → invoice (payee, USDC token, 0.05 USDC, 5-minute expiry). The gateway
   refuses quotes above its own cap.
2. **Preflight.** The gateway simulates the wallet's `preflight(payTo, amount)`. A rejection
   (over a limit, unknown payee, revoked key) goes straight to the device screen; nothing is signed.
3. **Recording simulation.** The gateway simulates `transfer(wallet, payTo, amount)` on the USDC SAC
   and takes the Soroban authorization entry it returns. It must match the expected transfer exactly.
4. **Chip signature.** The ATECC608A signs the entry's SHA-256 authorization payload with ECDSA P-256.
   The gateway normalizes the signature to low-S (Soroban rejects high-S) and attaches raw `r‖s`.
5. **Relay checks.** `POST /v1/relay` with the entry, invoice and record. The relay validates the
   entry offline (only one `transfer` from the wallet on the configured USDC token, no
   sub-invocations), verifies the signature off-chain against the registered device key, matches it
   to the invoice and checks the signature expiry.
6. **Enforcing simulation.** The relay simulates the transaction with the signed entry; the wallet's
   `__check_auth` runs. Failures are mapped to a reason (`PayeeNotAllowed`, `OverPerTxLimit`, …) and
   stored as a blocked attempt.
7. **Submit.** The relay builds the transaction from its own account (fee sponsor, x402-style),
   submits it, stores the record with the tx hash and answers the gateway. The gateway sends the
   result to the sensor as a LoRa downlink.

### Owner actions

Protocol: [docs/protocol/owner-api.md](docs/protocol/owner-api.md).

1. The owner connects Freighter (testnet) in the panel. The panel lists the registered wallets whose
   on-chain `owner` is that address.
2. Limits are entered in TRY or CLP and converted to USDC with Reflector when they are set. The chain
   stores USDC only. (Testnet Reflector has no TRY or CLP, so prices come from the mainnet oracles,
   read by simulation only.)
3. `POST /v1/owner/tx` builds and simulates an **unsigned** transaction with the owner as source:
   `set_policy`, `revoke_key`, `restore_key` (`rotate_key` back to the registered device key),
   `withdraw` or `accept_owner`.
4. Freighter signs it in the browser; `POST /v1/owner/submit` checks its shape and submits it. The
   owner's account pays the fee. The server adds no signature and holds no owner key.

### Cash-out with Gaian

Protocol: [docs/protocol/cashout-api.md](docs/protocol/cashout-api.md), decision D-024.

1. The owner withdraws USDC from a device wallet to their Freighter account (above).
2. In the panel's cash-out card the owner signs a short sign-in text in Freighter (SEP-53
   `signMessage`), which proves the account. Then the panel can enable USDC on the account (a
   `changeTrust` the owner signs) and link a Gaian user, with Gaian's hosted KYC page if needed.
3. The owner pastes a payment QR and the local amount. Gaian quotes the USDC to pay, fee included.
4. On confirmation the service places the Gaian order and checks Gaian's unsigned transaction: one
   USDC payment of the order amount to the order's deposit address, with the order memo and an
   expiry. Freighter signs it; the service submits it (the signed transaction must have the checked
   hash) and asks Gaian to verify it. Gaian then pays the beneficiary.

Gaian pays out in VN, PH, BR, AR, PE, TH, ID and CO, not yet in Türkiye or Chile. On the sandbox the
beneficiary is Gaian's test VietQR, so no real money moves. The service stores no personal data:
only Gaian's user id and KYC status are read, and orders keep amounts, status and the transaction
hash.

## Security model

| | Enforced by |
|---|---|
| Only the device key can authorize a device payment (`secp256r1_verify` / `ed25519_verify`) | wallet contract |
| A device may only call `transfer` on the wallet's token, from the wallet | wallet contract |
| Payee allow-list, per-payment cap, daily cap (UTC day) | wallet contract |
| Limits, payees, key rotation/revocation, withdrawal, upgrade, ownership hand-over: owner only | wallet contract (`owner.require_auth()`) |
| Early signature check, invoice matching, signature expiry window, rate limits, fee cap | SteBriTra service (saves fees and gives clear errors; not a security boundary) |
| Cash-out: only the account owner's signature moves its USDC; Gaian's transaction is checked before signing | Freighter signature (owner); SteBriTra service checks the payment and binds Gaian user, KYC link and orders to a signed sign-in |

Threat cases:

- **Copied SD card / cloned gateway:** has no chip key; its signatures fail in `__check_auth`
  (scene 3). Without the chip, the daemon refuses to start.
- **Hacked gateway software:** can make the chip sign anything, but the wallet only pays allowed
  payees within the caps (scene 2). The damage is capped at the daily limit, not zero.
- **Stolen or lost device:** the owner calls `revoke_key` (every device payment then fails with
  `KeyRevoked`) and `withdraw`s the balance. After a compromise, rotate to a **new** key: entries the
  old key pre-signed become valid again if the same key returns.
- **Compromised SteBriTra server:** holds no owner key and no device key, so it cannot move funds on
  its own. It can refuse to relay, and it could offer the owner a bad transaction to sign; Freighter
  shows every owner transaction before it is signed. A device payment needs a chip signature, and the
  chain checks the limits regardless of who submits.
- **Replay or tampering by a submitter:** a signed entry covers one exact transfer (token, payee,
  amount), carries a nonce and an expiry ledger, and still counts against the daily cap when it lands.

Known limits: a generic ATECC608A has no vendor attestation certificate, so "the key is in hardware"
rests on our own provisioning record (the NXP SE050 board is meant to fix that). The daily budget
resets at 00:00 UTC, so up to twice the daily limit can leave around midnight.

## Running locally

Requires Node 24 and pnpm (`corepack pnpm`); Rust with the `wasm32v1-none` target and
`stellar-cli` 30 for the contract.

```sh
# Wallet contract
cd contracts
cargo test
stellar contract build --manifest-path device-wallet/Cargo.toml

# Gateway daemon (own npm package; tests use fakes for MQTT, RPC, service and chip)
cd device/gateway
npm ci
npm test
npm run typecheck

# API and owner panel (pnpm workspace). Prisma reads DATABASE_URL even to generate the client,
# so point it at your own PostgreSQL 16 first.
export DATABASE_URL=postgresql://user:password@127.0.0.1:5432/stebritra
corepack pnpm install
corepack pnpm build
corepack pnpm typecheck && corepack pnpm test
corepack pnpm --filter @stebritra/api db:deploy
corepack pnpm --filter @stebritra/api start:prod   # API on 127.0.0.1:3111
corepack pnpm --filter @stebritra/web dev          # panel on http://127.0.0.1:3110/panel, proxies /api
```

The relay needs a funded testnet fee account (`RELAYER_SECRET`) and a data service account
(`DATAHUB_ACCOUNT`); without them `/v1/relay` and `/v1/data/quote` answer 503. Cash-out needs Gaian
sandbox API keys (`GAIAN_API_KEY`, `GAIAN_API_SECRET`); without them the Gaian routes answer 503. Settings are listed in
`apps/api/src/config.ts`. Live testnet tests and device deployment are described in
[apps/api/README.md](apps/api/README.md), [contracts/README.md](contracts/README.md) and
[device/gateway/README.md](device/gateway/README.md). Secrets are never in the repository.

## Status

- Stellar **testnet** only; test USDC has no value.
- **Not audited.** Do not use the contract or the service with real funds.
- Working end to end on real hardware (ATECC608A, P-256). Next: an NXP SE050 board as a second
  gateway type (Ed25519 key and manufacturer attestation; the contract already accepts Ed25519 keys),
  more device types, and mainnet only after an audit.

Decisions and their reasons: [docs/decisions/decision-log.md](docs/decisions/decision-log.md).
