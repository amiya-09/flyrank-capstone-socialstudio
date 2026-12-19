import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not read .env by itself. Load it for local use; in Docker or CI
// the variables come from the environment.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` does not need a database, so an empty URL is fine there.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
