# ADR-0002: Escrow engine — Trustless Work V1 single-release

- Status: Accepted (D-006, 2026-12-03)
- Note (2026-12-04): the escrow marketplace this ADR was written for is paused and its code was removed (D-021). Kept as history.
- Date: 2026-12-03

## Context
We need an escrow for physical-goods orders with release, dispute and partial refund. Options: Trustless Work V1 (mainnet available, audited with findings), V2 (testnet-only beta, unaudited, multi-address roles), or our own Soroban contract (on-chain deadlines and no refund fees, but needs building and an audit). Trustless Work is an ecosystem bonus tool and sits on the jury.

## Decision
Use Trustless Work **V1 single-release** escrows, one per order, via the REST API (`https://dev.api.trustlesswork.com` on testnet). Role mapping as in architecture §6.2. Verified end-to-end on testnet (deploy, fund, mark shipped, approve, release, dispute, 40/60 resolution).

## Consequences
- No contract development or audit for the MVP.
- No on-chain deadlines, cancel, or auto-release. Deadlines are enforced off-chain and resolved via the dispute and arbiter path.
- Fees (0.3% TW + platform fee) are also deducted from refunds (accepted in D-004).
- The resolver can pay any address. This needs ADR-0005 controls.
- A Trustless Work API outage blocks new chain actions. Funds already in escrow are unaffected.
- Revisit after the hackathon: own contract or TW V2.
