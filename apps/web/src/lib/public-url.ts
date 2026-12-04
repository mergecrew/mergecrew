import { headers } from 'next/headers';

/**
 * The URL a bring-your-own runner on another machine reaches the API's
 * `/v1/` routes at: the `--api-url` the runner setup command shows.
 *
 * The web app doesn't serve `/v1/` itself; the reverse proxy routes it
 * to the API. So:
 *
 *   1. `MERGECREW_PUBLIC_API_BASE_URL` when set: the API's public URL,
 *      required when the API has its own hostname.
 *   2. Otherwise the host the user has loaded, from the request's
 *      `Host` + `X-Forwarded-Proto`: right for the documented
 *      single-host setup, where the proxy sends `/v1/` to the API.
 *   3. Outside a request, `WEB_BASE_URL`, then a placeholder.
 *
 * `API_BASE_URL` is internal-only (`http://api:4000`) and never shown.
 */
export function pickPublicApiBaseUrl(opts: {
  env: NodeJS.ProcessEnv;
  host?: string | null;
  proto?: string | null;
}): string {
  const configured = opts.env.MERGECREW_PUBLIC_API_BASE_URL?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (opts.host) return `${opts.proto || 'https'}://${opts.host}`;
  return opts.env.WEB_BASE_URL?.trim() || '<your-mergecrew-host>';
}

export async function publicApiBaseUrl(): Promise<string> {
  let host: string | null = null;
  let proto: string | null = null;
  try {
    const h = await headers();
    host = h.get('host');
    proto = h.get('x-forwarded-proto');
  } catch {
    // headers() throws outside request scope.
  }
  return pickPublicApiBaseUrl({ env: process.env, host, proto });
}
