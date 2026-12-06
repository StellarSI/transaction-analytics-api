/**
 * SEP-aware anchor labeling service (issue #51).
 *
 * Fetches `stellar.toml` (SEP-1) for known issuers, caches anchor metadata,
 * seeds a curated list of major anchors, exposes lookup helpers and a
 * background refresh job. The HTTP adapter is injected so unit tests use a
 * mock TOML document and never contact the network.
 */

import type { FastifyInstance } from 'fastify';

/** Anchor metadata extracted from SEP-1 stellar.toml. */
export interface AnchorMetadata {
  /** Home domain serving the stellar.toml. */
  readonly domain: string;
  /** Human-readable anchor name. */
  readonly name: string;
  /** Issuer accounts known to belong to the anchor. */
  readonly issuers: readonly string[];
  /** Asset codes published by the anchor. */
  readonly currencies: readonly string[];
  /** Whether the anchor declares KYC requirements. */
  readonly kycRequired: boolean;
  /** ISO timestamp of the last successful refresh. */
  readonly refreshedAt: string;
}

/** Minimal fetch port satisfied by global fetch and test doubles. */
export type TomlFetcher = (domain: string) => Promise<string>;

/** Curated seed entries for well-known anchors. */
export const CURATED_ANCHORS: ReadonlyArray<{
  domain: string;
  name: string;
  issuers: readonly string[];
}> = [
  {
    domain: 'circle.com',
    name: 'Circle',
    issuers: ['GB5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'],
  },
  {
    domain: 'anchorusd.com',
    name: 'AnchorUSD',
    issuers: ['GDSBCQO34HWPGUGQSP3QBFEX9TVU4IYSC4UY2J5GCKME7ZQ6ZRSBH6Q'],
  },
];

/** Default fetcher using HTTPS with a timeout. */
export const httpsTomlFetcher: TomlFetcher = async (domain) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://${domain}/.well-known/stellar.toml`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`stellar.toml fetch failed: ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
};

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.replace(/^["']|["']$/g, '');
}

/** Parses the SEP-1 fields the service needs from a stellar.toml document. */
export function parseStellarToml(
  text: string,
  domain: string,
  refreshedAt: string = new Date().toISOString()
): AnchorMetadata {
  if (typeof text !== 'string') throw new TypeError('stellar.toml must be a string');
  let name = '';
  let kycRequired = false;
  const issuers: string[] = [];
  const currencies: string[] = [];
  let section = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[\[?([^\]]+?)\]\]?$/.exec(line);
    if (header) {
      section = header[1].trim().toUpperCase();
      continue;
    }
    const assignment = /^([A-Z0-9_]+)\s*=\s*(.+)$/i.exec(line);
    if (!assignment) continue;
    const key = assignment[1].toUpperCase();
    const value = unquote(assignment[2]);

    if (section === '' && key === 'ORG_NAME') name = value;
    if (section === '' && key === 'KYC_AUTH') kycRequired = /true|required/i.test(value);
    if (section === 'CURRENCIES' && key === 'CODE') currencies.push(value);
    if (section === 'CURRENCIES' && key === 'ISSUER' && value) issuers.push(value);
  }

  return {
    domain,
    name: name || domain,
    issuers: [...new Set(issuers)],
    currencies: [...new Set(currencies)],
    kycRequired,
    refreshedAt,
  };
}

/** Cache and lookup service for anchor metadata. */
export class AnchorRegistry {
  private readonly byDomain = new Map<string, AnchorMetadata>();
  private readonly byIssuer = new Map<string, string>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly fetcher: TomlFetcher = httpsTomlFetcher,
    seed: boolean = true
  ) {
    if (seed) {
      for (const anchor of CURATED_ANCHORS) {
        const metadata: AnchorMetadata = {
          domain: anchor.domain,
          name: anchor.name,
          issuers: anchor.issuers,
          currencies: [],
          kycRequired: false,
          refreshedAt: 'seeded',
        };
        this.store(metadata);
      }
    }
  }

  private store(metadata: AnchorMetadata): void {
    this.byDomain.set(metadata.domain, metadata);
    for (const issuer of metadata.issuers) this.byIssuer.set(issuer, metadata.domain);
  }

  /** Returns metadata by home domain, or undefined when unknown. */
  getByDomain(domain: string): AnchorMetadata | undefined {
    return this.byDomain.get(domain.trim().toLowerCase());
  }

  /** Returns metadata for an asset issuer, or undefined when unknown. */
  getByIssuer(issuer: string): AnchorMetadata | undefined {
    const domain = this.byIssuer.get(issuer.trim());
    return domain ? this.byDomain.get(domain) : undefined;
  }

  /** All cached anchors in stable domain order. */
  list(): AnchorMetadata[] {
    return [...this.byDomain.values()].sort((left, right) =>
      left.domain.localeCompare(right.domain)
    );
  }

  /** Fetches and caches one anchor's SEP-1 metadata. */
  async refresh(domain: string): Promise<AnchorMetadata> {
    const normalized = domain.trim().toLowerCase();
    if (!normalized) throw new Error('anchor domain must be a non-empty string');
    const text = await this.fetcher(normalized);
    const existing = this.byDomain.get(normalized);
    const metadata = parseStellarToml(
      text,
      normalized,
      existing?.refreshedAt ?? new Date().toISOString()
    );
    // Preserve curated issuers when the fetched TOML does not declare any.
    const issuers = metadata.issuers.length > 0 ? metadata.issuers : existing?.issuers ?? [];
    this.store({ ...metadata, issuers });
    return this.getByDomain(normalized) as AnchorMetadata;
  }

  /** Refreshes every known domain; failures are isolated per anchor. */
  async refreshAll(): Promise<{ refreshed: string[]; failed: string[] }> {
    const refreshed: string[] = [];
    const failed: string[] = [];
    for (const domain of [...this.byDomain.keys()]) {
      try {
        await this.refresh(domain);
        refreshed.push(domain);
      } catch {
        failed.push(domain);
      }
    }
    return { refreshed, failed };
  }

  /** Starts a weekly (configurable) background refresh job. */
  startRefreshJob(intervalMs: number = 7 * 24 * 60 * 60 * 1000): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      void this.refreshAll();
    }, intervalMs);
    this.refreshTimer.unref?.();
  }

  /** Stops the background refresh job. */
  stopRefreshJob(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }
}

/** Registers `GET /v1/anchors` and `GET /v1/anchors/:domain`. */
export function registerAnchorRoutes(
  app: FastifyInstance,
  options: { registry: AnchorRegistry },
  done: (error?: Error) => void
): void {
  app.get('/anchors', async () => ({ anchors: options.registry.list() }));
  app.get<{ Params: { domain: string } }>('/anchors/:domain', async (request, reply) => {
    const domain = (request.params as { domain: string }).domain;
    const metadata = options.registry.getByDomain(domain);
    if (!metadata) {
      return reply.code(404).send({
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: `Unknown anchor domain ${domain}`,
        code: 'not_found',
        instance: request.url,
      });
    }
    return metadata;
  });
  done();
}

export default AnchorRegistry;
