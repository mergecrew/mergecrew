import Link from 'next/link';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card, Label, PageHead } from '@/components/ui';
import { TopBar } from '@/components/shell/topbar';
import { UserMenu } from '@/components/user-menu';
import { InlineLlmStep } from '@/components/onboarding-inline-llm';
import { CreateProjectForm } from '@/components/onboarding/create-project-form';
import { SeedGoalCard } from '@/components/onboarding/seed-goal-card';
import { RealWorkNotice } from '@/components/onboarding/real-work-notice';
import { GitHubInstallError } from '@/components/github-install-error';
import { WizardRow, type WizardRowStatus } from '@/components/onboarding/wizard-row';
import { canReopenStep, wizardRowStates, wizardStepHref } from '@/lib/setup-nav';
import { RunnerStep } from '@/components/onboarding/runner-step';
import { publicApiBaseUrl } from '@/lib/public-url';
import { sentence } from '@/lib/run-readiness';
import {
  UNKNOWN_REPO_CONNECTION,
  realWorkNotice,
  type RepoConnectionStatus,
} from '@/lib/repo-connection';
import { firstRunNotes } from '@/lib/first-run';
import { RepoForm } from '../projects/[projectSlug]/settings/repo-form';
import {
  DeployTargetForm,
  type DeployTargetRow,
} from '../projects/[projectSlug]/settings/deploy-target-form';
import {
  PromotionStrategyForm,
  type PromotionStrategy,
} from '../projects/[projectSlug]/settings/promotion-strategy-form';
import {
  addLlmProviderAction,
  createFirstProjectAction,
  createSeedGoalAndRunAction,
} from './actions';

type StepKey =
  | 'llm_provider'
  | 'runner_profile'
  | 'first_project'
  | 'connected_repo'
  | 'deploy_target'
  | 'promotion_strategy';

interface OnboardingStep {
  key: StepKey;
  label: string;
  status: 'complete' | 'pending';
  actionUrl: string;
  /** Why a configured step is still pending (LLM, runner). */
  blocker?: { code: string; message: string } | null;
}
interface OnboardingState {
  steps: OnboardingStep[];
  complete: boolean;
  /** The project the project steps evaluate; the wizard edits the same one (#872). */
  project?: { slug: string; name: string } | null;
}

// Human-readable why-this-matters lines per step. Kept here rather than
// on the API response because the copy is UI-shaped and changes
// independently of the underlying state computation.
const STEP_HELP: Record<StepKey, string> = {
  llm_provider:
    "Pick a provider (Anthropic, OpenAI, AWS Bedrock, or Ollama) and paste an API key. Saving makes a one-token test call, so a key that doesn't work is caught here rather than in your first run.",
  runner_profile: "Agent steps run on a runner. Until one is connected, runs can't start.",
  first_project:
    'A project is the unit a daily run targets. Each project has its own repo, deploy target, lifecycle, and changeset list.',
  connected_repo:
    "Mergecrew opens its PRs here. Install this server's GitHub App on the repo, then pick it from the list.",
  deploy_target:
    "Where merged PRs land. Most teams already have CI/CD wired up — paste the URL it deploys to and we're done. To have Mergecrew follow or start a GitHub Actions workflow instead, switch in project settings later; other adapters depend on what this instance allows.",
  promotion_strategy:
    'How does dev graduate to prod? Pick the shape that matches your existing pipeline. The cookbook has a worked example for each — link beside every option.',
};

interface ProjectListItem {
  slug: string;
  demo: boolean;
}

interface ProjectDetail {
  slug: string;
  demo: boolean;
  connectedRepo: {
    repoFullName: string;
    defaultBranch: string;
    installationId: string;
    repoId: string;
    basePrBranch: string | null;
  } | null;
}

interface AvailableRepo {
  repoId: string;
  repoFullName: string;
  defaultBranch: string;
  private: boolean;
}

async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

