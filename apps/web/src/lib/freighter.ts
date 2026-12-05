"use client";

import { TESTNET_PASSPHRASE } from "./panel";

/**
 * Freighter (browser wallet) access for the owner panel (D-023). The module is loaded on demand
 * in the browser only. The owner's key stays in Freighter: the panel only asks for the address and
 * for signatures of transactions the API built.
 */

export type FreighterResult<T> = { ok: true; value: T } | { ok: false; message: string };

async function api() {
  return (await import("@stellar/freighter-api")).default;
}

function failure(e: unknown, fallback: string): { ok: false; message: string } {
  if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") {
    const m = (e as { message: string }).message;
    if (/declin|reject|denied|cancel/i.test(m)) return { ok: false, message: "The request was declined in Freighter." };
    return { ok: false, message: `${fallback} (${m.slice(0, 120)})` };
  }
  return { ok: false, message: fallback };
}

/** Asks Freighter for the address and checks that it is on the test network. */
export async function connectFreighter(): Promise<FreighterResult<{ address: string }>> {
  try {
    const f = await api();
    const c = await f.isConnected();
    if (c.error || !c.isConnected) {
      return { ok: false, message: "Freighter was not found. Install the Freighter browser extension and reload this page." };
    }
    const access = await f.requestAccess();
    if (access.error || !access.address) return failure(access.error, "Freighter did not share an address.");
    const net = await f.getNetworkDetails();
    if (net.error) return failure(net.error, "Could not read the Freighter network.");
    if (net.networkPassphrase !== TESTNET_PASSPHRASE) {
      return {
        ok: false,
        message: `Freighter is on ${net.network || "another network"}. SteBriTra runs on the Stellar test network: switch Freighter to TESTNET and connect again.`,
      };
    }
    return { ok: true, value: { address: access.address } };
  } catch (e) {
    return failure(e, "Could not connect to Freighter.");
  }
}

/** How long the panel waits for the owner to answer the Freighter prompt. */
export const SIGN_TIMEOUT_MS = 120_000;

/** Resolves with `fallback` when `p` does not settle within `ms` (the Freighter prompt can be left open or hidden). */
export function withTimeout<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race<T | F>([p, timeout]).finally(() => clearTimeout(timer));
}

const SIGN_TIMED_OUT = { timedOut: true } as const;

/** Signs a transaction envelope built by the API. */
export async function signWithFreighter(xdr: string, address: string, networkPassphrase: string): Promise<FreighterResult<string>> {
  try {
    const f = await api();
    const res = await withTimeout(f.signTransaction(xdr, { networkPassphrase, address }), SIGN_TIMEOUT_MS, SIGN_TIMED_OUT);
    if ("timedOut" in res) {
      return {
        ok: false,
        message: "Freighter did not answer. Open the Freighter extension to finish or reject the request, or reload this page and try again.",
      };
    }
    if (res.error || !res.signedTxXdr) return failure(res.error, "Freighter did not sign the transaction.");
    if (res.signerAddress && res.signerAddress !== address) {
      return { ok: false, message: "Freighter signed with a different account. Select the connected account and try again." };
    }
    return { ok: true, value: res.signedTxXdr };
  } catch (e) {
    return failure(e, "Freighter did not sign the transaction.");
  }
}

/** Base64 of the signature bytes, whichever form Freighter answered in (v4 string, v3 bytes). */
function signatureBase64(sig: unknown): string | null {
  if (typeof sig === "string" && sig.length > 0) return sig;
  if (sig instanceof Uint8Array) {
    let bin = "";
    for (const b of sig) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return null;
}

/**
 * Signs a short sign-in text with the account key (SEP-53 `signMessage`). It is not a transaction:
 * it moves nothing and costs nothing. Answers the signature as base64.
 */
export async function signMessageWithFreighter(message: string, address: string): Promise<FreighterResult<string>> {
  try {
    const f = await api();
    const res = await withTimeout(f.signMessage(message, { address, networkPassphrase: TESTNET_PASSPHRASE }), SIGN_TIMEOUT_MS, SIGN_TIMED_OUT);
    if ("timedOut" in res) {
      return { ok: false, message: "Freighter did not answer. Open the Freighter extension to finish or reject the request, then try again." };
    }
    const sig = signatureBase64(res.signedMessage);
    if (res.error || !sig) return failure(res.error, "Freighter did not sign the message.");
    if (res.signerAddress && res.signerAddress !== address) {
      return { ok: false, message: "Freighter signed with a different account. Select the connected account and try again." };
    }
    return { ok: true, value: sig };
  } catch (e) {
    return failure(e, "Could not ask Freighter for a signature.");
  }
}
