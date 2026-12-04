# Stebritra

Marketplace where the buyer's payment waits in a Stellar (Soroban) escrow until delivery.
Built for the Stellar "Build Your Bridge" hackathon. **Testnet only.**

- Escrow: Trustless Work V1 single-release, one escrow per order.
- Prices in local currency via the Reflector oracle, settled in USDC.
- Seller cash-out to local currency through Gaian (sponsor track).

Trust model: funds are locked on-chain and every state change is publicly verifiable, but wallets are
platform-managed and an arbiter decides disputes, so users still trust the operator in this MVP
(architecture §9.5).

## Layout

```
apps/web          Next.js (App Router, Tailwind)        127.0.0.1:3110
apps/api          NestJS API + worker, Prisma, pg-boss  127.0.0.1:3111
packages/shared   zod schemas, money, currencies, order rules (used by web and api)
packages/stellar  XDR validation, Trustless Work / Reflector / Gaian clients
e2e               Playwright scenarios
infra             docker-compose (PostgreSQL 16 on 127.0.0.1:5442)
docs              architecture, ADRs, decision log, research
```

## Development

Requires Node 24 and pnpm 12 (`corepack pnpm`). Secrets are never in the repo; they live in
`/root/secrets/stebritra/` on the server.

```sh
docker compose -f infra/docker-compose.yml up -d --wait
corepack pnpm install
corepack pnpm --filter @stebritra/shared build
corepack pnpm --filter @stebritra/api db:deploy
corepack pnpm typecheck && corepack pnpm test
```

See [docs/architecture/architecture.md](docs/architecture/architecture.md) and
[docs/decisions/decision-log.md](docs/decisions/decision-log.md).
