import pino, { type DestinationStream, type Logger } from 'pino';
import type { RequestHandler } from 'express';

/**
 * Pino logger. We never pass request bodies or headers to it, and the redact
 * list is a second safety net in case someone adds them later.
 */
export function createLogger(
  level: string = process.env.NODE_ENV === 'test' ? 'silent' : 'info',
  destination?: DestinationStream,
): Logger {
  const options = {
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'headers.authorization',
        'authorization',
        'access_token',
        'refresh_token',
        'accessToken',
        'refreshToken',
        '*.access_token',
        '*.refresh_token',
        '*.accessToken',
        '*.refreshToken',
        // Encrypted columns: harmless without the key, but there is no reason to log them.
        'accessTokenEncrypted',
        'refreshTokenEncrypted',
        '*.accessTokenEncrypted',
        '*.refreshTokenEncrypted',
        'TOKEN_ENCRYPTION_KEY',
        '*.TOKEN_ENCRYPTION_KEY',
        'WEBHOOK_SECRET',
        '*.WEBHOOK_SECRET',
      ],
      censor: '[REDACTED]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

/** Logs one line per request: method, path (no query string), status, duration. */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      logger.info(
        { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) },
        'request',
      );
    });
    next();
  };
}
