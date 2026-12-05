# SteBriTra gateway daemon

Runs on the HT-M2808 LoRa gateway (decision D-022). For each button press of the Heltec demo device
it buys storage of the record from the SteBriTra data service and pays with the gateway's device
wallet. The ATECC608A chip signs the USDC transfer authorization. The service relays it (fee sponsor).
The result goes back to the device screen as a LoRa downlink.

Protocols: [`docs/protocol/lora-payload.md`](../../docs/protocol/lora-payload.md) and
[`docs/protocol/gateway-api.md`](../../docs/protocol/gateway-api.md) ("Gateway flow").

Self-contained npm package (not part of the pnpm workspace): the device runs plain Node 24 at
`/opt/stebritra/node/bin/node` without pnpm. TypeScript runs through Node's type stripping; `tsc` only
typechecks.

## Flow

| Uplink (FPort 10) | What the gateway does |
|---|---|
| 1 telemetry | chip signs the quote request (D-027) → `POST /v1/data/quote` → checks the quote (token = `USDC_SAC`, amount ≤ `MAX_QUOTE_AMOUNT`, not expired) → wallet `preflight(payTo, amount)` by simulation, together with the recording simulation below (a rejection goes to the downlink and no payment is signed; the report is signed after the downlink is sent and before the next press is handled, then sent as `POST /v1/data/declined` so the owner panel can show it) → recording simulation of `transfer(wallet, payTo, amount)`; the returned auth entry must match the expected transfer exactly → chip signs → `POST /v1/relay` with the invoice and the record |
| 2 "hacked firmware" | builds `transfer(wallet, ATTACKER_ACCOUNT, amount × 10^4)` locally, no preflight or simulation → chip signs → relay without invoice. The wallet contract rejects it. |
| 3 poll | no payment; if that counter already has an answer, it is queued again (the poll opens a receive window) |

Every type 1/2 press ends with an 11-byte FPort 11 downlink on `…/down/replace`, priority HIGH,
unconfirmed. Result codes are listed in `lora-payload.md`. In fleet mode (below) only the gateway that
won the arbitration handles the press; the others do nothing for it.

Duplicates:
- An exact TTN re-delivery (same `as:up:` correlation ID) is dropped.
- The same (devAddr, type, counter) within `DEDUP_WINDOW_SEC` (10 min) is never paid twice. The
  gateway sends the stored answer again. The firmware counter restarts at 1 after a reboot. So when
  fCnt goes backwards (new session), the answered presses are forgotten.
- Presses are handled one at a time. Chip signing is serialized as well, because the I2C bus is
  shared with the PMIC. After a transient chip error (exit 3/4) there is one retry, after 1 s.
- Each press has a deadline (`PRESS_DEADLINE_MS`, 60 s). At the deadline the device gets `ERROR`.
  After that the press never signs or relays, so the queue cannot block.
- Uplinks from TTN's simulate API (`simulated: true`) are ignored unless `ACCEPT_SIMULATED=1`.
- In fleet mode, a press left to another gateway is remembered for the same window, so it is not
  arbitrated again.
- Coordinates outside ±90° / ±180° are sent to the service as "no fix".
- `latestLedger` may not go backwards or jump more than 1000 ledgers (plus 1 per 4 s since the last
  value). Signature expirations are based on it.

Relay answers: 200 → result 0. 422 → the result code it carries. 409 `invoice_paid` with a `txHash`
→ paid. Every other error (400, 404 `unknown_wallet`/`unknown_invoice`, 409 `invoice_expired`/
`invoice_pending`, 429, 502 `network`, 503 `relay_disabled`, timeouts) → 6 `ERROR`.

Auth entries: testnet simulation returns `SorobanCredentials::AddressV2`. The gateway accepts V1 and
V2 from simulation and builds type 2 entries as V2. Both kinds were verified on testnet.

Known limits:
- If the relay times out, the payment may still have gone through. The device then shows `ERROR`,
  and the same press is not paid again within the window.
