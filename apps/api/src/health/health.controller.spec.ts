import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  it('reports the database as up', async () => {
    const prisma = { $queryRaw: vi.fn().mockResolvedValue([{ '?column?': 1 }]) };
    await expect(new HealthController(prisma as never).check()).resolves.toEqual({ ok: true, db: 'up' });
  });
  it('returns 503 when the database is down', async () => {
    const prisma = { $queryRaw: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) };
    await expect(new HealthController(prisma as never).check()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
