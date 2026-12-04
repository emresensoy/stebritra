import { Module } from '@nestjs/common';
import { AppLoggerModule } from './logger.js';
import { PrismaModule } from './prisma/prisma.module.js';

/** Background jobs (pg-boss): reconciliation, deadlines, email outbox. Jobs never sign with user keys (§6.4). */
@Module({ imports: [AppLoggerModule, PrismaModule] })
export class WorkerModule {}
