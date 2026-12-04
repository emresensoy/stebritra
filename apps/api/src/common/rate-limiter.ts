import { isIP } from 'node:net';

/**
 * Rate-limit key for a client IP. IPv4 (and IPv4-mapped IPv6) as is; IPv6 by its /64 prefix,
 * because one client usually controls a whole /64 and could rotate addresses inside it.
 */
export function ipKey(ip: string | undefined): string {
  if (!ip) return 'ip:unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return `ip:${mapped[1]}`;
  if (isIP(ip) !== 6) return `ip:${ip}`;
  return `ip6:${expandIPv6(ip).slice(0, 4).join(':')}::/64`;
}

/** Eight 4-digit lowercase hextets. Assumes a valid IPv6 address (zone id stripped). */
function expandIPv6(ip: string): string[] {
  let addr = ip.split('%')[0]!.toLowerCase();
  // An embedded IPv4 tail (e.g. 64:ff9b::1.2.3.4) becomes two hextets.
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    addr = addr.slice(0, v4.index) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const [head, tail] = addr.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const fill = tail !== undefined ? Array<string>(8 - h.length - t.length).fill('0') : [];
  return [...h, ...fill, ...t].map((x) => x.padStart(4, '0'));
}

/**
 * In-memory sliding-window limiter. Good enough for one API process (no Redis in the MVP,
 * architecture §3). Limits reset on restart; the persistent per-email limit is checked in the DB.
 * The number of tracked keys is capped; past the cap the least recently used key is evicted.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private lastSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
  ) {}

  /** Records a hit and returns true if the key is still within its limit. */
  consume(key: string): boolean {
    const t = this.now();
    this.sweep(t);
    const from = t - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((x) => x > from);
    // Re-insert to keep Map order = least recently used first.
    this.hits.delete(key);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value as string;
      this.hits.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.hits.size;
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
