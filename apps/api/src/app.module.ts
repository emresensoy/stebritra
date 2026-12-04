import { Module } from '@nestjs/common';
import { HealthController } from './health/health.controller.js';
import { AppLoggerModule } from './logger.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [AppLoggerModule, PrismaModule],
  controllers: [HealthController],
})
export class AppModule {}
