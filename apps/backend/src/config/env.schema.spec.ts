import { envFilePaths, validateEnv } from './env.schema.js';

describe('envFilePaths', () => {
  it('loads the selected environment file before the shared file', () => {
    expect(envFilePaths('production')).toEqual(['.env.production', '.env']);
  });
});

describe('validateEnv', () => {
  it('uses defaults for valid environment configuration', () => {
    expect(validateEnv({})).toEqual({
      NODE_ENV: 'development',
      HOST: '0.0.0.0',
      PORT: 4000,
      LOG_LEVEL: 'debug',
      BODY_LIMIT_BYTES: 1_048_576,
      CORS_ORIGINS: [],
      TRUST_PROXY: false,
      REDIS_HOST: 'localhost',
      REDIS_PORT: 6379,
      REDIS_DB: 0,
      REDIS_KEY_PREFIX: 'blubank:',
      THROTTLE_TTL: 60,
      THROTTLE_LIMIT: 100,
      THROTTLE_BLOCK_DURATION: 60,
    });
  });

  it('coerces valid PORT values to numbers', () => {
    expect(validateEnv({ PORT: '5000' }).PORT).toBe(5000);
  });

  it('parses Redis connection settings and applies their defaults', () => {
    expect(
      validateEnv({
        REDIS_HOST: 'redis.internal',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'secret',
        REDIS_DB: '2',
        REDIS_KEY_PREFIX: 'app:',
      }),
    ).toMatchObject({
      REDIS_HOST: 'redis.internal',
      REDIS_PORT: 6380,
      REDIS_PASSWORD: 'secret',
      REDIS_DB: 2,
      REDIS_KEY_PREFIX: 'app:',
    });
  });

  it('rejects invalid Redis ports, databases, and empty hosts', () => {
    expect(() => validateEnv({ REDIS_HOST: '' })).toThrow(/REDIS_HOST/);
    expect(() => validateEnv({ REDIS_PORT: '65536' })).toThrow(/REDIS_PORT/);
    expect(() => validateEnv({ REDIS_DB: '-1' })).toThrow(/REDIS_DB/);
  });

  it('defaults LOG_LEVEL to debug in development and info elsewhere', () => {
    expect(
      validateEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'https://app.example' }).LOG_LEVEL,
    ).toBe('info');
    expect(validateEnv({ LOG_LEVEL: 'warn' }).LOG_LEVEL).toBe('warn');
    expect(() => validateEnv({ LOG_LEVEL: '' })).toThrow(/LOG_LEVEL:.*invalid/i);
  });

  it('allows a lower body limit but rejects values above 1 MB', () => {
    expect(validateEnv({ BODY_LIMIT_BYTES: '500000' }).BODY_LIMIT_BYTES).toBe(500000);
    expect(() => validateEnv({ BODY_LIMIT_BYTES: '1048577' })).toThrow(
      /BODY_LIMIT_BYTES: Too big: expected number to be <=1048576/i,
    );
  });

  it('parses comma-separated CORS origins and TRUST_PROXY', () => {
    expect(
      validateEnv({
        CORS_ORIGINS: 'https://app.example, https://admin.example',
        TRUST_PROXY: 'loopback, 10.0.0.0/8',
      }),
    ).toMatchObject({
      CORS_ORIGINS: ['https://app.example', 'https://admin.example'],
      TRUST_PROXY: 'loopback, 10.0.0.0/8',
    });
  });

  it('accepts TRUST_PROXY=false to disable proxy trust', () => {
    expect(validateEnv({ TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
  });

  it('rejects invalid TRUST_PROXY values', () => {
    expect(() => validateEnv({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
    expect(() => validateEnv({ TRUST_PROXY: '1' })).toThrow(/TRUST_PROXY/);
    expect(() => validateEnv({ TRUST_PROXY: 'invalid' })).toThrow(/TRUST_PROXY/);
  });

  it('requires CORS_ORIGINS in production', () => {
    expect(() => validateEnv({ NODE_ENV: 'production' })).toThrow(
      /CORS_ORIGINS: Required in production/,
    );
  });

  it('lists every invalid environment variable in a readable error', () => {
    expect(() => validateEnv({ NODE_ENV: 'test', PORT: 'not-a-number' })).toThrow(
      /Invalid environment variables:\n\s+- NODE_ENV:.*\n\s+- PORT:.*number/i,
    );
  });
});
