import { NestFastifyApplication } from '@nestjs/platform-fastify';

import {
  closeTestApp,
  createTestApp,
  successResponseSchema,
  ValidationTestController,
} from './create-test-app.js';

describe('Request ID (e2e)', () => {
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

  it('echoes a valid incoming request id in the response header and meta', async () => {
    const response = await getApp().inject({
      method: 'POST',
      url: '/api/v1/test/body',
      headers: { 'x-request-id': 'client-request_42' },
      payload: { amount: '12' },
    });

    expect(response.statusCode).toBe(201);
    const body = successResponseSchema.parse(JSON.parse(response.body));
    expect(body.meta.requestId).toBe('client-request_42');
    expect(response.headers['x-request-id']).toBe('client-request_42');
  });

  it('replaces unsafe or overlong incoming request ids with a generated UUID', async () => {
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

  afterEach(async () => {
    await closeTestApp(app);
    app = undefined;
  });
});
