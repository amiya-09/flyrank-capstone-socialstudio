import { existsSync } from 'node:fs';
import { loadWorkerConfig, type WorkerConfig } from './config';
import { createTokenCipher } from './crypto/tokenCipher';
import { createPrismaClient } from './db/prisma';
import { createLogger } from './logger';
import { PlatformTokenClient } from './publishers/PlatformTokenClient';
import { createSocialAccountRepository } from './repositories/socialAccountRepository';
import { createUserRepository } from './repositories/userRepository';
import { seedDemoUser } from './services/demoSeed';

// `npm run seed`: creates the demo user and connects its accounts on the fake
// platform. Needs the database migrated and the fake platform running.
if (existsSync('.env')) process.loadEnvFile('.env');

async function main(): Promise<void> {
  let config: WorkerConfig;
  try {
    config = loadWorkerConfig();
  } catch (err) {
    createLogger().fatal((err as Error).message);
    process.exit(1);
  }
  const logger = createLogger(config.LOG_LEVEL);
  const prisma = createPrismaClient(config.DATABASE_URL);
  try {
    const result = await seedDemoUser({
      users: createUserRepository(prisma),
      accounts: createSocialAccountRepository(prisma, createTokenCipher(config.TOKEN_ENCRYPTION_KEY)),
      tokens: new PlatformTokenClient({
        baseUrl: config.PLATFORM_BASE_URL,
        clientId: config.PLATFORM_CLIENT_ID,
        clientSecret: config.PLATFORM_CLIENT_SECRET,
        timeoutMs: config.PUBLISH_TIMEOUT_MS,
      }),
    });
    logger.info(result, 'demo user seeded');
    // The id is not a secret; print it plainly so it can be pasted into X-User-Id.
    process.stdout.write(`\nDEMO_USER_ID=${result.userId}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: Error) => {
  createLogger().fatal(err.message);
  process.exit(1);
});
