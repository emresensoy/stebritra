# Device wallet research (2026-12-04)

Concept: a Heltec HT-M2808 LoRaWAN gateway (ex-Helium) holds a non-exportable P-256 key in its ATECC608A. That key is the signer of a Soroban smart account. The gateway pays and earns USDC within owner-set on-chain limits. LoRa sensors deliver data to the gateway.

Labels: **[V]** verified from a source (or by running a read-only query), **[I]** inferred, **[U]** unknown. Source numbers refer to the Sources section.

## 0. Bottom line

- [I] No public project was found that uses a hardware secure-element P-256 key directly as a Soroban smart-account signer. Same result for a LoRaWAN gateway with its own policy-limited USDC wallet on Stellar. The search was broad but not exhaustive.
- [I] Strongest differentiator: **a real secure-element key (not a phone passkey) signs Soroban auth entries, and on-chain policies limit the damage if the gateway's Linux host is compromised.** The non-exportable key stops cloning. The policy stops abuse by hacked firmware. Neither is enough alone.
- [I] Why Stellar is easy to show: the ATECC608A cannot do Ed25519, so it can never be a classic G-account signer. Soroban's native `secp256r1_verify` plus contract accounts is exactly what makes this chip a wallet. Other wins: fee sponsorship (the device holds no XLM), USDC, and x402/MPP machine payments built on Soroban auth entries.

## 1. Novelty: existing work

| Project | What it does | Hardware key as on-chain signer? | Programmable spend limits? | Source |
|---|---|---|---|---|
| Helium IoT (Solana) | Users burn HNT into Data Credits (DC). 1 DC = $0.00001, 1 DC per 24-byte frame. DCs are non-transferable. Hotspots earn IOT (HIP 138 moves rewards back to HNT; implementation status [U]). Migrated to Solana on 2023-04-18. | No. The hotspot key is for identity and Proof of Coverage, not a spending wallet. [I] | No per-hotspot wallet policy [I] | [V] 1, 2, 3 |
| Helium and Stellar | No integration or partnership found | n/a | n/a | [I] 4 (search found nothing) |
| IoTeX ioID | DID key in the device "secure element or flash" signs device data. The on-chain identity is an ERC-6551 NFT owned by the owner's wallet. | Key signs data. The wallet is owner-controlled. | Not described | [V] 5 |
| peaq | One machine wallet per device (ECDSA, EVM). "Machine Smart Accounts" are marked "Coming Soon". Recommends "secure enclave" storage. | Software key | Not yet | [V] 6 |
| Nodle | Smartphones as BLE nodes, NODL rewards | Phone app | No | [V] 7. Current chain [U] |
| DriftMesh (Soroban) | Sensors register their own keypair and submit signed readings. Paid from an epoch pool. "No real hardware yet", "No live-network testing yet". | No secure element | No | [V] 8 |
| AgentDePIN (Soroban P30) | IoT micro-streaming registry. Telemetry hashed on-chain. 0 stars, 5 commits. | Not described | "Scoped Allowance Ceiling" mentioned, not explained | [V] 9 |
| Stellar-IoT (several forks) | Device grants access only after a Stellar payment | No | No | [V] 10 |
| SCF #43: D'CENT for Soroban | Human hardware wallet (secure element, EAL5+ screen) that parses Soroban calls | Human wallet, not a device agent | n/a | [V] 11 |
| SCF: AI Real World Payment Agents | USDC payments triggered by IoT and vision data | Not described | Not described | [I] 12 (search snippet only) |
| x402 / MPP on Stellar | HTTP 402 machine payments. x402 uses signed Soroban auth entries. MPP has a charge mode and one-way payment channels. | Any key a wallet can sign with. Channel commitments are **Ed25519-only**. | Docs point to OZ smart accounts | [V] 13, 14, 15 |
| Passkey Kit / OZ smart accounts | secp256r1 used only through WebAuthn. No raw-P-256 verifier is shipped. | WebAuthn passkeys | OZ: yes (spending-limit policy) | [V] 16, 17, 18 |
| Stellar hackathon winners (DoraHacks Agents/ZK/Blend/Build Better, Rise In PH) | No IoT or DePIN winner found | n/a | n/a | [I] 19, 20 |

**How the concept differs** [I]:
1. The signer is a real hardware secure element on a deployed infrastructure device. Every Soroban P-256 example found is a phone or browser WebAuthn passkey.
2. The device is an economic actor with a policy-limited wallet: per-tx cap, daily cap, payee allowlist. In IoTeX and peaq the device key signs data, and the owner's wallet holds the value.
3. It reuses stranded Helium hardware. Pay-per-packet uses transferable USDC on Stellar instead of non-transferable Helium DCs bought by burning HNT.
4. Possible open-source extras: a raw-P-256 OZ verifier contract, and a P-256 variant of the Ed25519-only `one-way-channel`.

