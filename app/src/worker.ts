import { existsSync } from 'node:fs';
import { loadWorkerConfig, type WorkerConfig } from './config';
import { createTokenCipher } from './crypto/tokenCipher';
import { createPrismaClient } from './db/prisma';
import { createLogger } from './logger';
import { createPublishers } from './publishers';
import { PlatformTokenClient } from './publishers/PlatformTokenClient';
import { createPublishJobRepository } from './repositories/publishJobRepository';
import { createSocialAccountRepository } from './repositories/socialAccountRepository';
import { PublishWorker } from './services/publishWorker';

// The publish worker process. Run as many as you like: claims are atomic.
if (existsSync('.env')) process.loadEnvFile('.env');

let config: WorkerConfig;
try {
  config = loadWorkerConfig();
} catch (err) {
  createLogger().fatal((err as Error).message);
  process.exit(1);
}

const logger = createLogger(config.LOG_LEVEL);
const prisma = createPrismaClient(config.DATABASE_URL);
const httpOptions = { baseUrl: config.PLATFORM_BASE_URL, timeoutMs: config.PUBLISH_TIMEOUT_MS, logger };

const worker = new PublishWorker({
  jobs: createPublishJobRepository(prisma),
  accounts: createSocialAccountRepository(prisma, createTokenCipher(config.TOKEN_ENCRYPTION_KEY)),
  publishers: createPublishers(httpOptions),
  tokens: new PlatformTokenClient({
    baseUrl: config.PLATFORM_BASE_URL,
    clientId: config.PLATFORM_CLIENT_ID,
    clientSecret: config.PLATFORM_CLIENT_SECRET,
    timeoutMs: config.PUBLISH_TIMEOUT_MS,
  }),
  logger,
  settings: {
    leaseMs: config.WORKER_LEASE_MS,
    batchSize: config.WORKER_BATCH_SIZE,
    maxAttempts: config.WORKER_MAX_ATTEMPTS,
    retryBaseMs: config.RETRY_BASE_DELAY_MS,
    retryMaxMs: config.RETRY_MAX_DELAY_MS,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
  },
});

worker.start();
logger.info({ batchSize: config.WORKER_BATCH_SIZE, leaseMs: config.WORKER_LEASE_MS }, 'publish worker started');

/** Finish the batch in progress (so its results are written), then exit. */
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  logger.info({ signal }, 'worker shutting down');
  setTimeout(() => {
    logger.warn('forcing exit after 30s; unfinished posts will be retried after their lease');
    process.exit(1);
  }, 30_000).unref();
  await worker.stop();
  await prisma.$disconnect().catch(() => undefined);
  process.exit(0);
}

process.once('SIGTERM', (s) => void shutdown(s));
process.once('SIGINT', (s) => void shutdown(s));
