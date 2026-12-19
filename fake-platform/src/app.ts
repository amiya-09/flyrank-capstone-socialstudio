import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { Config } from './config';
import { systemClock, type Clock } from './lib/clock';
import { createErrorHandler, notFoundHandler } from './errors';
import { createLogger, requestLogger } from './logger';
import { oauthRouter } from './routes/oauth';
import { postsRouter } from './routes/posts';
import { createPublishService } from './services/publish';
import { createTokenService } from './services/tokens';

export interface AppDeps {
  config: Config;
  clock?: Clock;
  logger?: Logger;
}

/**
 * Builds the Express app without listening on a port, so tests can pass it
 * straight to supertest. server.ts is the only place that calls listen().
 */
export function createApp({ config, clock = systemClock, logger = createLogger() }: AppDeps): Express {
  const tokens = createTokenService({ config, clock });
  const publish = createPublishService({ config, clock, tokens });

  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  // 10mb so base64 images fit.
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: false, limit: '10mb' }));

  app.use(oauthRouter(tokens));
  app.use(postsRouter(publish));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}
