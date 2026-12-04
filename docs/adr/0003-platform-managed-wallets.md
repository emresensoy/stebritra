# ADR-0003: Platform-managed G-account wallets behind an adapter

- Status: Superseded (2026-12-04; accepted as D-005 on 2026-12-03)
- Note (2026-12-04): the marketplace is removed (D-021) and the owner panel signs with Freighter (D-023). The custodial per-user wallet, its module and the KEK were removed (owner decision).
- Date: 2026-12-03

## Context
Users must not need crypto knowledge. Trustless Work roles and Gaian payouts are verified with classic G-accounts that sign the returned XDR. Passkey smart wallets (C-addresses) cannot sign classic transaction envelopes, and the passkey kit is unaudited. Fystack's hosted API does not document Stellar signing (asked by email).

## Decision
- Each user gets a Stellar G-account created and funded by the platform (minimum reserve + USDC trustline). Its secret is encrypted server-side (AES-256-GCM, KEK outside the DB).
- All signing goes through a `WalletProvider` interface with `getPublicKey`, `sign(xdr, intent)` and `ensureTrustline`. The `local` implementation ships first. A `fystack` implementation can replace it if Fystack confirms Stellar XDR signing.
- Passkey smart wallets are out of the MVP.

## Consequences
- Seamless UX and compatibility with Trustless Work and Gaian.
- The platform is custodian. This is acceptable on testnet only; mainnet requires a legal and licensing review.
- The KEK and the signing path become the highest-value security assets (architecture §9).
- The "user keys sign only on user intent" invariant (architecture §6.4) must be enforced in code.
