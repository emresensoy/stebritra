# ADR-0006: Technology stack

- Status: Accepted (D-006, 2026-12-03)
- Date: 2026-12-03

## Context
The original proposal listed Next.js, NestJS, PostgreSQL/Prisma, RabbitMQ, Redis, MinIO/S3, Prometheus/Grafana, OpenTelemetry, Jest, Playwright, pnpm and Turborepo. Goal: the smallest stack that is safe for money flows and fast to build with agents.

## Decision
- Keep: Next.js + React + Tailwind + shadcn/ui, NestJS, PostgreSQL + Prisma, Docker Compose, Playwright, pnpm workspace, `@stellar/stellar-sdk`.
- Replace: Jest → Vitest; RabbitMQ and Redis → pg-boss on Postgres; Prometheus/Grafana/OpenTelemetry → pino JSON logs (+ optional Sentry).
- Defer: MinIO/S3 (local disk volume first, S3-compatible later), Turborepo (only if builds get slow).
- Own thin typed clients for Trustless Work and Gaian. The official SDK types are incomplete or differ from the live API (verified in the PoC).

## Consequences
- Infrastructure is only Postgres plus three Node processes.
- Fewer services to secure and patch.
- Observability is basic in the MVP; it is upgraded when traffic justifies it.
