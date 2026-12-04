/**
 * Post-sign-in redirect targets. Only relative paths under these prefixes are accepted; anything
 * else (absolute URLs, `//host`, backslashes, control characters, unknown paths) becomes `/`.
 * Keep in sync with the web app routes.
 */
export const REDIRECT_PREFIXES: readonly string[] = [
  '/account',
  '/listings',
  '/l',
  '/orders',
  '/sell',
  '/checkout',
  '/disputes',
  '/arbiter',
  '/admin',
];

/** Where failed sign-ins land on the web app. */
export const SIGNIN_PATH = '/signin';

const BASE = 'http://redirect.invalid';

export function safeRedirectPath(next: unknown, prefixes: readonly string[] = REDIRECT_PREFIXES): string {
  if (typeof next !== 'string' || next.length === 0 || next.length > 512) return '/';
  // Reject before URL parsing: browsers treat `\` as `/` and drop tabs/newlines, which turns
  // `/\evil.com` or `/\t/evil.com` into a protocol-relative URL.
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (!next.startsWith('/') || next.startsWith('//') || /[\\\u0000-\u001f\u007f\s]/.test(next)) return '/';
  let url: URL;
  try {
    url = new URL(next, BASE);
  } catch {
    return '/';
  }
  if (url.origin !== BASE) return '/';
  const path = url.pathname;
  if (path === '/') return '/' + url.search + url.hash;
  const allowed = prefixes.some((p) => path === p || path.startsWith(p + '/'));
  return allowed ? path + url.search + url.hash : '/';
}
