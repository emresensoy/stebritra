import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { MagicLinkData, TemplateName } from './templates.js';

type Db = Pick<Prisma.TransactionClient, 'emailOutbox'>;

type TemplateData = { 'magic-link': MagicLinkData };

/** Enqueues emails; the worker's OutboxSender delivers them. Pass a transaction client to enqueue atomically. */
@Injectable()
export class OutboxService {
  constructor(private readonly prisma: PrismaService) {}

  async enqueue<T extends TemplateName>(
    msg: { toEmail: string; template: T; data: TemplateData[T] },
    db: Db = this.prisma,
  ): Promise<string> {
    const row = await db.emailOutbox.create({
      data: { toEmail: msg.toEmail, template: msg.template, data: msg.data },
      select: { id: true },
    });
    return row.id;
  }
}
