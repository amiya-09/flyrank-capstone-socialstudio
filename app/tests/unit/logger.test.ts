import { Writable } from 'node:stream';
import { createLogger } from '../../src/logger';

it('redacts token fields', () => {
  let out = '';
  const sink = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  const logger = createLogger('info', sink);
  logger.info({ accessToken: 'AT-123', refresh_token: 'RT-456', account: { accessToken: 'AT-789' } }, 'x');
  expect(out).not.toMatch(/AT-123|RT-456|AT-789/);
  expect(out).toContain('[REDACTED]');
});

it('redacts encrypted token columns and the encryption key', () => {
  let out = '';
  const sink = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  const logger = createLogger('info', sink);
  logger.info(
    {
      accessTokenEncrypted: 'v1:IV-A:TAG-A:CT-A',
      account: { refreshTokenEncrypted: 'v1:IV-B:TAG-B:CT-B' },
      TOKEN_ENCRYPTION_KEY: 'KEY-XYZ',
    },
    'x',
  );
  expect(out).not.toMatch(/CT-A|CT-B|KEY-XYZ/);
});
