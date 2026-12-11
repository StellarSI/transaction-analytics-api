/** Unit tests for consistent list pagination (issue #57). */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../server';
import { decodeCursor, encodeCursor, paginate } from './pagination';
import type { AssetFlowRepository } from './repository/asset-flows';
import type { AccountFlowRepository } from './repository/account-flows';
import type { CorridorFlowRepository } from './repository/corridor-flows';

const assetBuckets = Array.from({ length: 5 }, (_, index) => ({
  start: `2026-01-0${index + 1}T00:00:00Z`,
  volume: String(index),
  payments: index,
  net_flow: '0',
}));

const assetRepository: AssetFlowRepository = {
  getAssetFlowBuckets: () => Promise.resolve(assetBuckets),
};
const accountRepository: AccountFlowRepository = {
  getAccountFlowBuckets: () => Promise.resolve(assetBuckets.slice(0, 3)),
};
const corridorRepository: CorridorFlowRepository = {
  getCorridorBuckets: () => Promise.resolve([]),
};

describe('list pagination (issue #57)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('encodes and decodes opaque cursors', () => {
    const cursor = encodeCursor(10);
    expect(cursor).not.toContain('offset');
    expect(decodeCursor(cursor)).toBe(10);
    expect(decodeCursor('invalid')).toBe(0);
    expect(decodeCursor(undefined)).toBe(0);
    expect(() => encodeCursor(-1)).toThrow();
  });

  it('paginates with a stable envelope', () => {
    const first = paginate(assetBuckets, undefined, 2);
    expect(first.data).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).not.toBeNull();

    const second = paginate(assetBuckets, first.next_cursor, 2);
    expect(second.data.map((row) => row.start)).toEqual([
      '2026-01-03T00:00:00Z',
      '2026-01-04T00:00:00Z',
    ]);
    expect(paginate(assetBuckets, encodeCursor(4), 2).has_more).toBe(false);
  });

  it('applies the envelope to all three flow endpoints', async () => {
    const app = await createApp({
      logger: false,
      repository: assetRepository,
      accountFlowRepository: accountRepository,
      corridorFlowRepository: corridorRepository,
    });
    apps.push(app);

    const asset = await app.inject({
      method: 'GET',
      url: '/v1/flows/assets/USDC:GISSUER?limit=2',
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.json()).toMatchObject({
      data: assetBuckets.slice(0, 2),
      has_more: true,
    });
    expect(asset.json().next_cursor).toBeTruthy();

    const account = await app.inject({
      method: 'GET',
      url: `/v1/flows/accounts/${'G'.repeat(56)}?limit=2`,
    });
    expect(account.statusCode).toBe(200);
    expect(account.json().data).toHaveLength(2);
    expect(account.json().has_more).toBe(true);

    const corridor = await app.inject({ method: 'GET', url: '/v1/flows/corridors?limit=2' });
    expect(corridor.statusCode).toBe(200);
    expect(corridor.json()).toMatchObject({ data: [], next_cursor: null, has_more: false });
  });

  it('accepts a cursor on all list endpoints', async () => {
    const app = await createApp({
      logger: false,
      repository: assetRepository,
      accountFlowRepository: accountRepository,
      corridorFlowRepository: corridorRepository,
    });
    apps.push(app);
    const cursor = encodeCursor(2);

    for (const url of [
      `/v1/flows/assets/USDC:GISSUER?limit=2&cursor=${cursor}`,
      `/v1/flows/accounts/${'G'.repeat(56)}?limit=2&cursor=${cursor}`,
      `/v1/flows/corridors?cursor=${cursor}`,
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(Array.isArray(response.json().data)).toBe(true);
    }
  });
});