**Weak spots** [I]: A generic ATECC608A has no vendor attestation certificate (TrustFLEX/Trust&GO parts have one). So "this key is in hardware" rests on our own provisioning record, not a certificate chain. A compromised host can still ask the chip to sign anything, which is why the policy limits matter.

## 2. Technical facts

### 2.1 `secp256r1_verify`

- [V] SDK (soroban-sdk 30.0.0): `secp256r1_verify(&self, public_key: &BytesN<65>, message_digest: &Hash<32>, signature: &BytesN<64>)`. `Hash<32>` can only come from an SDK hash function or the auth payload. A hazmat variant takes a raw 32-byte hash. [21, 22]
- [V] Host function `verify_sig_ecdsa_secp256r1(public_key, msg_digest, signature)`, `min_supported_protocol: 21`. The key must be 65-byte SEC-1 **uncompressed** (`0x04` prefix). Other tags are rejected with "invalid ECDSA public key". The signature is `r||s`, 32-byte big-endian each, both non-zero, and **"`s` must be in the lower range"**. The host rejects high-S with "ECDSA signature 's' part is not normalized to low form". It verifies with `verify_prehash`, so no hashing happens inside the host. [23, 24]
- [I] The ATECC608A outputs raw `r||s` that is not normalized. Roughly half of its signatures will be high-S, so the gateway must set `s = n - s` when `s > n/2` before submitting.
- [V] `__check_auth(env, signature_payload: Hash<32>, signatures, auth_contexts)`. A custom account can pass `signature_payload` straight into `secp256r1_verify`, so the chip signs the 32-byte payload as its digest. [25]
- [I] With OZ smart accounts, signers sign `auth_digest`, not the raw payload (2.3). A raw-P-256 verifier receives `hash: Bytes`. It can call the hazmat verify, or verify over `sha256(auth_digest)` and have the chip sign that.

### 2.2 Network protocol version

- [V] Testnet and mainnet both run **protocol 30** (stellar-core 30.0.0, Horizon 30.0.1). Testnet RPC `getNetwork` also returns `protocolVersion: 30`. Queried 2026-12-04. [26]
- [V] Protocol 30 added native ML-DSA verification. Not needed here. [18]

### 2.3 Smart wallets: signers and policies

| | OpenZeppelin `stellar-accounts` + `smart-account-kit` | `stellar/passkey-kit` |
|---|---|---|
| Status | [V] Releases v0.8.0 and v0.7.3 (2026-10-20). Audit covers RC v0.7.0. The kit itself is "Unaudited integration software". [17, 27] | [V] Active (last push 2026-11-27), "Unaudited software". The repo moved from kalepail. [16] |
| Signer model | [V] `Delegated(Address)` or `External(verifier, key_data)`. Context rules: `Default`, `CallContract(addr)`, `CreateContract(hash)`, plus optional `valid_until`. Max 15 signers and 5 policies per rule. [17, 28, 29] | [V] `Signer::{Policy, Ed25519, Secp256r1(id, BytesN<65>, …)}`. `Secp256r1Signature` requires `authenticator_data` and `client_data_json` (WebAuthn only). Every signature in the map must verify. [16] |
| Raw P-256 (non-WebAuthn) | [V] **None shipped.** Verifiers are Ed25519 and WebAuthn only. [I] A raw-P-256 verifier is about 30 lines behind the `Verifier` trait (`verify(e, hash, key_data, sig_data) -> bool`, `canonicalize_key`). [30, 31] | [V] None. Secp256r1 means WebAuthn. |
| Fallback without new contracts | [I] The gateway can build a WebAuthn-shaped envelope (authenticatorData + clientDataJSON with the challenge) and sign `sha256(authData ‖ sha256(clientData))` with the chip. The deployed WebAuthn verifier then accepts it. The kit even takes a custom `webAuthn` implementation ("primarily for testing"). This works, but it looks like a hack. | [I] The same envelope trick works. |
| Spend limits | [V] The `spending_limit` policy only works on a `CallContract(token)` rule. Params: `spending_limit: i128` and `period_ledgers: u32` (17280 is about 1 day). Only `transfer` is allowed, and the amount is read from arg index 2. **The recipient is not checked.** No per-tx cap. One token per rule. Budget is consumed at authorization. [32, 33] | [V] `SignerLimits` = map of contract to allowed signer keys. Amount limits need a custom policy contract (`sample-policy`). [16] |
| Our needs | [I] Per-tx cap and payee allowlist need a small custom policy (about 1 day of work). Daily cap is covered by `spending_limit`. Owner = `Delegated(G-address)` signer on an admin rule. Device = `External(p256-verifier, pubkey)` on the token rule. | |

