/**
 * Webhook signature verification (issue #55).
 *
 * HMAC-SHA256 over the raw request body, with a timestamp header so a
 * subscriber can reject replayed deliveries outside a configurable tolerance.
 * Header names follow the spec: `X-StellarSI-Signature: sha256=<hex>` and
 * `X-StellarSI-Timestamp`.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-stellarsi-signature';
export const TIMESTAMP_HEADER = 'x-stellarsi-timestamp';
export const SIGNATURE_PREFIX = 'sha256=';
/** Default replay tolerance in milliseconds (5 minutes). */
export const DEFAULT_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;


class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignatureError';
  }
}

/** Headers produced for a signed delivery. */
export interface SignatureHeaders {
  readonly [key: string]: string;
}

/** Result of a successful verification. */
export interface VerifiedSignature {
  /** Unix milliseconds parsed from the timestamp header. */
  readonly timestampMs: number;
  /** Age of the delivery at verification time. */
  readonly ageMs: number;
}


/** Generates the signature value for a raw payload and secret. */
export function signPayload(
  rawBody: string | Uint8Array,
  secret: string,
): string {
  if (typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody)) {
    rawBody = Buffer.from(rawBody);
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new SignatureError('webhook secret must be a non-empty string');
  }
  return `${SIGNATURE_PREFIX}${createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')}`;
}

/** Builds the full header set for a delivery. */
export function signatureHeaders(
  rawBody: string | Uint8Array,
  secret: string,
  now: Date | number = new Date(),
): SignatureHeaders {
  return {
    [SIGNATURE_HEADER]: signPayload(rawBody, secret),
    [TIMESTAMP_HEADER]: String(normalizeNow(now)),
  };
}

function normalizeNow(now: Date | number): number {
  const ms = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(ms)) throw new SignatureError('now must be a valid timestamp');
  return ms;
}

/** Constant-time comparison of two hex digests. */
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Options for {@link verifySignature}. */
export interface VerifyOptions {
  /** Replay tolerance in milliseconds. Default: 5 minutes. */
  readonly toleranceMs?: number;
  /** Current time, injectable for tests. */
  readonly now?: Date | number;
  /** Maximum age into the future (clock skew). Default: toleranceMs. */
  readonly maxFutureMs?: number;
}

/**
 * Verifies a webhook signature and timestamp.
 *
 * Throws `SignatureError` with a clear message for missing headers, malformed
 * timestamps, bad signatures or replayed deliveries.
 */
export function verifySignature(
  rawBody: string | Uint8Array,
  secret: string,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  options: VerifyOptions = {},
): VerifiedSignature {
  const rawSignature = headerValue(headers, SIGNATURE_HEADER);
  const rawTimestamp = headerValue(headers, TIMESTAMP_HEADER);
  if (!rawSignature || !rawTimestamp) {
    throw new SignatureError('missing webhook signature or timestamp header');
  }
  if (!rawSignature.startsWith(SIGNATURE_PREFIX)) {
    throw new SignatureError(`signature must start with ${SIGNATURE_PREFIX}`);
  }
  const expected = signPayload(rawBody, secret);
  if (!safeEqual(rawSignature, expected)) {
    throw new SignatureError('webhook signature mismatch');
  }

  const timestampMs = Number(rawTimestamp);
  if (!Number.isFinite(timestampMs)) {
    throw new SignatureError('webhook timestamp must be a millisecond value');
  }
  const now = normalizeNow(options.now ?? new Date());
  const tolerance = options.toleranceMs ?? DEFAULT_TIMESTAMP_TOLERANCE_MS;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new SignatureError('toleranceMs must be a non-negative number');
  }
  const ageMs = now - timestampMs;
  const futureLimit = options.maxFutureMs ?? tolerance;
  if (ageMs > tolerance) throw new SignatureError('webhook timestamp is too old (replay)');
  if (ageMs < -futureLimit) throw new SignatureError('webhook timestamp is too far in the future');
  return { timestampMs, ageMs };
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

export { SignatureError };
