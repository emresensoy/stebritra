import { Networks } from "@stellar/stellar-sdk";

/**
 * Testnet values verified in the Trustless Work PoC (2026-12-03, `docs/research/2026-12-03-poc-trustless-work-v1.md`).
 * The contract ids come from the decoded unsigned transactions that the TW V1 API returned.
 */
export const TESTNET = {
  networkPassphrase: Networks.TESTNET,
  horizonUrl: "https://horizon-testnet.stellar.org",
  sorobanRpcUrl: "https://soroban-testnet.stellar.org",
  /** Circle testnet USDC (classic asset). */
  usdcCode: "USDC",
  usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  /** Stellar Asset Contract of testnet USDC; this is the escrow `trustline.address` on chain. */
  usdcContractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  /** TW V1 deployer contract (`contractBaseId`); deploy calls `tw_new_single_release_escrow` on it. */
  twEscrowFactoryId: "CDHBR6AFWLSLZGAQSXGYRBUEMZHV4AYHH7EAXVOU5VKOV3P5LSERR37D",
  /** Wasm hash of the TW single-release escrow, as passed to the deployer in both PoC deploys. */
  twEscrowWasmHash: "7c3f7b2af92ad86092708b23babf80f9e1308d7f3ce18b703b9499192ecc934b",
  /** Trustless Work fee receiver, passed by TW as the 2nd argument of `release_funds` / `resolve_dispute`. */
  twFeeAddress: "GA6KH5VWPCHBOEF63X57SPX6T4H366YFFKKGCVDBTXT2N7JVL6PJCK7G",
  twApiUrl: "https://dev.api.trustlesswork.com",
} as const;

/** Reflector Pulse oracles on mainnet, read by simulation only (D-017, `docs/research/2026-12-04-poc-reflector.md`). */
export const REFLECTOR_MAINNET = {
  networkPassphrase: Networks.PUBLIC,
  rpcUrl: "https://mainnet.sorobanrpc.com",
  /** Forex Pulse: USD per one unit of a fiat currency, `lastprice(Other(code))`. */
  forexOracleId: "CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC",
  /** CEX & DEX Pulse: USD per USDC, `lastprice(Other("USDC"))`. */
  usdcOracleId: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
} as const;
