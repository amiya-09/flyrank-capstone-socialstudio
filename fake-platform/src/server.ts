import { existsSync } from 'node:fs';
import { createApp } from './app';
import { loadConfig } from './config';
import { createLogger } from './logger';

// Local development reads .env if it exists. In Docker, env vars come from the runtime.
if (existsSync('.env')) process.loadEnvFile('.env');

const logger = createLogger();

let config;
try {
  config = loadConfig();
} catch (err) {
  logger.fatal((err as Error).message);
  process.exit(1);
}

const app = createApp({ config, logger });
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'fake platform listening');
});

/** Stop taking new connections, let in-flight requests finish, then exit. */
function shutdown(signal: NodeJS.Signals): void {
  logger.info({ signal }, 'shutting down');
  server.close((err) => {
    if (err) {
      logger.error({ err: { message: err.message } }, 'error during shutdown');
      process.exit(1);
    }
    process.exit(0);
  });
  // Do not hang forever on keep-alive connections.
  server.closeIdleConnections();
  setTimeout(() => {
    logger.warn('forcing exit after 10s');
    process.exit(1);
  }, 10_000).unref();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
