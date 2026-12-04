import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';

// Needs the dev database (infra/docker-compose.yml).
describe('GET /health (e2e)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => app.close());

  it('answers ok with a live database', async () => {
    await request(app.getHttpServer()).get('/health').expect(200).expect({ ok: true, db: 'up' });
  });
});
