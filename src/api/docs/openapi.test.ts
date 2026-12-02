/** Conformance tests for the OpenAPI document (issue #45). */

import { describe, expect, it } from 'vitest';
import { createApp } from '../server';
import {
  API_BASE_PATH,
  DOCUMENTED_ENDPOINTS,
  openApiSpec,
} from './openapi';

describe('OpenAPI documentation (issue #45)', () => {
  it('documents all six endpoints with an OpenAPI 3.1 document', () => {
    expect(openApiSpec.openapi).toBe('3.1.0');
    expect(DOCUMENTED_ENDPOINTS).toHaveLength(6);
    expect(DOCUMENTED_ENDPOINTS).toEqual(
      expect.arrayContaining([
        '/flows/assets/{asset}',
        '/flows/accounts/{account}',
        '/flows/corridors',
        '/transactions/stream',
        '/subscriptions',
        '/health',
      ]),
    );
  });

  it('documents parameters, examples, auth and RFC 7807 errors', () => {
    const spec = openApiSpec as unknown as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
      components: {
        securitySchemes: Record<string, { scheme: string }>;
        schemas: Record<string, { required: string[] }>;
      };
    };
    const asset = spec.paths['/flows/assets/{asset}'].get as {
      parameters: Array<{ name: string }>;
      responses: Record<string, { content: Record<string, { schema: { $ref?: string }; example?: { buckets: Array<{ volume: string }> } }> }>;
    };
    expect(asset.parameters.map((p) => p.name)).toEqual(
      expect.arrayContaining(['asset', 'interval', 'from', 'to', 'limit']),
    );
    expect(asset.responses['200'].content['application/json'].example?.buckets[0].volume).toBe(
      '184220.55',
    );
    expect(asset.responses['400'].content['application/problem+json'].schema.$ref).toBe(
      '#/components/schemas/Problem',
    );
    const subscriptions = spec.paths['/subscriptions'].post as { security: unknown };
    expect(subscriptions.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
    expect(spec.components.schemas.Problem.required).toEqual(['status', 'title', 'code']);
  });

  it('serves Swagger UI and the JSON document at /docs', async () => {
    const app = await createApp({ logger: false });
    try {
      const ui = await app.inject({ method: 'GET', url: '/docs/' });
      expect(ui.statusCode).toBe(200);

      const json = await app.inject({ method: 'GET', url: '/docs/openapi.json' });
      expect(json.statusCode).toBe(200);
      expect(json.json()).toMatchObject({
        openapi: '3.1.0',
        info: { title: 'transaction-analytics-api' },
      });

      expect(API_BASE_PATH).toBe('/v1');
    } finally {
      await app.close();
    }
  });
});
