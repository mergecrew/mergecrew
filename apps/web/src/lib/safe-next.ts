/**
 * `next` handling for sign-in (#873).
 *
 * Pages that need a session send signed-out users to `/login?next=<path>`
 * (the GitHub App install routes do), and sign-in returns them there:
 * after OAuth, after an emailed sign-in link, and after the MFA
 * challenge. The value comes from the query string (or a cookie set from
 * it), so it is validated before it is ever passed to `redirect()`: only
 * a same-origin relative path is kept. Absolute URLs, protocol-relative
 * `//host`, backslash tricks and control characters yield `null`, and the
 * caller falls back to `/`.
 */

const MAX_LEN = 2048;
const BASE = 'http://mergecrew.invalid';

export const NEXT_PARAM = 'next';

/** Cookie that carries `next` across the emailed link and the MFA challenge. */
export const LOGIN_NEXT_COOKIE = 'mergecrew_login_next';

export function safeNextPath(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  if (!value || value.length > MAX_LEN) return null;
  // Browsers strip tabs and newlines when resolving a Location header
  // (`/\t/evil.com` → `//evil.com`), so refuse whitespace and controls.
  // eslint-disable-next-line no-control-regex -- matching control chars is the point
  if (/[\u0000- \u007f]/.test(value)) return null;
  if (value.includes('\\')) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;
  // Back to the sign-in pages would loop.
  if (url.pathname === '/login' || url.pathname.startsWith('/login/')) return null;
  if (url.pathname.startsWith('/api/auth/')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
