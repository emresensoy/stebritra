# PoC — Reflector price oracle (2026-12-04)

Goal: verify which fiat currencies Reflector offers on testnet and mainnet, how fresh the prices
are, and how a listing price in local currency converts to a USDC amount.

Script: `poc/reflector.mjs`. Raw output: `poc/results/reflector-2026-12-04T08-01-52-266Z.json`.
Every call was a Soroban RPC `simulateTransaction` (read-only). Nothing was signed or submitted,
and no account was needed.

## Contract addresses

Source: Reflector's own node configuration, `https://orchestrator.reflector.network/config` and
`https://orchestrator-testnet.reflector.network/config`. The docs site renders with JavaScript and
does not show addresses to plain fetches. Each address below was then confirmed on-chain (`base`,
`assets`, `decimals`, `version`).

| Network | Feed | Pulse contract (free, 5 min) |
|---|---|---|
| testnet | Forex | `CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W` |
| testnet | CEX & DEX | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` |
| testnet | Stellar DEX | `CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP` (not queried) |
| mainnet | Forex | `CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC` |
| mainnet | CEX & DEX | `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN` |
| mainnet | Stellar DEX | `CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M` (not queried) |

Beam contracts (faster updates, paid per asset in XRF) also exist. They are not needed.

## Findings

- **[V] Testnet forex has only 9 assets:** EUR GBP CHF CAD MXN ARS BRL THB XAU.
  **TRY and CLP are not on testnet.** These are the hackathon's two home currencies (Chile/Türkiye).
- **[V] Mainnet forex has 24 assets:** EUR GBP CAD BRL JPY CNY MXN KRW **TRY** ARS PEN VES **CLP** CRC CDF
  COP HKD INR NGN PHP RUB ZAR XAU KES. VND is on neither network.
- **[V] Format:**
  - Base `Other:USD`, 14 decimals.
  - Resolution 300 s.
  - Contract version 7.
  - History retention 86400 s (24 h).
  - The price is USD per one unit of the currency. TRY is `0.01960875532923`, so 1 USD = 50.9976 TRY.
- **[V] Freshness:**
  - Testnet is live like mainnet. Both had `last_timestamp` 112 s old at the read.
  - `prices(asset, 12)` returned 13 records with a maximum gap of 300 s, so the last hour had no missed update.
  - Testnet and mainnet values differ slightly (EUR 1.08270 vs 1.08201). They are separate feeds.
- **[V] Accuracy (mainnet):**
  - Against ECB reference rates (frankfurter.app, 2026-12-03): 0.004–0.37 % deviation. TRY 0.225 %.
  - Against open.er-api.com (2026-12-04 00:02Z) for non-ECB currencies:
    - CLP 0.40 %, TRY 0.05 %, ARS 0.003 %
    - COP 0.83 %, VES 0.95 %
    - all others under 0.5 %
  - These are differences between feeds of different ages, not errors.
- **[V] USDC/USD** (CEX & DEX feed): 1.00148 on both networks.
- **[V] Cost and speed:**
  - Simulation is free and needs no account. Testnet RPC p50 137 ms.
  - Mainnet public RPC (`mainnet.sorobanrpc.com`) returned HTTP 429 on rapid calls. It worked with 0.7 s spacing.
  - If a Soroban contract made the same read inside a transaction, it would cost about 7,400–9,100 stroops resource fee.
- **[V] Conversion example (integer math, floor, USDC 7 decimals):**
  - 1500.00 TRY × 0.01960875532923 USD/TRY ÷ 1.00148 USD/USDC = **29.3696260 USDC** (`293696260` base units)
  - 250.00 BRL = 44.3629507 USDC

## Implications for Stebritra

1. If price display uses the testnet oracle, TRY and CLP listings are impossible during the hackathon.
   The escrow runs on testnet, but the price lock in `pricing` is off-chain (the backend locks the USDC
   amount at order creation). No contract needs the oracle on the same network. Reading the
   **mainnet Forex Pulse oracle** by simulation is free, read-only and creates no mainnet
   transaction.
2. Staleness guard: refuse a quote if the price is older than 900 s (3 updates) and show
   "price unavailable". Lock the quote with the oracle timestamp and contract ID on the order.
3. Mainnet public RPC rate-limits. Cache prices for 60 s and read all needed currencies in one
   pass per minute (24 calls, spaced), or use a second RPC provider.
4. USD → USDC: either divide by the USDC/USD oracle price, or treat 1 USDC = 1 USD and refuse
   quotes while USDC/USD is outside 0.99–1.01. Owner decision.
