// Server-side helpers for talking to the API. We pass the user's identity via
// a BFF trust token + the user's email. In V1 dev we accept simple bearer JWT.

import { notFound } from 'next/navigation';
import { headers as requestHeaders } from 'next/headers';
import { clientIpFromHeaders } from './auth-cookies';

const API_BASE = process.env.API_BASE_URL ?? 'http://localhost:4000';

export interface Session {
  userId: string;
  email: string;
  name?: string;
  jwt: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The API's own human-readable message (`error.message`), when it sent one. */
  readonly apiMessage: string | null;

  constructor(status: number, code: string | null, message: string, apiMessage: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.apiMessage = apiMessage;
  }
}

export function isApiNotFound(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 404;
}

export async function api<T>(
  path: string,
  init: RequestInit & { session?: Session } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.session) {
    headers.set('authorization', `Bearer ${init.session.jwt}`);
  }
  if (!headers.has('content-type') && init.body) {
    headers.set('content-type', 'application/json');
  }
  // Forward the browser's address so the API's per-IP rate limits key on
  // the real client rather than the web container (the API trusts one
  // proxy hop). Outside a request scope there is nothing to forward.
  if (!headers.has('x-forwarded-for')) {
    try {
      const ip = clientIpFromHeaders(await requestHeaders());
      if (ip) headers.set('x-forwarded-for', ip);
    } catch {
      /* no request context */
    }
  }
  const r = await fetch(`${API_BASE}${path}`, { ...init, headers, cache: 'no-store' });
  if (!r.ok) {
    let body: any = null;
    try {
      body = await r.json();
    } catch {}
    const code = body?.error?.code ?? null;
    const apiMessage = typeof body?.error?.message === 'string' ? body.error.message : null;
    throw new ApiError(r.status, code, `API ${r.status}: ${code ?? r.statusText}`, apiMessage);
  }
  // Tolerate empty / 204 responses — NestJS serializes `null` returns as empty bodies.
  const text = await r.text();
  if (!text) return null as unknown as T;
  return JSON.parse(text) as T;
}

/**
 * `api()` variant for page-level fetches where a 404 from the API
 * means the addressed resource doesn't exist and the page should
 * render Next's not-found UI instead of bubbling up as a 500 (#435).
 *
 * Any non-404 error rethrows unchanged.
 */
export async function apiOr404<T>(
  path: string,
  init: RequestInit & { session?: Session } = {},
): Promise<T> {
  try {
    return await api<T>(path, init);
  } catch (err) {
    if (isApiNotFound(err)) notFound();
    throw err;
  }
}
