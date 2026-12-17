import { redirect } from 'next/navigation';
import { getPendingMfa, getSession } from '@/lib/session';
import { api, type Session } from '@/lib/api';
import { landingPath, type LandingTarget } from '@/lib/landing';
import { githubInstallErrorMessage } from '@/lib/repo-connection';
import { PreOrgNav } from '@/components/pre-org-nav';
import { CreateOrgForm } from '@/components/create-org-form';
import { createOrgAction } from './orgs/new/actions';
import { ONBOARDING_STEPS, STOCK_LIFECYCLE_TEMPLATES } from '@mergecrew/domain';
import { Nav } from '@/components/landing/nav';
import { Mast } from '@/components/landing/mast';
import { Hero } from '@/components/landing/hero';
import { Stats } from '@/components/landing/stats';
import { Crew } from '@/components/landing/crew';
import { Loop } from '@/components/landing/loop';
import { Surfaces } from '@/components/landing/surfaces';
import { Quickstart } from '@/components/landing/quickstart';
import { Footer } from '@/components/landing/footer';

export default async function RootPage({
  searchParams,
}: {
  searchParams?: Promise<{ github_install_error?: string | string[] }>;
}) {
  const session = await getSession();
  if (!session) {
    // OAuth / magic-link sign-in that still owes the TOTP challenge.
    if (await getPendingMfa()) redirect('/login/mfa');
    return <Landing />;
  }

  // Land where the user left off (#955): the API picks the last org and
  // project they opened, else their most recently active org, else their
  // oldest one, and only ever an org they still belong to.
  const target = await resolveLanding(session);
  // A GitHub App install whose link was missing or not ours comes back
  // here (#873). Show why on the org's home page.
  const installError = githubInstallErrorMessage((await searchParams)?.github_install_error);
  if (target && installError) {
    const org = target.split('/').slice(0, 3).join('/');
    redirect(`${org}?github_install_error=${encodeURIComponent(installError.code)}`);
  }
  if (!target) {
    // No orgs yet but someone invited this address: offer the invitation
    // before the create-org flow.
    const invites = await api<{ items: unknown[] }>('/v1/me/invitations', { session }).catch(() => ({
      items: [] as unknown[],
    }));
    if (invites.items.length > 0) redirect('/account/invitations');
    return <NewOrgFlow />;
  }
  redirect(target);
}

/**
 * Path to land the signed-in user on, or null when they have no org.
 * Falls back to the first org from `/v1/orgs` if the landing endpoint
 * is unavailable (e.g. web deployed ahead of the API).
 */
async function resolveLanding(session: Session): Promise<string | null> {
  const landing = await api<LandingTarget>('/v1/me/landing', { session }).catch(() => null);
  if (landing) return landingPath(landing);
  const orgs = await api<{ items: Array<{ slug: string }> }>('/v1/orgs', { session }).catch(() => ({
    items: [] as Array<{ slug: string }>,
  }));
  return orgs.items[0] ? landingPath({ orgSlug: orgs.items[0].slug, projectSlug: null }) : null;
}

function Landing() {
  return (
    <div className="min-h-screen bg-bg text-ink">
      <Nav />
      <Mast />
      <Hero />
      <Stats />
      <Crew />
      <Loop />
      <Surfaces />
      <Quickstart />
      <Footer />
    </div>
  );
}

function NewOrgFlow() {
  // New projects get the `roster` template (project create, #480).
  const defaultTemplate = STOCK_LIFECYCLE_TEMPLATES.find((t) => t.id === 'roster');
  return (
    <div className="min-h-screen bg-bg text-ink">
      <PreOrgNav />
      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-balance text-3xl font-medium tracking-tight sm:text-4xl">
          You&apos;re in. Let&apos;s set up your first org.
        </h1>
        <p className="mt-3 text-ink-2">
          An organization is your workspace in Mergecrew — it holds your projects, scheduled
          lifecycles, LLM provider keys, and budgets. Every org is isolated at the database level
          (Postgres row-level security), so you can safely run multiple unrelated codebases under
          one account.
        </p>
        <div className="mt-10 border border-hair bg-paper p-6 shadow-card">
          <CreateOrgForm action={createOrgAction} />
        </div>
        <section className="mt-10 border border-accent-soft bg-accent-tint p-5">
          <h2 className="m-0 font-medium">What you get next</h2>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-ink-2">
            <li>
              If you want one, a read-only demo project with a finished multi-agent run and a
              sample change to explore. Tick the box above, or add it later from the empty
              projects page.
            </li>
            <li>
              A setup wizard, {ONBOARDING_STEPS.length} steps from here to your first run:
              <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                {ONBOARDING_STEPS.map((step) => (
                  <li key={step.key}>{step.label}</li>
                ))}
              </ol>
            </li>
            <li>
              <strong className="text-ink">Bring your own runner.</strong> Agents edit and test your
              code on a runner you control: one container on any machine with Docker and outbound
              HTTPS. The wizard shows the command, and your first run waits until the runner checks
              in.
            </li>
            <li>
              {STOCK_LIFECYCLE_TEMPLATES.length} stock lifecycle templates. New projects start on{' '}
              <span className="text-ink">{defaultTemplate?.name ?? 'the full roster'}</span>; switch
              to a simpler Planner → Coder → Reviewer flow from a project&apos;s Lifecycle page.
            </li>
          </ul>
        </section>
        <p className="mt-6 text-xs text-muted">
          Running locally with{' '}
          <code className="font-mono">docker compose up</code>? Demo mode routes every agent step
          through a deterministic stub — no LLM keys needed to see the full loop end-to-end.
        </p>
      </main>
    </div>
  );
}
