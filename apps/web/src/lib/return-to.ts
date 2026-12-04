/**
 * `returnTo` handling for setup-wizard hand-offs.
 *
 * The onboarding API (`GET /v1/orgs/:slug/onboarding`) hands out step
 * `actionUrl`s that carry `?returnTo=/orgs/<slug>/onboarding` when a step
 * lives on a separate page (runner profile, org settings, project
 * settings, new project). Those pages read the param back, show a
 * "Continue setup" banner and, where a save finishes the step, redirect
 * there after a successful save.
 *
 * The value comes straight from the query string, so it is validated
 * before it is ever rendered as a link or passed to `redirect()`: it has
 * to be a same-origin path inside the current org. Anything else
 * (absolute URLs, protocol-relative `//host`, backslash tricks, dot
 * segments, another org's path) yields `null` and the caller behaves as
 * if no `returnTo` was given.
 */

const MAX_LEN = 512;

export const RETURN_TO_PARAM = 'returnTo';

export function safeReturnTo(raw: unknown, orgSlug: string): string | null {
  if (typeof raw !== 'string' || !orgSlug) return null;
  const value = raw.trim();
  if (!value || value.length > MAX_LEN) return null;
  // Control characters and whitespace can be stripped by browsers when
  // resolving a Location header (`/\t/evil.com` → `//evil.com`).
  // eslint-disable-next-line no-control-regex -- matching control chars is the point
  if (/[\u0000- \u007f]/.test(value)) return null;
  if (value.includes('\\')) return null;
  if (value.startsWith('//')) return null;

  const path = value.split(/[?#]/)[0]!;
  const orgRoot = `/orgs/${orgSlug}`;
  if (path !== orgRoot && !path.startsWith(`${orgRoot}/`)) return null;

  // Keep the path inside the org: no empty segments, no encoded
  // separators, no dot segments (plain or percent-encoded).
  if (path.includes('//')) return null;
  if (/%(2f|5c)/i.test(path)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (decoded.split('/').some((seg) => seg === '.' || seg === '..')) return null;

  return value;
}

/**
 * Appends `returnTo` to an in-app href, keeping any `#fragment` last
 * (`/orgs/a/settings#llm` → `/orgs/a/settings?returnTo=…#llm`).
 */
export function withReturnTo(href: string, returnTo: string): string {
  const hashAt = href.indexOf('#');
  const base = hashAt === -1 ? href : href.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : href.slice(hashAt);
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}${RETURN_TO_PARAM}=${encodeURIComponent(returnTo)}${hash}`;
}
