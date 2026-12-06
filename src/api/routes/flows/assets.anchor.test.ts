/** Unit tests for anchor enrichment on the asset flow endpoint (issue #52). */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../server';
import { anchorFieldsFor, type AnchorLookup } from './assets';
import type { AssetFlowRepository } from '../../repository/asset-flows';

const ISSUER = 'GB5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const ASSET = `USDC:${ISSUER}`;

const lookup: AnchorLookup = {
  getByIssuer: (issuer) => (issuer === ISSUER ? { name: 'Circle', domain: 'circle.com' } : undefined),
  issuersForDomain: (domain) => (domain === 'circle.com' ? [ISSUER] : []),
};

const repository: AssetFlowRepository = {
  getAssetFlowBuckets: () =>
    Promise.resolve([
      { start: '2026-10-01T00:00:00Z', volume: '100', payments: 2, net_flow: '50' },
    ]),
};

describe('asset flow anchor enrichment (issue #52)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function app(withLookup: boolean): Promise<FastifyInstance> {
    const instance = await createApp({
      logger: false,
      repository,
      ...(withLookup ? { anchorLookup: lookup } : {}),
    });
    apps.push(instance);
    return instance;
  }

  it('adds optional anchor fields when configured', async () => {
    const instance = await app(true);
    const response = await instance.inject({
      method: 'GET',
      url: `/v1/flows/assets/${ASSET}?interval=1h`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      asset: ASSET,
      anchor_name: 'Circle',
      anchor_domain: 'circle.com',
    });
  });

  it('stays backward compatible without a lookup or unknown issuer', () => {
    expect(anchorFieldsFor('USDC', ISSUER)).toEqual({});
    expect(anchorFieldsFor('USDC', ISSUER, lookup)).toEqual({
      anchor_name: 'Circle',
      anchor_domain: 'circle.com',
    });
    expect(anchorFieldsFor('OTHER', 'GUNKNOWN', lookup)).toEqual({});
    expect(anchorFieldsFor('XLM', '', lookup)).toEqual({});
  });

  it('filters by anchor_domain', async () => {
    const instance = await app(true);
    const match = await instance.inject({
      method: 'GET',
      url: `/v1/flows/assets/${ASSET}?interval=1h&anchor_domain=circle.com`,
    });
    expect(match.statusCode).toBe(200);
    expect(match.json().buckets).toHaveLength(1);

    const noMatch = await instance.inject({
      method: 'GET',
      url: `/v1/flows/assets/${ASSET}?interval=1h&anchor_domain=unknown.com`,
    });
    expect(noMatch.statusCode).toBe(200);
    expect(noMatch.json().buckets).toEqual([]);
  });

  it('accepts the new query parameter without a lookup configured', async () => {
    const instance = await app(false);
    const response = await instance.inject({
      method: 'GET',
      url: `/v1/flows/assets/${ASSET}?interval=1h&anchor_domain=circle.com`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().anchor_name).toBeUndefined();
  });

  it('rejects invalid anchor_domain values', async () => {
    const instance = await app(true);
    const response = await instance.inject({
      method: 'GET',
      url: `/v1/flows/assets/${ASSET}?interval=1h&anchor_domain=`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });
});
