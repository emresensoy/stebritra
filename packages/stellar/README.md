# @stebritra/stellar

Stellar building blocks for the Stebritra API and worker. Pure TypeScript (ESM, Node 24). No NestJS, no
database, no key storage, no signing.

| Part | Exports |
|---|---|
| XDR validation (architecture §9.2, §9.3) | `validateUnsignedXdr`, `escrowContractIdFromDeploy`, `checkDistributionPolicy`, `hashUnsignedXdr`, `transactionHash`, intent types |
| Trustless Work V1 client (§6.2, §7) | `TrustlessWorkClient`, `deployIntent`, `fundIntent`, `TESTNET_TW`, `expectedEscrowFrom`, `toTwAmount`, `fromTwAmount` |
| Chain reads (§7, source of truth) | `verifyEscrowInstance`, `confirmTransaction`, `readTokenBalance`, `testnetRpc` |
| Reflector price client (§8, D-017) | `ReflectorPriceClient`, `SorobanSimulationReader` |
| Constants | `TESTNET`, `REFLECTOR_MAINNET` |

Money is always `bigint` in base/minor units (USDC: 7 decimals), as in `@stebritra/shared`.

## 0. Trust model and the escrow flow

Trustless Work builds our transactions and runs an indexer, but nothing it *reports* is trusted. Only
what we decode from the XDR before signing, and what we read from the chain ourselves, counts.

```ts
const { server, reader } = testnetRpc();

// deploy (admin signs)
const built = await tw.deploySingleRelease(input);
const v = validateUnsignedXdr(built.value.unsignedXdr, deployIntent(input, TESTNET_TW));
if (!v.ok) return fail(v.reasons);
const escrowId = escrowContractIdFromDeploy(built.value.unsignedXdr, TESTNET_TW.networkPassphrase);
// store escrowId and v.hash (ChainAction.txHash) now; sign v.tx (not a re-decoded copy)
await tw.sendTransaction(signed, { expectedContractId: escrowId }); // "mismatch" if TW says otherwise
await confirmTransaction(server, v.hash);                           // our own hash, our own RPC

// before the first fund
const inst = await verifyEscrowInstance(server, escrowId, TESTNET_TW.wasmHash); // must be { ok: true }
const f = await tw.fundEscrow({ contractId: escrowId, signer: buyer, amount: input.amount });
validateUnsignedXdr(f.value.unsignedXdr, fundIntent(input, escrowId, TESTNET_TW));

// dispute resolution: size from the chain, never from the TW indexer
const balance = await readTokenBalance(reader, TESTNET_TW.tokenContractId, escrowId);
```

- **Escrow id:** derived from the validated deploy XDR, as the SHA-256 of
  `HashIdPreimage::ContractId { networkId, fromAddress(TW deployer contract, salt = deploy arg 2) }`.
  This matches both PoC escrows. Store this id on the order. Refuse any `contractId` from TW that differs:
  `sendTransaction(..., { expectedContractId })` returns `error.kind: "mismatch"`, and
  `getEscrowsByContractIds` returns only the ids you asked for.
- **Escrow code:** `verifyEscrowInstance` reads the contract instance ledger entry and checks that its
  executable is the pinned wasm hash (`TESTNET.twEscrowWasmHash`). Run it before the first fund.
- **Indexer data** (balance, flags, milestone status) is informational only: show it, reconcile with it,
  but never move money or advance an order on it. Confirm transactions with `confirmTransaction`.

## 1. XDR validation

`validateUnsignedXdr(xdr, intent, options?)` never throws. It collects every mismatch, not only the first.
It returns `{ ok: true, tx, hash }` or `{ ok: false, reasons: string[] }`.

- `tx` is the decoded `Transaction` that was checked. Sign exactly this object.
- `hash` is its network hash, the future on-chain hash. Record it as `ChainAction.txHash` at build time.
- **The signer must assert that its network passphrase equals `intent.networkPassphrase`.** `tx` is bound
  to that passphrase.

