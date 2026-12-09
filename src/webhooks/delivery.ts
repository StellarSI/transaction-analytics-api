/**
 * Webhook delivery with exponential backoff retry (issue #54).
 *
 * Delivers an event payload to a subscriber URL with bounded retries, an
 * idempotency key derived from event+subscription, and per-delivery metrics.
 * Transport is injected so unit tests use a local fake HTTP server and never
 * contact a live network.
 */

import { createHmac } from 'node:crypto';

/** Retry schedule in milliseconds (1s, 2s, 4s, 8s, 16s, 32s). */
export const WEBHOOK_BACKOFF_MS = [1000, 2000, 4000, 8000, 16_000, 32_000] as const;
/** Total attempts including the first one. */
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_BACKOFF_MS.length + 1;

/** One webhook delivery job. */
export interface WebhookJob {
  /** Stable event id. */
  readonly eventId: string;
  /** Subscription id. */
  readonly subscriptionId: string;
  /** Target HTTPS URL. */
  readonly url: string;
  /** Shared secret used for signatures. */
  readonly secret: string;
  /** Raw payload bytes/string to POST. */
  readonly payload: string;
}

/** HTTP response shape returned by the injected sender. */
export interface DeliveryResponse {
  readonly status: number;
  readonly body?: string;
}

/** Injected HTTP sender port. */
export type WebhookSender = (
  url: string,
  body: string,
  headers: Record<string, string>
) => Promise<DeliveryResponse>;

/** Options for {@link deliverWebhook}. */
export interface DeliveryOptions {
  /** Injected HTTP sender. */
  readonly sender: WebhookSender;
  /** Injected sleep for deterministic retries. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injected backoff schedule. Default: {@link WEBHOOK_BACKOFF_MS}. */
  readonly backoffMs?: readonly number[];
  /** Injected idempotency-key prefix. */
  readonly keyPrefix?: string;
}

/** Delivery result with full retry history. */
export interface DeliveryResult {
  readonly idempotencyKey: string;
  readonly delivered: boolean;
  readonly deadLettered: boolean;
  readonly attempts: number;
  readonly statuses: ReadonlyArray<number | null>;
  readonly delays: readonly number[];
}

/** Metrics collected for a delivery attempt sequence. */
export interface DeliveryMetrics {
  readonly successes: number;
  readonly failures: number;
  readonly retries: number;
  readonly deadLetters: number;
}

/** In-memory metrics sink; platforms can wrap it with Prometheus. */
export class InMemoryDeliveryMetrics implements DeliveryMetrics {
  successes = 0;
  failures = 0;
  retries = 0;
  deadLetters = 0;

  record(result: DeliveryResult): void {
    if (result.delivered) this.successes += 1;
    else {
      this.failures += 1;
      if (result.deadLettered) this.deadLetters += 1;
    }
    this.retries += Math.max(0, result.attempts - 1);
  }

  snapshot(): DeliveryMetrics {
    return {
      successes: this.successes,
      failures: this.failures,
      retries: this.retries,
      deadLetters: this.deadLetters,
    };
  }
}

/** Stable idempotency key for one event+subscription pair. */
export function idempotencyKey(job: WebhookJob, prefix: string = 'webhook'): string {
  if (!job?.eventId || !job.subscriptionId) {
    throw new Error('webhook job requires eventId and subscriptionId');
  }
  return `${prefix}:${job.eventId}:${job.subscriptionId}`;
}

/** Default sender using global fetch and the signature headers. */
export const fetchWebhookSender: WebhookSender = async (url, body, headers) => {
  const response = await fetch(url, { method: 'POST', headers, body });
  return { status: response.status };
};

/** Builds the signed headers for a delivery attempt. */
export function deliveryHeaders(job: WebhookJob): Record<string, string> {
  if (!/^https:\/\//.test(job.url)) throw new Error('webhook URL must use https');
  const signature = createHmac('sha256', job.secret).update(job.payload).digest('hex');
  return {
    'content-type': 'application/json',
    'x-stellarsi-signature': `sha256=${signature}`,
    'x-stellarsi-delivery': idempotencyKey(job),
  };
}

/** True when a status should be retried (5xx, 408, 429). */
export function isRetryable(status: number | null): boolean {
  return status === null || status === 408 || status === 429 || status >= 500;
}

/**
 * Delivers a webhook job with exponential backoff retries.
 *
 * The same idempotency key and signature are used for every attempt, so a
 * receiver can deduplicate redeliveries safely.
 */
export async function deliverWebhook(
  job: WebhookJob,
  options: DeliveryOptions
): Promise<DeliveryResult> {
  if (!options?.sender) throw new Error('webhook delivery requires a sender');
  const key = idempotencyKey(job, options.keyPrefix);
  const headers = deliveryHeaders(job);
  const schedule = options.backoffMs ?? WEBHOOK_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const statuses: Array<number | null> = [];
  const delays: number[] = [];

  for (let attempt = 0; attempt <= schedule.length; attempt += 1) {
    let status: number | null = null;
    try {
      status = (await options.sender(job.url, job.payload, headers)).status;
    } catch {
      status = null;
    }
    statuses.push(status);

    if (status !== null && status >= 200 && status < 300) {
      return { idempotencyKey: key, delivered: true, deadLettered: false, attempts: attempt + 1, statuses, delays };
    }
    if (!isRetryable(status)) {
      return { idempotencyKey: key, delivered: false, deadLettered: false, attempts: attempt + 1, statuses, delays };
    }
    if (attempt < schedule.length) {
      const delay = schedule[attempt];
      delays.push(delay);
      await sleep(delay);
    }
  }

  return {
    idempotencyKey: key,
    delivered: false,
    deadLettered: true,
    attempts: schedule.length + 1,
    statuses,
    delays,
  };
}

export default deliverWebhook;
