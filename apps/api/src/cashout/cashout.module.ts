import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { CashoutAuth } from './cashout-auth.js';
import { CashoutController, CashoutRateLimits } from './cashout.controller.js';
import { CashoutService, CashoutSettings } from './cashout.service.js';
import { GAIAN_CLIENT, GaianHttpClient } from './gaian.client.js';

/**
 * Cash-out with Gaian (D-024): the owner turns USDC into local currency paid to a QR beneficiary.
 * Without Gaian keys the client is null and the Gaian routes answer 503 `cashout_disabled`.
 */
@Module({
  controllers: [CashoutController],
  providers: [
    CashoutService,
    CashoutSettings,
    CashoutRateLimits,
    { provide: CashoutAuth, useFactory: () => new CashoutAuth() },
    {
      provide: GAIAN_CLIENT,
      inject: [ENV],
      useFactory: (env: Env) =>
        env.GAIAN_API_KEY && env.GAIAN_API_SECRET
          ? new GaianHttpClient({ baseUrl: env.GAIAN_API_URL, apiKey: env.GAIAN_API_KEY, apiSecret: env.GAIAN_API_SECRET })
          : null,
    },
  ],
})
export class CashoutModule {}
