/** Unit tests for webhook delivery retries (issue #54). */

import { describe, expect, it } from 'vitest';
import {
  InMemoryDeliveryMetrics,
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_MAX_ATTEMPTS,
  deliverWebhook,
  deliveryHeaders,
  idempotencyKey,
  isRetryable,
  type DeliveryResponse,
  type WebhookJob,
} from './delivery.js';

const job: WebhookJob = {
  eventId: 'event-1',
  subscriptionId: 'sub-1',
  url: 'https://example.com/hook',
  secret: 'a-signing-secret-min-16',
  payload: '{"type":"payment"}',
};

function sender(codes: DeliveryResponse[]): {
  fn: (url: string, body: string, headers: Record<string, string>) => Promise<DeliveryResponse>;
  calls: Array<Record<string, string>>;
} {
  const calls: Array<Record<string, string>> = [];
  let index = 0;
  return {
    fn: () => {
      calls.push({});
      return Promise.resolve(codes[index++] ?? { status: 200 });
    },
    calls,
  };
}

describe('webhook delivery (issue #54)', () => {
  it('uses a stable idempotency key and signature headers', () => {
    expect(idempotencyKey(job)).toBe('webhook:event-1:sub-1');
    const headers = deliveryHeaders(job);
    expect(headers['x-stellarsi-delivery']).toBe(idempotencyKey(job));
    expect(headers['x-stellarsi-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(() => deliveryHeaders({ ...job, url: 'http://example.com' })).toThrow();
  });

  it('delivers on first success with no retries', async () => {
    const source = sender([{ status: 200 }]);
    const sleeps: number[] = [];
    const result = await deliverWebhook(job, {
      sender: source.fn,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    expect(result).toMatchObject({ delivered: true, attempts: 1, deadLettered: false });
    expect(source.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('retries 5xx with exponential backoff and records metrics', async () => {
    const source = sender([{ status: 500 }, { status: 503 }, { status: 200 }]);
    const sleeps: number[] = [];
    const metrics = new InMemoryDeliveryMetrics();
    const result = await deliverWebhook(job, {
      sender: source.fn,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    metrics.record(result);

    expect(result.delivered).toBe(true);
    expect(result.attempts).toBe(3);
    expect(result.statuses).toEqual([500, 503, 200]);
    expect(sleeps).toEqual([1000, 2000]);
    expect(metrics.snapshot()).toEqual({ successes: 1, failures: 0, retries: 2, deadLetters: 0 });
  });

  it('does not retry permanent 4xx failures', async () => {
    const source = sender([{ status: 400 }]);
    const result = await deliverWebhook(job, {
      sender: source.fn,
      sleep: () => Promise.resolve(),
    });
    expect(result).toMatchObject({ delivered: false, attempts: 1, deadLettered: false });
    expect(source.calls).toHaveLength(1);
  });

  it('dead-letters after the maximum attempts', async () => {
    const sleeps: number[] = [];
    const result = await deliverWebhook(job, {
      sender: () => Promise.resolve({ status: 500 }),
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
    });
    expect(result).toMatchObject({ delivered: false, deadLettered: true, attempts: WEBHOOK_MAX_ATTEMPTS });
    expect(sleeps).toEqual([...WEBHOOK_BACKOFF_MS]);
    expect(result.delays).toEqual([...WEBHOOK_BACKOFF_MS]);
  });

  it('classifies retries and validates inputs', async () => {
    expect([null, 408, 429, 500, 503].every(isRetryable)).toBe(true);
    expect([200, 201, 400, 404].some(isRetryable)).toBe(false);
    expect(() => idempotencyKey({ ...job, eventId: '' })).toThrow();
    await expect(deliverWebhook(job, {} as never)).rejects.toThrow();
  });
});
