'use server';

import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { actionFailure, type ActionResult } from '@/lib/action-result';

export async function rollbackChangesetAction(slug: string, projectSlug: string, csId: string) {
  const session = await requireSession();
  const r = await api<{
    ok: true;
    revertPrNumber: number;
    revertPrUrl: string;
    migrationsWarning: boolean;
    migrationFiles: string[];
  }>(`/v1/orgs/${slug}/projects/${projectSlug}/changesets/${csId}/rollback`, {
    method: 'POST',
    session,
  });
  revalidatePath(`/orgs/${slug}/projects/${projectSlug}/changesets/${csId}`);
  return r;
}

export type BlockedActionKind = 'open-pr' | 'run-again' | 'dismiss';

/** Open the PR anyway / run the task again / dismiss, for a blocked changeset. */
export async function blockedChangesetAction(
  slug: string,
  projectSlug: string,
  csId: string,
  kind: BlockedActionKind,
): Promise<ActionResult<{ prUrl?: string; alreadyQueued?: boolean }>> {
  try {
    const session = await requireSession();
    const r = await api<{ prUrl?: string; alreadyQueued?: boolean }>(
      `/v1/orgs/${slug}/projects/${projectSlug}/changesets/${csId}/blocked/${kind}`,
      { method: 'POST', session },
    );
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}/changesets/${csId}`);
    return { ok: true, data: { prUrl: r.prUrl, alreadyQueued: r.alreadyQueued } };
  } catch (e) {
    return actionFailure(e, "That didn't work. Try again in a moment.");
  }
}

/**
 * Raise the project's blast-radius size limits so a blocked change fits.
 * Same PATCH (and audit entry) as the guardrail settings form.
 */
export async function raiseBlastRadiusLimitsAction(
  slug: string,
  projectSlug: string,
  csId: string,
  limits: { maxFilesChanged?: number; maxLinesChanged?: number },
): Promise<ActionResult> {
  try {
    const patch: { maxFilesChanged?: number; maxLinesChanged?: number } = {};
    if (Number.isInteger(limits.maxFilesChanged) && limits.maxFilesChanged! > 0)
      patch.maxFilesChanged = limits.maxFilesChanged;
    if (Number.isInteger(limits.maxLinesChanged) && limits.maxLinesChanged! > 0)
      patch.maxLinesChanged = limits.maxLinesChanged;
    if (!patch.maxFilesChanged && !patch.maxLinesChanged)
      return { ok: false, error: 'Nothing to change.' };
    const session = await requireSession();
    await api(`/v1/orgs/${slug}/projects/${projectSlug}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
      session,
    });
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}/settings`);
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}/changesets/${csId}`);
    return { ok: true };
  } catch (e) {
    return actionFailure(e, "Couldn't change the limit. Try again in a moment.");
  }
}
