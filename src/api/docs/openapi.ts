/**
 * OpenAPI 3.1 specification for the public REST API (issue #45).
 *
 * The spec is a plain object so it can be registered with `@fastify/swagger`
 * and serialized to a static `docs/openapi.yaml` for CI/release without a
 * running server. All six endpoints, their parameters, examples and the RFC
 * 7807 error schema are documented here.
 */

export const API_BASE_PATH = '/v1';

const problemResponse = {
  description: 'RFC 7807 problem response',
  content: {
    'application/problem+json': {
      schema: { $ref: '#/components/schemas/Problem' },
      example: {
        type: 'about:blank',
        title: 'Bad Request',
        status: 400,
        detail: 'invalid interval: 1s',
        code: 'validation_error',
        instance: '/v1/flows/assets/USDC',
      },
    },
  },
} as const;

const assetExample = {
  asset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  interval: '1h',
  buckets: [
    {
      start: '2026-10-01T00:00:00Z',
      volume: '184220.55',
      payments: 1243,
      net_flow: '-1200.00',
    },
  ],
} as const;

const accountExample = {
  account: `G${'A'.repeat(55)}`,
  interval: '1h',
  buckets: [
    {
      start: '2026-10-01T00:00:00Z',
      inflow: '250.5000000',
      outflow: '120.2500000',
      net_flow: '130.2500000',
      counterparties: [],
    },
  ],
} as const;

const corridorExample = {
  interval: '1h',
  corridors: [
    {
      start: '2026-10-01T00:00:00Z',
      source_asset: 'XLM',
      dest_asset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      source_anchor: null,
      dest_anchor: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      volume: '184220.5500000',
      payments: 1243,
    },
  ],
  pagination: { limit: 100, offset: 0 },
} as const;

const healthExample = {
  status: 'healthy',
  timestamp: '2026-10-01T00:00:00Z',
  checks: {
    database: { ok: true, latencyMs: 2, detail: 'postgres reachable' },
    redis: { ok: true, latencyMs: 1, detail: 'redis reachable' },
    horizon: {
      ok: true,
      latencyMs: 18,
      detail: 'horizon reachable',
      latest_ledger: 7654321,
    },
    rpc: {
      ok: true,
      latencyMs: 12,
      detail: 'stellar rpc reachable',
      latest_ledger: 7654321,
    },
  },
  ingestion_lag_seconds: 10,
} as const;

const cursorParam = {
  name: 'cursor',
  in: 'query',
  required: false,
  schema: { type: 'string' },
  description: 'Opaque cursor from a previous response (issue #57)',
} as const;

const intervalParam = {
  name: 'interval',
  in: 'query',
  required: true,
  schema: { type: 'string', enum: ['1m', '1h', '1d'] },
  description: 'Bucket size: minute, hour or day',
} as const;

const fromParam = {
  name: 'from',
  in: 'query',
  required: false,
  schema: { type: 'string', format: 'date-time' },
  description: 'Inclusive lower time bound (ISO-8601)',
} as const;

const toParam = {
  name: 'to',
  in: 'query',
  required: false,
  schema: { type: 'string', format: 'date-time' },
  description: 'Inclusive upper time bound (ISO-8601)',
} as const;

const limitParam = {
  name: 'limit',
  in: 'query',
  required: false,
  schema: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
} as const;

const bearerAuth = [{ bearerAuth: [] }] as const;

