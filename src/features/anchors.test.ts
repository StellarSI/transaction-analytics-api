/** Unit tests for SEP-aware anchor labeling (issue #51). */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AnchorRegistry,
  CURATED_ANCHORS,
  parseStellarToml,
  registerAnchorRoutes,
} from './anchors.js';
import { createApp } from '../api/server';

const toml = `
ORG_NAME="Example Anchor"
KYC_AUTH="required"
[[CURRENCIES]]
code="USD"
issuer="GISSUER"
[[CURRENCIES]]
code="EUR"
issuer="GISSUER"
`;

describe('SEP-aware anchor labeling (issue #51)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('parses SEP-1 metadata from a mock stellar.toml', () => {
    const metadata = parseStellarToml(toml, 'example.com');
    expect(metadata.name).toBe('Example Anchor');
    expect(metadata.kycRequired).toBe(true);
    expect(metadata.currencies).toEqual(['USD', 'EUR']);
    expect(metadata.issuers).toEqual(['GISSUER']);
  });

  it('seeds curated anchors and resolves by issuer', () => {
    const registry = new AnchorRegistry(() => Promise.resolve(toml));
    expect(registry.list().map((entry) => entry.domain)).toEqual([
      'anchorusd.com',
      'circle.com',
    ]);
    expect(registry.getByIssuer(CURATED_ANCHORS[0].issuers[0])?.name).toBe('Circle');
    expect(registry.getByDomain('missing.com')).toBeUndefined();
  });

  it('fetches and caches anchor metadata', async () => {
    const fetcher = vi.fn(() => Promise.resolve(toml));
    const registry = new AnchorRegistry(fetcher);
    const metadata = await registry.refresh('example.com');

    expect(fetcher).toHaveBeenCalledWith('example.com');
    expect(metadata.name).toBe('Example Anchor');
    expect(registry.getByDomain('example.com')?.currencies).toEqual(['USD', 'EUR']);
    expect(registry.getByIssuer('GISSUER')?.domain).toBe('example.com');
  });

  it('refreshes all anchors and isolates failures', async () => {
    const registry = new AnchorRegistry((domain) => {
      if (domain === 'circle.com') return Promise.reject(new Error('network down'));
      return Promise.resolve(toml);
    });
    const result = await registry.refreshAll();
    expect(result.failed).toContain('circle.com');
    expect(result.refreshed).toContain('anchorusd.com');
  });

  it('starts and stops a background refresh job', () => {
    const registry = new AnchorRegistry(() => Promise.resolve(toml));
    registry.startRefreshJob(1000);
    registry.startRefreshJob(2000); // idempotent
    registry.stopRefreshJob();
  });

  it('serves anchor lookup endpoints', async () => {
    const registry = new AnchorRegistry(() => Promise.resolve(toml));
    const app = await createApp({ logger: false, anchorRegistry: registry });
    apps.push(app);

    const list = await app.inject({ method: 'GET', url: '/v1/anchors' });
    expect(list.statusCode).toBe(200);
    expect(list.json().anchors).toHaveLength(2);

    const found = await app.inject({ method: 'GET', url: '/v1/anchors/circle.com' });
    expect(found.statusCode).toBe(200);
    expect(found.json().name).toBe('Circle');

    const missing = await app.inject({ method: 'GET', url: '/v1/anchors/missing.com' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('registers routes directly and rejects invalid TOML input', () => {
    expect(() => registerAnchorRoutes({ get: () => undefined } as never, {
      registry: new AnchorRegistry(() => Promise.resolve(toml)),
    }, () => undefined)).not.toThrow();
    expect(() => parseStellarToml(null as never, 'x')).toThrow();
  });
});
