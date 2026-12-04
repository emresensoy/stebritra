import { Module } from '@nestjs/common';
import { ConfigModule } from './config.module.js';
import { AppLoggerModule } from './logger.js';
import { NotificationsWorkerModule } from './notifications/notifications.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

/**
 * Background jobs: the email outbox (pg-boss is started but has no queues yet).
 */
@Module({ imports: [ConfigModule, AppLoggerModule, PrismaModule, NotificationsWorkerModule] })
export class WorkerModule {}
