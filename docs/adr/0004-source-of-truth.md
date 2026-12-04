# ADR-0004: Chain is the source of truth for money, DB for workflow

- Status: Accepted (D-006, 2026-12-03)
- Note (2026-12-04): the escrow marketplace this ADR was written for is paused and its code was removed (D-021). Kept as history.
- Date: 2026-12-03

## Context
Order state spans off-chain data (shipping, evidence, deadlines) and on-chain escrow state (balance, approved/disputed/released/resolved flags). The Trustless Work API has no webhooks; its indexer lags a few seconds.

## Decision
- Money-related order states (FUNDED, COMPLETED, RESOLVED) advance only after on-chain confirmation (TW indexer with `validateOnChain=true` and/or Horizon).
- Every chain action is a `ChainAction` row, unique per (order, kind), with the status flow pending → built → submitted → confirmed/failed and the tx hash recorded.
- A reconciliation job compares non-terminal orders with chain state and repairs drift. Drift is logged in `audit_log`.

## Consequences
- No double funding or double release from retries.
- The UI shows intermediate states ("confirming on Stellar…").
- More rows and a periodic job, but no message broker.
