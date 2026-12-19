import request from 'supertest';
import { createApp } from '../src/app';
import { createLogger } from '../src/logger';
import { reset } from '../src/state';
import { CLIENT_ID, CLIENT_SECRET } from './helpers';

beforeEach(() => reset());

it('never writes token values or client secrets to the log', async () => {
  const lines: string[] = [];
  const logger = createLogger('debug', { write: (line: string) => void lines.push(line) });
  const app = createApp({
    config: { PORT: 0, CLIENT_ID, CLIENT_SECRET, TOKEN_TTL_SECONDS: 3600, PROCESSING_DELAY_MS: 0 },
    logger,
  });

  const tokenRes = await request(app).post('/oauth/token').send({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    code: 'abc',
  });
  const { access_token, refresh_token } = tokenRes.body;
  await request(app)
    .post('/v1/x/posts')
    .set('Authorization', `Bearer ${access_token}`)
    .set('Idempotency-Key', 'k')
    .send({ caption: 'hi', media_base64: 'aGVsbG8=' });

  const log = lines.join('');
  expect(lines.length).toBeGreaterThan(0); // the request log really ran
  for (const secret of [access_token, refresh_token, CLIENT_SECRET]) {
    expect(log).not.toContain(secret);
  }
});
