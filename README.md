# Stebritra — Wallets for machines

A machine pays its own costs in USDC from a Soroban smart wallet whose key lives in the device's
secure element (ATECC608A, P-256). The owner sets per-payment, daily and payee limits, shown in local
currency via the Reflector oracle; the wallet contract rejects anything else on-chain. A copied SD card
cannot sign, and a lost device is revoked and emptied by its owner (D-019 to D-023).
Built for the Stellar "Build Your Bridge" hackathon. **Testnet only.**

Demo flow (D-022): a LoRa button device → HT-M2808 gateway → the gateway buys storage of the record
from the Stebritra data service, signing the USDC transfer with its secure element → the service
relays it as fee sponsor → the result goes back to the device screen.

## Layout

```
contracts/device-wallet  Soroban smart wallet (custom account, secp256r1/Ed25519 signer, owner limits)
device/gateway           gateway daemon on the HT-M2808 (own npm package, not in the pnpm workspace)
apps/api                 NestJS API + worker, Prisma        127.0.0.1:3111
                         data hub and relay (/v1/data, /v1/relay), owner panel API (/v1/owner, /v1/fx),
                         sign-in, audit log, email outbox, health
apps/web                 Next.js (App Router, Tailwind)     127.0.0.1:3110
                         owner panel (/panel, signs with Freighter), sign-in
packages/shared          money and currency helpers
packages/stellar         Reflector price client
infra                    docker-compose (PostgreSQL 16 on 127.0.0.1:5442), systemd units, deploy script
docs                     protocols, ops, decision log, research; architecture and ADRs (marketplace history)
```

Protocols: [gateway API](docs/protocol/gateway-api.md), [LoRa payload](docs/protocol/lora-payload.md),
[owner API](docs/protocol/owner-api.md).

The escrow marketplace that Stebritra started as is paused and its code was removed (D-021). Its
design is kept in `docs/architecture/` and `docs/adr/`, and the code in the git history.

## Development

Requires Node 24 and pnpm 12 (`corepack pnpm`). Secrets are never in the repo; they live in
`/root/secrets/stebritra/` on the server.

```sh
docker compose -f infra/docker-compose.yml up -d --wait
corepack pnpm install
corepack pnpm build
corepack pnpm --filter @stebritra/api db:deploy
corepack pnpm typecheck && corepack pnpm test
```

See [apps/api/README.md](apps/api/README.md), [contracts/README.md](contracts/README.md),
[device/gateway/README.md](device/gateway/README.md) and
[docs/decisions/decision-log.md](docs/decisions/decision-log.md).
