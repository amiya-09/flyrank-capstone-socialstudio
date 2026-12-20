import { z } from 'zod';
import { isValidEncryptionKey } from './crypto/tokenCipher';

/**
 * Every setting the app reads, validated once at startup.
 * A missing or malformed value stops the app instead of failing later.
 */
const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .string()
    .min(1)
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgresql:// URL'),
  /** Base URL of the social platform API (our fake platform, never a real one). */
  PLATFORM_BASE_URL: z
    .string()
    .default('http://localhost:4010')
    .refine((v) => /^https?:\/\/[^/]+/.test(v), 'must be an http(s):// URL'),
  /** How long one publish call may take before we give up and call it retryable. */
  PUBLISH_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
  /** 32 random bytes, base64. Locks OAuth tokens at rest. No default: the app will not start without it. */
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .refine(isValidEncryptionKey, 'must be 32 bytes, base64-encoded (openssl rand -base64 32)'),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    // Only field names and rule messages, never the values (a URL can hold a password).
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${problems}`);
  }
  return result.data;
}

/**
 * Extra settings only the API server needs: the delivery webhook secret.
 * The worker never sees webhooks, so it does not need the secret.
 */
const ServerEnvSchema = z.object({
  /** Shared with the platform; signs its delivery webhooks. Must match the fake platform's WEBHOOK_SECRET. */
  WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters'),
  /** How old (or how far in the future) a webhook timestamp may be before it counts as a replay. */
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
});

export type ServerConfig = Config & z.infer<typeof ServerEnvSchema>;

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const base = loadConfig(env);
  const result = ServerEnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${problems}`);
  }
  return { ...base, ...result.data };
}

/**
 * Extra settings only the worker process needs. Kept separate so the API
 * server does not need platform client credentials to start.
 */
const WorkerEnvSchema = z
  .object({
    /** OAuth client credentials for POST /oauth/token (token refresh). */
    PLATFORM_CLIENT_ID: z.string().min(1),
    PLATFORM_CLIENT_SECRET: z.string().min(1),
    WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
    WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
    /** How long a claimed post belongs to a worker before another may take it over. */
    WORKER_LEASE_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(120_000),
    WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
    RETRY_BASE_DELAY_MS: z.coerce.number().int().min(0).max(600_000).default(2_000),
    RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).max(86_400_000).default(300_000),
  });

export type WorkerConfig = Config & z.infer<typeof WorkerEnvSchema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const base = loadConfig(env);
  const result = WorkerEnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${problems}`);
  }
  const config = { ...base, ...result.data };
  // A lease shorter than one publish call would let a second worker take over
  // a post that is still being published (still safe thanks to the key, but wasteful).
  if (config.WORKER_LEASE_MS <= config.PUBLISH_TIMEOUT_MS) {
    throw new Error('Invalid environment configuration: WORKER_LEASE_MS: must be longer than PUBLISH_TIMEOUT_MS');
  }
  return config;
}
