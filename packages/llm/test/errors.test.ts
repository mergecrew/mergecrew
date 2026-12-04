import { describe, expect, it } from 'vitest';
import { classifyProviderError, retryAfterFromHeaders } from '../src/index.js';

describe('classifyProviderError', () => {
  it('classifies an Anthropic 429 with its retry-after header', () => {
    const e = Object.assign(new Error('boom'), {
      status: 429,
      headers: new Headers({ 'retry-after': '12' }),
      error: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
    });
    expect(classifyProviderError(e)).toEqual({
      kind: 'rate_limited',
      status: 429,
      errorType: 'rate_limit_error',
      retryAfterMs: 12_000,
    });
  });

  it('classifies an Anthropic 529 overload', () => {
    const e = Object.assign(new Error('Overloaded'), {
      status: 529,
      error: { type: 'error', error: { type: 'overloaded_error' } },
    });
    expect(classifyProviderError(e)).toMatchObject({
      kind: 'overloaded',
      errorType: 'overloaded_error',
    });
  });

  it('classifies OpenAI rate limits by code and retry-after-ms', () => {
    const e = Object.assign(new Error('x'), {
      status: 429,
      headers: { 'retry-after-ms': '1500' },
      code: 'rate_limit_exceeded',
    });
    expect(classifyProviderError(e)).toMatchObject({ kind: 'rate_limited', retryAfterMs: 1500 });
  });

  it('classifies Bedrock throttling and unavailability by exception name', () => {
    const throttled = Object.assign(new Error('Too many requests'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 429 },
    });
    expect(classifyProviderError(throttled)).toMatchObject({
      kind: 'rate_limited',
      errorType: 'ThrottlingException',
    });
    const busy = Object.assign(new Error('x'), {
      name: 'ServiceUnavailableException',
      $metadata: { httpStatusCode: 503 },
    });
    expect(classifyProviderError(busy).kind).toBe('overloaded');
  });

  it('looks through wrapped causes', () => {
    const inner = Object.assign(new Error('x'), { status: 429 });
    expect(classifyProviderError(new Error('wrapped', { cause: inner })).kind).toBe('rate_limited');
  });

  it('does not treat a message that merely mentions rate limits as one', () => {
    expect(classifyProviderError(new Error('rate limit 429 in the tool output')).kind).toBe(
      'other',
    );
    expect(classifyProviderError(Object.assign(new Error('bad'), { status: 400 })).kind).toBe(
      'other',
    );
  });
});

describe('retryAfterFromHeaders', () => {
  it('reads an HTTP date', () => {
    const now = Date.parse('2026-12-04T00:00:00Z');
    expect(retryAfterFromHeaders({ 'Retry-After': 'Fri, 04 Dec 2026 00:00:30 GMT' }, now)).toBe(
      30_000,
    );
  });

  it('returns undefined without a header', () => {
    expect(retryAfterFromHeaders(new Headers())).toBeUndefined();
  });
});
