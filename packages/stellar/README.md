# @stebritra/stellar

Stellar building blocks for the Stebritra API and worker. Pure TypeScript (ESM, Node 24). No NestJS, no
database, no key storage, no signing.

| Part | Exports |
|---|---|
| XDR validation (architecture §9.2) | `validateUnsignedXdr`, `hashUnsignedXdr`, `transactionHash`, intent types |
| Trustless Work V1 client (§6.2, §7) | `TrustlessWorkClient`, `expectedEscrowFrom`, `toTwAmount`, `fromTwAmount` |
| Reflector price client (§8, D-017) | `ReflectorPriceClient`, `SorobanSimulationReader` |
| Constants | `TESTNET`, `REFLECTOR_MAINNET` |

Money is always `bigint` in base/minor units (USDC: 7 decimals), as in `@stebritra/shared`.

## 1. XDR validation

```ts
const r = validateUnsignedXdr(unsignedXdr, {
  kind: "tw.fund",
  networkPassphrase: TESTNET.networkPassphrase,
  source: buyerWallet,              // tx source = the key that will sign
  contractId: order.escrowContractId,
  amount: order.usdcAmount,
  tokenContractId: TESTNET.usdcContractId,
  escrow: expectedEscrowFrom(deployInput, TESTNET.usdcContractId), // optional for fund
});
if (!r.ok) markFailed(r.reasons);   // never sign
```

`validateUnsignedXdr(xdr, intent, options?)` returns `{ ok: true } | { ok: false, reasons: string[] }` and
never throws. It collects every mismatch, not only the first.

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

- Operation is `invokeHostFunction` calling a contract (not a deploy/upload host function).
- Contract id and function name match. Memo is `none`. Soroban transaction data is present.
- Exactly one authorization entry. It must use `sourceAccount` credentials (an `address` credential entry is
  refused). Its root invocation must equal the invoked call (same contract, function, arguments), and its
  nested invocations must be exactly the expected ones: none, except `tw.fund`, where it must be exactly
  one `transfer(source, escrowContract, amount)` on `tokenContractId`.
- Arguments, per function (decoded from the PoC transactions):

| Intent | Function | Arguments checked |
|---|---|---|
| `tw.deploy` | `tw_new_single_release_escrow` on `factoryContractId` | deployer = source; wasm hash (if `wasmHash` given); init fn `initialize_escrow`; empty constructor args; the escrow struct (below) |
| `tw.fund` | `fund_escrow` | signer = source; amount; struct amount + trustline (or the full terms when `escrow` is given) |
| `tw.changeMilestoneStatus` | `change_milestone_status` | index, status, evidence, service provider = source |
| `tw.approveMilestone` | `approve_milestone` | index, approver = source |
| `tw.releaseFunds` | `release_funds` | release signer = source, Trustless Work fee address |
| `tw.dispute` | `dispute_escrow` | signer = source |
| `tw.resolveDispute` | `resolve_dispute` | resolver = source, TW fee address, distributions map equal to the intent (same addresses, same gross amounts, nothing extra) |

Escrow struct (deploy, and fund when `escrow` is given): amount, `platform_fee` (bps, 1.5 % = 150), all six
roles, `trustline.address` = token contract, engagement id, title, description, milestone descriptions,
`receiver_memo = 0`, and no unknown fields. At deploy also: flags all false, milestones `pending`, empty
evidence, not approved.

### Classic payment intent (`payment`, Gaian payout)

Operation type `payment`; destination; asset code and issuer (native XLM refused); amount in base units;
memo type `text` and exact value; no authorization entries and no Soroban data.

### Deliberately not checked

- The network passphrase cannot be read from an unsigned XDR. We only enforce that the passphrase we decode
  and would sign with is allowed. A transaction built for another network fails on submission, not here.
- Sequence number (Horizon rejects a wrong one; nothing to gain by forging it).
- Soroban footprint and resource limits (they cannot authorize anything; their cost is capped by the fee limit).
- Contract behaviour: we check what is called and authorized, not what the contract code does with it.
- Whether the roles themselves are right for the order (§9.3 arbiter guard): the caller builds the intent
  from the order, and that guard belongs in the API.

### Hashes

