# PoC — Trustless Work V1 single-release escrow on testnet (2026-12-03)

Status: verified by running code. Throwaway code in `/home/stebritra/poc/` (`setup.mjs`, `scenarios.mjs`, raw logs in `poc/results/`). Secrets in `/root/secrets/stebritra/` (TW testnet key, PoC role keypairs).

## Setup

- API: `https://dev.api.trustlesswork.com` (V1 testnet), header `x-api-key`.
- Asset: Circle testnet USDC, issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. Bought on the testnet DEX with a path payment (100 USDC ≈ 40 XLM); no faucet needed.
- Five classic G-accounts, each with a USDC trustline: admin (deploy signer), buyer, seller, arbiter, platform.
- Role mapping: approver = buyer, serviceProvider = seller, releaseSigner = seller, receiver = seller, disputeResolver = arbiter, platformAddress = platform. Amount 100 USDC, `platformFee` 1.5.
- Flow per action: TW build endpoint → `unsignedTransaction` → sign locally with the role key → `POST /helper/send-transaction`. Every transaction's source account was the signing role account.

## Results

| Scenario | Outcome |
|---|---|
| Happy path: deploy → fund → change-milestone-status (`shipped`, evidence `tracking:TEST123`) → approve-milestone → release-funds | ✅ Buyer −100. Seller +98.2, platform +1.5, TW 0.3. |
| Dispute: deploy → fund → buyer `dispute-escrow` → arbiter `resolve-dispute` 40 buyer / 60 seller | ✅ Buyer +39.28, seller +58.92, platform +1.5. |
| Trust probe: arbiter resolves 100% to **its own address** | ⚠️ **Accepted.** Arbiter +98.2. |
| C-address (contract) as receiver / approver (build only, not submitted) | Build returned an unsigned tx (no API rejection). On-chain behaviour not tested. |

## Verified facts

1. Request body detail: `trustline` needs `{ address, symbol }`. The SDK type (`@trustless-work/escrow@3.0.5`) omits `symbol`, but the API rejects the request without it.
2. `platformFee` is a percent: 1.5 → 1.5 USDC on 100.
3. Fees come out of the escrowed amount. The buyer pays exactly `amount`; the seller receives `amount × (1 − platformFee% − 0.3%)`.
4. Fees also apply to dispute distributions, including the buyer's refund share. Each distribution is reduced by 1.8%.
5. Distribution amounts are gross: they must sum to the escrow balance (100), not the post-fee amount.
6. **The dispute resolver can send the whole escrow to any address, including its own.** The contract does not limit distributions to escrow parties. Because the buyer can open a dispute at any time before release, the arbiter key effectively controls every funded escrow.
7. A buyer (approver) can open a dispute while the milestone is still `pending`, i.e. before shipping.
8. The V1 indexer read (`get-escrow-by-contract-ids`, `validateOnChain=true`) reflected each step about 4 s after submission.
9. Network fees (testnet, `fee_charged`): fund ≈ 0.0228 XLM, other actions ≈ 0.0007–0.0021 XLM.

## Consequences for the design (proposals, not decisions)

- **Arbiter key is the most sensitive key in the system.** Options:
  - Make the arbiter a Stellar multisig account (e.g. 2-of-3 signers).
  - Have the backend refuse to sign any distribution whose addresses are not exactly {buyer, seller}.
  - Put an audit log and a second-person approval on every resolution.
- **Refund fee problem confirmed.** A full refund to the buyer returns only 98.2. Options:
  - The platform tops up the buyer off-chain.
  - Set `platformFee` lower.
  - Accept and disclose the fee.
- **"Seller never ships" is handled by dispute + resolver.** It works, but it depends on the arbiter.
- **C-address support** at the API build level is not blocked in V1. A full smart-wallet flow would still need an auth-entry signing path. Passkeys stay out of the MVP unless re-decided.
