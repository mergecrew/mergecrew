'use client';

import { useEffect } from 'react';
import { rememberVisitAction } from './remember-visit-action';

/**
 * Records "the user is here" once the org or project page has actually
 * mounted (#955). Runs in an effect, not during the server render, so
 * prefetching a link to another project never counts as a visit.
 * Renders nothing.
 */
export function RememberVisit({
  orgSlug,
  projectSlug,
}: {
  orgSlug: string;
  projectSlug?: string | null;
}) {
  useEffect(() => {
    void rememberVisitAction(orgSlug, projectSlug ?? null).catch(() => {});
  }, [orgSlug, projectSlug]);
  return null;
}
