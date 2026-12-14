import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createRedisClient } from '../../../redis/client';
import { transactionStreamQuerySchema, validateRequest } from '../../validation/schemas';
import { getObservabilityMetrics } from '../../../observability/metrics';
import { getRedis } from '../../../redis/client';
import {
  RedisEventBuffer,
  compareEventIds,
  streamEventId,
  type StreamEventBuffer,
} from '../../streamBuffer';

export const TRANSACTIONS_STREAM_CHANNEL = 'eta:transactions';
export const DEFAULT_STREAM_RETRY_MS = 5_000;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_MAX_BUFFERED_EVENTS = 100;

export interface TransactionStreamEvent {
  /** Event/cursor id used for SSE `id` and resume. */
  id: string;
  /** Transaction/operation payload sent as `data`. */
  data: unknown;
}

export interface TransactionStreamSubscriber {
  /** Subscribe and invoke `onEvent` for each incoming stream event. */
  subscribe(onEvent: (event: TransactionStreamEvent) => void): Promise<void> | void;
  /** Stop receiving events and release resources. */
  close(): Promise<void> | void;
}

export interface TransactionStreamOptions {
  /** Factory for a per-connection subscriber (injectable for tests). */
  createTransactionStreamSubscriber?: () => TransactionStreamSubscriber;
  /** Redis pub/sub channel to subscribe to when using the default subscriber. */
  transactionStreamChannel?: string;
  retryMs?: number;
  heartbeatMs?: number;
  maxBufferedEvents?: number;
  /** Buffered recent events for cursor replay (issue #58). */
  eventBuffer?: StreamEventBuffer;
}

interface NormalizedStreamQuery {
  accounts: string[];
  assets: string[];
  types: string[];
  cursor?: string;
}

function toStringArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  return list
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function normalizeStreamQuery(raw: unknown): NormalizedStreamQuery {
  const q = (raw ?? {}) as Record<string, string | string[] | undefined>;
  return {
    accounts: unique([...toStringArray(q.accounts), ...toStringArray(q['accounts[]'])]),
    assets: unique([...toStringArray(q.assets), ...toStringArray(q['assets[]'])]),
    types: unique([...toStringArray(q.types), ...toStringArray(q['types[]'])]),
    cursor: typeof q.cursor === 'string' && q.cursor.length > 0 ? q.cursor : undefined,
  };
}

function extractString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function assetKeysFromData(data: unknown): Set<string> {
  const keys = new Set<string>();
  if (!data || typeof data !== 'object') return keys;
  const record = data as Record<string, unknown>;
  const direct = [
    record.asset,
    record.sendAsset,
    record.send_asset,
    record.destinationAsset,
    record.destination_asset,
    record.sellingAsset,
    record.buyingAsset,
  ];
  for (const candidate of direct) {
    if (typeof candidate === 'string') {
      keys.add(candidate);
    } else if (candidate && typeof candidate === 'object') {
      const c = candidate as Record<string, unknown>;
      const code = extractString(c.code);
      const issuer = extractString(c.issuer);
      if (code) keys.add(issuer ? `${code}:${issuer}` : code);
      const type = extractString(c.type);
      if (type === 'native') keys.add('XLM');
    }
  }
  if (Array.isArray(record.path)) {
    for (const hop of record.path) {
      if (hop && typeof hop === 'object') {
        const c = hop as Record<string, unknown>;
        const code = extractString(c.code);
        const issuer = extractString(c.issuer);
        if (code) keys.add(issuer ? `${code}:${issuer}` : code);
      }
    }
  }
  if (typeof record.asset_code === 'string') {
    const code = record.asset_code;
    const issuer = typeof record.asset_issuer === 'string' ? record.asset_issuer : undefined;
    keys.add(issuer ? `${code}:${issuer}` : code);
  }
  return keys;
}

