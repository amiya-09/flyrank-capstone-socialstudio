import request from 'supertest';
import { createApp } from '../../src/app';
import { createPrismaClient } from '../../src/db/prisma';

// Nothing listens on port 1, so every query fails fast with "connection refused".
const deadDb = createPrismaClient('postgresql://nobody:nothing@127.0.0.1:1/none');
afterAll(() => deadDb.$disconnect());

describe('app', () => {
  const app = createApp({ prisma: deadDb });

  it('GET /health -> 503 when the database is down', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'degraded', database: 'down' });
  });

  it('unknown route -> 404 with the standard error body', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'Route not found' } });
  });

  it('malformed JSON -> 400 with the standard error body', async () => {
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  it('does not advertise Express', async () => {
    const res = await request(app).get('/nope');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
