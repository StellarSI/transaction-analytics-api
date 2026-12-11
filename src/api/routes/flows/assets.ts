import type { FastifyInstance } from 'fastify';
import { InternalError } from '../../errors';
import type { AssetFlowInterval, AssetFlowRepository } from '../../repository/asset-flows';
import { paginate } from '../../pagination';
import {
  assetFlowParamsSchema,
  assetFlowQuerySchema,
  validateRequest,
} from '../../validation/schemas';

export const DEFAULT_ASSET_FLOW_LIMIT = 100;
export const MAX_ASSET_FLOW_LIMIT = 1000;

/**
 * Minimal anchor lookup contract (issue #52). Implemented by the anchor
 * service (#51); declared here so this route stays independent of it.
 */
export interface AnchorLookup {
  /** Returns metadata for an asset issuer, or undefined when unknown. */
  getByIssuer(issuer: string): { name: string; domain: string } | undefined;
  /** Returns issuers belonging to a domain, for query filtering. */
  issuersForDomain(domain: string): readonly string[];
}

export interface AssetFlowRouteOptions {
  repository?: AssetFlowRepository;
  /** Optional anchor enrichment; fields are omitted when not configured. */
  anchorLookup?: AnchorLookup;
}

/** Enriches an asset response with optional anchor fields when available. */
export function anchorFieldsFor(
  assetCode: string,
  assetIssuer: string,
  lookup?: AnchorLookup
): { anchor_name?: string; anchor_domain?: string } {
  if (!lookup || !assetIssuer) return {};
  const anchor = lookup.getByIssuer(assetIssuer);
  if (!anchor) return {};
  return { anchor_name: anchor.name, anchor_domain: anchor.domain };
}

interface ParsedAsset {
  /** The asset as requested, echoed back in the response. */
  asset: string;
  assetCode: string;
  assetIssuer: string;
}

interface AssetFlowQuery {
  interval: AssetFlowInterval;
  from?: Date;
  to?: Date;
  limit: number;
  anchor_domain?: string;
  cursor?: string;
}

/** Splits a validated `CODE:ISSUER` parameter; `XLM` maps to an empty issuer. */
export function parseAsset(asset: string): ParsedAsset {
  if (asset === 'XLM') {
    return { asset, assetCode: 'XLM', assetIssuer: '' };
  }
  const separator = asset.indexOf(':');
  return {
    asset,
    assetCode: asset.slice(0, separator),
    assetIssuer: asset.slice(separator + 1),
  };
}

export function registerAssetFlowRoutes(
  app: FastifyInstance,
  options: AssetFlowRouteOptions,
  done: (err?: Error) => void,
): void {
  const repository = options.repository;

  app.get<{ Params: { asset: string }; Querystring: unknown }>(
    '/assets/:asset',
    {
      preValidation: validateRequest({
        params: assetFlowParamsSchema,
        query: assetFlowQuerySchema,
      }),
    },
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Fastify supports async route handlers
    async (request) => {
      const { asset, assetCode, assetIssuer } = parseAsset(
        (request.params as { asset: string }).asset,
      );
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      const query = request.query as unknown as AssetFlowQuery;

      if (!repository) {
        throw new InternalError('Asset flow repository is not configured');
      }

      // Resolve the anchor filter before querying so unknown domains return
      // an empty bucket list without a pointless repository call.
      if (query.anchor_domain && options.anchorLookup) {
        const issuers = options.anchorLookup.issuersForDomain(query.anchor_domain);
        if (issuers.length === 0 || !issuers.includes(assetIssuer)) {
          return { asset, interval: query.interval, buckets: [], data: [], next_cursor: null, has_more: false };
        }
      }

      const buckets = await repository.getAssetFlowBuckets({
        assetCode,
        assetIssuer,
        interval: query.interval,
        from: query.from,
        to: query.to,
        limit: query.limit,
      });

      const page = paginate(buckets, query.cursor, query.limit);
      return {
        asset,
        interval: query.interval,
        buckets, // retained for backward compatibility
        ...page,
        ...anchorFieldsFor(assetCode, assetIssuer, options.anchorLookup),
      };
    },
  );

  done();
}
