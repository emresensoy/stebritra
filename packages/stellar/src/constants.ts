import { Networks } from "@stellar/stellar-sdk";

/** Reflector Pulse oracles on mainnet, read by simulation only (D-017, `docs/research/2026-12-04-poc-reflector.md`). */
export const REFLECTOR_MAINNET = {
  networkPassphrase: Networks.PUBLIC,
  rpcUrl: "https://mainnet.sorobanrpc.com",
  /** Forex Pulse: USD per one unit of a fiat currency, `lastprice(Other(code))`. */
  forexOracleId: "CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC",
  /** CEX & DEX Pulse: USD per USDC, `lastprice(Other("USDC"))`. */
  usdcOracleId: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
} as const;
