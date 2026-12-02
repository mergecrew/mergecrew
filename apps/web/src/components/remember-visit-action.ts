'use server';

import { api } from '@/lib/api';
import { getSession } from '@/lib/session';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/i;

/**
 * Remember the org (and project) the user just opened so the signed-in
 * root can bring them back here next time, on any device (#955).
 * Best-effort: a failure here must never break the page.
 */
export async function rememberVisitAction(orgSlug: string, projectSlug?: string | null) {
  if (typeof orgSlug !== 'string' || !SLUG_RE.test(orgSlug)) return;
  const project = typeof projectSlug === 'string' && SLUG_RE.test(projectSlug) ? projectSlug : null;
  try {
    const session = await getSession();
    if (!session) return;
    await api(`/v1/orgs/${encodeURIComponent(orgSlug)}/visit`, {
      method: 'POST',
      body: JSON.stringify({ projectSlug: project }),
      session,
    });
  } catch {
    /* best-effort */
  }
}