Options: `now` (default: current time), `maxValiditySeconds` (default 600), `maxFeeStroops` (default
5,000,000 = 0.5 XLM), `allowedNetworks` (default: testnet passphrase only).

### Checked for every intent

- The intent's network passphrase is in `allowedNetworks` (mainnet is refused unless allowed). The XDR is
  decoded and hashed with this passphrase.
- Plain `Transaction` envelope: a fee bump envelope is refused.
- No signatures yet.
- Transaction source account equals `intent.source` (a muxed `M...` source does not match a `G...`).
- Fee (inclusion + Soroban resource fee) is at most `maxFeeStroops`.
- Time bounds: present, `maxTime != 0`, not expired, `maxTime - now <= maxValiditySeconds`, `minTime <= now`.
- No other preconditions: ledger bounds, min sequence, min sequence age/gap and extra signers are refused.
- Exactly one operation, without its own source account.

### Trustless Work intents (`tw.*`)

Arguments are compared **with their ScVal type** (SEP-51 JSON form: `{ "i128": "1" }`,
`{ "address": "G..." }`, `{ "string": "..." }`, ...). An amount as `u64` instead of `i128`, or an address
as a string, is a mismatch even if the value looks the same.

- Operation is `invokeHostFunction` calling a contract (not a deploy/upload host function).
- Contract id and function name match. Memo is `none`. Soroban transaction data is present.
- Exactly one authorization entry. It must use `sourceAccount` credentials (an `address` credential entry is
  refused). Its root invocation must equal the invoked call (same contract, function, typed arguments), and
  its nested invocations must be exactly the expected ones: none, except `tw.fund`, where it must be exactly
  one `transfer(source, escrowContract, amount)` on `tokenContractId`.
- Arguments, per function (decoded from the PoC transactions):

| Intent | Function | Arguments checked |
|---|---|---|
| `tw.deploy` | `tw_new_single_release_escrow` on `factoryContractId` | deployer (address) = source; wasm hash (bytes) = **required** pinned `wasmHash`; salt is 32 bytes; init fn symbol `initialize_escrow`; empty constructor args; escrow struct |
| `tw.fund` | `fund_escrow` | signer = source; escrow struct = the **required** full `escrow` terms; amount (i128); `amount == escrow.amount` |
| `tw.changeMilestoneStatus` | `change_milestone_status` | index (u32), status, evidence (string), service provider = source |
| `tw.approveMilestone` | `approve_milestone` | index (u32), approver = source |
| `tw.releaseFunds` | `release_funds` | release signer = source, Trustless Work fee address |
| `tw.dispute` | `dispute_escrow` | signer = source |
| `tw.resolveDispute` | `resolve_dispute` | resolver = source, TW fee address, distributions map equal to the intent, plus the arbiter guard |

Escrow struct (deploy and fund): exact field set; amount (i128), `platform_fee` (u32 bps, 1.5 % = 150), all
six roles (address), `trustline` = `{ address: token contract }`, engagement id, title, description,
milestone descriptions, `receiver_memo = 0`. At deploy also: flags all false, milestones `pending`, empty
evidence, not approved.

**Arbiter guard (§9.3)**, in `tw.resolveDispute` and in `TrustlessWorkClient.resolveDispute`
(`checkDistributionPolicy`):
- recipients only `parties.buyer` and/or `parties.seller`;
- no duplicates;
- every amount positive;
- the sum equals `escrowBalance`.

Take `escrowBalance` from `readTokenBalance`, not from the indexer.

### Classic payment intent (`payment`, Gaian payout)

Operation type `payment`; destination; asset code and issuer (native XLM refused); amount in base units;
memo type `text` and exact value; no authorization entries and no Soroban data.

### Deliberately not checked

- The network passphrase cannot be read from an unsigned XDR. We only enforce that the passphrase we decode
  and would sign with is allowed (and the signer must use the same one).
- Sequence number (Horizon rejects a wrong one; nothing to gain by forging it).
- Soroban footprint and resource limits (they cannot authorize anything; their cost is capped by the fee limit).
- Contract behaviour beyond the pinned wasm hash: we check what is called and authorized.
- The deploy salt value (any 32 bytes). It only determines the escrow id, which we derive ourselves.

