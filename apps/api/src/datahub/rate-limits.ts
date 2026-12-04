import { Injectable } from '@nestjs/common';
import { RateLimiter } from '../common/rate-limiter.js';

/** Data hub rate limits (in memory, per API process). Tests replace them. */
@Injectable()
export class DatahubRateLimits {
  /** Per IP. */
  readonly quote = new RateLimiter(30, 60_000);
  /** Per IP. */
  readonly relay = new RateLimiter(30, 60_000);
  /** Per device wallet, on top of the per-IP limit. */
  readonly relayWallet = new RateLimiter(30, 60 * 60_000);
  /** Per IP, `POST /v1/data/declined` (same as quote). */
  readonly declined = new RateLimiter(30, 60_000);
  /**
   * Per device wallet, declined reports. Below the relay's per-wallet limit, so declined rows can
   * never fill the RelayAttempt hourly cap (60) and hide relay refusals.
   */
  readonly declinedWallet = new RateLimiter(20, 60 * 60_000);
  /** Per IP, `GET /v1/data`. */
  readonly data = new RateLimiter(120, 60_000);
}
