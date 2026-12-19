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
