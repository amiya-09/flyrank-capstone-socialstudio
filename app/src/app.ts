import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { PrismaClient } from './db/prisma';
import { createErrorHandler, notFoundHandler } from './errors';
import { createLogger, requestLogger } from './logger';
import { createHealthRepository } from './repositories/healthRepository';
import { healthRouter } from './routes/health';
import { createHealthService } from './services/health';

export interface AppDeps {
  prisma: PrismaClient;
  logger?: Logger;
}

/**
 * Builds the Express app without listening on a port, so tests can pass it
 * straight to supertest. server.ts is the only place that calls listen().
 * Wiring goes one way: routes -> services -> repositories -> Prisma.
 */
export function createApp({ prisma, logger = createLogger() }: AppDeps): Express {
  const health = createHealthService(createHealthRepository(prisma));

  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(health));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}
