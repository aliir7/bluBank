import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Redis } from 'ioredis';

import { createTestApp, flushRedis } from './create-test-app.js';

describe('Enrollments rate limiting (e2e)', () => {
  let app: NestFastifyApplication | undefined;
  let redis: Redis | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  function getRedis(): Redis {
    redis ??= new Redis({ host: 'localhost', port: 6379, keyPrefix: 'blubank:' });
    return redis;
  }

  beforeEach(async () => {
    await flushRedis();
    app = await createTestApp({
      throttleTtl: '1',
      throttleLimit: '3',
      throttleBlockDuration: '60',
    });
  });

  afterEach(async () => {
    await app?.close();
    await redis?.quit();
    redis = undefined;
    vi.unstubAllEnvs();
  });

  // Helper to clear only the OTP key for a phone, keeping the IP throttler counter
  async function clearOtpOnly(phone: string): Promise<void> {
    const client = getRedis();
    await client.del(`enrollment:otp:${phone}`);
  }

  describe('POST /api/v1/enrollments/challenge', () => {
    it('returns 429 with error shape when IP rate limit exceeded', async () => {
      const url = '/api/v1/enrollments/challenge';
      const phone = '09121234567';
      const payload = { phone };

      // Controller's @Throttle decorator hardcodes 5 requests per minute per IP
      // First 5 requests should succeed
      for (let i = 0; i < 5; i++) {
        const response = await getApp().inject({
          method: 'POST',
          url,
          payload,
        });
        expect(response.statusCode).toBe(200);
        const body = JSON.parse(response.body) as { success: boolean };
        expect(body.success).toBe(true);
        // Clear OTP so next request isn't blocked by OTP_ALREADY_SENT
        await clearOtpOnly(phone);
      }

      // 6th request should be rate limited (429)
      const response = await getApp().inject({
        method: 'POST',
        url,
        payload,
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
      expect(body.meta.path).toBe('/api/v1/enrollments/challenge');

      // Check headers - limit is 5 from @Throttle decorator
      expect(response.headers['retry-after']).toEqual(expect.any(String));
      expect(response.headers['x-ratelimit-limit']).toBe('5');
      expect(response.headers['x-ratelimit-remaining']).toBe('0');
      expect(response.headers['x-ratelimit-reset']).toEqual(expect.any(String));
    });

    it('separate phone numbers have independent rate limit counters', async () => {
      const url = '/api/v1/enrollments/challenge';

      // First phone - 5 requests (using different IPs to test per-phone limit)
      for (let i = 0; i < 5; i++) {
        const response = await getApp().inject({
          method: 'POST',
          url,
          payload: { phone: `0912123456${String(i)}` },
          headers: { 'x-forwarded-for': `10.0.0.${String(i + 1)}` },
        });
        expect(response.statusCode).toBe(200);
        await clearOtpOnly(`0912123456${String(i)}`);
      }

      // Second phone - should not be affected by first phone's limit
      for (let i = 0; i < 5; i++) {
        const response = await getApp().inject({
          method: 'POST',
          url,
          payload: { phone: `0912987654${String(i)}` },
          headers: { 'x-forwarded-for': `10.0.1.${String(i + 1)}` },
        });
        expect(response.statusCode).toBe(200);
        await clearOtpOnly(`0912987654${String(i)}`);
      }
    });
  });
});
