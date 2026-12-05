# LoRa payloads — Heltec HTCC-AB02S demo device (D-022)

Device: TTN application `wl55-buton`, device `heltec-ab02s`, LoRaWAN 1.0.2, EU868, OTAA.
All integers are **big-endian**. Signed values are two's complement.

## Uplink, FPort 10

Byte 0 is the event type.

### Type 1: telemetry (short button press), 12 bytes

| Bytes | Field | Type | Meaning |
|---|---|---|---|
| 0 | type | u8 | `0x01` |
| 1–2 | counter | u16 | press counter, wraps at 65535 |
| 3–6 | latitude | i32 | degrees × 1,000,000 (0 if no fix) |
| 7–10 | longitude | i32 | degrees × 1,000,000 (0 if no fix) |
| 11 | flags | u8 | bit 0 = GPS fix, bits 1–7 = 0 |

The gateway buys storage of this record from the data service and pays the quoted price
(demo: 0.05 USDC).

### Type 2: "hacked firmware" request (long button press, ≥ 2 s), 7 bytes

| Bytes | Field | Type | Meaning |
|---|---|---|---|
| 0 | type | u8 | `0x02` |
| 1–2 | counter | u16 | press counter |
| 3–6 | amount | u32 | requested payment in milli-USDC (50 USDC = `50000`) |

Simulates compromised gateway software. The gateway asks the chip to sign a transfer of `amount` to
an address that is not allowed (an "attacker"), and skips its own pre-check. The chain must reject it.

### Type 3: poll, 3 bytes

| Bytes | Field | Type | Meaning |
|---|---|---|---|
| 0 | type | u8 | `0x03` |
| 1–2 | counter | u16 | counter of the press being waited for |

LoRaWAN class A only receives right after an uplink. Paying usually takes about 4–6 s from TTN's
receipt (the relay waits for a Stellar ledger). Since 2026-12-05 the sensors' RX1 delay is 10 s
(TTN `mac_settings.desired_rx1_delay = RX_DELAY_10`, sent to the device as `RXTimingSetupReq`), so
the result usually reaches the device in the receive windows of the press itself. When it is
slower, it reaches the device on a later uplink. After a type 1 or type 2 uplink, the device sends a
type 3 poll after **20 s**, and again every 30 s up to 3 times, until a port 11 downlink arrives.
That is at most 4 polls in total (20 s, 50 s, 80 s, 110 s); after that the screen shows `NO ANSWER`.
A poll opens a receive window. It pays nothing: the gateway that produced the answer for that press
queues it again, and no other gateway answers (in fleet mode the gateways that lost the arbitration
stay silent).

Device behaviour (agreed 2026-12-04):
- While it waits for an answer, the device sends no new press and shows `BUSY`.
- The press counter is not persistent: it restarts at 1 after a reboot. The gateway therefore treats
  the same (type, counter) as a duplicate only within 10 minutes.
- The gateway listens to `heltec-ab02s` only. Other devices in the application (for example
  `lorakit-ra01schp`) also use FPort 10 with other formats and are ignored.
- Radio: SF9 (DR3), ADR off, unconfirmed uplinks.

## Downlink, FPort 11, 11 bytes

| Bytes | Field | Type | Meaning |
|---|---|---|---|
| 0 | result | u8 | see below |
| 1–2 | counter | u16 | counter of the press this answers |
| 3–6 | amount | u32 | milli-USDC paid or attempted |
| 7–10 | tx | 4 bytes | first 4 bytes of the Stellar transaction hash (`00000000` if none) |

Result codes:

| Code | Screen text (suggested) | Meaning |
|---|---|---|
| 0 | `PAID` | payment confirmed on-chain |
| 1 | `REJECTED: OVER TX LIMIT` | above the per-payment limit |
| 2 | `REJECTED: OVER DAILY LIMIT` | daily budget used up |
| 3 | `REJECTED: PAYEE NOT ALLOWED` | recipient not on the owner's list |
| 4 | `REJECTED: KEY REVOKED` | owner revoked this gateway |
| 5 | `NO FUNDS` | wallet balance too low |
| 6 | `ERROR` | network or service error; try again |

Suggested screen (128×64 OLED): result text, amount as `0.050 USDC`, `tx 1a2b3c4d`, counter.

## Radio notes

- Use a data rate of SF7–SF9 for the demo. At SF12, one uplink takes about 1.8 s of airtime, and
  TTN's fair use (30 s uplink airtime per device per day) allows only about 16 uplinks a day.
- Uplinks stay unconfirmed. The port 11 downlink is the confirmation.

## Test vectors

Example values only (the coordinates are central Santiago, not a real device).

| Message | Hex | Base64 (TTN `frm_payload`) |
|---|---|---|
| Type 1: counter 17, lat −33.448890, lon −70.669265, fix | `010011FE019C46FBC9AC2F01` | `AQAR/gGcRvvJrC8B` |
| Type 2: counter 18, 50 USDC | `0200120000C350` | `AgASAADDUA==` |
| Type 3: poll for counter 17 | `030011` | `AwAR` |
| Downlink: paid, counter 17, 0.050 USDC, tx 1a2b3c4d… | `000011000000321A2B3C4D` | `AAARAAAAMhorPE0=` |
| Downlink: payee not allowed, counter 18, 50 USDC | `0300120000C35000000000` | `AwASAADDUAAAAAA=` |
