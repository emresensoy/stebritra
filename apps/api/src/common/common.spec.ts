import { createHash } from 'node:crypto';
import { parseCookies } from './cookies.js';
import { randomToken, safeEqual, sha256Hex } from './crypto.js';
import { CSRF_HEADER, passesCsrf } from './csrf.guard.js';
import { ipKey, RateLimiter } from './rate-limiter.js';
import { redactRequest, redactUrl } from './redact.js';

describe('token helpers', () => {
  it('makes 256-bit base64url tokens that do not repeat', () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(a).not.toBe(b);
  });
  it('hashes with hex SHA-256 and never returns the input', () => {
    const t = randomToken();
    expect(sha256Hex(t)).toBe(createHash('sha256').update(t).digest('hex'));
    expect(sha256Hex(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256Hex(t)).not.toContain(t);
  });
  it('compares in constant time and handles different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('parseCookies', () => {
  it('parses, decodes and keeps the first duplicate', () => {
    expect(parseCookies('a=1; b=x%20y; a=2; bad; =v; c="q"')).toEqual({ a: '1', b: 'x y', c: 'q' });
    expect(parseCookies(undefined)).toEqual({});
  });
  it('does not touch the prototype', () => {
    const c = parseCookies('__proto__=x; constructor=y');
    expect(Object.getPrototypeOf(c)).toBe(Object.prototype);
  });
});

describe('CSRF rule', () => {
  const origins = ['https://app.stebritra.com'];
  const post = (headers: Record<string, string>) => passesCsrf({ method: 'POST', headers }, origins);

  it('lets safe methods through without the header', () => {
    expect(passesCsrf({ method: 'GET', headers: {} }, origins)).toBe(true);
    expect(passesCsrf({ method: 'HEAD', headers: {} }, origins)).toBe(true);
  });
  it('requires the custom header on unsafe methods', () => {
    expect(post({})).toBe(false);
    expect(post({ [CSRF_HEADER]: '0' })).toBe(false);
    expect(post({ [CSRF_HEADER]: '1' })).toBe(true);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      expect(passesCsrf({ method, headers: {} }, origins)).toBe(false);
    }
  });
  it('rejects a foreign or null Origin even with the header', () => {
    expect(post({ [CSRF_HEADER]: '1', origin: 'https://app.stebritra.com' })).toBe(true);
    expect(post({ [CSRF_HEADER]: '1', origin: 'https://evil.example' })).toBe(false);
    expect(post({ [CSRF_HEADER]: '1', origin: 'null' })).toBe(false);
    expect(post({ [CSRF_HEADER]: '1', origin: 'https://app.stebritra.com.evil.example' })).toBe(false);
  });
  it('rejects Sec-Fetch-Site: cross-site', () => {
    expect(post({ [CSRF_HEADER]: '1', 'sec-fetch-site': 'cross-site' })).toBe(false);
    expect(post({ [CSRF_HEADER]: '1', 'sec-fetch-site': 'same-origin' })).toBe(true);
  });
});

describe('RateLimiter', () => {
  it('allows `limit` hits per window per key, then recovers', () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    expect(rl.consume('a')).toBe(true);
    expect(rl.consume('a')).toBe(true);
    expect(rl.consume('a')).toBe(false);
    expect(rl.consume('b')).toBe(true);
    now = 1001;
    expect(rl.consume('a')).toBe(true);
  });
});

describe('RateLimiter limits', () => {
  it('caps the number of keys, evicting the least recently used', () => {
    const rl = new RateLimiter(1, 60_000, () => 0, 3);
    for (const k of ['a', 'b', 'c']) rl.consume(k);
    expect(rl.consume('a')).toBe(false); // 'a' becomes most recent
    rl.consume('d'); // evicts 'b'
    expect(rl.size).toBe(3);
    expect(rl.consume('b')).toBe(true); // forgotten, so allowed again
    expect(rl.consume('a')).toBe(false); // still tracked
  });
});

describe('ipKey', () => {
  it('keeps IPv4 and unwraps IPv4-mapped IPv6', () => {
    expect(ipKey('203.0.113.7')).toBe('ip:203.0.113.7');
    expect(ipKey('::ffff:203.0.113.7')).toBe('ip:203.0.113.7');
    expect(ipKey(undefined)).toBe('ip:unknown');
  });
  it('groups IPv6 by /64', () => {
    const k = ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(k).toBe('ip6:2001:0db8:0001:0002::/64');
    expect(ipKey('2001:db8:1:2::1')).toBe(k);
    expect(ipKey('2001:DB8:1:2:ffff::')).toBe(k);
    expect(ipKey('2001:db8:1:3::1')).not.toBe(k);
    expect(ipKey('::1')).toBe('ip6:0000:0000:0000:0000::/64');
    expect(ipKey('fe80::1%eth0')).toBe('ip6:fe80:0000:0000:0000::/64');
  });
});

describe('redactUrl', () => {
  it('hides sign-in tokens and OAuth codes in logged URLs', () => {
    expect(redactUrl('/auth/email/verify?token=abc&next=%2Forders')).toBe('/auth/email/verify?token=[redacted]&next=%2Forders');
    expect(redactUrl('/auth/google/callback?state=s&code=c&scope=x')).toBe(
      '/auth/google/callback?state=[redacted]&code=[redacted]&scope=x',
    );
    expect(redactUrl('/auth/me')).toBe('/auth/me');
    expect(redactUrl('/x?TOKEN=a')).toBe('/x?TOKEN=[redacted]');
  });
  it('redacts the logged query object too', () => {
    const r = redactRequest({ url: '/a?token=t&next=/x', query: { token: 't', next: '/x' } });
    expect(r).toEqual({ url: '/a?token=[redacted]&next=/x', query: { token: '[redacted]', next: '/x' } });
  });
});
