import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import { DatahubController } from './datahub.controller.js';
import { DatahubService } from './datahub.service.js';
import { DeclinedService } from './declined.service.js';
import { DatahubRateLimits } from './rate-limits.js';
import { RelayAttemptsService } from './relay-attempts.js';
import { RelayerService, RelayerSettings } from './relayer.service.js';

/** Data hub (D-022): quotes, fee-sponsored device payments (relay), declined-payment reports, paid records. */
@Module({
  imports: [DevicesModule],
  controllers: [DatahubController],
  providers: [DatahubService, DeclinedService, DatahubRateLimits, RelayerService, RelayerSettings, RelayAttemptsService],
  exports: [RelayAttemptsService],
})
export class DatahubModule {}
