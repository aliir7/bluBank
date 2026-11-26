import { NestFastifyApplication } from '@nestjs/platform-fastify';

import {
  closeTestApp,
  createTestApp,
  healthResponseSchema,
  successResponseSchema,
  ValidationTestController,
} from './create-test-app.js';

describe('HTTP conventions (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    app = await createTestApp({ controllers: [ValidationTestController] });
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

  it('returns the parsed body from the validation pipe', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/body',
      payload: { amount: '12' },
    });

    expect(response.statusCode).toBe(201);
    const body = successResponseSchema.parse(JSON.parse(response.body));
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ amount: 12 });
    expect(body.error).toBeNull();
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
    await closeTestApp(app);
    app = undefined;
  });
});
