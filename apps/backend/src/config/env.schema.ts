import { z } from 'zod';

// The environment may lower the request-body limit but cannot raise it.
export const MAX_BODY_LIMIT_BYTES = 1024 * 1024;

const logLevelSchema = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
type LogLevel = z.infer<typeof logLevelSchema>;

// What Fastify's trustProxy can check against the address of the connecting peer.
// `true` and a number are left out on purpose: `true` trusts any X-Forwarded-For,
// so a client can spoof its IP, and Fastify treats a number as trusting no proxy,
// so every client gets the proxy's IP.
const trustedProxySchema = z.union([
  z.enum(['loopback', 'linklocal', 'uniquelocal']),
  z.ipv4(),
  z.ipv6(),
  z.cidrv4(),
  z.cidrv6(),
]);

function isTrustedProxyList(value: string): boolean {
  return value.split(',').every((entry) => trustedProxySchema.safeParse(entry.trim()).success);
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production']).default('development'),
    HOST: z.string().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // Comma-separated, e.g. `https://app.example.com,https://admin.example.com`.
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin !== ''),
      ),
    // `false`, or a comma-separated list of the proxy's addresses, CIDRs or range names.
    TRUST_PROXY: z
      .string()
      .default('false')
      .refine((value) => value === 'false' || isTrustedProxyList(value), {
        message: 'Must be false, or IPs, CIDRs, loopback, linklocal or uniquelocal',
      })
      .transform((value) => (value === 'false' ? false : value)),
    BODY_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_BODY_LIMIT_BYTES)
      .default(MAX_BODY_LIMIT_BYTES),
    // Defaults to debug in development and info otherwise (see the transform below).
    LOG_LEVEL: logLevelSchema.optional(),
    REDIS_HOST: z.string().min(1).default('localhost'),
    REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_DB: z.coerce.number().int().min(0).default(0),
    // Prepended to every key by ioredis, so apps sharing one Redis don't collide.
    REDIS_KEY_PREFIX: z.string().default('blubank:'),
    // Throttler settings: two named throttlers (short: 10 req/s, long: 100 req/min)
    // Throttler settings: single named throttler (opt-in via @Throttle({ default: ... }))
    THROTTLE_TTL: z.coerce.number().int().min(1).default(60),
    THROTTLE_LIMIT: z.coerce.number().int().min(1).default(100),
    THROTTLE_BLOCK_DURATION: z.coerce.number().int().min(1).default(60),
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.CORS_ORIGINS.length > 0, {
    path: ['CORS_ORIGINS'],
    message: 'Required in production',
  })
  .transform((env) => {
    const defaultLogLevel: LogLevel = env.NODE_ENV === 'development' ? 'debug' : 'info';
    return { ...env, LOG_LEVEL: env.LOG_LEVEL ?? defaultLogLevel };
  });

export type Env = z.infer<typeof envSchema>;

// The only direct read of process.env: NODE_ENV picks the env files, so it is needed
// before validation runs. Earlier files win, and the real environment wins over all of them.
export function envFilePaths(nodeEnv = process.env.NODE_ENV ?? 'development'): string[] {
  return [`.env.${nodeEnv}`, '.env'];
}

// Passed to ConfigModule as `validate`. Throwing here stops the app before it boots.
export function validateEnv(config: Record<string, unknown>): Env {
  const result = envSchema.safeParse(config);
  if (result.success) {
    return result.data;
  }

  const lines = result.error.issues.map(
    (issue) => `  - ${issue.path.map(String).join('.')}: ${issue.message}`,
  );
  throw new Error(`Invalid environment variables:\n${lines.join('\n')}`);
}
