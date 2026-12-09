/** Unit tests for HMAC webhook signatures (issue #55). */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIMESTAMP_TOLERANCE_MS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  SignatureError,
  signPayload,
  signatureHeaders,
  verifySignature,
} from './signature.js';

const secret = 'a-signing-secret-min-16';
const body = '{"type":"account_credited","account":"GABC"}';

describe('webhook signatures (issue #55)', () => {
  it('generates headers with the documented names and format', () => {
    const headers = signatureHeaders(body, secret, 1_700_000_000_000);
    expect(headers[SIGNATURE_HEADER]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(headers[TIMESTAMP_HEADER]).toBe('1700000000000');
    expect(headers[SIGNATURE_HEADER]).toBe(signPayload(Buffer.from(body), secret));
  });

  it('verifies a valid signature and returns its timestamp', () => {
    const headers = signatureHeaders(body, secret, 1_700_000_000_000);
    expect(verifySignature(body, secret, headers, { now: 1_700_000_010_000 })).toEqual({
      timestampMs: 1_700_000_000_000,
      ageMs: 10_000,
    });
  });

  it('rejects missing, malformed and mismatched signatures', () => {
    expect(() => verifySignature(body, secret, {}, { now: 1_700_000_000_000 })).toThrow(
      /missing webhook signature/
    );
    const headers = signatureHeaders(body, secret, 1_700_000_000_000);
    expect(() =>
      verifySignature(body, secret, { ...headers, [SIGNATURE_HEADER]: 'md5=abc' }, { now: 1_700_000_000_000 })
    ).toThrow(/must start with/);
    expect(() =>
      verifySignature(body, secret, { ...headers, [SIGNATURE_HEADER]: 'sha256=' + '0'.repeat(64) }, { now: 1_700_000_000_000 })
    ).toThrow(/mismatch/);
    expect(() =>
      verifySignature(`${body} `, secret, headers, { now: 1_700_000_000_000 })
    ).toThrow(SignatureError);
    expect(() => signPayload(body, '')).toThrow();
  });

  it('rejects replayed and future timestamps', () => {
    const headers = signatureHeaders(body, secret, 1_700_000_000_000);
    expect(() =>
      verifySignature(body, secret, headers, { now: 1_700_000_000_000 + DEFAULT_TIMESTAMP_TOLERANCE_MS + 1 })
    ).toThrow(/too old/);
    expect(() =>
      verifySignature(body, secret, headers, { now: 1_699_999_900_000 })
    ).toThrow(/too far in the future/);
    expect(() =>
      verifySignature(body, secret, { ...headers, [TIMESTAMP_HEADER]: 'not-a-number' }, { now: 1_700_000_000_000 })
    ).toThrow(/timestamp/);
    expect(() =>
      verifySignature(body, secret, headers, { now: 1_700_000_000_000, toleranceMs: -1 })
    ).toThrow(/toleranceMs/);
  });
});
