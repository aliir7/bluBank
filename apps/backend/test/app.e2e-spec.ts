import { IncomingMessage } from 'node:http';
import { Http2ServerRequest } from 'node:http2';

import {
  BadRequestException,
  Body,
  Controller,
  HttpStatus,
  Post,
  RequestMethod,
  VersioningType,
} from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { Throttle } from '@nestjs/throttler';
import { FastifyReply, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { Logger } from 'nestjs-pino';
import { z } from 'zod';

import { AppException } from './../src/common/exceptions/app-exception.js';
import { ZodValidationPipe } from './../src/common/pipes/zod-validation.pipe.js';
import { AppConfigService } from './../src/config/app-config.service.js';
import { REQUEST_ID_HEADER, resolveRequestId } from './../src/logging/request-id.js';
import { RedisService } from './../src/redis/redis.service.js';

// Flushes all Redis keys between tests so rate-limit counters and OTP data
// do not leak across test cases that share the same Redis instance.
async function flushRedis(): Promise<void> {
  const client = new Redis({ host: 'localhost', port: 6379, keyPrefix: 'blubank:' });
  try {
    // FLUSHDB removes all keys in the current database
    await client.flushdb();
  } finally {
    client.disconnect();
  }
}

const requestSchema = z.object({
  amount: z.coerce.number().int().positive(),
});

const successResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ amount: z.number() }),
  error: z.null(),
  meta: z.object({
    timestamp: z.iso.datetime(),
    requestId: z.string(),
    path: z.string(),
  }),
});

const errorResponseSchema = z.object({
  success: z.literal(false),
  data: z.null(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
  meta: z.object({
    timestamp: z.iso.datetime(),
    requestId: z.string(),
    path: z.string(),
  }),
});

const healthResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ status: z.literal('ok') }),
  error: z.null(),
  meta: z.object({
    timestamp: z.iso.datetime(),
    requestId: z.string(),
    path: z.string(),
  }),
});

@Controller('test')
class ValidationTestController {
  @Post('body')
  body(@Body(new ZodValidationPipe(requestSchema)) body: z.output<typeof requestSchema>) {
    return body;
  }

  @Post('app-exception')
  appException(): never {
    throw new AppException('ACCOUNT_LOCKED', HttpStatus.CONFLICT, 'Account is locked');
  }

  @Post('http-exception')
  httpException(): never {
    throw new BadRequestException('Invalid request');
  }

  @Post('error')
  error(): never {
    throw new Error('Sensitive internal details');
  }
}

// A test controller that opts into rate limiting via @Throttle()
@Controller('throttled')
@Throttle({ default: { limit: 3, ttl: 1000 } }) // 3 requests per second
class ThrottledTestController {
  @Post('endpoint')
  endpoint(@Body() body: { value: number }) {
    return body;
  }
}

describe('HTTP conventions (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'development');
    // High limits for non-throttled tests
    vi.stubEnv('THROTTLE_TTL', '60');
    vi.stubEnv('THROTTLE_LIMIT', '1000');
    vi.stubEnv('THROTTLE_BLOCK_DURATION', '60');
    const { AppModule } = await import('./../src/app.module.js');
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ValidationTestController],
    }).compile();
    const config = moduleFixture.get(AppConfigService);

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        genReqId: (request: IncomingMessage | Http2ServerRequest) =>
          resolveRequestId(request.headers[REQUEST_ID_HEADER]),
        trustProxy: config.get('TRUST_PROXY'),
        bodyLimit: config.get('BODY_LIMIT_BYTES'),
      }),
    );
    app.useLogger(app.get(Logger));
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header(REQUEST_ID_HEADER, request.id);
      });
    app.setGlobalPrefix('api', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
    });
    app.enableCors({ origin: ['https://allowed.example'] });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  it('/health (GET)', async () => {
    const response = await getApp().inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body = healthResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ status: 'ok' });
    expect(body.error).toBeNull();
    expect(body.meta.requestId).toEqual(expect.any(String));
    expect(response.headers['x-request-id']).toEqual(expect.any(String));
  });

  it('returns the parsed body from the validation pipe and echoes a valid request id', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/body',
      headers: { 'x-request-id': 'client-request_42' },
      payload: { amount: '12' },
    });

    expect(response.statusCode).toBe(201);
    const body = successResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ amount: 12 });
    expect(body.error).toBeNull();
    expect(body.meta.requestId).toBe('client-request_42');
    expect(response.headers['x-request-id']).toBe('client-request_42');
  });

  it('replaces unsafe or overlong incoming request ids', async () => {
    for (const requestId of ['unsafe request id', 'x'.repeat(65)]) {
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/test/body',
        headers: { 'x-request-id': requestId },
        payload: { amount: 12 },
      });

      expect(response.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    }
  });

  it('formats validation errors with issue details and a request id', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/body',
      payload: { amount: 'invalid' },
    });
    const body = errorResponseSchema.parse(JSON.parse(response.body));

    expect(response.statusCode).toBe(400);
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
    });
    const details = body.error.details as unknown[];
    expect(details).toHaveLength(1);
    const detail = details[0] as { path: unknown; message: unknown };
    expect(detail.path).toEqual(['amount']);
    expect(typeof detail.message).toBe('string');
    expect((detail.message as string).length).toBeGreaterThan(0);
    expect(body.meta.path).toBe('/api/v1/test/body');
    expect(body.meta.requestId).toBe(response.headers['x-request-id']);
  });

  it('preserves an AppException code and status', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/app-exception',
    });

    expect(response.statusCode).toBe(409);
    const body = errorResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error).toMatchObject({
      code: 'ACCOUNT_LOCKED',
      message: 'Account is locked',
    });
    expect(body.meta.requestId).toBe(response.headers['x-request-id']);
  });

  it('formats a Nest HttpException with a machine-readable error code', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/http-exception',
    });

    expect(response.statusCode).toBe(400);
    const body = errorResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Request failed',
    });
    expect(body.meta.requestId).toBe(response.headers['x-request-id']);
  });

  it('does not expose an unexpected error message', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/error',
    });

    expect(response.statusCode).toBe(500);
    const body = errorResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'A server error occurred.',
    });
    expect(body.meta.requestId).toBe(response.headers['x-request-id']);
    expect(response.body).not.toContain('Sensitive internal details');
  });

  it('returns 404 for an unknown versioned API route', async () => {
    const response = await getApp().inject({ method: 'GET', url: '/api/v1/unknown' });

    expect(response.statusCode).toBe(404);
    const body = errorResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('returns CORS headers only for allowed origins', async () => {
    const allowedResponse = await getApp().inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://allowed.example' },
    });
    const blockedResponse = await getApp().inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://blocked.example' },
    });

    expect(allowedResponse.headers['access-control-allow-origin']).toBe('https://allowed.example');
    expect(blockedResponse.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('endpoint without @Throttle() has no rate-limit headers', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/body',
      payload: { amount: 42 },
    });

    expect(response.statusCode).toBe(201);
    // No rate-limit headers because endpoint is not throttled
    expect(response.headers['x-ratelimit-limit']).toBeUndefined();
    expect(response.headers['x-ratelimit-remaining']).toBeUndefined();
    expect(response.headers['x-ratelimit-reset']).toBeUndefined();
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    await flushRedis();
  });
});

