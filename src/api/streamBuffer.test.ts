/** Unit tests for buffered stream cursor resume (issue #58). */

import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../server';
import {
  MemoryEventBuffer,
  compareEventIds,
  streamEventId,
  type StreamBufferRedis,
} from './streamBuffer';
import {
  closeActiveStreamConnections,
  type TransactionStreamEvent,
  type TransactionStreamSubscriber,
} from './routes/transactions/stream';
import { RedisEventBuffer } from './streamBuffer';

const event = (id: string, ledger: number, operation: number): TransactionStreamEvent => ({
  id,
  data: { ledger, operation_index: operation, type: 'payment' },
});

describe('stream cursor buffer (issue #58)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await closeActiveStreamConnections();
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('builds monotone ids from ledger and operation index', () => {
    expect(streamEventId(event('op-1', 10, 3))).toBe('10:3');
    expect(streamEventId({ id: '7', data: {} })).toBe('7');
    expect(compareEventIds('10:2', '10:3')).toBeLessThan(0);
    expect(compareEventIds('11:0', '10:9')).toBeGreaterThan(0);
    expect(compareEventIds('10:2', '10:2')).toBe(0);
  });

  it('replays only events after the cursor and bounds the buffer', async () => {
    const buffer = new MemoryEventBuffer(2);
    await buffer.append(event('a', 10, 0));
    await buffer.append(event('b', 10, 1));
    await buffer.append(event('c', 11, 0));

    expect((await buffer.since()).map((item) => item.id)).toEqual(['10:1', '11:0']);
    expect((await buffer.since('10:1')).map((item) => item.id)).toEqual(['11:0']);
  });

  it('uses a Redis list and skips corrupt entries', async () => {
    const values = [JSON.stringify(event('a', 12, 0)), 'not-json'];
    const redis: StreamBufferRedis = {
      lpush: () => Promise.resolve(values.length),
      ltrim: () => Promise.resolve('OK'),
      lrange: () => Promise.resolve(values),
    };
    const buffer = new RedisEventBuffer(redis, 10);
    await buffer.append(event('a', 12, 0));
    expect((await buffer.since()).map((item) => item.id)).toEqual(['12:0']);
  });

  it('replays buffered events over SSE when a cursor is supplied', async () => {
    const buffer = new MemoryEventBuffer();
    await buffer.append(event('a', 10, 0));
    await buffer.append(event('b', 11, 0));
    await buffer.append(event('c', 12, 0));

    const subscriber: TransactionStreamSubscriber = {
      subscribe: () => undefined,
      close: () => undefined,
    };
    const app = await createApp({
      logger: false,
      createTransactionStreamSubscriber: () => subscriber,
      eventBuffer: buffer,
    });
    apps.push(app);

    const timer = setTimeout(() => void closeActiveStreamConnections(), 10);
    const response = await app.inject({
      method: 'GET',
      url: '/v1/transactions/stream?cursor=10:0',
    });
    clearTimeout(timer);
    await closeActiveStreamConnections();

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('id: 11:0');
    expect(response.body).toContain('id: 12:0');
    expect(response.body).not.toContain('id: 10:0');
  });
});
