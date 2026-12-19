import { existsSync } from 'node:fs';

/**
 * The database integration tests use. Tests TRUNCATE its tables, so as a guard
 * the database name must end in "_test".
 */
export function testDatabaseUrl(): string {
  if (!process.env.TEST_DATABASE_URL && existsSync('.env')) process.loadEnvFile('.env');
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_DATABASE_URL is not set. Start Postgres (docker compose up -d) and copy .env.example to .env.',
    );
  }
  const dbName = new URL(url).pathname.replace(/^\//, '');
  if (!dbName.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must point at a database whose name ends in "_test".');
  }
  return url;
}
