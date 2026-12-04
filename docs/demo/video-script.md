# SteBriTra demo video: shooting script

Target length 3:30 (the form asks for two to four minutes; judges watch the video first). One take
per scene, cut together. Everything shown is real: testnet transactions on real hardware.

## Before filming

- **Hardware:** both gateways on, the Heltec sensor charged. For scenes 2–6, hold the sensor next to
  **Gateway 3**, so every payment comes from the Gateway 3 wallet. Scene 7 uses both gateways.
- **Panel:** <https://app.stebritra.com/panel>, Freighter connected (testnet), both wallet cards
  visible. Browser zoom so the card text is readable on video.
- **Browser tabs, in order:**
  1. stebritra.com
  2. the panel
  3. the Gateway 3 wallet on stellar.expert:
     <https://stellar.expert/explorer/testnet/contract/CBXIGKXOLW6K3SYTQSTFARSWFVMGLTQCUVG7OOQCWCGFMMJASHAVGQIT>
- **Terminal for scene 4:** an SSH session to the server. The lead prepares the copied gateway
  config the day of the shoot and gives you the exact command.
- **Daily limit for scene 5:** check "Spent today" on the Gateway 3 card first. The limit you type
  in TRY must leave room for exactly one more payment (0.05 USDC). Ask the lead for the TRY figure
  just before filming, because the rate moves. The budget resets at 00:00 UTC (03:00 in Türkiye).
- **Afterwards:** set the Gateway 3 limits back to 1 USDC per payment and 5 USDC per day.

Screen text on the sensor: `PAID 0.050 USDC tx …`, `REJECTED: PAYEE NOT ALLOWED`,
`OVER DAILY LIMIT`, `KEY REVOKED`. The answer arrives with the device's first poll, about 20 s after
the press: cut the wait.

## Scenes

### 1. Hook (0:00–0:20)

**Shot:** close-up of the gateway board and the sensor on the desk, then the stebritra.com header.

**Say:**
> Machines are starting to pay for things themselves: data, bandwidth, charging. But if you give a
> machine a wallet, anyone who hacks it or copies its SD card can empty it.
> SteBriTra gives machines wallets they cannot be drained from.

### 2. How it works, then a normal payment (0:20–0:55)

**Shot:** point at the chip area of the gateway, then press the sensor button (short). Show the
sensor screen with `PAID`. Switch to the panel: the new "paid" row. Click its transaction link to
stellar.expert.

**Say:**
> The gateway's key is generated inside a secure element and never leaves the chip. Its wallet is a
> Soroban smart account on Stellar. When I press the button, the gateway buys data storage for this
> reading: five cents in USDC. The chip signs, our relay pays the network fee, and the wallet checks
> the signature and my rules on chain. Paid — here is the transaction on Stellar.

### 3. Hacked gateway software (0:55–1:25)

**Shot:** long press. Sensor screen `REJECTED: PAYEE NOT ALLOWED`. Panel shows a "blocked" row.

**Say:**
> Now imagine the gateway software is hacked. A long press simulates that: the software asks the
> chip to sign fifty dollars to an attacker's address. The chip signs — software can always ask it
> to. But the wallet only pays addresses I allowed, so the chain rejects it. The attacker gets
> nothing.

### 4. Cloned gateway (1:25–1:55)

**Shot:** terminal. Run the clone-attempt command. Let both results appear on screen:
`bad_signature` from the service and `Error(Auth, InvalidAction)` from the chain.

**Say:**
> What if someone copies the whole SD card — software, configuration, everything — to another
> machine? Without the chip it cannot produce the device's signature. Our service rejects it, and
> even if the attacker skips our service and goes straight to Stellar, the wallet contract rejects
> it.

### 5. Owner limits in Turkish lira (1:55–2:30)

**Shot:** panel, Gateway 3 card, Limits. Choose TRY and type the daily limit. Approve in Freighter.
Short press: `PAID`. Short press again: `OVER DAILY LIMIT`. Panel shows the blocked row.

**Say:**
> I'm the owner. I set the gateway's budget in Turkish lira; the Reflector oracle converts it to
> USDC and the chain stores the limit. I sign with my own Freighter wallet — SteBriTra never holds my
> keys. One more payment fits… and the next one is refused before the chip even signs. I see both
> here.

### 6. Stolen gateway (2:30–2:55)

**Shot:** panel, "Revoke device key", Freighter approve. Short press: `KEY REVOKED`. Then
"Restore device key", approve, short press: `PAID`.

**Say:**
> If the gateway is stolen, I revoke its key from here. It can no longer spend anything. I could
> also withdraw the funds. When I get it back, I restore the key and it works again.

### 7. A fleet: the nearest gateway pays (2:55–3:15)

**Shot:** both gateways in frame. Hold the sensor next to Gateway 1 and press: `PAID`. Move it next
to Gateway 3 and press: `PAID`. Panel: the new payment appears on Gateway 1's card first, then on
Gateway 3's card.

**Say:**
> With two gateways, both hear the sensor. Each has its own chip and its own wallet, and only the
> one with the strongest signal pays. Gateway one… gateway three.

### 8. Close (3:15–3:30)

**Shot:** stebritra.com, then the repository page.

**Say:**
> SteBriTra uses Soroban custom accounts with secp256r1 verification, USDC, the Reflector oracle and
> Freighter. Next: the NXP SE050 with manufacturer attestation, and an SDK for device makers.
> SteBriTra — wallets for machines.

## After the shoot

Add the transaction hashes from the shoot to `docs/demo/` and the video link to the README and the
submission form.
