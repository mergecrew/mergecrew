/**
 * Same-origin check for state-changing requests that ride on the
 * browser's cookies: the `/api/v1/*` proxy (which turns the cookie
 * session into a bearer token), server actions and route handlers.
 * Kept free of Next.js imports so it can be unit tested and run in the
 * middleware.
 *
 * Rules, for any method other than GET / HEAD / OPTIONS:
 *   - A request with its own `Authorization` header (API keys, scripts) is
 *     not cookie-authenticated and passes. A cross-site page can't attach
 *     that header without a CORS preflight, which this app never grants.
 *   - Otherwise `Sec-Fetch-Site`, when the browser sends it, must be
 *     `same-origin`.
 *   - Without it, `Origin` must name one of this site's hosts.
 *   - Neither header: refused. Every current browser sends `Origin` on a
 *     POST, so this only stops non-browser clients that replay cookies.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface HeaderBag {
  get(name: string): string | null;
}

/** Hosts (`host[:port]`, lowercase) this site answers on. */
export function sameSiteHosts(
  headers: HeaderBag,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const hosts = new Set<string>();
  const add = (h: string | null | undefined) => {
    const v = h?.split(',')[0]?.trim().toLowerCase();
    if (v) hosts.add(v);
  };
  add(headers.get('x-forwarded-host'));
  add(headers.get('host'));
  for (const url of [env.WEB_BASE_URL, env.NEXTAUTH_URL]) {
    if (!url) continue;
    try {
      add(new URL(url).host);
    } catch {
      /* ignore a malformed setting */
    }
  }
  return [...hosts];
}

/**
 * Why a state-changing request must be refused as cross-site, or null when
 * it may proceed.
 */
export function crossSiteRequestProblem(
  method: string,
  headers: HeaderBag,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (SAFE_METHODS.has(method.toUpperCase())) return null;
  if (headers.get('authorization')) return null;

  const site = headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (site) return site === 'same-origin' ? null : `cross-site request (sec-fetch-site: ${site})`;

  const origin = headers.get('origin')?.trim();
  if (!origin || origin === 'null') return 'missing Origin header';
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return 'malformed Origin header';
  }
  return sameSiteHosts(headers, env).includes(host) ? null : `cross-site request (origin: ${host})`;
}