describe('Throttler opt-in (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'development');
    // Low limits for throttled test
    vi.stubEnv('THROTTLE_TTL', '1');
    vi.stubEnv('THROTTLE_LIMIT', '3');
    vi.stubEnv('THROTTLE_BLOCK_DURATION', '60');
    const { AppModule } = await import('./../src/app.module.js');
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ThrottledTestController],
    }).compile();
    const config = moduleFixture.get(AppConfigService);

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        genReqId: (request: IncomingMessage | Http2ServerRequest) =>
          resolveRequestId(request.headers[REQUEST_ID_HEADER]),
        trustProxy: config.get('TRUST_PROXY'),
        bodyLimit: config.get('BODY_LIMIT_BYTES'),
      }),
    );
    app.useLogger(app.get(Logger));
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header(REQUEST_ID_HEADER, request.id);
      });
    app.setGlobalPrefix('api', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  it('endpoint with @Throttle() includes rate-limit headers', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/throttled/endpoint',
      payload: { value: 1 },
    });

    expect(response.statusCode).toBe(201);
    // Rate-limit headers present because endpoint has @Throttle()
    expect(response.headers['x-ratelimit-limit']).toBe('3');
    expect(response.headers['x-ratelimit-remaining']).toBe('2');
    expect(response.headers['x-ratelimit-reset']).toEqual(expect.any(String));
  });

  it('returns 429 with error shape and Retry-After when limit exceeded', async () => {
    const url = '/api/v1/throttled/endpoint';

    // First 3 requests should succeed (limit = 3)
    for (let i = 0; i < 3; i++) {
      const response = await getApp().inject({
        method: 'POST',
        url,
        payload: { value: 10 + i },
      });
      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body) as { success: boolean };
      expect(body.success).toBe(true);
    }

    // 4th request should be rate limited (429)
    const response = await getApp().inject({
      method: 'POST',
      url,
      payload: { value: 99 },
    });

    expect(response.statusCode).toBe(429);
    const body = JSON.parse(response.body) as {
      success: boolean;
      data: null;
      error: { code: string; message: string };
      meta: { requestId: string; path: string };
    };
    expect(body.success).toBe(false);
    expect(body.data).toBeNull();
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.message).toBe(
      'تعداد درخواست‌ها بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید',
    );
    expect(body.meta.requestId).toEqual(expect.any(String));
    expect(body.meta.path).toBe('/api/v1/throttled/endpoint');

    // Check headers
    expect(response.headers['retry-after']).toEqual(expect.any(String));
    expect(response.headers['x-ratelimit-limit']).toBe('3');
    expect(response.headers['x-ratelimit-remaining']).toBe('0');
    expect(response.headers['x-ratelimit-reset']).toEqual(expect.any(String));
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    await flushRedis();
  });
});

