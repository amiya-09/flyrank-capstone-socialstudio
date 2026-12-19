import { z } from 'zod';

/**
 * Every setting the server reads, validated once at startup.
 * A missing or malformed value stops the server instead of failing later.
 */
const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4010),
  CLIENT_ID: z.string().min(1),
  CLIENT_SECRET: z.string().min(1),
  TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  PROCESSING_DELAY_MS: z.coerce.number().int().min(0).default(0),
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
