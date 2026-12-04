# ADR-0001: Modular monolith instead of microservices

- Status: Accepted (D-007, 2026-12-03)
- Date: 2026-12-03

## Context
Solo developer with AI agents, 12-day building period, money-moving flows that need strong consistency. The original proposal listed ~11 microservices with RabbitMQ, Redis and a tracing stack. The owner wants the system to be able to grow into independent services later.

## Decision
One TypeScript codebase with clear modules (see architecture §4). It deploys as `web` (Next.js) and `api` (NestJS, with a worker entrypoint), with a single PostgreSQL database. Background jobs use a Postgres-backed queue.

Boundary rules, enforced in review:
1. A module reads and writes only its own tables.
2. Modules call each other only through their exported service interface, never through another module's repositories or internals.
3. Only the owning adapter module talks to an external system: `escrow` → Trustless Work, `payouts` → Gaian, `wallet` → keys/Fystack, `pricing` → Reflector.

## Consequences
- Order, stock and chain-action updates can share one DB transaction, so no saga or outbox infrastructure is needed.
- Fewer moving parts to deploy, secure and monitor.
- Agents parallelize by module and worktree instead of by service.
- Extraction path, if load or security ever requires it: `wallet` (signing) first, then `payouts`, then `catalog` search.
