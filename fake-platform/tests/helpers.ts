import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../src/app';
import type { Config } from '../src/config';
import { createLogger } from '../src/logger';

export const CLIENT_ID = 'test-client';
export const CLIENT_SECRET = 'test-secret';
export const TTL_SECONDS = 3600;

/** A clock the test controls, so expiry is tested without sleeping. */
export function fakeClock(start = Date.UTC(2026, 0, 1)) {
  let now = start;
  return {
    now: () => now,
    advanceSeconds(seconds: number) {
      now += seconds * 1000;
    },
  };
}

/** A valid config for tests. Webhooks are off unless WEBHOOK_URL is passed. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    PORT: 0,
    CLIENT_ID,
    CLIENT_SECRET,
    TOKEN_TTL_SECONDS: TTL_SECONDS,
    PROCESSING_DELAY_MS: 0,
    WEBHOOK_MAX_ATTEMPTS: 5,
    WEBHOOK_RETRY_BASE_MS: 0,
    WEBHOOK_TIMEOUT_MS: 1000,
    ...overrides,
  };
}

export function buildApp(overrides: Partial<Config> = {}, clock = fakeClock()) {
  const config = testConfig(overrides);
  const app = createApp({ config, clock: clock.now, logger: createLogger('silent') });
  return { app, clock };
}

export async function getTokens(app: Express) {
  const res = await request(app).post('/oauth/token').send({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    code: 'any-code',
  });
  expect(res.status).toBe(200);
  return res.body as { access_token: string; refresh_token: string };
}
