/**
 * Classify a provider call failure by its typed fields (HTTP status, API
 * error type, AWS exception name), never by matching message text.
 *
 * - `rate_limited`: the account is over its rate limit (HTTP 429,
 *   Anthropic `rate_limit_error`, OpenAI `rate_limit_exceeded`, Bedrock
 *   `ThrottlingException`).
 * - `overloaded`: the provider is temporarily out of capacity (Anthropic
 *   529 `overloaded_error`, HTTP 503, Bedrock `ServiceUnavailableException`
 *   / `ModelNotReadyException`).
 *
 * - `out_of_credit`: the account has no credit or quota left (OpenAI
 *   `insufficient_quota`, which arrives as a 429; Anthropic
 *   `billing_error` / HTTP 402). Checked before `rate_limited`: waiting
 *   doesn't fix it, so the step fails instead of pausing.
 *
 * `rate_limited` and `overloaded` are worth retrying later;
 * `retryAfterMs` comes from the `retry-after-ms` or `retry-after`
 * response header when the provider sent one.
 *
 * Anthropic reports a low credit balance as a plain 400
 * `invalid_request_error`, with nothing typed to tell it apart from other
 * bad requests, so it stays `other`: the step fails at once with the
 * provider's message.
 */

export type ProviderErrorKind = 'rate_limited' | 'overloaded' | 'out_of_credit' | 'other';

export interface ProviderErrorInfo {
  kind: ProviderErrorKind;
  status?: number;
  /** API error type or AWS exception name, when present. */
  errorType?: string;
  retryAfterMs?: number;
}

const RATE_LIMIT_TYPES = new Set([
  'rate_limit_error',
  'rate_limit_exceeded',
  'ThrottlingException',
  'TooManyRequestsException',
]);
/**
 * Exhausted credit or quota. `InsufficientQuotaError` is the name
 * LangChain gives an OpenAI `insufficient_quota` error when it stops
 * retrying it.
 */
const OUT_OF_CREDIT_TYPES = new Set([
  'insufficient_quota',
  'billing_error',
  'InsufficientQuotaError',
]);
const OVERLOADED_TYPES = new Set([
  'overloaded_error',
  'ServiceUnavailableException',
  'ModelNotReadyException',
]);

type ErrorLike = {
  status?: unknown;
  statusCode?: unknown;
  $metadata?: { httpStatusCode?: unknown };
  response?: { status?: unknown; headers?: unknown };
  headers?: unknown;
  type?: unknown;
  code?: unknown;
  name?: unknown;
  error?: unknown;
  lc_error_code?: unknown;
  /** Set by LangChain's retry wrapper, e.g. `insufficient_quota`. */
  rateLimitReason?: unknown;
  cause?: unknown;
};

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function header(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function')
    return (headers as Headers).get(name) ?? undefined;
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === name && v != null) return String(v);
    }
  }
  return undefined;
}

/** `retry-after-ms`, else `retry-after` as seconds or an HTTP date. */
export function retryAfterFromHeaders(headers: unknown, now = Date.now()): number | undefined {
  const ms = Number(header(headers, 'retry-after-ms'));
  if (header(headers, 'retry-after-ms') !== undefined && Number.isFinite(ms) && ms >= 0) return ms;
  const ra = header(headers, 'retry-after');
  if (ra === undefined) return undefined;
  const seconds = Number(ra);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(ra);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

function errorTypeOf(e: ErrorLike): string | undefined {
  const body = e.error as
    | { type?: unknown; code?: unknown; error?: { type?: unknown; code?: unknown } }
    | undefined;
  const candidates = [
    e.type,
    body?.error?.type,
    body?.type,
    body?.error?.code,
    body?.code,
    e.code,
    e.name,
    e.rateLimitReason,
  ].filter((v): v is string => typeof v === 'string');
  // Out of credit wins: OpenAI sends `insufficient_quota` on a 429.
  return (
    candidates.find((v) => OUT_OF_CREDIT_TYPES.has(v)) ??
    candidates.find((v) => RATE_LIMIT_TYPES.has(v) || OVERLOADED_TYPES.has(v)) ??
    [e.type, body?.error?.type, body?.type].find((v): v is string => typeof v === 'string')
  );
}

function classifyOne(e: ErrorLike): ProviderErrorInfo {
  const status =
    asNumber(e.status) ??
    asNumber(e.statusCode) ??
    asNumber(e.$metadata?.httpStatusCode) ??
    asNumber(e.response?.status);
  const errorType = errorTypeOf(e);
  const retryAfterMs = retryAfterFromHeaders(e.headers ?? e.response?.headers);
  const base = {
    ...(status !== undefined ? { status } : {}),
    ...(errorType ? { errorType } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  if (status === 402 || (errorType && OUT_OF_CREDIT_TYPES.has(errorType))) {
    return { kind: 'out_of_credit', ...base };
  }
  if (
    status === 429 ||
    (errorType && RATE_LIMIT_TYPES.has(errorType)) ||
    e.lc_error_code === 'MODEL_RATE_LIMIT'
  ) {
    return { kind: 'rate_limited', ...base };
  }
  if (status === 529 || status === 503 || (errorType && OVERLOADED_TYPES.has(errorType))) {
    return { kind: 'overloaded', ...base };
  }
  return { kind: 'other', ...base };
}

/** Classify an error, looking through up to five `cause` wrappers. */
export function classifyProviderError(err: unknown): ProviderErrorInfo {
  let first: ProviderErrorInfo | undefined;
  let cur: unknown = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 5; i++) {
    const info = classifyOne(cur as ErrorLike);
    if (info.kind !== 'other') return info;
    first ??= info;
    cur = (cur as ErrorLike).cause;
  }
  return first ?? { kind: 'other' };
}

/** Wait used when a rate-limited / overloaded provider sends no retry-after. */
export const DEFAULT_RETRY_AFTER_MS: Record<'rate_limited' | 'overloaded', number> = {
  rate_limited: 60_000,
  overloaded: 30_000,
};

/** Reason prefix for a step that failed because its provider is out of credit. */
export const PROVIDER_OUT_OF_CREDIT = 'provider_out_of_credit';

/**
 * The step failure reason for an `out_of_credit` error, e.g.
 * `provider_out_of_credit: openai insufficient_quota (HTTP 429): You
 * exceeded your current quota…`.
 */
export function outOfCreditReason(
  providerKind: string,
  info: Pick<ProviderErrorInfo, 'status' | 'errorType'>,
  message: string,
): string {
  const what = [
    providerKind,
    info.errorType,
    info.status !== undefined ? `(HTTP ${info.status})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    `${PROVIDER_OUT_OF_CREDIT}: ${what}: ${message.trim() || 'out of credit'} ` +
    '(add credit or check billing with the provider, or put another provider first in the LLM profile)'
  );
}
