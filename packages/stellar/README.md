# @stebritra/stellar

Stellar building blocks for the Stebritra API. Pure TypeScript (ESM, Node 24). No NestJS, no
database, no key storage, no signing. The owner panel's `GET /v1/fx` uses it (`apps/api/src/owner/fx.service.ts`).

| Part | Exports |
|---|---|
| Reflector price client (D-017) | `ReflectorPriceClient`, `SorobanSimulationReader`, `ContractReadError` |
| Constants | `REFLECTOR_MAINNET` |

Money is always `bigint` in base/minor units (USDC: 7 decimals), as in `@stebritra/shared`.

The Trustless Work V1 client and the escrow XDR validator of the paused marketplace were removed
(D-021); they are in the git history if the optional Trustless Work add-on (D-020) is built.

## Reflector price client (D-017)

```ts
const prices = new ReflectorPriceClient(); // mainnet RPC + oracles from REFLECTOR_MAINNET
const q = await prices.fiatToUsdc("TRY", 150_000n); // 1500.00 TRY
if (q.ok) console.log(q.quote.usdcBaseUnits, q.quote.fx, q.quote.usdc);
```

- **`quote(currency, amountMinor)`:** `USDC` passes through unchanged (`fx`/`usdc` null, no RPC call).
  Fiat goes to `fiatToUsdc`.
- **`fiatToUsdc(code, fiatMinor)`:**
  - Reads `lastprice(Other(code))` on the Forex Pulse oracle and `lastprice(Other("USDC"))` on the
    CEX & DEX Pulse oracle.
  - Computes `floor(fiatMinor * fxRaw * 10^usdcDec * 10^7 / (10^fiatDec * 10^fxDec * usdcRaw))`.
  - Fiat minor units come from `@stebritra/shared` (`minorUnits`).
- **Each price:** `{ oracleId, asset, raw, decimals, timestamp }` (unix seconds). Keep `raw.toString()`
  (i128, 14 decimals today) when a price must be recorded.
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
pnpm --filter @stebritra/stellar test          # unit tests, no network (fake RPC)
STEBRITRA_LIVE_TESTS=1 pnpm --filter @stebritra/stellar test   # + live read of Reflector on mainnet (simulation only)
```
