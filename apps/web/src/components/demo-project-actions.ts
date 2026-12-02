'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { ApiError, api } from '@/lib/api';
import { requireSession } from '@/lib/session';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/i;

export type DemoActionState = { error: string | null };

function friendlyError(err: unknown, verb: 'add' | 'delete'): string {
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return `You need the operator role (or higher) to ${verb} the demo project.`;
    }
    if (err.status === 404 && verb === 'delete') return 'This org has no demo project.';
    if (err.status === 400 && verb === 'add') {
      return 'The demo project can’t be added here. It may be turned off on this server, or a project already uses the name demo-saas.';
    }
  }
  return `Couldn’t ${verb} the demo project. Try again in a moment.`;
}

/**
 * Add the read-only demo project to an org on request (#955), then open
 * it. Used by the "No projects yet" empty state.
 */
export async function addDemoProjectAction(
  orgSlug: string,
  _prev: DemoActionState,
  _form: FormData,
): Promise<DemoActionState> {
  if (!SLUG_RE.test(orgSlug)) return { error: 'Unknown organization.' };
  const session = await requireSession();
  let slug: string;
  try {
    const r = await api<{ slug: string }>(`/v1/orgs/${orgSlug}/demo-project`, {
      method: 'POST',
      session,
    });
    slug = r.slug;
  } catch (err) {
    return { error: friendlyError(err, 'add') };
  }
  revalidatePath(`/orgs/${orgSlug}`, 'layout');
  redirect(`/orgs/${orgSlug}/projects/${slug}`);
}

/**
 * Delete the org's demo project (#955). The API only ever touches demo
 * projects; real projects can't be removed through this path.
 */
export async function deleteDemoProjectAction(
  orgSlug: string,
  _prev: DemoActionState,
  _form: FormData,
): Promise<DemoActionState> {
  if (!SLUG_RE.test(orgSlug)) return { error: 'Unknown organization.' };
  const session = await requireSession();
  try {
    await api(`/v1/orgs/${orgSlug}/demo-project`, { method: 'DELETE', session });
  } catch (err) {
    return { error: friendlyError(err, 'delete') };
  }
  revalidatePath(`/orgs/${orgSlug}`, 'layout');
  redirect(`/orgs/${orgSlug}`);
}
