import type { CookieOptions } from 'express';

/**
 * Cookie names get the `__Host-` prefix when Secure: the browser then only accepts them over
 * HTTPS, with Path=/ and without Domain, so a sibling subdomain cannot plant or overwrite them.
 */
export function sessionCookieName(secure: boolean): string {
  return secure ? '__Host-stebritra_session' : 'stebritra_session';
}

export function oauthCookieName(secure: boolean): string {
  return secure ? '__Host-stebritra_oauth' : 'stebritra_oauth';
}

/** httpOnly (no JS access), SameSite=Lax (sent on top-level navigation only), Secure unless local dev. */
export function cookieOptions(secure: boolean, maxAgeMs: number): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: maxAgeMs };
}

/** Same attributes, so the browser matches and removes the cookie. */
export function clearCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path: '/' };
}
