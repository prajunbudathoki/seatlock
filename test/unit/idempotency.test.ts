import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  parseIdempotencyKey,
  requestFingerprint,
} from '../../src/modules/idempotency/idempotency.js';

describe('requestFingerprint', () => {
  it('ignores object key order but not array order', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
    const fp = (body: unknown) => requestFingerprint('post', '/v1/x', body);
    expect(fp({ a: 1, b: 2 })).toBe(fp({ b: 2, a: 1 }));
    expect(fp({ seatIds: ['1', '2'] })).not.toBe(fp({ seatIds: ['2', '1'] }));
  });

  it('differs by method, path, and body', () => {
    const base = requestFingerprint('POST', '/v1/holds/a/checkout', {});
    expect(requestFingerprint('PUT', '/v1/holds/a/checkout', {})).not.toBe(base);
    expect(requestFingerprint('POST', '/v1/holds/b/checkout', {})).not.toBe(base);
    expect(requestFingerprint('POST', '/v1/holds/a/checkout', { x: 1 })).not.toBe(base);
    expect(requestFingerprint('post', '/v1/holds/a/checkout', {})).toBe(base);
  });
});

describe('parseIdempotencyKey', () => {
  it('requires a UUID when required, and allows absence when optional', () => {
    const key = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(parseIdempotencyKey(key, { required: true })).toBe(key);
    expect(parseIdempotencyKey(undefined, { required: false })).toBeUndefined();
    expect(() => parseIdempotencyKey(undefined, { required: true })).toThrow(
      expect.objectContaining({ status: 400, type: '/problems/idempotency-key-required' }),
    );
    expect(() => parseIdempotencyKey('nope', { required: false })).toThrow(
      expect.objectContaining({ status: 400, type: '/problems/idempotency-key-invalid' }),
    );
  });
});
