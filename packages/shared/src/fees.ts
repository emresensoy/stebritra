import { applyBps } from "./money.js";

// D-009: the seller pays the fees. Escrow amount = price; on release the seller receives
// price - platform fee - Trustless Work fee. The chain result is authoritative; this is for display.
export const TRUSTLESS_WORK_FEE_BPS = 30; // 0.3 %
export const DEFAULT_PLATFORM_FEE_BPS = 150; // 1.5 %, owner's initial figure (not final)

export interface FeeBreakdown {
  gross: bigint;
  platformFee: bigint;
  trustlessWorkFee: bigint;
  net: bigint;
}

export function sellerNet(gross: bigint, platformFeeBps = DEFAULT_PLATFORM_FEE_BPS): FeeBreakdown {
  const platformFee = applyBps(gross, platformFeeBps);
  const trustlessWorkFee = applyBps(gross, TRUSTLESS_WORK_FEE_BPS);
  return { gross, platformFee, trustlessWorkFee, net: gross - platformFee - trustlessWorkFee };
}