### 2.4 Fees for contract-account auth

- [V] "A smart wallet can't pay its own transaction fees." Launchtube is retired and its repo archived. OpenZeppelin Relayer replaces it. [18]
- [V] OZ **Channels** (hosted): `https://channels.openzeppelin.com/testnet` and `https://channels.openzeppelin.com`. Free, fair use, with a per-key daily fee limit. Testnet keys come from `/testnet/gen`. Two modes: `func`+`auth` (recommended; the service builds, simulates and pays) or a pre-signed `xdr`. Timeout must be ≤ 30 s. npm `@openzeppelin/relayer-plugin-channels`. [34, 35]
- [V] Both Passkey Kit and smart-account-kit submit through a relayer that pays fees, so the wallet holds no XLM. [16, 27]
- [V] x402 facilitators: OZ (`https://channels.openzeppelin.com/x402/testnet`), Coinbase (testnet), and community ones. The client signs only auth entries. [13]
- [I] Gateway flow: build the invocation, simulate, sign the auth entry with the ATECC608A, submit `func`+`auth` to Channels. The gateway never holds XLM.

### 2.5 Other bonus tools

- [V] Reflector: testnet forex has no TRY or CLP. Mainnet forex has both. See `2026-12-04-poc-reflector.md`.
- [I] Trustless Work: roles are G-address oriented (earlier research). The device smart account probably cannot hold a TW role, so it supplies signed evidence and a G-account approves.
- [I] ZK on Soroban (BN254/Poseidon) fits poorly. Leave it out.

## 3. Demo stories (2-4 min video)

All three use: real HT-M2808 + LoRa sensor on camera, ATECC608A signing, OZ smart account with a raw-P-256 External signer, OZ Channels for fees, testnet USDC.

| # | Story | Why Stellar is obvious | Bonus tools | Risk |
|---|---|---|---|---|
| A | **"The gateway that cannot be cloned or drained."** The gateway pays for its own backhaul or API per request through x402. The owner sets per-tx 0.05, daily 2 USDC, and an allowlist. On camera: (1) normal payment confirms in about 5 s; (2) we copy the SD card to a second board, and it cannot sign because the key never leaves the chip; (3) "hacked firmware" tries to pay a stranger or go over the cap, and the transaction fails on-chain. | Native P-256 verify (the chip has no Ed25519), contract-account policies, fee sponsorship, x402 on Soroban auth entries | Smart Wallets (OZ smart account) + Reflector (daily cap set in TRY or CLP and converted to USDC on-chain; needs the mainnet forex read from D-017) | Low-medium. x402 with a C-address payer is not explicitly documented [U]. Fallback: direct SAC `transfer`. |
| B | **"Pay-per-packet LoRa relay: Helium hardware, Stellar money."** A farm sensor owner in Chile pays the gateway operator per delivered packet. The gateway signs a P-256 receipt for each packet. Settlement uses batched USDC transfers or a P-256 one-way channel. Side-by-side with Helium: non-transferable DCs bought by burning HNT vs. USDC the operator can cash out. | Cheap USDC micropayments, signed receipts verifiable on-chain, local-currency pricing | Reflector (CLP/TRY price per packet) + Trustless Work (monthly prepaid coverage escrow, released when the device-signed uptime report is approved) + Smart Wallets | Medium. Channel fork = extra contract work. TW approver must be a G-account. |
| C | **"Cold-chain escrow with a hardware witness"** (ties into Stebritra). A buyer pays into a Trustless Work escrow. A LoRa temperature/GPS tag travels with the goods. The buyer's gateway signs "arrived, temperature in range" with the ATECC608A. The attestation is checked on-chain (attestation contract with `secp256r1_verify`), and that triggers milestone approval and release. An out-of-range reading opens a dispute with the signed log as evidence. | Escrow + verifiable physical-world evidence + USDC + fast finality, all on one chain | Trustless Work + Smart Wallets (the gateway's account pays its own LoRa/API costs; or a buyer passkey) + Reflector (price in TRY or CLP) | Medium. Approval is by a backend G-account after the on-chain check [I]. Strongest fit for the TW judge. |

Recommendation [I]: build **A** as the core (smallest scope, clearest "why Stellar"). Add **C** as the story that connects it to Stebritra and Trustless Work. Keep **B** as narration only, unless time allows the P-256 channel.

Implementation notes [I]: normalize low-S; keep each signing within the Channels 30 s timeout; watch the known I2C bus-wedge risk on this board (bus shared with the PMIC) during recording; record the provisioning ceremony (pubkey fingerprint) as the substitute for attestation.

## Sources

