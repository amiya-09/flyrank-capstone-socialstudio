import request from 'supertest';
import { createApp } from '../../src/app';
import { connectTestDb } from './helpers';

const prisma = connectTestDb();
afterAll(() => prisma.$disconnect());

it('GET /health -> 200 when the database answers', async () => {
  const res = await request(createApp({ prisma })).get('/health');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ status: 'ok', database: 'up' });
});
