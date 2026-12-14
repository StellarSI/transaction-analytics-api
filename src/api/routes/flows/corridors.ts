import type { FastifyInstance } from 'fastify';
import { InternalError } from '../../errors';
import type {
  CorridorBucket,
  CorridorFlowInterval,
  CorridorFlowRepository,
} from '../../repository/corridor-flows';
import { paginate } from '../../pagination';
import { corridorFlowQuerySchema, validateRequest } from '../../validation/schemas';

export const DEFAULT_CORRIDOR_FLOW_LIMIT = 100;
export const MAX_CORRIDOR_FLOW_LIMIT = 1000;

/** Minimal anchor lookup contract (issue #53), satisfied by the anchor service. */
export interface CorridorAnchorLookup {
  getByIssuer(issuer: string): { name: string; domain: string } | undefined;
  issuersForDomain(domain: string): readonly string[];
}

export interface CorridorFlowRouteOptions {
  repository?: CorridorFlowRepository;
  /** Optional anchor enrichment; fields are omitted when not configured. */
  anchorLookup?: CorridorAnchorLookup;
}

/** Adds optional anchor names/domains to one corridor bucket. */
export interface EnrichedCorridor extends CorridorBucket {
  source_anchor_name?: string;
  source_anchor_domain?: string;
  dest_anchor_name?: string;
  dest_anchor_domain?: string;
}

export function enrichCorridor(
  corridor: CorridorBucket,
  lookup?: CorridorAnchorLookup
): EnrichedCorridor {
  if (!lookup) return corridor;
  const source = corridor.source_anchor ? lookup.getByIssuer(corridor.source_anchor) : undefined;
  const dest = corridor.dest_anchor ? lookup.getByIssuer(corridor.dest_anchor) : undefined;
  return {
    ...corridor,
    ...(source ? {
      source_anchor_name: source.name,
      source_anchor_domain: source.domain,
    } : {}),
    ...(dest ? {
      dest_anchor_name: dest.name,
      dest_anchor_domain: dest.domain,
    } : {}),
  };
}

/** Aggregates corridor buckets by anchor domain pair. */
export function groupByAnchorPair(
  corridors: readonly CorridorBucket[],
  lookup?: CorridorAnchorLookup
): Array<{ source_anchor_domain: string; dest_anchor_domain: string; volume: number; payments: number }> {
  const groups = new Map<string, {
    source_anchor_domain: string;
    dest_anchor_domain: string;
    volume: number;
    payments: number;
  }>();
  for (const corridor of corridors) {
    if (!lookup || !corridor.source_anchor || !corridor.dest_anchor) continue;
    const source = lookup.getByIssuer(corridor.source_anchor);
    const dest = lookup.getByIssuer(corridor.dest_anchor);
    if (!source || !dest) continue;
    const key = `${source.domain}->${dest.domain}`;
    const entry = groups.get(key) ?? {
      source_anchor_domain: source.domain,
      dest_anchor_domain: dest.domain,
      volume: 0,
      payments: 0,
    };
    entry.volume += Number(corridor.volume);
    entry.payments += corridor.payments;
    groups.set(key, entry);
  }
  return [...groups.values()].sort((a, b) =>
    a.source_anchor_domain.localeCompare(b.source_anchor_domain) ||
    a.dest_anchor_domain.localeCompare(b.dest_anchor_domain)
  );
}

interface CorridorFlowQuery {
  interval: CorridorFlowInterval;
  from?: Date;
  to?: Date;
  source_anchor?: string;
  dest_anchor?: string;
  source_asset?: string;
  dest_asset?: string;
  limit: number;
  offset: number;
  group_by?: 'asset_pair' | 'anchor_pair';
  cursor?: string;
}

export function registerCorridorFlowRoutes(
  app: FastifyInstance,
  options: CorridorFlowRouteOptions,
  done: (err?: Error) => void,
): void {
  const repository = options.repository;

  app.get(
    '/corridors',
    {
      preValidation: validateRequest({ query: corridorFlowQuerySchema }),
    },
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Fastify supports async route handlers
    async (request, reply) => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const query = request.query as unknown as CorridorFlowQuery;

    if (!repository) {
      throw new InternalError('Corridor flow repository is not configured');
    }

    let corridors;
    try {
      corridors = await repository.getCorridorBuckets({
        interval: query.interval,
        from: query.from,
        to: query.to,
        sourceAnchor: query.source_anchor,
        destAnchor: query.dest_anchor,
        sourceAsset: query.source_asset,
        destAsset: query.dest_asset,
        limit: query.limit,
        offset: query.offset,
      });
    } catch (error) {
      request.log.error({ err: error }, 'failed to read corridor flow buckets');
      throw new InternalError('Failed to read corridor flow data');
    }

    const enriched = corridors.map((corridor) => enrichCorridor(corridor, options.anchorLookup));
    const anchorGroups =
      query.group_by === 'anchor_pair'
        ? groupByAnchorPair(corridors, options.anchorLookup)
        : undefined;

    return reply.send({
      interval: query.interval,
      corridors: enriched,
      ...(anchorGroups !== undefined ? { anchor_groups: anchorGroups } : {}),
      ...paginate(enriched, query.cursor, query.limit),
      pagination: {
        limit: query.limit,
        offset: query.offset,
      },
    });
  });

  // Anchor-level aggregation: totals for corridors involving one domain.
  app.get<{ Params: { domain: string } }>(
    '/anchors/:domain',
    async (request) => {
      const domain = (request.params as { domain: string }).domain.toLowerCase();
      if (!repository || !options.anchorLookup) {
        throw new InternalError('Corridor repository and anchor lookup are required');
      }
      const issuers = new Set(options.anchorLookup.issuersForDomain(domain));
      const buckets = await repository.getCorridorBuckets({
        interval: '1d',
        limit: MAX_CORRIDOR_FLOW_LIMIT,
        offset: 0,
      });
      const involved = buckets.filter(
        (bucket) =>
          (bucket.source_anchor && issuers.has(bucket.source_anchor)) ||
          (bucket.dest_anchor && issuers.has(bucket.dest_anchor))
      );
      return {
        domain,
        anchor: options.anchorLookup.getByIssuer([...issuers][0] ?? '') ?? null,
        corridors: involved.length,
        volume: involved.reduce((sum, bucket) => sum + Number(bucket.volume), 0),
        payments: involved.reduce((sum, bucket) => sum + bucket.payments, 0),
      };
    },
  );

  done();
}
