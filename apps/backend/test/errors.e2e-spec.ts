import { NestFastifyApplication } from '@nestjs/platform-fastify';

import {
  closeTestApp,
  createTestApp,
  errorResponseSchema,
  ValidationTestController,
} from './create-test-app.js';

describe('Error handling (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  function getApp(): NestFastifyApplication {
    if (!app) {
      throw new Error('Test application has not been initialized');
    }
    return app;
  }

  beforeEach(async () => {
    app = await createTestApp({
      controllers: [ValidationTestController],
      corsOrigins: ['https://allowed.example'],
    });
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

  afterEach(async () => {
    await closeTestApp(app);
    app = undefined;
  });
});
