import { redirect } from 'next/navigation';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card } from '@/components/ui';
import { CreateProjectForm } from '@/components/onboarding/create-project-form';
import { ContinueSetupBanner } from '@/components/onboarding/continue-setup-banner';
import { safeReturnTo } from '@/lib/return-to';
import { slugify, slugProblem } from '@/lib/slugify';
import { actionFailure, type ActionResult } from '@/lib/action-result';

async function createAction(formData: FormData): Promise<ActionResult> {
  'use server';
  const slug = String(formData.get('orgSlug') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const projectSlug = slugify(String(formData.get('slug') ?? ''));
  if (!name) return { ok: false, error: 'Enter a project name.' };
  const problem = slugProblem('project', projectSlug);
  if (problem) return { ok: false, error: problem };
  const session = await requireSession();
  try {
    await api(`/v1/orgs/${slug}/projects`, {
      method: 'POST',
      body: JSON.stringify({ name, slug: projectSlug }),
      session,
    });
  } catch (e) {
    return actionFailure(e, "Couldn't create the project. Try again in a moment.");
  }
  // Came from the setup wizard: go back so the next step (connect a
  // repo) opens inline instead of dropping the operator on the project page.
  const returnTo = safeReturnTo(formData.get('returnTo'), slug);
  redirect(returnTo ?? `/orgs/${slug}/projects/${projectSlug}`);
}

export default async function NewProjectPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const returnTo = safeReturnTo(((await searchParams) ?? {}).returnTo, slug);
  return (
    <main className="mx-auto max-w-xl p-6 space-y-6">
      <h1 className="text-xl font-semibold">Create a project</h1>
      {returnTo && (
        <ContinueSetupBanner href={returnTo}>
          You came here from the setup wizard. Creating the project takes you back to the next step.
        </ContinueSetupBanner>
      )}
      <Card>
        <CreateProjectForm
          orgSlug={slug}
          action={createAction}
          submitLabel="Create"
          returnTo={returnTo}
        />
      </Card>
      <div className="space-y-2 text-sm text-muted">
        <p>
          A new project can&apos;t run yet: no scheduled run or Run now starts until it&apos;s set
          up. You can look around its dashboard, lifecycle and agents right away.
        </p>
        <p>
          To turn runs on, connect a GitHub repository and add a dev deploy target from the
          project&apos;s settings (<span className="font-mono text-ink-2">Repository</span> and{' '}
          <span className="font-mono text-ink-2">Deploy targets</span>). The organization also needs
          a runner and an LLM provider. The project overview lists whatever is still missing and
          links to each one.
        </p>
      </div>
    </main>
  );
}
