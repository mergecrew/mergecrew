import { describe, expect, it } from 'vitest';
import { classifyProviderError, outOfCreditReason, retryAfterFromHeaders } from '../src/index.js';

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

  it('classifies OpenAI insufficient_quota as out of credit, not a rate limit', () => {
    const e = Object.assign(new Error('429 You exceeded your current quota'), {
      status: 429,
      code: 'insufficient_quota',
      type: 'insufficient_quota',
      error: {
        message: 'You exceeded your current quota',
        type: 'insufficient_quota',
        code: 'insufficient_quota',
      },
      lc_error_code: 'MODEL_RATE_LIMIT',
    });
    expect(classifyProviderError(e)).toMatchObject({
      kind: 'out_of_credit',
      status: 429,
      errorType: 'insufficient_quota',
    });
  });

  it('recognizes the error LangChain rethrows for insufficient_quota', () => {
    const e = Object.assign(new Error('You exceeded your current quota'), {
      name: 'InsufficientQuotaError',
      status: 429,
      rateLimitReason: 'insufficient_quota',
    });
    expect(classifyProviderError(e).kind).toBe('out_of_credit');
  });

  it('classifies an Anthropic billing_error / HTTP 402 as out of credit', () => {
    const typed = Object.assign(new Error('x'), {
      status: 400,
      error: { type: 'error', error: { type: 'billing_error' } },
    });
    expect(classifyProviderError(typed)).toMatchObject({
      kind: 'out_of_credit',
      errorType: 'billing_error',
    });
    expect(classifyProviderError(Object.assign(new Error('x'), { status: 402 })).kind).toBe(
      'out_of_credit',
    );
  });

  it('leaves a plain 400 that mentions credit as other (fails fast with the provider message)', () => {
    const e = Object.assign(
      new Error('Your credit balance is too low to access the Anthropic API.'),
      {
        status: 400,
        error: { type: 'error', error: { type: 'invalid_request_error' } },
      },
    );
    expect(classifyProviderError(e).kind).toBe('other');
  });

  it('still classifies other OpenAI 429s as rate limits', () => {
    const e = Object.assign(new Error('x'), {
      status: 429,
      code: 'rate_limit_exceeded',
      type: 'requests',
    });
    expect(classifyProviderError(e).kind).toBe('rate_limited');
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

describe('outOfCreditReason', () => {
  it('names the provider, the error type and the fix', () => {
    expect(
      outOfCreditReason(
        'openai',
        { status: 429, errorType: 'insufficient_quota' },
        'You exceeded your current quota',
      ),
    ).toBe(
      'provider_out_of_credit: openai insufficient_quota (HTTP 429): You exceeded your current quota ' +
        '(add credit or check billing with the provider, or put another provider first in the LLM profile)',
    );
  });
});
