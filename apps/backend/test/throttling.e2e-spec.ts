import { Body, Controller, Post } from '@nestjs/common';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Throttle } from '@nestjs/throttler';

import { closeTestApp, createTestApp, flushRedis } from './create-test-app.js';

// A test controller that opts into rate limiting via @Throttle()
@Controller('throttled')
@Throttle({ default: { limit: 3, ttl: 1000 } }) // 3 requests per second
class ThrottledTestController {
  @Post('endpoint')
  endpoint(@Body() body: { value: number }) {
    return body;
  }
}

describe('Throttler opt-in (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    await flushRedis();
    app = await createTestApp({
      controllers: [ThrottledTestController],
      // Low limits for throttled test
      throttleTtl: '1',
      throttleLimit: '3',
      throttleBlockDuration: '60',
    });
  });

  afterEach(async () => {
    await closeTestApp(app);
    app = undefined;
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
});
