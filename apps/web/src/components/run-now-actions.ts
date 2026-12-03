'use server';

import { revalidatePath } from 'next/cache';
import { api, ApiError } from '@/lib/api';
import { requireSession } from '@/lib/session';
import type { RunNowOptions } from '@/lib/run-now';

export type RunNowActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

function friendly(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    if (e.status === 403) return 'You need the operator role (or higher) in this organization to start runs.';
    if (e.apiMessage) return e.apiMessage;
  }
  return fallback;
}

/** What the Run-now dialog can offer for this project. */
export async function loadRunNowOptionsAction(
  slug: string,
  projectSlug: string,
): Promise<RunNowActionResult<RunNowOptions>> {
  const session = await requireSession();
  try {
    const data = await api<RunNowOptions>(`/v1/orgs/${slug}/projects/${projectSlug}/runs/options`, { session });
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: friendly(e, "Couldn't load the run options. Try again in a moment.") };
  }
}

/** Start runs with the dialog's options. Returns the first run's id to open. */
export async function startRunsAction(
  slug: string,
  projectSlug: string,
  body: Record<string, unknown>,
): Promise<RunNowActionResult<{ runId: string; runIds: string[] }>> {
  const session = await requireSession();
  try {
    const r = await api<{ runId: string; runIds?: string[] }>(`/v1/orgs/${slug}/projects/${projectSlug}/runs`, {
      method: 'POST',
      body: JSON.stringify(body),
      session,
    });
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}`);
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}/tasks`);
    revalidatePath(`/orgs/${slug}/projects/${projectSlug}/runs`);
    return { ok: true, data: { runId: r.runId, runIds: r.runIds ?? [r.runId] } };
  } catch (e) {
    return { ok: false, error: friendly(e, "Couldn't start the run. Try again in a moment.") };
  }
}