export default async function OnboardingPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const sp = (await searchParams) ?? {};
  const installedInstallationId =
    sp.from === 'github_install' && typeof sp.installation_id === 'string'
      ? sp.installation_id
      : null;
  const session = await requireSession();
  // Same switch as the top bar's DEMO MODE pill.
  const demoMode = process.env.MERGECREW_DEMO_MODE === '1';
  const [state, projects, repoConnection] = await Promise.all([
    api<OnboardingState>(`/v1/orgs/${slug}/onboarding`, { session }),
    api<{ items: ProjectListItem[] }>(`/v1/orgs/${slug}/projects`, { session }).catch(() => ({
      items: [] as ProjectListItem[],
    })),
    // Whether this instance has a GitHub App, and whether a repo may be
    // typed in by hand (#873).
    safe(() => api<RepoConnectionStatus>('/v1/integrations/github/status', { session })),
  ]);
  const repoStatus = repoConnection ?? UNKNOWN_REPO_CONNECTION;
  const notice = realWorkNotice({ demoMode, status: repoStatus });

  const demoProject = projects.items.find((p) => p.demo) ?? null;
  // Edit the project the onboarding state evaluates (#872): with two or
  // more projects, any other choice would save into a project the steps
  // don't look at, and the step would never complete.
  const projectSlug = state.project?.slug ?? null;
  const runnerStep = state.steps.find((s) => s.key === 'runner_profile');
  const [runnerProfile, apiUrl] =
    runnerStep?.status === 'pending'
      ? await Promise.all([
          safe(() =>
            api<{ isTrustedForInstanceBuiltin: boolean }>(`/v1/orgs/${slug}/runner-profile`, {
              session,
            }),
          ),
          publicApiBaseUrl(),
        ])
      : [null, ''];

  // Fan-out for the active project's downstream data. Done in parallel
  // so the wizard renders without waterfall latency once a project
  // exists. Stock templates are fetched whenever a project exists; the
  // installation-repos endpoint only when we have an installation id
  // (either from the GitHub round-trip query or from a saved connected
  // repo).
  const [projectDetail, deployTargetsRes, promotionStrategy] = projectSlug
    ? await Promise.all([
        safe(() => api<ProjectDetail>(`/v1/orgs/${slug}/projects/${projectSlug}`, { session })),
        safe(() =>
          api<{ items: DeployTargetRow[] }>(
            `/v1/orgs/${slug}/projects/${projectSlug}/deploy-targets`,
            { session },
          ),
        ),
        safe(() =>
          api<PromotionStrategy | null>(
            `/v1/orgs/${slug}/projects/${projectSlug}/promotion-strategy`,
            { session },
          ),
        ),
      ])
    : [null, null, null];

  // What the first run will do, from the project's own settings (cap,
  // agents, schedule), shown on the first-task card.
  const firstRun =
    state.complete && projectSlug
      ? await Promise.all([
          safe(() =>
            api<{ budgetProfiles: Array<{ name: string; runUsd: number | null }> }>(
              `/v1/orgs/${slug}/projects/${projectSlug}/runs/options`,
              { session },
            ),
          ),
          safe(() =>
            api<{ name?: string | null; parsed?: { agents?: Record<string, unknown> } | null }>(
              `/v1/orgs/${slug}/projects/${projectSlug}/lifecycle`,
              { session },
            ),
          ),
          safe(() =>
            api<{ cron: string; timezone: string; enabled: boolean } | null>(
              `/v1/orgs/${slug}/projects/${projectSlug}/schedule`,
              { session },
            ),
          ),
        ]).then(([options, lifecycle, schedule]) =>
          firstRunNotes({
            demoMode,
            runCapUsd: options?.budgetProfiles.find((p) => p.name === 'default')?.runUsd ?? null,
            agentCount: lifecycle?.parsed?.agents
              ? Object.keys(lifecycle.parsed.agents).length
              : null,
            lifecycleName: lifecycle?.name ?? null,
            schedule: schedule ?? null,
          }),
        )
      : [];

  const connectedRepo = projectDetail?.connectedRepo ?? null;
  const deployTargets = deployTargetsRes?.items ?? [];

  const lookupInstallationId = installedInstallationId ?? connectedRepo?.installationId ?? null;
  let availableRepos: AvailableRepo[] = [];
  if (projectSlug && lookupInstallationId) {
    const r = await safe(() =>
      api<{ items: AvailableRepo[] }>(
        `/v1/orgs/${slug}/projects/${projectSlug}/installation-repos/${encodeURIComponent(lookupInstallationId)}`,
        { session },
      ),
    );
    availableRepos = r?.items ?? [];
  }

  // Rows show their real state (#879): finished rows stay finished and
  // can be reopened with `?step=<key>`; the next pending one is open.
  const requestedStep = typeof sp.step === 'string' ? sp.step : null;
  const rowStates = wizardRowStates(state.steps, {
    requestedStep,
    hasProject: Boolean(projectSlug),
  });
  const rowStatus = (i: number): WizardRowStatus => rowStates[i]!;
  const activeIndex = state.steps.findIndex((s) => s.status === 'pending');

  const completedCount = state.steps.filter((s) => s.status === 'complete').length;
  const totalCount = state.steps.length;
  const activeLabel =
    activeIndex === -1
      ? 'Complete'
      : `${completedCount} of ${totalCount} · ${state.steps[activeIndex]?.label ?? ''}`;

  return (
    <div className="min-h-screen bg-bg text-ink">
      <TopBar orgSlug={slug} demoMode={demoMode} userMenu={<UserMenu currentOrgSlug={slug} />} />
      <main className="mx-auto max-w-[860px] px-4 py-5 sm:px-9 sm:py-9">
        <PageHead
          crumb={[{ label: slug, href: `/orgs/${slug}` }, { label: 'Onboarding' }]}
          title="Set up your project"
          meta={
            <span className="font-mono text-[12.5px] text-muted">
              mergecrew&apos;s agents work on your repo on a schedule: they pick what to work on,
              scope it, implement it, test it and deploy it to dev, and you approve what reaches
              production. The {totalCount} steps below give them a model, a runner and a repo to
              work in.
            </span>
          }
          actions={<Label accent>{activeLabel}</Label>}
        />

        <GitHubInstallError code={sp.github_install_error} />
        {notice && <RealWorkNotice notice={notice} />}

        {state.complete && projectSlug && (
          <div className="mb-6">
            <SeedGoalCard
              orgSlug={slug}
              projectSlug={projectSlug}
              action={createSeedGoalAndRunAction}
              notes={firstRun}
              demoMode={demoMode}
            />
          </div>
        )}
        {state.complete && !projectSlug && (
          <Card className="mb-6 border-positive bg-positive-soft p-5">
            <div className="font-medium text-positive-deep">You&apos;re all set</div>
            <p className="mt-1 text-[13.5px] text-ink-2">
              Setup complete.{' '}
              <Link
                href={`/orgs/${slug}/projects`}
                className="text-ink underline-offset-[3px] hover:text-accent hover:underline"
              >
                Open your projects
              </Link>{' '}
              to trigger a run.
            </p>
          </Card>
        )}

        <ol className="space-y-3 list-none p-0 m-0">
          {state.steps.map((step, i) => {
            const status = rowStatus(i);
            const projectStep =
              step.key === 'connected_repo' ||
              step.key === 'deploy_target' ||
              step.key === 'promotion_strategy';
            const description =
              status !== 'active'
                ? undefined
                : projectStep && state.project
                  ? `${STEP_HELP[step.key]} This is for the project “${state.project.name}”.`
                  : STEP_HELP[step.key];
            let body: React.ReactNode = null;
            if (status === 'active') {
              switch (step.key) {
                case 'llm_provider':
                  body = (
                    <div className="space-y-3">
                      {step.blocker && (
                        <p className="m-0 border border-energy bg-energy-soft px-3 py-2 text-[13px] text-energy-deep">
                          {sentence(step.blocker.message)}.
                        </p>
                      )}
                      <InlineLlmStep orgSlug={slug} action={addLlmProviderAction} />
                    </div>
                  );
                  break;
                case 'runner_profile':
                  // New orgs bring their own runner (#868). The picker
                  // itself has its own page; `actionUrl` carries
                  // `returnTo` back to this wizard.
                  body =
                    step.status === 'complete' ? (
                      <p className="m-0 text-[13.5px] text-ink-2">
                        A runner is connected.{' '}
                        <Link
                          href={step.actionUrl}
                          className="text-accent underline-offset-[3px] hover:underline"
                        >
                          Change it on the runner profile →
                        </Link>
                      </p>
                    ) : (
                      <RunnerStep
                        orgSlug={slug}
                        actionUrl={step.actionUrl}
                        blocker={step.blocker ?? null}
                        builtinAvailable={runnerProfile?.isTrustedForInstanceBuiltin ?? false}
                        apiUrl={apiUrl}
                      />
                    );
                  break;
                case 'first_project':
                  body = <CreateProjectForm orgSlug={slug} action={createFirstProjectAction} />;
                  break;
                case 'connected_repo':
                  body = projectSlug ? (
                    <RepoForm
                      slug={slug}
                      projectSlug={projectSlug}
                      initial={connectedRepo}
                      installedInstallationId={installedInstallationId}
                      availableRepos={availableRepos}
                      installFrom="wizard"
                      connection={repoStatus}
                    />
                  ) : (
                    <BlockedBecauseNoProject />
                  );
                  break;
                case 'deploy_target':
                  body = projectSlug ? (
                    <DeployTargetForm
                      slug={slug}
                      projectSlug={projectSlug}
                      initial={deployTargets}
                      kinds={['dev']}
                      installFrom="wizard"
                      baseBranch={
                        connectedRepo?.basePrBranch?.trim() || connectedRepo?.defaultBranch
                      }
                    />
                  ) : (
                    <BlockedBecauseNoProject />
                  );
                  break;
                case 'promotion_strategy':
                  body = projectSlug ? (
                    <PromotionStrategyForm
                      slug={slug}
                      projectSlug={projectSlug}
                      orgSlug={slug}
                      initial={promotionStrategy}
                      defaultReleaseBranch={
                        connectedRepo?.basePrBranch?.trim() || connectedRepo?.defaultBranch
                      }
                    />
                  ) : (
                    <BlockedBecauseNoProject />
                  );
                  break;
              }
            }
            return (
              <WizardRow
                key={step.key}
                index={i}
                label={step.label}
                status={status}
                done={step.status === 'complete'}
                description={description}
                editHref={canReopenStep(step.key) ? wizardStepHref(slug, step.key) : undefined}
                closeHref={`/orgs/${slug}/onboarding`}
              >
                {body}
              </WizardRow>
            );
          })}
        </ol>

        {demoProject && !state.complete && (
          <div className="mt-6 text-center text-sm">
            <Link
              href={`/orgs/${slug}/projects/${demoProject.slug}`}
              className="text-ink-2 underline-offset-[3px] hover:text-accent hover:underline"
            >
              Or skip for now — explore the demo project →
            </Link>
          </div>
        )}
      </main>
    </div>
  );
}

function BlockedBecauseNoProject() {
  return (
    <p className="border border-dashed border-hair p-3 text-[13px] text-ink-2">
      Finish the project-creation step first; this step targets the project you create.
    </p>
  );
}
