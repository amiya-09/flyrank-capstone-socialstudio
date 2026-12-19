import { execSync } from 'node:child_process';
import { testDatabaseUrl } from '../testDb';

/**
 * Apply any pending migrations to the test database. `migrate deploy` never
 * drops data; each test file empties the tables itself with TRUNCATE.
 */
export default function globalSetup(): void {
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    stdio: 'pipe',
  });
}