- The duplicate memory is in RAM only, so it is lost when the daemon restarts.
- Fleet mode: a daemon that missed the first frame of a press (MQTT QoS 0 gap during a reconnect, or a
  restart) may arbitrate a later frame of the same counter differently. The service still pays the
  press only once (`duplicate_press`, below).

## Fleet mode (several gateways, one sensor)

Several SteBriTra gateways (each HT-M2808 with its own chip key and its own `WALLET_ID`) can be in
radio range of the same sensor, with every daemon subscribed to the same `TTN_DEVICE_IDS`. TTN then
delivers each uplink to all of them, with one `rx_metadata` entry per gateway that received it.
Without fleet mode every daemon would pay for every press. In fleet mode exactly one pays: the
gateway that received the press with the strongest signal.

The fleet lives in the service (D-026), not in `gateway.env`. Each wallet is registered with the TTN
gateway id of its board (`device:register --gateway emre-gateway-one`). The daemon reads
`GET /v1/fleet?wallet=WALLET_ID` at start (it does not start without it) and every
`FLEET_REFRESH_SEC` (60 s); a failed refresh keeps the last view. The fleet of a sensor is every
registered wallet that serves that sensor and has a gateway id. A wallet without a gateway id is in
no fleet: its daemon handles every press it receives. The old `TTN_GATEWAY_ID` and
`FLEET_GATEWAY_IDS` settings are refused at start.

For each type 1/2 press, before the quote or anything else, every daemon runs the same pure function
(`src/fleet.ts`) on the uplink's `rx_metadata`:
- Only entries whose `gateway_id` is in the sensor's fleet count. Entries of other gateways are
  ignored. A gateway listed twice counts with its best entry.
- Packet Broker: a reception on another cluster or network arrives as an entry with
  `gateway_ids.gateway_id: "packetbroker"` and the real gateway in `packet_broker.forwarder_gateway_id`.
  The forwarder id is not read, so traffic via Packet Broker never counts as a fleet receiver, and
  the service refuses `packetbroker` as a gateway id. All fleet gateways must therefore be registered on
  the same TTN cluster as the device (`eu1` for `heltec-ab02s`).
- Best = highest `rssi`; on a tie the highest `snr`; on a tie the smallest gateway id. A missing rssi
  (or snr) ranks below a present one.
- `mine`: this gateway is the best, so it handles the press as usual. `other`: another fleet gateway
  is better. `not_received`: this gateway is not in the metadata. If no fleet gateway received the
  press, nobody pays.

All daemons see the same message, so they reach the same decision without talking to each other. The
decision is logged at info (`fleet arbitration`: counter, decision, winner, the fleet entries' rssi/snr).
A press left to another gateway gets no quote, no signature, no downlink and no declined report. It is
recorded in the duplicate memory like an answered press, so a later frame of the same press (for example
with other signal values) is not arbitrated again. Polls need no arbitration: a daemon only re-sends
answers it produced, so the others stay silent. TTN itself picks the gateway that transmits the downlink.

Simulated uplinks (`ACCEPT_SIMULATED=1`) carry no real `rx_metadata` and bypass the arbitration: the
first fleet daemon that accepts them pays, the others get `duplicate_press`.

**One payment per press in the service.** If two daemons do decide `mine` for one press (one has not
refreshed the fleet yet, or a daemon runs without fleet mode), the service pays only the first: a
press is `ttnDeviceId | counter | receivedAt` (TTN's receive time, the same in every daemon's copy of
the message), and the second relay gets 409 `duplicate_press` before anything is sent. That daemon
logs `press paid by another gateway, no answer sent` and sends no downlink, so the payer's answer
stays in TTN's queue.

The record sent with a payment carries the uplink's receivers (`reception`: gateway id, rssi, snr,
best first); the owner panel shows them under the payment, with the paying gateway marked.

Limits:
- To change the fleet, register or update the wallets (`device:register --gateway`); the daemons
  pick it up within `FLEET_REFRESH_SEC`. No restart is needed.
- There is no failover. If the winner's daemon is stopped or offline, nobody handles that press and
  the device shows `NO ANSWER`. A refusal by the winner's wallet (limit, no funds, revoked key) is the
  answer; no other gateway tries.

