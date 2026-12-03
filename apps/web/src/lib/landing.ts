/**
 * "Land where I left off" helpers (#955). Pure so they can be unit
 * tested without the Next.js runtime.
 */

/** Response of `GET /v1/me/landing`. */
export interface LandingTarget {
  orgSlug: string | null;
  projectSlug: string | null;
  reason?: 'last_visit' | 'recent_activity' | 'first_org' | 'no_orgs';
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/i;

/**
 * Turn a landing target into an in-app path, or null when the user has
 * no org. Slugs that don't look like slugs are dropped (a bad project
 * slug falls back to the org home) so the redirect can only ever be a
 * same-origin `/orgs/...` path.
 */
export function landingPath(target: Pick<LandingTarget, 'orgSlug' | 'projectSlug'>): string | null {
  const org = target.orgSlug;
  if (!org || !SLUG_RE.test(org)) return null;
  const project = target.projectSlug;
  if (project && SLUG_RE.test(project)) {
    return `/orgs/${encodeURIComponent(org)}/projects/${encodeURIComponent(project)}`;
  }
  return `/orgs/${encodeURIComponent(org)}`;
}
