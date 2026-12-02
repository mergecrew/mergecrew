'use server';

import { redirect } from 'next/navigation';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';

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
 */
export async function createOrgAction(formData: FormData): Promise<void> {
  const name = String(formData.get('name') ?? '').trim();
  const slug = String(formData.get('slug') ?? '').trim();
  const includeDemo = formData.get('includeDemo') === '1';
  if (!name || !slug) return;
  const session = await requireSession();
  await api(`/v1/orgs`, {
    method: 'POST',
    body: JSON.stringify({ name, slug, includeDemo }),
    session,
  });
  if (includeDemo) {
    const projects = await api<{ items: Array<{ slug: string; demo: boolean }> }>(
      `/v1/orgs/${slug}/projects`,
      { session },
    ).catch(() => ({ items: [] as Array<{ slug: string; demo: boolean }> }));
    const demo = projects.items.find((p) => p.demo);
    if (demo) {
      redirect(`/orgs/${slug}/projects/${demo.slug}`);
    }
  }
  redirect(`/orgs/${slug}`);
}