- `hashUnsignedXdr(xdr)`: SHA-256 hex of the decoded envelope bytes, for `ChainAction.unsignedXdrHash`.
- `transactionHash(xdr, passphrase)`: the network transaction hash. Signatures do not change it, so it is
  already the on-chain hash (`ChainAction.txHash`). Throws on undecodable input.

## 2. Trustless Work V1 client

```ts
const tw = new TrustlessWorkClient({ baseUrl: env.TW_API_URL, apiKey: env.TW_API_KEY });
const built = await tw.fundEscrow({ contractId, signer: buyer, amount: 1_000_000_000n });
if (built.ok) validateUnsignedXdr(built.value.unsignedXdr, intent);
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
| `resolveDispute({ contractId, disputeResolver, distributions })` | `POST /escrow/single-release/resolve-dispute` |
| `sendTransaction(signedXdr)` | `POST /helper/send-transaction` |
| `getEscrowsByContractIds(ids, { validateOnChain = true })` | `GET /helper/get-escrow-by-contract-ids` |

- Error kinds: `invalid_input` (zod; no request sent), `network`, `http`, `invalid_response` (body is not
  JSON or does not match the schema), `failed` (TW answered `status: "FAILED"` or a build without a
  transaction).
- Amounts are `bigint` USDC base units; the client converts to TW's JSON numbers and refuses amounts that a
  double cannot carry exactly. `platformFeeBps` is sent as a percent (`150 -> 1.5`).
- `trustline` must include `symbol`; the `@trustless-work/escrow` SDK type omits it but the API requires it.
- Indexer escrows come back with `amount`/`balance` in base units and `platformFeeBps`.
- The API key lives in a private field; it is never logged, put in errors or serialized. `baseUrl` must be
  https (localhost excepted).
- `expectedEscrowFrom(deployInput, tokenContractId)` gives the `ExpectedEscrow` for the deploy/fund intents.

## 3. Reflector price client (D-017)

```ts
const prices = new ReflectorPriceClient(); // mainnet RPC + oracles from REFLECTOR_MAINNET
const q = await prices.quote(listing.priceCurrency, listing.priceMinor);
if (q.ok) order.lock(q.quote.usdcBaseUnits, q.quote.fx, q.quote.usdc);
```

- `quote(currency, amountMinor)`: `USDC` passes through unchanged (`fx`/`usdc` null, no RPC call); fiat
  goes to `fiatToUsdc`.
- `fiatToUsdc(code, fiatMinor)`: `lastprice(Other(code))` on the Forex Pulse oracle and
  `lastprice(Other("USDC"))` on the CEX & DEX Pulse oracle, then
  `floor(fiatMinor * fxRaw * 10^usdcDec * 10^7 / (10^fiatDec * 10^fxDec * usdcRaw))`. Fiat minor units come
  from `@stebritra/shared` (`minorUnits`). Oracle `decimals()` is read once per oracle and cached (today 14
  for both).
- Each price: `{ oracleId, asset, raw, decimals, timestamp }` (unix seconds) for the order's price lock.
- Errors: `unsupported_currency`, `invalid_amount`, `missing`, `stale` (older than 900 s), `rpc`,
  `invalid_response`.
- Prices are cached 60 s (injectable clock `nowMs`). A failed read is not cached.
- `SorobanSimulationReader` does the reads: `simulateTransaction` only, random source account, never
  signs or submits. Calls are serialized at least 700 ms apart; HTTP 429 is retried with backoff
  (2 s, 4 s, ...; 5 retries). RPC URL, oracle ids, spacing and retry are configurable.
- Not done: a USDC/USD band check (e.g. refuse outside 0.99–1.01) is an open owner decision; the quote
  divides by the oracle USDC price.

## Tests

```sh
pnpm --filter @stebritra/stellar test          # unit tests, no network
STEBRITRA_LIVE_TESTS=1 pnpm --filter @stebritra/stellar test   # + live read-only tests
```

Unit tests use the unsigned XDRs the TW testnet API returned during the PoC
(`test/fixtures/tw-poc-unsigned.json`, public data) plus forged variants, a mocked `fetch` and a fake RPC.
The live tests read Reflector on mainnet by simulation, read the TW indexer and build (never sign or
submit) one TW deploy transaction, which must pass `validateUnsignedXdr`. They take `TW_API_KEY` and
`TW_API_URL` from the environment or from `/root/secrets/stebritra/tw.env`.
