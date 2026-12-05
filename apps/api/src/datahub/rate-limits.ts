import { Injectable } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';

/** Data hub rate limits (in memory, per API process). Tests replace them. */
@Injectable()
export class DatahubRateLimits {
  /** Per IP. */
  readonly quote = new RateLimiter(30, 60_000);
  /** Per IP. */
  readonly relay = new RateLimiter(30, 60_000);
  /** Per device wallet, on top of the per-IP limit. Use `consumeWalletEntry`. */
  readonly relayWallet = new RateLimiter(30, 60 * 60_000);
  /** `wallet|entryHash` → when it was counted against `relayWallet` (oldest first). */
  private readonly countedEntries = new Map<string, number>();
  private readonly countedWindowMs = 60 * 60_000;
  private readonly maxCountedEntries = 50_000;
  /** Per IP, `POST /v1/data/declined` (same as quote). */
  readonly declined = new RateLimiter(30, 60_000);
  /**
   * Per device wallet, declined reports. Below the relay's per-wallet limit, so declined rows can
   * never fill the RelayAttempt hourly cap (60) and hide relay refusals.
   */
  readonly declinedWallet = new RateLimiter(20, 60 * 60_000);
  /** Per IP, `GET /v1/data`. */
  readonly data = new RateLimiter(120, 60_000);

  /**
   * The per-wallet relay quota, counting each distinct auth entry once per window. Anyone can resend
   * a genuine signed entry (they are public on the ledger); a resend must not use up the device's
   * quota, or a stranger could lock a wallet out (pentest 2026-12-05). Only the device can make new
   * entries, so only the device can spend the quota.
   */
  /** `wallet|issuedAt` of each signed quote request already used → when (oldest first). */
  private readonly usedQuotes = new Map<string, number>();

  /**
   * Marks a signed quote request used; false if it was used before. Requests older than twice the
   * clock skew are refused by their time already, so they are forgotten after that.
   */
  useQuoteRequest(wallet: string, issuedAt: number, now = Date.now()): boolean {
    for (const [k, at] of this.usedQuotes) {
      if (at > now - 2 * 60_000) break;
      this.usedQuotes.delete(k);
    }
    const key = `${wallet}|${issuedAt}`;
    if (this.usedQuotes.has(key)) return false;
    this.usedQuotes.set(key, now);
    while (this.usedQuotes.size > this.maxCountedEntries) this.usedQuotes.delete(this.usedQuotes.keys().next().value!);
    return true;
  }

  /** True if this entry was already counted in the window (a resend: the device's or anyone's). */
  isCountedEntry(wallet: string, entryHash: string, now = Date.now()): boolean {
    const at = this.countedEntries.get(`${wallet}|${entryHash}`);
    return at !== undefined && at > now - this.countedWindowMs;
  }

  consumeWalletEntry(wallet: string, entryHash: string, now = Date.now()): boolean {
    for (const [k, at] of this.countedEntries) {
      if (at > now - this.countedWindowMs) break;
      this.countedEntries.delete(k);
    }
    const key = `${wallet}|${entryHash}`;
    if (this.countedEntries.has(key)) return true;
    if (!this.relayWallet.consume(`wallet:${wallet}`)) return false;
    this.countedEntries.set(key, now);
    while (this.countedEntries.size > this.maxCountedEntries) this.countedEntries.delete(this.countedEntries.keys().next().value!);
    return true;
  }
}
