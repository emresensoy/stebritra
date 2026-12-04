import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface GoogleOidcConfig {
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
}

/** Injected so tests can mock the token endpoint and the JWKS. */
export interface GoogleOidcDeps {
  fetch: typeof fetch;
  jwks: JWTVerifyGetKey;
}

export const GOOGLE_OIDC = Symbol('GOOGLE_OIDC');
export const GOOGLE_OIDC_DEPS = Symbol('GOOGLE_OIDC_DEPS');

export function defaultGoogleDeps(): GoogleOidcDeps {
  return { fetch: globalThis.fetch, jwks: createRemoteJWKSet(new URL(GOOGLE_JWKS_URL)) };
}

export class GoogleAuthError extends Error {
  override name = 'GoogleAuthError';
}

export interface GoogleIdentity {
  sub: string;
  email: string;
}

/** S256 PKCE challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** OAuth 2.0 authorization code flow with PKCE (S256), `state` and `nonce`; OpenID Connect ID token. */
export class GoogleOidcClient {
  constructor(
    private readonly cfg: GoogleOidcConfig,
    private readonly deps: GoogleOidcDeps,
  ) {}

  authorizationUrl(p: { state: string; codeVerifier: string; nonce: string }): string {
    const u = new URL(GOOGLE_AUTH_URL);
    u.search = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUrl,
      response_type: 'code',
      scope: 'openid email',
      state: p.state,
      nonce: p.nonce,
      code_challenge: pkceChallenge(p.codeVerifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return u.toString();
  }

  /** Exchanges the code at the token endpoint and returns the verified identity. */
  async signIn(code: string, codeVerifier: string, nonce: string): Promise<GoogleIdentity> {
    const idToken = await this.exchangeCode(code, codeVerifier);
    return this.verifyIdToken(idToken, nonce);
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<string> {
    let res: Response;
    try {
      res = await this.deps.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: codeVerifier,
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
          redirect_uri: this.cfg.redirectUrl,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new GoogleAuthError('token endpoint unreachable');
    }
    if (!res.ok) throw new GoogleAuthError(`token endpoint returned ${res.status}`);
    const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
    if (!body || typeof body.id_token !== 'string') throw new GoogleAuthError('no id_token in token response');
    return body.id_token;
  }

  /** Checks signature (Google JWKS, RS256), issuer, audience, expiry, nonce and `email_verified`. */
  async verifyIdToken(idToken: string, nonce: string): Promise<GoogleIdentity> {
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(idToken, this.deps.jwks, {
        issuer: GOOGLE_ISSUERS,
        audience: this.cfg.clientId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
        clockTolerance: 30,
      }));
    } catch (err) {
      throw new GoogleAuthError(`id_token rejected: ${(err as { code?: string }).code ?? 'invalid'}`);
    }
    if (payload.nonce !== nonce) throw new GoogleAuthError('id_token nonce mismatch');
    if (payload.email_verified !== true) throw new GoogleAuthError('email not verified by Google');
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string' || !payload.email.includes('@')) {
      throw new GoogleAuthError('id_token missing sub/email');
    }
    return { sub: payload.sub, email: payload.email };
  }
}
