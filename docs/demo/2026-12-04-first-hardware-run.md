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

## Owner scenes (same day, gateway on a home network)

The owner (Freighter account `GC5N…IQN5`) changed the wallet from the panel; the device did nothing
different.

| Scene | Owner action | Press | Result | Evidence |
|---|---|---|---|---|
| Daily limit | `set_policy`: daily 2.20 USDC (entered in TRY), 2.15 USDC spent | short, counter 2 | `PAID` | tx `1dc79212853c5ef7ad62c7c473223d4d416361ac4ccf9f0e174ea499be5fe837`; spent today 2.20 USDC |
| Over the limit | none | short, counters 3 and 4 | `OVER DAILY LIMIT` | wallet preflight refused, nothing signed or submitted; invoices expired |
| Key revoked | `revoke_key` | short, counter 6 | `REJECTED: KEY REVOKED` | preflight `KeyRevoked`, nothing signed; downlink `0400060000003200000000` |
| Key restored | `rotate_key` to the registered chip key | short, counter 10 | `PAID` | tx `f37bd35af25d51732926acb411897e860791665bb763ff8cdff845b180f21493`, press → relay answer 7 s |

Network notes: the home ISP reached Cloudflare (the public testnet RPC) in 1–3 s per TCP connect
and up to 19 s per TLS handshake. Node's 250 ms per-address connect attempt then failed every RPC
call (`fetch failed`, `ETIMEDOUT`); the daemon now allows 5 s. The remaining stalls were avoided by
pointing `STELLAR_RPC_URL` at the server's RPC relay (`/rpc/testnet`, `docs/ops/app-host.md`).

## Two gateways, one sensor (fleet mode)

Gateway 1 (`emre-gateway-one`, new ATECC608A key generated on the chip, wallet
`CDDALGQDHVIAT6K3KYNUQRPTLIGIX2PDAS4NNO2SIKNRDKUEXKJX6XCW`) and Gateway 3 (`emre-gateway-ucuncu`,
wallet `CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT`) both hear `heltec-ab02s`. Both
daemons read the same TTN `rx_metadata`; only the strongest receiver pays.

| Sensor held next to | RSSI gateway 1 / gateway 3 | Paid by | Evidence |
|---|---|---|---|
| Gateway 1 | −15 / −42 dBm | Gateway 1 wallet | tx `b4736a58813348b64930ce90d804527c871aafafc60ba669bf1fe2a4afa733d1` |
| Gateway 3 | −36 / −19 dBm | Gateway 3 wallet | tx `c5d84972ec85e786b5e6e78cbf970a556df7781342a3cfc81e0ad3def1639f77` |

The other gateway logged `decision: other` and did nothing (no quote, no signature, no downlink).
