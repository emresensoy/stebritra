import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { GOOGLE_TOKEN_URL, GoogleAuthError, googleIsAuthoritativeFor, GoogleOidcClient, pkceChallenge } from './google-oidc.js';

const cfg = { clientId: 'client-123', clientSecret: 'shh', redirectUrl: 'https://api.example/auth/google/callback' };

let privateKey: CryptoKey;
let jwk: JWK;
beforeAll(async () => {
  const kp = await generateKeyPair('RS256', { extractable: true });
  privateKey = kp.privateKey;
  jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

async function idToken(claims: Record<string, unknown>, opts: { iss?: string; aud?: string | string[]; exp?: string | number } = {}) {
  return new SignJWT({ email: 'alice@example.com', email_verified: true, nonce: 'n1', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setSubject('google-sub-1')
    .setIssuer(opts.iss ?? 'https://accounts.google.com')
    .setAudience(opts.aud ?? cfg.clientId)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(privateKey);
}

function client(fetchImpl: typeof fetch = vi.fn()) {
  return new GoogleOidcClient(cfg, { fetch: fetchImpl, jwks: createLocalJWKSet({ keys: [jwk] }) });
}

describe('GoogleOidcClient', () => {
  it('builds an authorization URL with PKCE S256, state and nonce', () => {
    const u = new URL(client().authorizationUrl({ state: 's1', codeVerifier: 'v'.repeat(43), nonce: 'n1' }));
    expect(u.origin).toBe('https://accounts.google.com');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toBe(pkceChallenge('v'.repeat(43)));
    expect(u.searchParams.get('state')).toBe('s1');
    expect(u.searchParams.get('nonce')).toBe('n1');
    expect(u.searchParams.get('redirect_uri')).toBe(cfg.redirectUrl);
    expect(u.searchParams.get('scope')).toBe('openid email');
    expect(u.searchParams.has('client_secret')).toBe(false);
  });

  it('PKCE challenge matches the RFC 7636 test vector', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('exchanges the code with the verifier and accepts a valid ID token', async () => {
    const token = await idToken({});
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id_token: token }), { status: 200 }));
    await expect(client(fetchMock as never).signIn('code-1', 'verifier-1', 'n1')).resolves.toEqual({
      sub: 'google-sub-1',
      email: 'alice@example.com',
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(GOOGLE_TOKEN_URL);
    const body = new URLSearchParams(init.body);
    expect(body.get('code')).toBe('code-1');
    expect(body.get('code_verifier')).toBe('verifier-1');
    expect(body.get('grant_type')).toBe('authorization_code');
  });

  it('accepts a single-entry aud array, a matching azp, and returns hd', async () => {
    await expect(client().verifyIdToken(await idToken({ azp: cfg.clientId, hd: 'corp.example' }, { aud: [cfg.clientId] }), 'n1')).resolves.toEqual({
      sub: 'google-sub-1',
      email: 'alice@example.com',
      hd: 'corp.example',
    });
  });

  it('accepts the legacy issuer form', async () => {
    await expect(client().verifyIdToken(await idToken({}, { iss: 'accounts.google.com' }), 'n1')).resolves.toBeTruthy();
  });

  it.each([
    ['wrong audience', () => idToken({}, { aud: 'someone-else' })],
    ['wrong issuer', () => idToken({}, { iss: 'https://evil.example' })],
    ['expired', () => idToken({}, { exp: Math.floor(Date.now() / 1000) - 3600 })],
    ['nonce mismatch', () => idToken({ nonce: 'other' })],
    ['email not verified', () => idToken({ email_verified: false })],
    ['email_verified as string', () => idToken({ email_verified: 'true' })],
    ['missing email', () => idToken({ email: undefined })],
    ['several audiences', () => idToken({}, { aud: [cfg.clientId, 'other-client'] })],
    ['azp of another client', () => idToken({ azp: 'other-client' })],
  ])('rejects: %s', async (_name, make) => {
    await expect(client().verifyIdToken(await make(), 'n1')).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it('rejects a token signed by another key', async () => {
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({ email: 'a@example.com', email_verified: true, nonce: 'n1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setSubject('x')
      .setIssuer('https://accounts.google.com')
      .setAudience(cfg.clientId)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(other.privateKey);
    await expect(client().verifyIdToken(forged, 'n1')).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it('fails cleanly on token endpoint errors', async () => {
    const bad = vi.fn().mockResolvedValue(new Response('{"error":"invalid_grant"}', { status: 400 }));
    await expect(client(bad as never).exchangeCode('c', 'v')).rejects.toThrow('token endpoint returned 400');
    const down = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(client(down as never).exchangeCode('c', 'v')).rejects.toThrow('token endpoint unreachable');
  });
});

describe('googleIsAuthoritativeFor (auto-link rule)', () => {
  it.each([
    [{ email: 'a@gmail.com' }, true],
    [{ email: 'a@GoogleMail.com' }, true],
    [{ email: 'a@corp.example', hd: 'corp.example' }, true],
    [{ email: 'a@corp.example' }, false],
    [{ email: 'a@corp.example', hd: 'other.example' }, false],
    [{ email: 'a@outlook.com' }, false],
  ])('%j → %s', (identity, expected) => {
    expect(googleIsAuthoritativeFor(identity)).toBe(expected);
  });
});
