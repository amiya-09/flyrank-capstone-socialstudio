import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { PrismaClient } from './db/prisma';
import { createErrorHandler, notFoundHandler } from './errors';
import { createLogger, requestLogger } from './logger';
import { authenticateUser } from './middleware/authenticateUser';
import { createCampaignRepository } from './repositories/campaignRepository';
import { createHealthRepository } from './repositories/healthRepository';
import { createUserRepository } from './repositories/userRepository';
import { campaignsRouter } from './routes/campaigns';
import { healthRouter } from './routes/health';
import { createCampaignService } from './services/campaignService';
import { createHealthService } from './services/health';

export interface AppDeps {
  prisma: PrismaClient;
  logger?: Logger;
  /** Injectable clock for tests. */
  now?: () => Date;
}

/**
 * Builds the Express app without listening on a port, so tests can pass it
 * straight to supertest. server.ts is the only place that calls listen().
 * Wiring goes one way: routes -> services -> repositories -> Prisma.
 */
export function createApp({ prisma, logger = createLogger(), now }: AppDeps): Express {
  const health = createHealthService(createHealthRepository(prisma));
  const campaigns = createCampaignService({ campaigns: createCampaignRepository(prisma), now });

  const app = express();
  app.disable('x-powered-by');
  app.use(requestLogger(logger));
  // Campaigns carry a base64 image (up to 10 MB, about 13.4 MB as text), so
  // they get a bigger limit. It runs first; the 1 MB parser then skips them.
  app.use('/v1/campaigns', express.json({ limit: '15mb' }));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter(health));
  app.use('/v1', authenticateUser(createUserRepository(prisma)));
  app.use(campaignsRouter(campaigns));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));
  return app;
}
