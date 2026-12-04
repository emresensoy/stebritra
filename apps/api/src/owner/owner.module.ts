import { Module } from '@nestjs/common';
import { ReflectorPriceClient } from '@stebritra/stellar';
import { DatahubModule } from '../datahub/datahub.module.js';
import { DevicesModule } from '../devices/devices.module.js';
import { FxService, PRICE_CLIENT } from './fx.service.js';
import { OwnerController, OwnerRateLimits } from './owner.controller.js';
import { OwnerService, OwnerSettings } from './owner.service.js';

/**
 * Owner panel (D-023): device wallets by on-chain owner, activity, Reflector rates, and unsigned
 * owner transactions that the owner signs in the browser. The server holds no owner key.
 */
@Module({
  imports: [DevicesModule, DatahubModule],
  controllers: [OwnerController],
  providers: [
    OwnerService,
    OwnerSettings,
    OwnerRateLimits,
    FxService,
    // Mainnet Reflector oracles, read by simulation only (D-017). Tests override this token.
    { provide: PRICE_CLIENT, useFactory: () => new ReflectorPriceClient() },
  ],
})
export class OwnerModule {}
