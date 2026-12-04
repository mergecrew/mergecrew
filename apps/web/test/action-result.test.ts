import { describe, expect, it } from 'vitest';
import { actionErrorMessage, actionFailure } from '../src/lib/action-result';

const apiError = (status: number, apiMessage: string | null, code: string | null = null) =>
  Object.assign(new Error(`API ${status}: ${code}`), { status, code, apiMessage });

describe('actionErrorMessage', () => {
  it("uses the API's own message for a client error, as a sentence", () => {
    expect(actionErrorMessage(apiError(409, 'The organization slug "acme" is already taken. Pick another slug.', 'CONFLICT'), 'x')).toBe(
      'The organization slug "acme" is already taken. Pick another slug.',
    );
    expect(actionErrorMessage(apiError(409, 'no LLM provider is configured', 'RUN_NOT_READY'), 'x')).toBe(
      'No LLM provider is configured.',
    );
  });

  it('never shows the raw "API 4xx: CODE" string', () => {
    expect(actionErrorMessage(apiError(400, null, 'VALIDATION_FAILED'), 'Fallback.')).toBe('Fallback.');
  });

  it('hides server errors behind the fallback', () => {
    expect(actionErrorMessage(apiError(500, 'internal server error', 'INTERNAL'), 'Try again.')).toBe('Try again.');
    expect(actionErrorMessage(new Error('boom'), 'Try again.')).toBe('Try again.');
  });

  it('explains a missing role and an expired session', () => {
    expect(actionErrorMessage(apiError(403, 'forbidden', 'FORBIDDEN'), 'x')).toMatch(/permission/);
    expect(actionErrorMessage(apiError(401, null), 'x')).toMatch(/session expired/);
  });

  it('keeps a specific 403 message', () => {
    expect(actionErrorMessage(apiError(403, 'Only owners can do this', 'FORBIDDEN'), 'x')).toBe('Only owners can do this.');
  });
});

describe('actionFailure', () => {
  it('wraps the message', () => {
    expect(actionFailure(new Error('boom'), 'Nope.')).toEqual({ ok: false, error: 'Nope.' });
  });
});
