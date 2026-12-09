/** Unit tests for corridor anchor enrichment (issue #53). */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../server';
import { enrichCorridor, groupByAnchorPair, type CorridorAnchorLookup } from './corridors';
import type {
  CorridorBucket,
  CorridorFlowRepository,
} from '../../repository/corridor-flows';

const ISSUER_A = 'GA'.padEnd(56, 'A');
const ISSUER_B = 'GB'.padEnd(56, 'B');

const buckets: CorridorBucket[] = [
  {
    start: '2026-10-01T00:00:00Z',
    source_asset: 'XLM',
    dest_asset: `USDC:${ISSUER_B}`,
    source_anchor: ISSUER_A,
    dest_anchor: ISSUER_B,
    volume: '100',
    payments: 2,
  },
  {
    start: '2026-10-01T01:00:00Z',
    source_asset: 'XLM',
    dest_asset: `USDC:${ISSUER_B}`,
    source_anchor: ISSUER_A,
    dest_anchor: ISSUER_B,
    volume: '50',
    payments: 1,
  },
];

const lookup: CorridorAnchorLookup = {
  getByIssuer: (issuer) =>
    issuer === ISSUER_A
      ? { name: 'Anchor A', domain: 'a.example.com' }
      : issuer === ISSUER_B
        ? { name: 'Anchor B', domain: 'b.example.com' }
        : undefined,
  issuersForDomain: (domain) =>
    domain === 'a.example.com' ? [ISSUER_A] : domain === 'b.example.com' ? [ISSUER_B] : [],
};

const repository: CorridorFlowRepository = {
  getCorridorBuckets: () => Promise.resolve(buckets),
};

describe('corridor anchor enrichment (issue #53)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function app(withLookup: boolean): Promise<FastifyInstance> {
    const instance = await createApp({
      logger: false,
      corridorFlowRepository: repository,
      ...(withLookup ? { anchorLookup: lookup } : {}),
    });
    apps.push(instance);
    return instance;
  }

  it('adds anchor metadata to corridor buckets when configured', async () => {
    const instance = await app(true);
    const response = await instance.inject({ method: 'GET', url: '/v1/flows/corridors?interval=1h' });
    expect(response.statusCode).toBe(200);
    expect(response.json().corridors[0]).toMatchObject({
      source_anchor_name: 'Anchor A',
      source_anchor_domain: 'a.example.com',
      dest_anchor_name: 'Anchor B',
      dest_anchor_domain: 'b.example.com',
    });
  });

  it('stays backward compatible without a lookup', async () => {
    const instance = await app(false);
    const response = await instance.inject({ method: 'GET', url: '/v1/flows/corridors' });
    expect(response.statusCode).toBe(200);
    expect(response.json().corridors[0].source_anchor_name).toBeUndefined();
    expect(enrichCorridor(buckets[0])).toBe(buckets[0]);
  });

  it('groups by anchor pair', async () => {
    const instance = await app(true);
    const response = await instance.inject({
      method: 'GET',
      url: '/v1/flows/corridors?group_by=anchor_pair',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().anchor_groups).toEqual([
      {
        source_anchor_domain: 'a.example.com',
        dest_anchor_domain: 'b.example.com',
        volume: 150,
        payments: 3,
      },
    ]);
    expect(groupByAnchorPair(buckets)).toEqual([]);
  });

  it('serves an anchor-level aggregation endpoint', async () => {
    const instance = await app(true);
    const response = await instance.inject({
      method: 'GET',
      url: '/v1/flows/anchors/a.example.com',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      domain: 'a.example.com',
      corridors: 2,
      volume: 150,
      payments: 3,
    });
  });

  it('rejects invalid group_by values', async () => {
    const instance = await app(true);
    const response = await instance.inject({
      method: 'GET',
      url: '/v1/flows/corridors?group_by=invalid',
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });
});
