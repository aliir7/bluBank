import { IncomingMessage } from 'node:http';
import { Http2ServerRequest } from 'node:http2';

import {
  BadRequestException,
  Body,
  Controller,
  HttpStatus,
  Post,
  RequestMethod,
  Type,
  VersioningType,
} from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { FastifyReply, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { Logger } from 'nestjs-pino';
import { z } from 'zod';

import { AppException } from './../src/common/exceptions/app-exception.js';
import { ZodValidationPipe } from './../src/common/pipes/zod-validation.pipe.js';
import { AppConfigService } from './../src/config/app-config.service.js';
import { REQUEST_ID_HEADER, resolveRequestId } from './../src/logging/request-id.js';
import { RedisService } from './../src/redis/redis.service.js';

// Shared fixtures used by several e2e specs, so every spec stays self-contained
// without copying controller and schema definitions around.

export const requestSchema = z.object({
  amount: z.coerce.number().int().positive(),
});

export const successResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ amount: z.number() }),
  error: z.null(),
  meta: z.object({
    timestamp: z.iso.datetime(),
    requestId: z.string(),
    path: z.string(),
  }),
});

export const errorResponseSchema = z.object({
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

export const healthResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ status: z.literal('ok') }),
  error: z.null(),
  meta: z.object({
    timestamp: z.iso.datetime(),
    requestId: z.string(),
    path: z.string(),
  }),
});

export interface TestAppOptions {
  controllers?: Type<unknown>[];
  corsOrigins?: string[];
  throttleTtl?: string;
  throttleLimit?: string;
  throttleBlockDuration?: string;
  redisServiceOverride?: Partial<RedisService>;
}

/**
 * Flushes every Redis key so rate-limit counters and OTP data do not leak
 * across test cases that share the same Redis instance.
 */
export async function flushRedis(): Promise<void> {
  const client = new Redis({ host: 'localhost', port: 6379, keyPrefix: 'blubank:' });
  try {
    // FLUSHDB removes all keys in the current database
    await client.flushdb();
  } finally {
    client.disconnect();
  }
}

/**
 * Creates and initializes a NestFastifyApplication for e2e testing.
 * Caller must close the app with `closeTestApp` when done.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<NestFastifyApplication> {
  const {
    controllers = [],
    corsOrigins,
    throttleTtl = '60',
    throttleLimit = '1000',
    throttleBlockDuration = '60',
    redisServiceOverride,
  } = options;

  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('THROTTLE_TTL', throttleTtl);
  vi.stubEnv('THROTTLE_LIMIT', throttleLimit);
  vi.stubEnv('THROTTLE_BLOCK_DURATION', throttleBlockDuration);

  const { AppModule } = await import('./../src/app.module.js');
  const moduleBuilder = Test.createTestingModule({
    imports: [AppModule],
    controllers,
  });

  if (redisServiceOverride) {
    moduleBuilder.overrideProvider(RedisService).useValue(redisServiceOverride);
  }

  const moduleFixture: TestingModule = await moduleBuilder.compile();
  const config = moduleFixture.get(AppConfigService);

  const app = moduleFixture.createNestApplication<NestFastifyApplication>(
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
  if (corsOrigins) {
    app.enableCors({ origin: corsOrigins });
  }
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return app;
}

/**
 * Closes the test app, restores stubbed env, and flushes Redis.
 */
export async function closeTestApp(app: NestFastifyApplication | undefined): Promise<void> {
  await app?.close();
  vi.unstubAllEnvs();
  await flushRedis();
}

@Controller('test')
export class ValidationTestController {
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
