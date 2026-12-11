/** Unit tests for subscription management endpoints (issue #56). */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../server';
import type {
  CreateSubscriptionInput,
  Subscription,
  SubscriptionStore,
  UpdateSubscriptionInput,
} from '../../repository/subscriptions';

class MemorySubscriptionStore implements SubscriptionStore {
  private readonly rows = new Map<string, Subscription>();
  private counter = 0;

  createSubscription(input: CreateSubscriptionInput): Promise<Subscription> {
    const id = `00000000-0000-4000-8000-${String(this.counter++).padStart(12, '0')}`;
    const now = new Date().toISOString();
    const row: Subscription = {
      id,
      apiKeyId: input.apiKeyId,
      targetType: input.targetType,
      targetValue: input.targetValue,
      url: input.url,
      secret: input.secret,
      events: input.events ?? [],
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(id, row);
    return Promise.resolve(row);
  }

  listSubscriptions(apiKeyId: string, options: { limit?: number; offset?: number } = {}) {
    return Promise.resolve(
      [...this.rows.values()]
        .filter((row) => row.apiKeyId === apiKeyId)
        .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 50)),
    );
  }

  getSubscription(id: string, apiKeyId: string) {
    const row = this.rows.get(id);
    return Promise.resolve(row?.apiKeyId === apiKeyId ? row : undefined);
  }

  async updateSubscription(id: string, apiKeyId: string, patch: UpdateSubscriptionInput) {
    const row = await this.getSubscription(id, apiKeyId);
    if (!row) return undefined;
    const updated = { ...row, ...patch, updatedAt: new Date().toISOString() };
    this.rows.set(id, updated);
    return updated;
  }

  async deleteSubscription(id: string, apiKeyId: string) {
    const row = await this.getSubscription(id, apiKeyId);
    if (!row) return false;
    this.rows.delete(id);
    return true;
  }
}

const KEY_ID = 'key-123';

describe('subscription management (issue #56)', () => {
  const apps: FastifyInstance[] = [];
  let store: MemorySubscriptionStore;

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function build(): Promise<FastifyInstance> {
    store = new MemorySubscriptionStore();
    const app = await createApp({
      logger: false,
      store,
      requireApiKey: () => Promise.resolve({ id: KEY_ID, name: 'test', permissions: ['subscriptions:write'], tier: 'pro' }),
    });
    apps.push(app);
    return app;
  }

  async function create(app: FastifyInstance) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/subscriptions',
      payload: {
        target_type: 'account',
        target_value: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
        url: 'https://example.com/hook',
        events: ['account_credited'],
      },
    });
    return response.json().id as string;
  }

  it('lists, gets, updates and deletes owned subscriptions', async () => {
    const app = await build();
    const id = await create(app);

    const list = await app.inject({ method: 'GET', url: '/v1/subscriptions?limit=10' });
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);
    expect(list.json().pagination).toEqual({ limit: 10, offset: 0 });

    const get = await app.inject({ method: 'GET', url: `/v1/subscriptions/${id}` });
    expect(get.statusCode).toBe(200);
    expect(get.json().id).toBe(id);
    expect(get.json().secret).toBeUndefined();

    const patch = await app.inject({
      method: 'PATCH',
      url: `/v1/subscriptions/${id}`,
      payload: { url: 'https://example.com/new', events: ['asset_flowed'], active: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({
      url: 'https://example.com/new',
      events: ['asset_flowed'],
    });

    const del = await app.inject({ method: 'DELETE', url: `/v1/subscriptions/${id}` });
    expect(del.statusCode).toBe(204);
    expect(await app.inject({ method: 'GET', url: `/v1/subscriptions/${id}` })).toMatchObject({
      statusCode: 404,
    });
  });

  it('rejects invalid updates and unknown ids', async () => {
    const app = await build();
    const id = await create(app);
    const invalid = await app.inject({
      method: 'PATCH',
      url: `/v1/subscriptions/${id}`,
      payload: { url: 'http://example.com' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.headers['content-type']).toContain('application/problem+json');

    const missing = await app.inject({
      method: 'GET',
      url: '/v1/subscriptions/00000000-0000-4000-8000-999999999999',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('requires authentication for management routes', async () => {
    const app = await createApp({ logger: false, store: new MemorySubscriptionStore() });
    apps.push(app);
    const response = await app.inject({ method: 'GET', url: '/v1/subscriptions' });
    expect(response.statusCode).toBe(401);
  });
});
