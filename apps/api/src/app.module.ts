import { Module, StandardSchemaValidationPipe } from '@nestjs/common';
import { APP_GUARD, APP_PIPE } from '@nestjs/core';
import { AuditModule } from './audit/audit.service.js';
import { CashoutModule } from './cashout/cashout.module.js';
import { CsrfGuard } from './common/csrf.guard.js';
import { ConfigModule } from './config.module.js';
import { DatahubModule } from './datahub/datahub.module.js';
import { HealthController } from './health/health.controller.js';
import { IdentityModule } from './identity/identity.module.js';
import { AppLoggerModule } from './logger.js';
import { OwnerModule } from './owner/owner.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { StellarModule } from './stellar/stellar.module.js';

@Module({
  imports: [ConfigModule, AppLoggerModule, PrismaModule, AuditModule, StellarModule, IdentityModule, DatahubModule, OwnerModule, CashoutModule],
  controllers: [HealthController],
  providers: [
    { provide: APP_PIPE, useValue: new StandardSchemaValidationPipe() },
    { provide: APP_GUARD, useClass: CsrfGuard },
  ],
})
export class AppModule {}
