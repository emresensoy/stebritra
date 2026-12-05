# Rise In submission: Build Your Bridge

Text for the Rise In / Stellar Passport submission form. Submissions open 2026-12-08T13:00Z and
close 2026-12-21T02:59Z. Field list from `docs/research/2026-12-03-ecosystem-research.md`; character
limits are not known yet.

## Project name

SteBriTra

## Repository URL

https://github.com/emresensoy/stebritra

## Builder profile URL

https://demo.stellarpassport.xyz/builder/emresensoy

## Live demo

https://stebritra.com

## Demo video

TODO: YouTube link.

## What does it do?

SteBriTra gives machines wallets that cannot be drained.

Machines increasingly pay for storage, data and connectivity themselves, in tiny amounts, all day. A
software key on a device can be copied with its SD card, and hacked software spends whatever it can
reach. SteBriTra splits the problem in two:

- **The key** is born inside a secure chip (ATECC608A, P-256) on the device and never leaves it, so a
  cloned device cannot sign.
- **The limits** live in the wallet contract, so even the real chip, driven by hacked software, can
  only sign payments the owner allows.

The demo runs on real hardware on Stellar testnet:

- A LoRa sensor button reaches a Heltec HT-M2808 gateway. The gateway buys storage for the reading for
  0.05 USDC, signed by its chip, with a relay paying the network fee. The device never holds XLM.
  Button to paid takes about 6 seconds.
- Hacked firmware asks the chip to sign 50 USDC to an attacker. The wallet rejects it:
  `PayeeNotAllowed`.
- A cloned gateway without the chip is rejected: `Error(Auth, InvalidAction)`.
- With two gateways, both hear the sensor. Only the one with the strongest signal pays, from its own
  wallet.

The owner manages each machine from a non-custodial panel with Freighter: limits in Turkish lira or
Chilean pesos, allowed payees, revoking or restoring a stolen device's key, and withdrawing the
balance. SteBriTra never holds owner or device keys.

The owner can also cash out: USDC withdrawn from a machine's wallet is paid out as local currency
through Gaian to the beneficiary of a payment QR. The owner signs the payment in Freighter, and
Gaian's identity check runs on Gaian's own page. Gaian does not pay out in Türkiye or Chile yet,
so the demo uses the Gaian sandbox and its test VietQR (no real money moves):

1. The owner withdraws 2 USDC from the demo wallet to their Freighter account.
2. In the panel's cash-out card the owner signs in with Freighter (a signed message, not a
   transaction) and enables USDC on the account.
3. The owner pastes the test VietQR and 10,000 VND. Gaian quotes 0.5812827 USDC, fee included.
4. The owner confirms. SteBriTra checks Gaian's transaction and Freighter signs it. Gaian verifies
   the payment and reports the order as completed within seconds.

Paid on testnet:
[`9e8ade92…acf998`](https://stellar.expert/explorer/testnet/tx/9e8ade927e2f8ee8c63e504c13e3aa98384a7d5a66778821d37482fe65acf998).

## How does it use Stellar?

- **Soroban smart accounts.** Each machine has its own custom-account contract. Its `__check_auth`
  verifies the device signature with `secp256r1_verify` (P-256 from the secure element; Ed25519 is
  also supported) and enforces the owner's policy on chain: allowed payees, a per-payment cap, a daily
  cap and key revocation. Owner-only functions use `owner.require_auth()`.
- **Secure element as the signer.** The chip signs the Soroban authorization payload directly. We
  found no earlier project that uses a secure-element P-256 key directly as a Soroban smart-account
  signer; existing smart-account kits use P-256 only through WebAuthn passkeys.
- **USDC.** All payments are USDC transfers through the Stellar Asset Contract.
- **Fee sponsorship.** The relay submits the chip-signed authorization entry from its own account
  (x402-style), so devices need no XLM.
- **Reflector oracle.** Limits entered in TRY or CLP are converted to USDC with Reflector's price
  feeds.
- **Freighter.** The owner signs every wallet change in the browser; the server builds unsigned
  transactions only. A SEP-53 signed message proves the owner's account for cash-out.
- **Gaian cash-out.** Quote, order and verify go through Gaian's API on the server. The owner's
  account pays the order in USDC with a classic payment and memo. The server checks Gaian's unsigned
  transaction (amount, deposit address, memo, expiry) before Freighter shows it.

Demo wallet contract (testnet): `CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT`

Next: an NXP SE050 gateway with manufacturer attestation, an SDK for device makers, and mainnet after
an audit.

## Notes for filling in the form

- Track: "Build Your Bridge" (Payments & Remittances).
- Sponsor track: "Stellar Payments with Fystack & Gaian", through the Gaian cash-out (D-024). Fystack
  is not used: its wallets are custodial.
- Ecosystem bonus (two or more tools): Reflector and Smart Wallets (Soroban custom account) are both
  named above. Passkey Kit is not used, so it is not claimed.
- The repository URL works only after the repository is made public on 2026-12-08 (D-016).
