import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
  NotFoundException,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ENV, type Env } from '../config.js';
import { parseCookies } from '../common/cookies.js';
import { randomToken, safeEqual } from '../common/crypto.js';
import type { User } from '../generated/prisma/client.js';
import { AuthRateLimits, AuthService } from './auth.service.js';
import { Authenticated, CurrentUser } from './auth.guard.js';
import { clearCookieOptions, cookieOptions, oauthCookieName } from './cookies.js';
import { EmailSchema } from './email.js';
import { GOOGLE_OIDC, GoogleOidcClient } from './google-oidc.js';
import { MagicLinkService } from './magic-link.service.js';
import { safeRedirectPath, SIGNIN_PATH } from './redirect.js';
import { UsersService } from './users.service.js';

const NextSchema = z.string().max(512).optional();
const StartBody = z.object({ email: EmailSchema, next: NextSchema });
const VerifyBody = z.object({ token: z.string().max(128), next: NextSchema });
const VerifyQuery = z.object({ token: z.string().max(128).optional(), next: NextSchema });
const GoogleStartQuery = z.object({ next: NextSchema });
const GoogleCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(128).optional(),
  error: z.string().max(256).optional(),
});

const OAUTH_COOKIE_TTL_MS = 10 * 60_000;
const OauthState = z.object({ s: z.string(), v: z.string(), n: z.string(), r: z.string() });

function tooMany(): HttpException {
  return new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
}

@Controller('auth')
export class AuthController {
  private readonly log = new Logger(AuthController.name);

  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
    private readonly magicLinks: MagicLinkService,
    private readonly limits: AuthRateLimits,
    @Inject(GOOGLE_OIDC) private readonly google: GoogleOidcClient | null,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Starts email sign-in. Always 202 `{ ok: true }` for a well-formed email, whether or not an
   * account exists and whether or not the per-email limit dropped the request (no enumeration).
   */
  @Post('email/start')
  @HttpCode(202)
  async emailStart(@Body({ schema: StartBody }) body: z.infer<typeof StartBody>, @Req() req: Request) {
    if (!this.limits.emailStart.consume(`ip:${req.ip}`)) throw tooMany();
    await this.magicLinks.start(body.email, safeRedirectPath(body.next));
    return { ok: true };
  }

  /**
   * Link target for clients without JS. Prefer POST from the web page at `/auth/verify`: mail
   * scanners that prefetch GET links would otherwise burn the token.
   */
  @Get('email/verify')
  async emailVerifyGet(
    @Query({ schema: VerifyQuery }) q: z.infer<typeof VerifyQuery>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (!this.limits.verify.consume(`ip:${req.ip}`)) throw tooMany();
    const user = await this.verifyToken(q.token, req, res);
    if (!user) return res.redirect(302, this.appUrl(`${SIGNIN_PATH}?error=link`));
    return res.redirect(302, this.appUrl(safeRedirectPath(q.next)));
  }

  @Post('email/verify')
  @HttpCode(200)
  async emailVerifyPost(
    @Body({ schema: VerifyBody }) body: z.infer<typeof VerifyBody>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.set('Cache-Control', 'no-store');
    if (!this.limits.verify.consume(`ip:${req.ip}`)) throw tooMany();
    const user = await this.verifyToken(body.token, req, res);
    if (!user) throw new HttpException({ error: 'invalid_or_expired' }, HttpStatus.BAD_REQUEST);
    return { user, redirect: safeRedirectPath(body.next) };
  }

  private async verifyToken(token: string | undefined, req: Request, res: Response) {
    const email = await this.magicLinks.consume(token);
    if (!email) return null;
    const { user, created } = await this.users.findOrCreateByEmail(email, 'email');
    if (user.disabledAt) return null;
    return this.auth.completeSignIn(user, 'email', created, req, res);
  }

  @Get('google/start')
  googleStart(
    @Query({ schema: GoogleStartQuery }) q: z.infer<typeof GoogleStartQuery>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const google = this.requireGoogle();
    if (!this.limits.googleStart.consume(`ip:${req.ip}`)) throw tooMany();
    const state = { s: randomToken(), v: randomToken(), n: randomToken(), r: safeRedirectPath(q.next) };
    res.cookie(
      oauthCookieName(this.env.COOKIE_SECURE),
      Buffer.from(JSON.stringify(state)).toString('base64url'),
      cookieOptions(this.env.COOKIE_SECURE, OAUTH_COOKIE_TTL_MS),
    );
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, google.authorizationUrl({ state: state.s, codeVerifier: state.v, nonce: state.n }));
  }

  /** Google redirects here. Any failure lands on the sign-in page with a generic error. */
  @Get('google/callback')
  async googleCallback(
    @Query({ schema: GoogleCallbackQuery }) q: z.infer<typeof GoogleCallbackQuery>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const google = this.requireGoogle();
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const cookieName = oauthCookieName(this.env.COOKIE_SECURE);
    const state = this.readOauthCookie(parseCookies(req.headers.cookie)[cookieName]);
    res.clearCookie(cookieName, clearCookieOptions(this.env.COOKIE_SECURE));
    const fail = (reason: string) => {
      this.log.warn(`google sign-in failed: ${reason}`);
      return res.redirect(302, this.appUrl(`${SIGNIN_PATH}?error=google`));
    };

    if (q.error) return fail(`provider error ${q.error}`);
    if (!state || !q.state || !safeEqual(q.state, state.s)) return fail('state mismatch');
    if (!q.code) return fail('missing code');
    try {
      const identity = await google.signIn(q.code, state.v, state.n);
      const { user, created } = await this.users.findOrCreateForGoogle(identity.sub, identity.email);
      if (user.disabledAt) return fail('account disabled');
      await this.auth.completeSignIn(user, 'google', created, req, res);
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'unknown');
    }
    return res.redirect(302, this.appUrl(state.r));
  }

  @Get('me')
  @Authenticated()
  async me(@CurrentUser() user: User) {
    return { user: await this.auth.describe(user) };
  }

  /** Revokes the current session. 204 even without a session, so logout is idempotent. */
  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.signOut(req, res);
  }

  private requireGoogle(): GoogleOidcClient {
    if (!this.google) throw new NotFoundException();
    return this.google;
  }

  private readOauthCookie(raw: string | undefined): z.infer<typeof OauthState> | null {
    if (!raw || raw.length > 1024) return null;
    try {
      const parsed = OauthState.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
      return parsed.success ? { ...parsed.data, r: safeRedirectPath(parsed.data.r) } : null;
    } catch {
      return null;
    }
  }

  private appUrl(path: string): string {
    return this.env.APP_BASE_URL + path;
  }
}