describe('Enrollments challenge (e2e)', () => {
  let app: NestFastifyApplication | undefined;
  const setNx = vi.fn<(key: string, value: string, ttlSeconds: number) => Promise<boolean>>();
  const evalFn =
    vi.fn<
      (script: string, numKeys: number, ...keysAndArgs: (string | number)[]) => Promise<number>
    >();

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'development');
    // High throttler limits to avoid rate limiting during tests
    vi.stubEnv('THROTTLE_TTL', '60');
    vi.stubEnv('THROTTLE_LIMIT', '1000');
    vi.stubEnv('THROTTLE_BLOCK_DURATION', '60');
    setNx.mockResolvedValue(true);
    evalFn.mockResolvedValue(1);
    const { AppModule } = await import('./../src/app.module.js');
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(RedisService)
      .useValue({ setNx, eval: evalFn } satisfies Partial<RedisService>)
      .compile();
    const config = moduleFixture.get(AppConfigService);

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        genReqId: (request: IncomingMessage | Http2ServerRequest) =>
          resolveRequestId(request.headers[REQUEST_ID_HEADER]),
        trustProxy: config.get('TRUST_PROXY'),
        bodyLimit: config.get('BODY_LIMIT_BYTES'),
      }),
    );
    app.useLogger(app.get(Logger));
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header(REQUEST_ID_HEADER, request.id);
      });
    app.setGlobalPrefix('api', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  describe('POST /api/v1/enrollments/challenge', () => {
    it('creates a challenge, stores OTP in Redis with NX and 2 minute TTL, returns 200 with expiresIn', async () => {
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/challenge',
        payload: { phone: '09121234567' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as {
        success: boolean;
        data: { expiresIn: number };
        error: unknown;
      };
      expect(body.success).toBe(true);
      expect(body.error).toBeNull();
      expect(body.data).toEqual({ expiresIn: 120 });

      expect(setNx).toHaveBeenCalledOnce();
      const [key, value, ttl] = setNx.mock.calls[0] ?? [];
      expect(key).toBe('enrollment:otp:09121234567');
      expect(value).toMatch(/^[1-9]\d{5}$/);
      expect(ttl).toBe(120);
    });

    it('returns 429 OTP_ALREADY_SENT when challenge already exists for the phone', async () => {
      setNx.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      // First request - succeeds
      await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/challenge',
        payload: { phone: '09121234567' },
      });

      // Second request - fails with 429
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/challenge',
        payload: { phone: '09121234567' },
      });

      expect(response.statusCode).toBe(429);
      const body = JSON.parse(response.body) as {
        success: boolean;
        data: unknown;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.data).toBeNull();
      expect(body.error.code).toBe('OTP_ALREADY_SENT');
      expect(body.error.message).toBe(
        'کد تأیید قبلاً ارسال شده است. لطفاً کمی بعد دوباره تلاش کنید.',
      );
    });

    it('rejects an invalid Iranian phone number with a validation error', async () => {
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/challenge',
        payload: { phone: '08121234567' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as {
        success: boolean;
        data: unknown;
        error: { code: string };
      };
      expect(body.success).toBe(false);
      expect(body.data).toBeNull();
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(setNx).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/v1/enrollments/verify', () => {
    it('verifies a correct OTP and returns 200 with verified: true', async () => {
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '123456' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as {
        success: boolean;
        data: { verified: true };
        error: unknown;
      };
      expect(body.success).toBe(true);
      expect(body.error).toBeNull();
      expect(body.data).toEqual({ verified: true });

      expect(evalFn).toHaveBeenCalledOnce();
      const [script, numKeys, key, otp] = evalFn.mock.calls[0] ?? [];
      expect(script).toContain('GET');
      expect(script).toContain('DEL');
      expect(numKeys).toBe(1);
      expect(key).toBe('enrollment:otp:09121234567');
      expect(otp).toBe('123456');
    });

    it('returns 400 OTP_INVALID for wrong OTP', async () => {
      evalFn.mockResolvedValue(0);

      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '000000' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as {
        success: boolean;
        data: unknown;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.data).toBeNull();
      expect(body.error.code).toBe('OTP_INVALID');
      expect(body.error.message).toBe('کد وارد شده نادرست است یا منقضی شده است.');
    });

    it('returns 400 OTP_INVALID for expired OTP (same as missing)', async () => {
      evalFn.mockResolvedValue(0);

      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '123456' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as { error: { code: string } };
      expect(body.error.code).toBe('OTP_INVALID');
    });

    it('consumes the OTP on successful verification (cannot replay)', async () => {
      // First verification succeeds
      await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '123456' },
      });

      // Second verification with same OTP fails
      evalFn.mockResolvedValue(0);
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '123456' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as { error: { code: string } };
      expect(body.error.code).toBe('OTP_INVALID');
      expect(evalFn).toHaveBeenCalledTimes(2);
    });

    it('rejects an invalid OTP format with a validation error', async () => {
      const response = await getApp().inject({
        method: 'POST',
        url: '/api/v1/enrollments/verify',
        payload: { phone: '09121234567', otp: '12345' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(evalFn).not.toHaveBeenCalled();
    });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    setNx.mockReset();
    evalFn.mockReset();
    await flushRedis();
  });
});
