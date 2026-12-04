import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import { DatahubController, DatahubRateLimits } from './datahub.controller.js';
import { DatahubService } from './datahub.service.js';
import { RelayerService, RelayerSettings } from './relayer.service.js';

/** Data hub (D-022): quotes, fee-sponsored device payments (relay), paid records. */
@Module({
  imports: [DevicesModule],
  controllers: [DatahubController],
  providers: [DatahubService, DatahubRateLimits, RelayerService, RelayerSettings],
})
export class DatahubModule {}
