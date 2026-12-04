import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { WalletModule } from '../wallet/wallet.module.js';
import { AuthController } from './auth.controller.js';
import { SessionGuard } from './auth.guard.js';
import { AuthRateLimits, AuthService } from './auth.service.js';
import { defaultGoogleDeps, GOOGLE_OIDC, GOOGLE_OIDC_DEPS, GoogleOidcClient, type GoogleOidcDeps } from './google-oidc.js';
import { MagicLinkService } from './magic-link.service.js';
import { SessionsService } from './sessions.service.js';
import { UsersService } from './users.service.js';

/**
 * Sign-in (email magic link, Google), sessions, roles (architecture §11). Other modules import
 * this module to use `@Authenticated()` / `@CurrentUser()`.
 */
@Module({
  imports: [NotificationsModule, WalletModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthRateLimits,
    MagicLinkService,
    SessionsService,
    SessionGuard,
    UsersService,
    { provide: GOOGLE_OIDC_DEPS, useFactory: defaultGoogleDeps },
    {
      // Null (Google routes answer 404) until GOOGLE_CLIENT_ID/SECRET/REDIRECT_URL are set.
      provide: GOOGLE_OIDC,
      inject: [ENV, GOOGLE_OIDC_DEPS],
      useFactory: (env: Env, deps: GoogleOidcDeps) =>
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URL
          ? new GoogleOidcClient(
              { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUrl: env.GOOGLE_REDIRECT_URL },
              deps,
            )
          : null,
    },
  ],
  exports: [SessionsService, SessionGuard],
})
export class IdentityModule {}