/** OpenAPI 3.1 document describing every documented endpoint. */
export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'transaction-analytics-api',
    version: '0.0.1',
    description:
      'Real-time Stellar transaction flow analytics. All endpoints are under `/v1`; health is unauthenticated.',
    license: { name: 'MIT' },
  },
  servers: [{ url: API_BASE_PATH, description: 'Public API' }],
  paths: {
    '/flows/assets/{asset}': {
      get: {
        operationId: 'getAssetFlows',
        summary: 'Volume, velocity and net flow for an asset',
        tags: ['flows'],
        parameters: [
          {
            name: 'asset',
            in: 'path',
            required: true,
            schema: { type: 'string', pattern: '^(XLM|[A-Z0-9]{1,12}:[A-Z0-9]{1,56})$' },
            description: 'Canonical asset id, e.g. `USDC:G...` or `XLM`',
          },
          intervalParam,
          fromParam,
          toParam,
          limitParam,
          {
            name: 'anchor_domain',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Only return flows for assets issued by anchors on this domain (issue #52)',
          },
          cursorParam,
        ],
        responses: {
          200: {
            description: 'Time-bucketed asset flows, optionally enriched with anchor_name/anchor_domain',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AssetFlowResponse' },
                example: assetExample,
              },
            },
          },
          400: problemResponse,
          500: problemResponse,
        },
      },
    },
    '/flows/accounts/{account}': {
      get: {
        operationId: 'getAccountFlows',
        summary: 'Inflow/outflow and top counterparties for an account',
        tags: ['flows'],
        parameters: [
          {
            name: 'account',
            in: 'path',
            required: true,
            schema: { type: 'string', pattern: '^G[A-Z2-7]{55}$' },
          },
          intervalParam,
          fromParam,
          toParam,
          limitParam,
          cursorParam,
        ],
        responses: {
          200: {
            description: 'Time-bucketed account flows with a paginated envelope',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AccountFlowResponse' },
                example: accountExample,
              },
            },
          },
          400: problemResponse,
          500: problemResponse,
        },
      },
    },
    '/flows/corridors': {
      get: {
        operationId: 'getCorridorFlows',
        summary: 'Aggregated flows between asset pairs and anchors',
        tags: ['flows'],
        parameters: [
          intervalParam,
          fromParam,
          toParam,
          limitParam,
          {
            name: 'offset',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 0, default: 0 },
          },
          {
            name: 'source_asset',
            in: 'query',
            required: false,
            schema: { type: 'string' },
          },
          {
            name: 'dest_asset',
            in: 'query',
            required: false,
            schema: { type: 'string' },
          },
          {
            name: 'group_by',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['asset_pair', 'anchor_pair'], default: 'asset_pair' },
            description: 'Group corridors by asset pair or resolved anchor domain pair (issue #53)',
          },
          cursorParam,
        ],
        responses: {
          200: {
            description: 'Corridor buckets with pagination and optional anchor_groups',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CorridorFlowResponse' },
                example: corridorExample,
              },
            },
          },
          400: problemResponse,
          500: problemResponse,
        },
      },
    },
    '/flows/anchors/{domain}': {
      get: {
        operationId: 'getAnchorFlowSummary',
        summary: 'Aggregated corridor flows involving one anchor domain',
        tags: ['flows'],
        parameters: [
          {
            name: 'domain',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Anchor home domain',
          },
        ],
        responses: {
          200: {
            description: 'Anchor-level corridor totals',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/transactions/stream': {
      get: {
        operationId: 'streamTransactions',
        summary: 'SSE stream of live transactions (filterable)',
        tags: ['streaming'],
        parameters: [
          {
            name: 'accounts',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Comma-separated account ids',
          },
          {
            name: 'assets',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Comma-separated canonical asset ids',
          },
          {
            name: 'types',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Comma-separated operation types',
          },
          {
            name: 'cursor',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Resume after this event id',
          },
          {
            name: 'last-event-id',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'SSE resume cursor',
          },
        ],
        responses: {
          200: {
            description: 'Server-sent event stream',
            content: {
              'text/event-stream': {
                schema: { type: 'string', example: 'retry: 5000\nid: 2\nevent: transaction\ndata: {...}\n\n' },
              },
            },
          },
          400: problemResponse,
          503: problemResponse,
        },
      },
    },
    '/subscriptions': {
      post: {
        operationId: 'createSubscription',
        summary: 'Register a webhook for an account, asset or threshold',
        tags: ['subscriptions'],
        security: bearerAuth,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/SubscriptionRequest' },
              example: {
                target_type: 'account',
                target_value: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
                url: 'https://example.com/webhook',
                secret: 'a-signing-secret-min-16',
                events: ['account_credited'],
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Subscription registered',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Subscription' },
              },
            },
          },
          401: problemResponse,
          400: problemResponse,
          429: problemResponse,
        },
      },
      get: {
        operationId: 'listSubscriptions',
        summary: 'List subscriptions owned by the authenticated API key',
        tags: ['subscriptions'],
        security: bearerAuth,
        parameters: [
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: {
          200: { description: 'Paginated subscriptions', content: { 'application/json': { schema: { type: 'object' } } } },
          401: problemResponse,
        },
      },
    },
    '/subscriptions/{id}': {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      ],
      get: {
        operationId: 'getSubscription',
        summary: 'Get one owned subscription',
        tags: ['subscriptions'],
        security: bearerAuth,
        responses: {
          200: { description: 'Subscription', content: { 'application/json': { schema: { $ref: '#/components/schemas/Subscription' } } } },
          401: problemResponse,
          404: problemResponse,
        },
      },
      patch: {
        operationId: 'updateSubscription',
        summary: 'Update url, events, secret or active state',
        tags: ['subscriptions'],
        security: bearerAuth,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  url: { type: 'string', format: 'uri' },
                  events: { type: 'array', items: { type: 'string' } },
                  secret: { type: 'string', minLength: 16 },
                  active: { type: 'boolean' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Updated subscription' },
          400: problemResponse,
          401: problemResponse,
          404: problemResponse,
        },
      },
      delete: {
        operationId: 'deleteSubscription',
        summary: 'Delete one owned subscription',
        tags: ['subscriptions'],
        security: bearerAuth,
        responses: { 204: { description: 'Deleted' }, 401: problemResponse, 404: problemResponse },
      },
    },
    '/health': {
      get: {
        operationId: 'getHealth',
        summary: 'Ingestion lag and dependency status',
        tags: ['operations'],
        responses: {
          200: {
            description: 'Service status (always 200; outages are reported in the body)',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HealthResponse' },
                example: healthExample,
              },
            },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'API key issued by the operator (`sk_live_...`)',
      },
    },
    schemas: {
      Problem: {
        type: 'object',
        required: ['status', 'title', 'code'],
        properties: {
          type: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'integer' },
          detail: { type: 'string' },
          code: { type: 'string' },
          instance: { type: 'string' },
        },
      },
      AssetFlowBucket: {
        type: 'object',
        required: ['start', 'volume', 'payments', 'net_flow'],
        properties: {
          start: { type: 'string', format: 'date-time' },
          volume: { type: 'string', description: 'Decimal string preserving precision' },
          payments: { type: 'integer' },
          net_flow: { type: 'string' },
        },
      },
      AssetFlowResponse: {
        type: 'object',
        required: ['asset', 'interval', 'buckets'],
        properties: {
          asset: { type: 'string' },
          interval: { type: 'string', enum: ['1m', '1h', '1d'] },
          buckets: { type: 'array', items: { $ref: '#/components/schemas/AssetFlowBucket' } },
          anchor_name: { type: 'string', description: 'Optional SEP-1 anchor name' },
          anchor_domain: { type: 'string', description: 'Optional SEP-1 anchor home domain' },
        },
      },
      AccountFlowBucket: {
        type: 'object',
        required: ['start', 'inflow', 'outflow', 'net_flow', 'counterparties'],
        properties: {
          start: { type: 'string', format: 'date-time' },
          inflow: { type: 'string' },
          outflow: { type: 'string' },
          net_flow: { type: 'string' },
          counterparties: { type: 'array', items: { type: 'object' } },
        },
      },
      AccountFlowResponse: {
        type: 'object',
        required: ['account', 'interval', 'buckets'],
        properties: {
          account: { type: 'string' },
          interval: { type: 'string', enum: ['1m', '1h', '1d'] },
          buckets: { type: 'array', items: { $ref: '#/components/schemas/AccountFlowBucket' } },
        },
      },
      CorridorBucket: {
        type: 'object',
        required: ['start', 'source_asset', 'dest_asset', 'volume', 'payments'],
        properties: {
          start: { type: 'string', format: 'date-time' },
          source_asset: { type: 'string' },
          dest_asset: { type: 'string' },
          source_anchor: { type: ['string', 'null'] },
          dest_anchor: { type: ['string', 'null'] },
          volume: { type: 'string' },
          payments: { type: 'integer' },
        },
      },
      CorridorFlowResponse: {
        type: 'object',
        required: ['interval', 'corridors', 'pagination'],
        properties: {
          interval: { type: 'string', enum: ['1m', '1h', '1d'] },
          corridors: { type: 'array', items: { $ref: '#/components/schemas/CorridorBucket' } },
          pagination: {
            type: 'object',
            properties: { limit: { type: 'integer' }, offset: { type: 'integer' } },
          },
        },
      },
      SubscriptionRequest: {
        type: 'object',
        required: ['target_type', 'target_value', 'url'],
        properties: {
          target_type: { type: 'string', enum: ['account', 'asset', 'threshold'] },
          target_value: { type: 'string' },
          url: { type: 'string', format: 'uri', description: 'Must use https' },
          secret: { type: 'string', minLength: 16 },
          events: { type: 'array', items: { type: 'string' } },
        },
      },
      Subscription: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          target_type: { type: 'string' },
          target_value: { type: 'string' },
          url: { type: 'string', format: 'uri' },
          events: { type: 'array', items: { type: 'string' } },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      HealthResponse: {
        type: 'object',
        required: ['status', 'timestamp', 'checks'],
        properties: {
          status: { type: 'string', enum: ['healthy', 'degraded'] },
          timestamp: { type: 'string', format: 'date-time' },
          checks: { type: 'object', additionalProperties: { type: 'object' } },
          ingestion_lag_seconds: { type: ['integer', 'null'] },
        },
      },
    },
  },
} as const;

/** Paths documented by the spec; used by the conformance test. */
export const DOCUMENTED_ENDPOINTS: string[] = Object.keys(openApiSpec.paths);

export default openApiSpec;
