# PoC — Device wallet on Soroban testnet (2026-12-04)

Goal: show that a P-256 key (the ATECC608A's key type) can control a Soroban smart wallet, and that
owner-set limits are enforced on-chain. Concept: D-019. Background research:
`2026-12-04-device-wallet-research.md`.

Code (outside the repo, `poc/` is ignored):
- `poc/device-wallet/contract/`: Soroban contract, soroban-sdk 30, built with stellar-cli 30.0.1.
- `poc/device-wallet/client/pay.mjs`: payment client, @stellar/stellar-sdk 17.5.0.

Test keys (testnet only): `/root/secrets/stebritra/poc-device-wallet.json`.

## Contract

A custom account (`__check_auth`). The signature is a raw 64-byte r||s. `secp256r1_verify` checks it
against the stored 65-byte SEC1 key over the 32-byte authorization payload.

The device may only call `transfer` on one token, with `from` = the wallet. It is limited by:
- a per-transaction cap;
- a daily cap (UTC day from ledger time, counter stored in the contract);
- an optional payee allow-list.

The owner (a G-account) can:
- `set_policy`
- `rotate_key`
- `withdraw` (no limits apply)

Unit tests: 5/5. They cover:
- a signed transfer within limits;
- a wrong signature;
- per-transaction, daily and payee limits, and the daily reset;
- non-transfer and other-token calls;
- `from` not being the wallet;
- an invalid policy;
- key rotation.

## Client flow

1. Recording simulation of `token.transfer(wallet, to, amount)` returns one auth entry, for the wallet.
2. The client computes the payload, which is sha256 of `HashIdPreimage::SorobanAuthorization`.
   - The signer signs the payload as a prehashed digest (the chip's `sign-digest`).
   - The signature is normalized to low-S, because Soroban rejects high-S.
   - SDK `authorizeEntry` with a `{ signatureScVal }` callback writes the signature into the entry.
3. Enforcing simulation with the signed entry runs `__check_auth` and returns the real footprint.
   This step is needed because recording mode does not run custom-account code.
4. A separate fee-payer G-account signs the envelope and submits it. The wallet holds no XLM for fees.

## Results (testnet, software P-256 key, token = native XLM SAC)

Setup:
- Wallet `CBSNODCGVLUHF4LILETSQHXSAEFQ6XRARCD3IDACJGU4PPOLTM6ZQ4NO`.
- Deploy tx `93ecaf0e…0334`.
- Policy: per_tx 10 XLM, daily 25 XLM, one allowed payee.
- Funded with 50 XLM.

| Attempt | Result |
|---|---|
| 5 XLM to payee | ✅ `217471f6…5964` (signing 36 ms) |
| 11 XLM to payee (over per-tx) | ❌ rejected in enforcing simulation |
| 1 XLM to a stranger | ❌ rejected |
| 10 XLM to payee | ✅ `542ad777…5599` |
| 10 XLM to payee | ✅ `a770eccd…34f3` |
| 1 XLM to payee (over daily, 25 spent) | ❌ rejected |

End state:
- Wallet balance: 25 XLM.
- `info()` shows spent 25 XLM on day 20791.

## Findings

- [V] A raw P-256 custom account works on protocol 30 with soroban-sdk 30 and JS SDK 17.
  - No WebAuthn envelope is needed.
- [V] Rejections inside `__check_auth` reach the client as `Error(Auth, InvalidAction)`.
  - The contract error code is not visible there.
  - A demo that shows the reason should read the diagnostic events, or check the policy client-side first.
- [V] Rejected attempts fail in simulation, so they never reach the ledger and cost nothing.
  - Submitting the transaction anyway would fail on-chain the same way. This could be shown once for the video.
- [V] stellar-cli 30 needs `--no-default-features` on this server (`libdbus-sys` fails to build without libdbus headers).

## Results with the ATECC608A (same wallet, same day)

The chip's public key was read with `stebritra-hw pubkey` and matches the recorded fingerprint
`f509043c…91a5`. The owner rotated the wallet to it (`rotate_key`, tx `4e7e6e0e…e75c`) and raised
the daily cap to 45 XLM (`set_policy`).

Signing runs `stebritra-hw sign-digest <payload>` over SSH. This is sign-only: no key generation and
no slot changes. I2C was clean (`dmesg | grep rk3x-i2c` = 0) before and after.

| Attempt | Result |
|---|---|
| 1 XLM signed with the old software key | ❌ rejected (key rotated) |
| 5 XLM to payee, chip-signed | ✅ `2ca599b0…1cb2` (signing incl. SSH 401 ms) |
| 5 XLM to payee, chip-signed | ✅ `32c99e30…6f55` (406 ms) |
| 11 XLM, chip-signed (over per-tx) | ❌ rejected |
| 1 XLM to a stranger, chip-signed | ❌ rejected |

- [V] The ATECC608A key controls the Soroban wallet directly. The key never leaves the chip.
- [V] Low-S normalization is required. In a sample, 7 of 8 chip signatures were high-S. The client
  normalizes with `s = n - s`, which keeps the signature valid.
- [V] `stebritra-hw` prints hex in upper case. Compare case-insensitively.

## Contract v1 on testnet with USDC (2026-12-04)

`contracts/device-wallet` v1 (commit `62cb54d`), after a security review with no critical/high
findings. Wallet `CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT`:
- deployed with the chip key (deploy tx `073c22e9…f950`);
- token: testnet USDC SAC;
- policy: per_tx 1 USDC, daily 5 USDC, one payee;
- funded with 20 USDC.

| Attempt | Result |
|---|---|
| 1 USDC, chip-signed | ✅ `72f1012e…ee4d` (386 ms) |
| 1 USDC, chip-signed | ✅ `53a1d2fa…412f` (411 ms) |
| 2 USDC, chip-signed (over per-tx) | ❌ `Error(Auth, InvalidAction)` |
| `preflight(payee, 2 USDC)` | ❌ `Error(Contract, #5)` = `OverPerTxLimit`; the reason is visible here |
