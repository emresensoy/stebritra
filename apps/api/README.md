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