### Hashes and ids

- `hashUnsignedXdr(xdr)`: SHA-256 hex of the decoded envelope bytes, for `ChainAction.unsignedXdrHash`.
- `transactionHash(xdr, passphrase)`: the network transaction hash (same as the validator's `hash`).
  Signatures do not change it. Throws on undecodable input.
- `escrowContractIdFromDeploy(xdr, passphrase)`: see §0. Call it only on a deploy XDR that passed
  validation. Throws if the XDR is not a `tw_new_single_release_escrow` call.

## 2. Trustless Work V1 client

```ts
const tw = new TrustlessWorkClient({ baseUrl: env.TW_API_URL, apiKey: env.TW_API_KEY });
```

Methods (all return `TwResult<T> = { ok: true, value } | { ok: false, error: { kind, message, status?, details? } }`):

| Method | Endpoint |
|---|---|
| `deploySingleRelease(input)` | `POST /deployer/single-release` |
| `fundEscrow({ contractId, signer, amount })` | `POST /escrow/single-release/fund-escrow` |
| `changeMilestoneStatus({ contractId, milestoneIndex, newStatus, newEvidence, serviceProvider })` | `POST /escrow/single-release/change-milestone-status` |
| `approveMilestone({ contractId, milestoneIndex, approver })` | `POST /escrow/single-release/approve-milestone` |
| `releaseFunds({ contractId, releaseSigner })` | `POST /escrow/single-release/release-funds` |
| `disputeEscrow({ contractId, signer })` | `POST /escrow/single-release/dispute-escrow` |
| `resolveDispute({ contractId, disputeResolver, distributions, parties, escrowBalance })` | `POST /escrow/single-release/resolve-dispute` |
| `sendTransaction(signedXdr, { expectedContractId? })` | `POST /helper/send-transaction` |
| `getEscrowsByContractIds(ids, { validateOnChain = true })` | `GET /helper/get-escrow-by-contract-ids` |

- **Error kinds:**
  - `invalid_input`: zod or arbiter guard failed; no request is sent.
  - `network`
  - `http`
  - `invalid_response`: the body is not JSON, does not match the schema, or roles/trustline are not
    Stellar addresses.
  - `failed`: TW answered `status: "FAILED"`, or a build came back without a transaction.
  - `mismatch`: the reported contract id differs from `expectedContractId`. The transaction may still
    have been submitted.
- **Amounts** are `bigint` USDC base units. The client converts them to TW's JSON numbers. It refuses
  negative amounts, amounts above `MAX_TW_AMOUNT_BASE_UNITS` (2^53 − 1 stroops, about 900.7 M USDC) and
  values a double cannot carry exactly. `fromTwAmount` returns null above the same limit.
- **Rounding:** TW's number-to-stroops conversion was observed to be exact. The live check on
  2026-12-04 used 669.2761006, 100.0000092, 100.0000183 and 100.0000274 USDC; TW encoded
  6692761006, 1000000092, 1000000183 and 1000000274 stroops, not the truncated values. Amounts are never
  adjusted silently. If TW ever encodes a different amount, the validator refuses the XDR
  (`escrow.amount` / `amount` mismatch).
- `platformFeeBps` is sent as a percent (`150 -> 1.5`).
- `trustline` must include `symbol`. The `@trustless-work/escrow` SDK type omits it, but the API requires it.
- Indexer escrows come back with `amount`/`balance` in base units and `platformFeeBps`. They are
  informational (see §0).
- **API key:** it lives in a private field and is never logged, put in errors or serialized.
- **Transport:** `baseUrl` must be https (localhost excepted). Redirects are refused (`redirect: "error"`).
- **Intent builders:**
  - `deployIntent(input, cfg)` pins `cfg.wasmHash`.
  - `fundIntent(input, escrowId, cfg)` carries the full escrow terms.
  - `TESTNET_TW` holds the testnet config.
  - `expectedEscrowFrom(input, token)` gives the bare terms.

## 3. Chain reads

All read-only; nothing is signed or submitted.

- `verifyEscrowInstance(server, contractId, wasmHash)` (`getContractInstance`) returns `{ ok: true }` or
  `{ ok: false, kind: "invalid_input" | "unavailable" | "wrong_executable", message }`.
- `confirmTransaction(server, txHash)` (`getTransaction`) returns `success` / `failed` (with ledger),
  `not_found` (not yet applied, or outside the RPC retention window), or `error`.
- `readTokenBalance(reader, token, holder)` simulates `balance(holder)` on the token contract and returns
  a `bigint`. It throws `ContractReadError`.
- `testnetRpc()` returns `{ server, reader }` for `TESTNET.sorobanRpcUrl`.

## 4. Reflector price client (D-017)

```ts
const prices = new ReflectorPriceClient(); // mainnet RPC + oracles from REFLECTOR_MAINNET
const q = await prices.quote(listing.priceCurrency, listing.priceMinor);
if (q.ok) order.lock(q.quote.usdcBaseUnits, q.quote.fx, q.quote.usdc); // store raw i128 as strings
```

- **`quote(currency, amountMinor)`:** `USDC` passes through unchanged (`fx`/`usdc` null, no RPC call).
  Fiat goes to `fiatToUsdc`.
- **`fiatToUsdc(code, fiatMinor)`:**
  - Reads `lastprice(Other(code))` on the Forex Pulse oracle and `lastprice(Other("USDC"))` on the
    CEX & DEX Pulse oracle.
  - Computes `floor(fiatMinor * fxRaw * 10^usdcDec * 10^7 / (10^fiatDec * 10^fxDec * usdcRaw))`.
  - Fiat minor units come from `@stebritra/shared` (`minorUnits`).
- **Each price:** `{ oracleId, asset, raw, decimals, timestamp }` (unix seconds). Store `raw.toString()`
  (i128, 14 decimals today) on the order.
- **Errors:**
  - `unsupported_currency`, `invalid_amount`
  - `missing`, `stale` (older than 900 s)
  - `rpc`, `invalid_response`
  - `out_of_bounds`: USDC/USD outside `usdcBoundsBps`, default 9500–10500 = 0.95–1.05. This is a
    safety bound only; inside the band the conversion still divides by the oracle USDC price.
  - `price_jump`: a fiat price moved more than `maxFxMoveBps` (default 1000 = 10 %) from the last
    accepted price for that currency within `fxMoveWindowMs` (default 1 h). A refused price does not
    become the new reference. After the window, the new level is accepted.
- **Caches:** prices 60 s; oracle `decimals()` 1 h (`decimalsTtlMs`). Failed reads are not cached. The
  clock is injectable (`nowMs`).
- **`SorobanSimulationReader`** does the reads:
  - `simulateTransaction` only, from a random source account; it never signs or submits.
  - Calls are serialized at least 700 ms apart.
  - HTTP 429 is retried with backoff (2 s, 4 s, ...; 5 retries).
  - RPC URL, oracle ids, spacing and retry are configurable.

## Tests

```sh
pnpm --filter @stebritra/stellar test          # unit tests, no network
STEBRITRA_LIVE_TESTS=1 pnpm --filter @stebritra/stellar test   # + live read-only tests
```

**Unit tests** use these fixtures, plus forged variants, a mocked `fetch` and fake RPCs:
- `test/fixtures/tw-poc-unsigned.json`: the unsigned XDRs the TW testnet API returned during the PoC.
- `test/fixtures/contract-instances.json`: testnet contract instances.

Both are public data.

**Live tests** take `TW_API_KEY` and `TW_API_URL` from the environment or from
`/root/secrets/stebritra/tw.env`. They:
- read Reflector on mainnet by simulation;
- read the TW indexer;
- build (never sign or submit) TW deploy transactions, which must pass validation;
- check the PoC escrow's wasm hash and transaction status;
- read escrow balances on testnet.
