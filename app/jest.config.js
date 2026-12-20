/** @type {import('jest').Config} */
const base = { preset: 'ts-jest', testEnvironment: 'node' };

module.exports = {
  projects: [
    // No database needed.
    { ...base, displayName: 'unit', roots: ['<rootDir>/tests/unit'] },
    // Needs TEST_DATABASE_URL (see .env.example). The database is wiped first.
    // Run with --runInBand (npm run test:integration): the files share one database.
    {
      ...base,
      displayName: 'integration',
      roots: ['<rootDir>/tests/integration'],
      globalSetup: '<rootDir>/tests/integration/globalSetup.ts',
    },
    // Needs TEST_DATABASE_URL and `npm install` in /fake-platform: it starts
    // the real fake platform as its own process. Run with npm run test:e2e.
    {
      ...base,
      displayName: 'e2e',
      roots: ['<rootDir>/tests/e2e'],
      globalSetup: '<rootDir>/tests/integration/globalSetup.ts',
    },
  ],
};
