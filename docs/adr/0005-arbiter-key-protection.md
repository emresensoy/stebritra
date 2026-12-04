# ADR-0005: Arbiter key protection

- Status: Accepted (D-006, 2026-12-03)
- Note (2026-12-04): the escrow marketplace this ADR was written for is paused and its code was removed (D-021). Kept as history.
- Date: 2026-12-03

## Context
The PoC showed that Trustless Work V1 `resolve-dispute` accepts distributions to any address, including the arbiter's own. Either party can open a dispute before release, so whoever controls the arbiter key can redirect any funded escrow.

## Decision
MVP:
1. Backend guard before signing `resolve-dispute`: each distribution address must be the order's buyer or seller wallet, and the amounts must sum to the escrow balance (validated against the indexer).
2. Resolution requires an authenticated arbiter, a written reason, and an `audit_log` entry visible to both parties.
3. The arbiter key is separate from the admin, fee and treasury keys and is never used for anything else.

Post-MVP: arbiter as a Stellar multisig account (e.g. 2-of-3), plus a second-person approval in the admin panel.

## Consequences
- Platform compromise through the API path is blocked by the guard. Theft of the raw key is not; multisig addresses that later.
- The trust model must be stated honestly in the README and UI.