function accountsFromData(data: unknown): Set<string> {
  const accounts = new Set<string>();
  if (!data || typeof data !== 'object') return accounts;
  const record = data as Record<string, unknown>;
  const fields = [
    'account', 'account_id', 'from', 'to', 'source', 'destination',
    'source_account', 'destination_account', 'funder', 'claimant', 'sponsor', 'trustor',
  ];
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'string' && value) accounts.add(value);
  }
  for (const nestedKey of ['payment', 'operation', 'transaction']) {
    const nested = record[nestedKey];
    if (nested && typeof nested === 'object') {
      for (const account of accountsFromData(nested)) accounts.add(account);
    }
  }
  return accounts;
}

function typesFromData(data: unknown): Set<string> {
  const types = new Set<string>();
  if (!data || typeof data !== 'object') return types;
  const record = data as Record<string, unknown>;
  for (const key of ['type', 'type_i', 'kind', 'operation_type', 'variant']) {
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number') {
      types.add(String(value));
    }
  }
  return types;
}

/** Returns true when the event matches the requested filters. */
export function matchesTransactionFilters(
  event: TransactionStreamEvent,
  filters: NormalizedStreamQuery,
): boolean {
  if (filters.cursor && event.id <= filters.cursor) return false;

  if (filters.accounts.length > 0) {
    const accounts = accountsFromData(event.data);
    if (!filters.accounts.some((account) => accounts.has(account))) return false;
  }

  if (filters.assets.length > 0) {
    const assets = assetKeysFromData(event.data);
    if (!filters.assets.some((asset) => assets.has(asset))) return false;
  }

  if (filters.types.length > 0) {
    const types = typesFromData(event.data);
    if (!filters.types.some((type) => types.has(type))) return false;
  }

  return true;
}

function parseStreamEvent(message: string): TransactionStreamEvent | null {
  try {
    const parsed = JSON.parse(message) as unknown;
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const id =
        extractString(record.id) ??
        extractString(record.cursor) ??
        extractString(record.paging_token) ??
        extractString((record.data as Record<string, unknown> | undefined)?.id);
      if (id) {
        const data = 'data' in record && record.data !== undefined ? record.data : parsed;
        return { id, data };
      }
    }
  } catch {
    // ignore malformed message
  }
  return null;
}

/** Default Redis-backed subscriber: listens on a pub/sub channel. */
export function createRedisTransactionStreamSubscriber(
  channel: string = TRANSACTIONS_STREAM_CHANNEL,
): TransactionStreamSubscriber {
  let subscriber: ReturnType<typeof createRedisClient> | null = null;
  let handler: ((channelName: string, message: string) => void) | null = null;

  return {
    async subscribe(onEvent) {
      subscriber = createRedisClient();
      handler = (_channelName, message) => {
        const event = parseStreamEvent(message);
        if (event) onEvent(event);
      };
      subscriber.on('message', handler);
      await subscriber.subscribe(channel);
    },
    async close() {
      try {
        if (subscriber && handler) subscriber.off('message', handler);
        if (subscriber) await subscriber.quit();
      } catch {
        subscriber?.disconnect();
      } finally {
        subscriber = null;
        handler = null;
      }
    },
  };
}

function writeSse(reply: FastifyReply, chunk: string): boolean {
  const raw = reply.raw;
  if (raw.writableEnded || raw.destroyed) return false;
  const ok = raw.write(chunk);
  return ok !== false;
}

/**
 * Cleanup callbacks of every live SSE connection (issue #36). The graceful
 * shutdown drain calls `closeActiveStreamConnections()` so hijacked sockets
 * cannot wedge the HTTP server close.
 */
const activeCloseCallbacks = new Set<() => Promise<void>>();

/**
 * Close every tracked SSE connection and wait for the cleanups to settle.
 * Used by the shutdown drain; cleanup failures are ignored because the
 * process is exiting anyway.
 */
export async function closeActiveStreamConnections(): Promise<void> {
  const closes = [...activeCloseCallbacks];
  activeCloseCallbacks.clear();
  await Promise.all(closes.map((close) => close().catch(() => undefined)));
}

