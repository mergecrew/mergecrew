'use server';

import { redirect } from 'next/navigation';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { slugify, slugProblem } from '@/lib/slugify';
import { actionFailure, type ActionResult } from '@/lib/action-result';

/**
 * Create-org server action shared by the first-time landing on `/`
 * (zero-orgs branch) and the user-menu-driven `/orgs/new` page. Both
 * routes need the same POST + redirect path; keeping a single action
 * means the redesign at `/` and the lighter `/orgs/new` page can pass
 * the same `action` prop into the shared `<CreateOrgForm>` client
 * component without each page hand-rolling its own.
 *
 * The demo project is opt-in (#955): the form's "Include a demo project"
 * box sends `includeDemo`. When it was ticked and the API seeded one,
 * land in it; otherwise land on the org home, whose empty state walks
 * through setting up the first project (and can still add the demo).
 *
 * Failures (a taken or reserved slug, a missing name) come back as
 * `{ ok: false, error }` so the form shows them inline.
 */
export async function createOrgAction(formData: FormData): Promise<ActionResult> {
  const name = String(formData.get('name') ?? '').trim();
  const slug = slugify(String(formData.get('slug') ?? ''));
  const includeDemo = formData.get('includeDemo') === '1';
  if (!name) return { ok: false, error: 'Enter an organization name.' };
  const problem = slugProblem('org', slug);
  if (problem) return { ok: false, error: problem };
  const session = await requireSession();
  let created: { slug: string };
  try {
    created = await api<{ slug: string }>(`/v1/orgs`, {
      method: 'POST',
      body: JSON.stringify({ name, slug, includeDemo }),
      session,
    });
  } catch (e) {
    return actionFailure(e, "Couldn't create the organization. Try again in a moment.");
  }
  const orgSlug = created?.slug ?? slug;
  if (includeDemo) {
    const projects = await api<{ items: Array<{ slug: string; demo: boolean }> }>(
      `/v1/orgs/${orgSlug}/projects`,
      { session },
    ).catch(() => ({ items: [] as Array<{ slug: string; demo: boolean }> }));
    const demo = projects.items.find((p) => p.demo);
    if (demo) {
      redirect(`/orgs/${orgSlug}/projects/${demo.slug}`);
    }
  }
  redirect(`/orgs/${orgSlug}`);
}