1. Helium Data Credit docs: https://docs.helium.com/tokens/data-credit
2. Helium Solana migration (hotspot owner): https://docs.helium.com/solana/migration/hotspot-owner ; IOT token: https://docs.helium.com/iot-token
3. HIP 138: https://raw.githubusercontent.com/helium/HIP/main/0138-return-to-hnt.md ; HIP 86 (status [U]): https://github.com/helium/HIP/blob/main/0086-increase-iot-data-transfer-cost.md
4. Helium roaming deals (no Stellar): https://www.rcrwireless.com/20220125/carriers/lorawan-gets-a-lift-with-helium-new-roaming-tie-up-in-canada-to-go-with-us-and-europe-deals
5. IoTeX ioID (2024-11-20): https://iotex.io/blog/ioid-on-chain-device-identity-for-verifiable-depins/
6. peaq onboard machine: https://docs.peaq.xyz/peaqchain/build/first-depin/onboard-machine ; wallets: https://docs.peaq.xyz/peaqos/wallets
7. Nodle app: https://nodle.com/nodle-app
8. DriftMesh: https://github.com/DriftMeshh/contracts
9. AgentDePIN: https://github.com/SorobanAgents/agentdepin
10. Stellar-IoT: https://github.com/IotAfricaTech/Stellar-IoT
11. SCF #43 D'CENT for Soroban: https://communityfund.stellar.org/submissions/recRuSzuSuhDUrG8c
12. SCF AI Real World Payment Agents: https://communityfund.stellar.org/project/ai-real-world-payment-agents-3nf
13. x402 on Stellar: https://developers.stellar.org/docs/build/agentic-payments/x402 ; overview: https://developers.stellar.org/docs/build/agentic-payments
14. MPP on Stellar: https://developers.stellar.org/docs/build/agentic-payments/mpp
15. one-way-channel (Ed25519 commitments): https://github.com/stellar-experimental/one-way-channel
16. Passkey Kit: https://github.com/stellar/passkey-kit (types: `contracts/smart-wallet-interface/src/types.rs`)
17. OZ stellar-contracts: https://github.com/OpenZeppelin/stellar-contracts ; audit: https://www.openzeppelin.com/news/stellar-contracts-rc-v0.7.0-audit
18. Stellar smart wallets guide: https://developers.stellar.org/docs/build/guides/contract-accounts/smart-wallets
19. DoraHacks Stellar Hacks: Agents winners: https://dorahacks.io/hackathon/stellar-agents-x402-stripe-mpp/winner ; ZK: https://dorahacks.io/hackathon/stellar-hacks-zk/winner ; Build Better: https://dorahacks.io/hackathon/build-on-stellar/winner
20. Stellar PH x Rise In hackathon: https://bitpinas.com/feature/stellar-rise-in-ph-hackathon-concludes/
21. soroban-sdk Crypto: https://docs.rs/soroban-sdk/latest/soroban_sdk/crypto/struct.Crypto.html
22. rs-soroban-env PR #1376: https://github.com/stellar/rs-soroban-env/pull/1376 ; design discussion: https://github.com/stellar/stellar-protocol/discussions/1435
23. Host crypto code (low-S check): https://github.com/stellar/rs-soroban-env/blob/main/soroban-env-host/src/crypto/mod.rs
24. Host function spec: https://github.com/stellar/rs-soroban-env/blob/main/soroban-env-common/env.json
25. CustomAccountInterface: https://docs.rs/soroban-sdk/latest/soroban_sdk/auth/trait.CustomAccountInterface.html
26. https://horizon.stellar.org , https://horizon-testnet.stellar.org , RPC https://soroban-testnet.stellar.org (`getNetwork`, `getVersionInfo`)
27. smart-account-kit: https://github.com/stellar/smart-account-kit
28. OZ signers and verifiers: https://docs.openzeppelin.com/stellar-contracts/accounts/signers-and-verifiers
29. OZ smart account: https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account
30. OZ verifiers source: https://github.com/OpenZeppelin/stellar-contracts/tree/main/packages/accounts/src/verifiers
31. OZ WebAuthn verifier example: https://github.com/OpenZeppelin/stellar-contracts/blob/main/examples/multisig-smart-account/webauthn-verifier/src/contract.rs
32. OZ policies: https://docs.openzeppelin.com/stellar-contracts/accounts/policies
33. OZ spending_limit source: https://github.com/OpenZeppelin/stellar-contracts/blob/main/packages/accounts/src/policies/spending_limit.rs
34. OZ Channels guide: https://docs.openzeppelin.com/relayer/guides/stellar-channels-guide
35. Stellar x402 "built on Stellar" (Channels keys): https://developers.stellar.org/docs/build/apps/x402/built-on-stellar
36. ATECC608B datasheet (P-256 ECDSA/ECDH, 16 slots): https://cdn.sparkfun.com/assets/a/3/7/1/9/ATECC608B_datasheet.pdf