export function registerTransactionStreamRoutes(
  app: FastifyInstance,
  options: TransactionStreamOptions = {},
): void {
  const retryMs = options.retryMs ?? DEFAULT_STREAM_RETRY_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const maxBuffered = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
  const channel = options.transactionStreamChannel ?? TRANSACTIONS_STREAM_CHANNEL;

  app.get(
    '/transactions/stream',
    { preValidation: validateRequest({ query: transactionStreamQuerySchema }) },
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Fastify supports async route handlers
    async (request: FastifyRequest, reply: FastifyReply) => {
      const filters = normalizeStreamQuery(request.query);
      const lastEventIdHeader = request.headers['last-event-id'];
      if (!filters.cursor && typeof lastEventIdHeader === 'string' && lastEventIdHeader) {
        filters.cursor = lastEventIdHeader;
      }

      const createSubscriber =
        options.createTransactionStreamSubscriber ??
        (() => createRedisTransactionStreamSubscriber(channel));

      let subscriber: TransactionStreamSubscriber;
      try {
        subscriber = createSubscriber();
      } catch (error) {
        request.log.error({ err: error }, 'failed to create transaction stream subscriber');
        return reply.code(503).send({
          type: 'about:blank',
          title: 'Service Unavailable',
          status: 503,
          detail: 'Transaction stream unavailable',
          code: 'internal_error',
          instance: request.url,
        });
      }

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      void reply.hijack();

      writeSse(reply, `retry: ${retryMs}\n\n`);

      // Track the open SSE connection for /metrics (issue #35); decremented in
      // cleanup below so the gauge always reflects live subscribers.
      getObservabilityMetrics().activeSseConnections.inc();
      let sseCounted = true;

      let closed = false;
      let lastCursor = filters.cursor;
      let buffered = 0;
      const eventBuffer = options.eventBuffer ?? new RedisEventBuffer(getRedis());

      const writeEvent = (event: TransactionStreamEvent): void => {
        const id = streamEventId(event);
        const payload = JSON.stringify(event.data);
        writeSse(reply, `id: ${id}\nevent: transaction\ndata: ${payload}\n\n`);
        lastCursor = id;
      };

      // Replay buffered events after the cursor before subscribing, so a
      // reconnect does not silently miss operations (issue #58).
      try {
        for (const replayed of await eventBuffer.since(lastCursor)) {
          if (closed) break;
          writeEvent(replayed);
        }
      } catch (error) {
        request.log.warn({ err: error }, 'failed to replay buffered stream events');
      }

      const cleanup = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        activeCloseCallbacks.delete(cleanup);
        clearInterval(heartbeat);
        if (sseCounted) {
          sseCounted = false;
          getObservabilityMetrics().activeSseConnections.dec();
        }
        try {
          await subscriber.close();
        } catch {
          // ignore cleanup errors
        }
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      };

      activeCloseCallbacks.add(cleanup);

      const heartbeat = setInterval(() => {
        if (closed) return;
        if (!writeSse(reply, ': heartbeat\n\n')) {
          // backpressure/stalled socket
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      const onEvent = (event: TransactionStreamEvent): void => {
        if (closed) return;
        if (lastCursor && compareEventIds(streamEventId(event), lastCursor) <= 0) return;
        if (!matchesTransactionFilters(event, filters)) return;

        if (buffered >= maxBuffered) {
          request.log.warn({ maxBuffered }, 'transaction stream buffer full, dropping event');
          return;
        }
        buffered += 1;
        writeEvent(event);
        buffered -= 1;
        void eventBuffer.append(event).catch((error: unknown) => {
          request.log.warn({ err: error }, 'failed to buffer stream event');
        });
      };

      try {
        await subscriber.subscribe(onEvent);
      } catch (error) {
        request.log.error({ err: error }, 'failed to subscribe to transaction stream');
        await cleanup();
        return;
      }

      request.raw.on('close', () => {
        void cleanup();
      });
    },
  );
}
