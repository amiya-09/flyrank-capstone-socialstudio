import { existsSync } from 'node:fs';
import { createApp } from './app';
import { loadServerConfig, type ServerConfig } from './config';
import { createPrismaClient } from './db/prisma';
import { createLogger } from './logger';

// Local development reads .env if it exists. In Docker, env vars come from the runtime.
if (existsSync('.env')) process.loadEnvFile('.env');

let config: ServerConfig;
try {
  config = loadServerConfig();
} catch (err) {
  createLogger().fatal((err as Error).message);
  process.exit(1);
}

const logger = createLogger(config.LOG_LEVEL);
const prisma = createPrismaClient(config.DATABASE_URL);
const app = createApp({
  prisma,
  logger,
  webhooks: { secret: config.WEBHOOK_SECRET, toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS },
});
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'app listening');
});

/** Stop taking new connections, let in-flight requests finish, close the DB pool, exit. */
function shutdown(signal: NodeJS.Signals): void {
  logger.info({ signal }, 'shutting down');
  server.close(async (err) => {
    await prisma.$disconnect().catch(() => undefined);
    if (err) {
      logger.error({ err: { message: err.message } }, 'error during shutdown');
      process.exit(1);
    }
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => {
    logger.warn('forcing exit after 10s');
    process.exit(1);
  }, 10_000).unref();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
