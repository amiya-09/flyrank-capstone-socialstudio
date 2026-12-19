import { z } from 'zod';

/** Treat VAR= (empty) the same as not set. */
function emptyToUndefined(value: unknown): unknown {
  return value === '' ? undefined : value;
}

/**
 * Every setting the server reads, validated once at startup.
 * A missing or malformed value stops the server instead of failing later.
 */
const EnvSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(4010),
    CLIENT_ID: z.string().min(1),
    CLIENT_SECRET: z.string().min(1),
    TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
    PROCESSING_DELAY_MS: z.coerce.number().int().min(0).default(0),
    // Delivery webhooks. Leave WEBHOOK_URL unset (or empty) to turn them off.
    WEBHOOK_URL: z.preprocess(emptyToUndefined, z.url().optional()),
    WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().min(16).optional()),
    WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    WEBHOOK_RETRY_BASE_MS: z.coerce.number().int().min(0).default(500),
    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  })
  .refine((env) => !env.WEBHOOK_URL || env.WEBHOOK_SECRET, {
    path: ['WEBHOOK_SECRET'],
    message: 'WEBHOOK_SECRET is required when WEBHOOK_URL is set',
  });

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    // Only field names and rule messages, never the values (they may be secrets).
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${problems}`);
  }
  return result.data;
}
