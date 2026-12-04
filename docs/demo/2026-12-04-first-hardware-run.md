# First end-to-end hardware run (2026-12-04)

Setup: Heltec HTCC-AB02S (`heltec-ab02s`, SF9) → HT-M2808 gateway → TTN eu1 → `stebritra-gateway`
on the HT-M2808 (ATECC608A signer) → `app.stebritra.com/api` relay → Stellar testnet.
Wallet `CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT` (policy: 1 USDC per payment,
5 USDC per day, payees = data hub only).

| Scene | Press | Result | Evidence |
|---|---|---|---|
| Data storage paid | short, counter 2 | `PAID 0.050 USDC tx 882a705d` on the device screen | tx `882a705d2f81859f97d80a1272160a9242d39be2d715a92e75ae59de9909003f`, ledger 6072516, SUCCESS |
| "Hacked firmware" | long, counter 3 | `REJECTED: PAYEE NOT ALLOWED` on the device screen | chip signed 50 USDC to the attacker; relay simulation rejected (`PayeeNotAllowed`); attacker USDC balance 0 |
| Cloned gateway | none (copied `gateway.env` on another machine, `scripts/clone-attempt.ts`) | both attempts rejected, exit 0 | fresh software P-256 key instead of the chip key `0465a6af…dd9fd5`. A, through the service: quote 0.050 USDC to the data hub, wallet preflight passed, relay answered `400 invalid_entry / bad_signature`. B, own friendbot fee account, no service: enforcing simulation failed with `Error(Auth, InvalidAction)` (`__check_auth`), nothing submitted |

Timings: press → relay answer about 6 s (chip signature 274–323 ms, relay 1–3.5 s). The answer
reaches the device with the first poll, 20 s after the press. No I2C errors on the shared bus.

The cloned-gateway scene ran from the dev server, not the device. The daemon itself, in chip mode
on a machine without the chip, refuses to start (`stebritra-hw pubkey: unparseable output`).
