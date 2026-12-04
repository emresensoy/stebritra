import { Global, Injectable, Module } from '@nestjs/common';
import type { ActorKind, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface AuditEntry {
  actorKind: ActorKind;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  /** Never put secrets, tokens or full emails of third parties here. */
  data?: Prisma.InputJsonValue;
}

type Db = Pick<Prisma.TransactionClient, 'auditLog'>;

/** Append-only audit log (§9.4). Pass a transaction client to write in the same transaction. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, db: Db = this.prisma): Promise<void> {
    await db.auditLog.create({
      data: {
        actorKind: entry.actorKind,
        actorId: entry.actorId ?? null,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        data: entry.data,
      },
    });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
