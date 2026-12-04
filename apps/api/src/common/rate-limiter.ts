/**
 * In-memory sliding-window limiter. Good enough for one API process (no Redis in the MVP,
 * architecture §3). Limits reset on restart; the persistent per-email limit is checked in the DB.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a hit and returns true if the key is still within its limit. */
  consume(key: string): boolean {
    const t = this.now();
    this.sweep(t);
    const from = t - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((x) => x > from);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    return true;
  }

  private sweep(t: number) {
    if (t - this.lastSweep < this.windowMs) return;
    this.lastSweep = t;
    const from = t - this.windowMs;
    for (const [k, list] of this.hits) {
      if (!list.some((x) => x > from)) this.hits.delete(k);
    }
  }
}
