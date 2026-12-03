'use server';

import { revalidatePath } from 'next/cache';
import { api, ApiError } from '@/lib/api';
import { requireSession } from '@/lib/session';
import type { RepoTreeEntry } from '@/lib/tasks';

export type ActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

function friendly(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    if (e.status === 403) return "You need the operator role (or higher) in this organization to do that.";
    if (e.apiMessage) return e.apiMessage;
  }
  return fallback;
}

export interface RepoTree {
  repoFullName: string;
  ref: string;
  entries: RepoTreeEntry[];
  truncated: boolean;
}

/** Markdown files and folders of the project's connected repo. */
export async function loadRepoTreeAction(
  slug: string,
  projectSlug: string,
): Promise<ActionResult<RepoTree>> {
  const session = await requireSession();
  try {
    const data = await api<RepoTree>(
      `/v1/orgs/${slug}/projects/${projectSlug}/intent-inbox/repo-tree`,
      { session },
    );
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: friendly(e, "Couldn't load the repository's files. Try again in a moment.") };
  }
}

export interface NewTaskInput {
  title: string;
  description: string;
  contextPaths: string[];
  budgetProfile: string | null;
  runNow: boolean;
}

/** Queue a task; optionally start a run right away. */
export async function createTaskAction(
  slug: string,
  projectSlug: string,
  input: NewTaskInput,
): Promise<ActionResult<{ id: string; runId: string | null; runError: string | null }>> {
  const session = await requireSession();
  let id: string;
  try {
    const created = await api<{ id: string }>(`/v1/orgs/${slug}/projects/${projectSlug}/intent-inbox`, {
      method: 'POST',
      body: JSON.stringify({
        title: input.title,
        description: input.description,
        contextPaths: input.contextPaths,
        ...(input.budgetProfile ? { budgetProfile: input.budgetProfile } : {}),
      }),
      session,
    });
    id = created.id;
  } catch (e) {
    return { ok: false, error: friendly(e, "Couldn't queue the task. Try again in a moment.") };
  }

  let runId: string | null = null;
  let runError: string | null = null;
  if (input.runNow) {
    try {
      // Start the run on this task, so it's saved on the run from the start.
      const r = await api<{ runId?: string }>(`/v1/orgs/${slug}/projects/${projectSlug}/runs`, {
        method: 'POST',
        body: JSON.stringify({ intentId: id }),
        session,
      });
      runId = r?.runId ?? null;
    } catch (e) {
      runError = friendly(e, "The task is queued, but a run couldn't start now. It will be picked up by the next run.");
    }
  }
  revalidatePath(`/orgs/${slug}/projects/${projectSlug}/tasks`);
  revalidatePath(`/orgs/${slug}/projects/${projectSlug}`);
  return { ok: true, data: { id, runId, runError } };
}

/** Withdraw a task before a run picks it up. */
export async function cancelTaskAction(
  slug: string,
  projectSlug: string,
  intentId: string,
): Promise<ActionResult> {
  const session = await requireSession();
  try {
    await api(`/v1/orgs/${slug}/projects/${projectSlug}/intent-inbox/${encodeURIComponent(intentId)}/cancel`, {
      method: 'POST',
      body: '{}',
      session,
    });
  } catch (e) {
    return { ok: false, error: friendly(e, "Couldn't cancel the task. Try again in a moment.") };
  }
  revalidatePath(`/orgs/${slug}/projects/${projectSlug}/tasks`);
  return { ok: true, data: undefined };
}
