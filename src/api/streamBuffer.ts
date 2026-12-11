/**
 * Buffered transaction-stream events for cursor resume (issue #58).
 *
 * Keeps the last N events so a reconnecting client can replay from its last
 * cursor. Event ids are `ledger_sequence:operation_index` where available,
 * which makes them monotonically increasing by ledger then operation.
 */

import type { TransactionStreamEvent } from './routes/transactions/stream';

/** Default number of retained events. */
export const DEFAULT_STREAM_BUFFER_SIZE = 1000;
/** Redis key for the stream buffer. */
export const STREAM_BUFFER_KEY = 'eta:transactions:buffer';

/** Minimal Redis surface needed for the buffer. */
export interface StreamBufferRedis {
  lpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
}

/** Event buffer port. */
export interface StreamEventBuffer {
  append(event: TransactionStreamEvent): Promise<void>;
  since(cursor?: string): Promise<TransactionStreamEvent[]>;
}

/** Builds a monotone event id from a stream event. */
export function streamEventId(event: TransactionStreamEvent): string {
  const data = event.data;
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    const ledger = record.ledger ?? record.ledger_sequence ?? record.ledgerSequence;
    const operation = record.operation_index ?? record.operationIndex ?? record.id;
    if (typeof ledger === 'number' && ledger >= 0) {
      const op = typeof operation === 'number' && operation >= 0 ? operation : 0;
      return `${ledger}:${op}`;
    }
  }
  return event.id;
}

/** Numeric comparison for `ledger:operation` or plain numeric ids. */
export function compareEventIds(left: string, right: string): number {
  const parts = (id: string): number[] =>
    id.split(':').map((part) => {
      const value = Number(part);
      return Number.isFinite(value) ? value : 0;
    });
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/** In-memory buffer for tests and single-process deployments. */
export class MemoryEventBuffer implements StreamEventBuffer {
  private readonly events: TransactionStreamEvent[] = [];

  constructor(private readonly maxSize: number = DEFAULT_STREAM_BUFFER_SIZE) {}

  append(event: TransactionStreamEvent): Promise<void> {
    this.events.push({ id: streamEventId(event), data: event.data });
    if (this.events.length > this.maxSize) this.events.splice(0, this.events.length - this.maxSize);
    return Promise.resolve();
  }

  since(cursor?: string): Promise<TransactionStreamEvent[]> {
    return Promise.resolve(
      cursor
        ? this.events.filter((event) => compareEventIds(event.id, cursor) > 0)
        : [...this.events],
    );
  }
}

/** Redis-backed buffer shared by all API instances. */
export class RedisEventBuffer implements StreamEventBuffer {
  constructor(
    private readonly redis: StreamBufferRedis,
    private readonly maxSize: number = DEFAULT_STREAM_BUFFER_SIZE,
    private readonly key: string = STREAM_BUFFER_KEY,
  ) {}

  async append(event: TransactionStreamEvent): Promise<void> {
    const stored: TransactionStreamEvent = { id: streamEventId(event), data: event.data };
    await this.redis.lpush(this.key, JSON.stringify(stored));
    await this.redis.ltrim(this.key, 0, this.maxSize - 1);
  }

  async since(cursor?: string): Promise<TransactionStreamEvent[]> {
    const raw = await this.redis.lrange(this.key, 0, this.maxSize - 1);
    const events: TransactionStreamEvent[] = [];
    for (const value of raw) {
      try {
        const parsed = JSON.parse(value) as TransactionStreamEvent;
        if (typeof parsed.id !== 'string') continue;
        if (!cursor || compareEventIds(parsed.id, cursor) > 0) events.push(parsed);
      } catch {
        // Skip corrupt entries rather than breaking the stream.
      }
    }
    return events.sort((left, right) => compareEventIds(left.id, right.id));
  }
}
