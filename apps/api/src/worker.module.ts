import { Module } from '@nestjs/common';
import { ConfigModule } from './config.module.js';
import { AppLoggerModule } from './logger.js';
import { NotificationsWorkerModule } from './notifications/notifications.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

/**
 * Background jobs (pg-boss): reconciliation, deadlines, email outbox. Jobs never sign with user keys (§6.4),
 * so the worker does not import WalletModule and never loads the KEK.
 */
@Module({ imports: [ConfigModule, AppLoggerModule, PrismaModule, NotificationsWorkerModule] })
export class WorkerModule {}
