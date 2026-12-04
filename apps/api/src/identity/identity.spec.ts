import { rolesAllow } from './auth.guard.js';
import { clearCookieOptions, cookieOptions, oauthCookieName, sessionCookieName } from './cookies.js';
import { displayNameFromEmail, EmailSchema, normalizeEmail } from './email.js';
import { safeRedirectPath } from './redirect.js';

describe('session cookie flags', () => {
  it('is httpOnly, SameSite=Lax, Path=/, Secure when configured', () => {
    expect(cookieOptions(true, 1000)).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 1000 });
    expect(cookieOptions(false, 1000).secure).toBe(false);
    expect(cookieOptions(false, 1000).httpOnly).toBe(true);
  });
  it('uses the __Host- prefix only with Secure', () => {
    expect(sessionCookieName(true)).toBe('__Host-stebritra_session');
    expect(sessionCookieName(false)).toBe('stebritra_session');
    expect(oauthCookieName(true)).toMatch(/^__Host-/);
  });
  it('clears with matching attributes', () => {
    expect(clearCookieOptions(true)).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
  });
});

describe('redirect allow-list', () => {
  it.each([
    ['/', '/'],
    ['/orders', '/orders'],
    ['/orders/123?tab=chat#top', '/orders/123?tab=chat#top'],
    ['/l/abc', '/l/abc'],
    ['/sell/new', '/sell/new'],
  ])('accepts %s', (input, out) => expect(safeRedirectPath(input)).toBe(out));

  it.each([
    'https://evil.example/orders',
    '//evil.example/orders',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'javascript:alert(1)',
    'orders',
    '/ordersx',
    '/unknown',
    '/orders/../../evil',
    '/%2F%2Fevil.example',
    '',
    'x'.repeat(600),
  ])('falls back to / for %j', (input) => {
    expect(safeRedirectPath(input)).toBe('/');
  });

  it('normalizes dot segments before checking the prefix', () => {
    expect(safeRedirectPath('/orders/../admin')).toBe('/admin');
    expect(safeRedirectPath('/orders/../evil')).toBe('/');
  });
  it('ignores non-strings', () => {
    expect(safeRedirectPath(undefined)).toBe('/');
    expect(safeRedirectPath(['/orders'])).toBe('/');
  });
});

describe('email normalization', () => {
  it('lowercases and trims', () => {
    expect(normalizeEmail('  Alice.B@Example.COM ')).toBe('alice.b@example.com');
    expect(EmailSchema.parse('  Bob@Example.com')).toBe('bob@example.com');
  });
  it('rejects malformed addresses', () => {
    expect(EmailSchema.safeParse('not-an-email').success).toBe(false);
    expect(EmailSchema.safeParse('a@b').success).toBe(false);
  });
  it('defaults the display name to the local part', () => {
    expect(displayNameFromEmail('alice.b@example.com')).toBe('alice.b');
  });
});

describe('role rule', () => {
  it('an empty method list inherits the class roles', () => {
    expect(rolesAllow([['admin'], []], 'user')).toBe(false);
    expect(rolesAllow([['admin'], []], 'admin')).toBe(true);
    expect(rolesAllow([['admin'], undefined], 'user')).toBe(false);
  });
  it('class and method lists must both be satisfied', () => {
    expect(rolesAllow([['arbiter', 'admin'], ['admin']], 'arbiter')).toBe(false);
    expect(rolesAllow([['arbiter', 'admin'], ['admin']], 'admin')).toBe(true);
  });
  it('no lists means any signed-in user', () => {
    expect(rolesAllow([undefined, []], 'user')).toBe(true);
  });
});