## Files

- `src/payload.ts`: LoRa codec (uplink types 1–3, 11-byte downlink, amount units).
- `src/ttn.ts`: TTN MQTT client (subscribes only to `devices/<id>/up` for each id in `TTN_DEVICE_IDS`,
  answers on the sending device's `down/replace`, backoff 2 s → 60 s) and uplink parsing,
  `rx_metadata` included.
- `src/fleet.ts`: fleet arbitration (which gateway pays a press).
- `src/signer.ts`: `ChipSigner` (`stebritra-hw sign-digest`, 10 s timeout, digest/key/signature checks,
  low-S) and `SoftwareSigner` (dev/tests).
- `src/chain.ts`: preflight, auth entry (simulated or local), signing with `authorizeEntry`.
- `src/service.ts`: quote/relay HTTP client.
- `src/gateway.ts`: per-uplink flow and de-duplication. `src/main.ts`: wiring and startup checks.
- `systemd/stebritra-gateway.service`: unit template (not installed). `gateway.env.example`: config.
- `scripts/clone-attempt.ts`: "cloned gateway" demo (below).

## Configuration (environment)

| Variable | Default | |
|---|---|---|
| `TTN_HOST` (or `TTN_REGION_HOST`) | `eu1.cloud.thethings.network` | MQTT over TLS, port `TTN_PORT` 8883 |
| `TTN_APP_ID` | `wl55-buton` | `@ttn` is added when there is no tenant |
| `TTN_DEVICE_IDS` | `heltec-ab02s` | comma-separated TTN end devices (sensors) this gateway serves, e.g. `heltec-ab02s,nucleo-wl55-b3`. Each must be on the wallet's sensor list (`device:register --ttn`). Presses, counters and answers are kept per device, so sensors may use the same counters. The old `TTN_DEVICE_ID` is refused at start. |
| `TTN_API_KEY` | required | MQTT password; never logged |
| `FLEET_REFRESH_SEC` | `60` | how often the fleet is read from the service (10–3600). The fleet itself is registered in the service (`device:register --gateway`); the old `TTN_GATEWAY_ID` / `FLEET_GATEWAY_IDS` are refused at start. |
| `SERVICE_URL` | `https://app.stebritra.com/api` | `SERVICE_TIMEOUT_MS` 10 s, `RELAY_TIMEOUT_MS` 45 s |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | `NETWORK_PASSPHRASE` = testnet; `RPC_TIMEOUT_MS` 15000 |
| `STELLAR_RPC_TOKEN` | none | Token for the SteBriTra RPC relay `https://app.stebritra.com/rpc/testnet` (sent as `X-Stebritra-Rpc`; the relay answers 403 without it). Not needed for the public RPC. |
| `WALLET_ID`, `USDC_SAC` | required | C-addresses |
| `ATTACKER_ACCOUNT` | required | G-address that is not on the payee list (type 2); demo: `GAKGD3B5…T4IFTLM` |
| `SIM_SOURCE_ACCOUNT` | relayer `GAEPX4JT…V6RHTWB` | public key of any funded account; used only as the source of simulations |
| `AUTH_EXPIRATION_LEDGERS` | 60 | latest ledger + N (the relay accepts ≤ 120) |
| `MAX_QUOTE_AMOUNT` | `10000000` (1 USDC) | the gateway refuses larger quotes |
| `SIGNER` | `chip` | `software` needs `SOFTWARE_KEY_FILE` (64 hex chars) |
| `DEVICE_PUBLIC_KEY` | required | SEC1 hex. Every chip signature, and the wallet's `key()` at startup, must match it. |
| `HW_BIN`, `HW_SLOT`, `HW_TIMEOUT_MS` | `/opt/stebritra/bin/stebritra-hw`, CLI default, 10000 | |
| `DEDUP_WINDOW_SEC` | 600 | |
| `PRESS_DEADLINE_MS` | 60000 | |
| `ACCEPT_SIMULATED` | `0` | `1` for end-to-end tests through TTN's simulate API |
| `LOG_LEVEL` | `info` | pino JSON logs |

At startup the daemon refuses to run unless:
1. `stebritra-hw pubkey` reports `DEVICE_PUBLIC_KEY` (chip signer only);
2. the wallet's `key()` is that key;
3. `preflight(ATTACKER_ACCOUNT, 1)` returns `PayeeNotAllowed`.

A revoked key only causes a warning, so the demo can show `KEY REVOKED`. RPC errors at startup are
fatal; systemd restarts the daemon after 10 s.

## Run and test

```sh
npm ci
npm test                 # unit tests with fakes (MQTT, RPC, service, chip CLI)
npm run typecheck
set -a; . ./gateway.env; set +a; npm start -- --dry-run   # signs; does not relay or publish
npm run test:live        # testnet: throwaway wallet (stellar CLI, XLM SAC), SoftwareSigner, local relay
```

The live test needs `/root/.cargo/bin/stellar` (`STELLAR_CLI`) and a built contract
(`stellar contract build` in `contracts/device-wallet`, or set `DEVICE_WALLET_WASM`). It creates friendbot
accounts on every run. It never touches the chip wallet.

## Clone attempt demo

The "cloned gateway" scene of D-020: an attacker copies the SD card (this software and
`/etc/stebritra/gateway.env`, TTN key and wallet id included) to another machine. The device key
is only in the ATECC608A, so the clone can only sign with a key of its own.

```sh
node scripts/clone-attempt.ts --env <copied gateway.env> [--service-url URL] [--json]
```

The script generates a fresh software P-256 key (what a clone without the chip has) and tries:

| Attempt | What the clone does | Expected |
|---|---|---|
| A. Through the service | `quote` → wallet `preflight` (passes: allowed payee, within limits) → recording simulation → signs with its key → `POST /v1/relay` with the invoice and a record | 400 `invalid_entry` / `bad_signature`: the service checks the signature against the registered device key before any simulation |
| B. Around the service | funds its own fee account with friendbot, builds `transfer(wallet → payee, amount)` itself (the payee and amount from A's quote), signs it, simulates the transaction with the auth entry (enforcing) | `Error(Auth, InvalidAction)`: the wallet's `__check_auth` traps in `secp256r1_verify`. No valid transaction can be assembled, so nothing is submitted. |

Exit 0 when both attempts were rejected for these reasons, 1 otherwise (a payment that goes
through, another rejection reason, or no decision: network, 429, no quote). The script never
connects to TTN and never prints the TTN key, the clone's secret key or the fee account secret.
A creates one quote (invoice) on the service and counts against the relay rate limits (per IP and
per wallet).

A third way fails earlier: the real daemon in chip mode (`SIGNER=chip`) on a machine without the chip
refuses to start, because `stebritra-hw pubkey` is missing:
`{"level":"fatal","msg":"gateway failed to start","error":"stebritra-hw pubkey: unparseable output (exit -1)"}`.
`SIGNER=software` needs a key file whose public key is `DEVICE_PUBLIC_KEY`, which the clone does not have.

## Deploy (HT-M2808)

The dependencies are pure JavaScript (no native addons), so `node_modules` from the dev server works
on the device.

```sh
npm ci --omit=dev
rsync -a --delete --exclude test --exclude gateway.env ./ root@<gateway>:/opt/stebritra/gateway/
# on the device: /etc/stebritra/gateway.env (0640 root:stebritra) from gateway.env.example,
# TTN_API_KEY from the owner's ttn.env, DEVICE_PUBLIC_KEY = the chip key registered in the wallet
sudo -u stebritra sh -c 'set -a; . /etc/stebritra/gateway.env; exec /opt/stebritra/gateway/bin/stebritra-gateway --dry-run'
cp systemd/stebritra-gateway.service /etc/systemd/system/ && systemctl daemon-reload && systemctl start stebritra-gateway
```

The `stebritra` user needs the `i2c` group and the `/run/lock/stebritra-hw.lock` tmpfiles entry from
`device-agent/systemd/stebritra-hw.tmpfiles.conf`.
