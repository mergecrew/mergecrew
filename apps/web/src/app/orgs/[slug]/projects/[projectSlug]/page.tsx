import Link from 'next/link';
import { Bot, Mail, Settings as SettingsIcon, Workflow } from 'lucide-react';
import { api, apiOr404 } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card, LinkButton, StatusDot, Chip, PageHead, Tile } from '@/components/ui';
import { OnboardingChecklist } from '@/components/onboarding-checklist';
import { projectChecklist } from '@/lib/project-checklist';
import { DemoProjectTour } from '@/components/demo-project-tour';
import { PromoteDigest, type DigestChangeset } from '@/components/promote-digest';
import type { PromoteRunSnapshot } from './settings/settings-actions';
import { relativeTime, runStatusToDot } from '@/lib/format';
import { revalidatePath } from 'next/cache';
import { PauseRunsControl } from '@/components/pause-runs-control';
import { SpendLimitBanner, type SpendLimitState } from '@/components/spend-limit-banner';
import { RunNowDialog } from '@/components/run-now-dialog';
import { RunNowForm } from '@/components/run-now-button';
import {
  ChangesetList,
  OPEN_CHANGESET_STATUSES,
  countChangesets,
  type ChangesetListResponse,
} from '@/components/changeset-list';
import { formatUsd, runTitleOrFallback, type RunListSummary } from '@/lib/runs-list';
import { projectStatusTile, runNowDisabledReason, type RunReadiness } from '@/lib/run-readiness';
import { promotionConfigured as isPromotionConfigured } from '@/lib/digest-actions';
import {
  approvalInboxHref,
  approvalLabel,
  approvalPrLink,
  type ApprovalLike,
} from '@/lib/approvals';

type Project = {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  demo?: boolean;
  connectedRepo?: {
    repoFullName: string;
    defaultBranch: string;
    basePrBranch?: string | null;
  } | null;
  deployTargets?: Array<{ kind: 'dev' | 'staging' | 'prod' }>;
  runsPausedAt?: string | null;
  runsPauseReason?: string | null;
  runsPausedByUserId?: string | null;
  /** Whether runs can start, and why not. Drives the status, Run now, and the sidebar. */
  readiness?: RunReadiness | null;
};

type Run = {
  id: string;
  status: string;
  scheduledAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  title?: string | null;
  trigger?: string | null;
  outcome?: { text: string } | null;
};

type ApprovalRequest = ApprovalLike & {
  createdAt: string;
};

type Schedule = {
  id: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  lastFiredAt?: string | null;
  lastSkippedAt?: string | null;
} | null;

export default async function ProjectOverview({
  params,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
}) {
  const { slug, projectSlug } = await params;
  const session = await requireSession();

  const [
    project,
    runsRes,
    changesetsRes,
    approvalsRes,
    schedule,
    orgOnboardingRes,
    digestRes,
    orgRes,
    spendLimitRes,
  ] = await Promise.all([
    apiOr404<Project>(`/v1/orgs/${slug}/projects/${projectSlug}`, { session }),
    safe(() =>
      api<{ items: Run[]; summary?: RunListSummary }>(
        `/v1/orgs/${slug}/projects/${projectSlug}/runs?limit=5`,
        { session },
      ),
    ),
    safe(() =>
      // Only the rows this page shows; the API counts the rest.
      api<ChangesetListResponse>(`/v1/orgs/${slug}/projects/${projectSlug}/changesets?limit=5`, {
        session,
      }),
    ),
    safe(() =>
      api<{ items: ApprovalRequest[] }>(`/v1/orgs/${slug}/projects/${projectSlug}/approvals`, {
        session,
      }),
    ),
    safe(() => api<Schedule>(`/v1/orgs/${slug}/projects/${projectSlug}/schedule`, { session })),
    // Org-level wizard state (#455): while it's unfinished and edits
    // this project, the setup checklist links back to the wizard.
    safe(() =>
      api<{ complete: boolean; project?: { slug: string } | null }>(`/v1/orgs/${slug}/onboarding`, {
        session,
      }),
    ),
    // Promote digest (#472). Bundles the ready-to-promote changesets,
    // latest PromoteRun (for conflict surface), and the strategy kind
    // (so the deferred-state branch can short-circuit).
    safe(() =>
      api<{
        changesets: DigestChangeset[];
        latestRun: PromoteRunSnapshot | null;
        strategy: { kind: string } | null;
      }>(`/v1/orgs/${slug}/projects/${projectSlug}/promote-digest`, { session }),
    ),
    // Org-pause state (#625). Surfaces the propagating banner on this
    // page when ops have hit the org-wide kill switch elsewhere.
    safe(() =>
      api<{ runsPausedAt?: string | null; runsPauseReason?: string | null }>(`/v1/orgs/${slug}`, {
        session,
      }),
    ),
    // Org monthly spend limit (#888): banner when it's reached.
    safe(() => api<SpendLimitState>(`/v1/orgs/${slug}/spend-cap`, { session })),
  ]);

  const runs = runsRes?.items ?? [];
  const runSummary = runsRes?.summary;
  const changesets = changesetsRes?.items ?? [];
  const approvals = approvalsRes?.items ?? [];
  const latestRun = runs[0];
  const digest = digestRes;
  const promotionConfigured = isPromotionConfigured(digest?.strategy?.kind);

  const runsPaused = Boolean(project.runsPausedAt);
  const orgPaused = Boolean(orgRes?.runsPausedAt);
  const readiness = project.readiness ?? null;
  // One readiness check (API) drives Run now, the Status tile and the
  // sidebar, so they agree. Without it, fail closed.
  const runnable = readiness?.runnable ?? false;
  const runBlockedReason = readiness
    ? runNowDisabledReason(readiness)
    : 'Run status is unavailable right now.';
  const statusTile = projectStatusTile(readiness, schedule);
  const isDemo = Boolean(project.demo);
  // Demo mode: every run, in every project, returns canned output.
  const demoMode = process.env.MERGECREW_DEMO_MODE === '1';
  // The setup checklist lists every readiness blocker (runner, LLM, repo,
  // dev target, lifecycle), then offers the first run (#874). While the
  // org wizard is unfinished and edits this project, it links back to it.
  const checklist = projectChecklist(readiness, {
    orgSlug: slug,
    projectSlug,
    hasRun: runs.length > 0,
  });
  const wizardHref =
    orgOnboardingRes && !orgOnboardingRes.complete && orgOnboardingRes.project?.slug === projectSlug
      ? `/orgs/${slug}/onboarding`
      : null;

  // Bind the server actions to this project's slug pair so the client
  // component doesn't need to know either.
  const pauseRunsActionBound = async (reason: string | null) => {
    'use server';
    const s = await requireSession();
    try {
      await api(`/v1/orgs/${slug}/projects/${projectSlug}/pause`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
        session: s,
      });
      revalidatePath(`/orgs/${slug}/projects/${projectSlug}`);
      return { ok: true } as const;
    } catch (e: unknown) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) } as const;
    }
  };
  const resumeRunsActionBound = async () => {
    'use server';
    const s = await requireSession();
    try {
      await api(`/v1/orgs/${slug}/projects/${projectSlug}/resume`, {
        method: 'POST',
        body: '{}',
        session: s,
      });
      revalidatePath(`/orgs/${slug}/projects/${projectSlug}`);
      return { ok: true } as const;
    } catch (e: unknown) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) } as const;
    }
  };

  const openChangesetsCount = countChangesets(changesetsRes, changesets, OPEN_CHANGESET_STATUSES);
  const totalChangesets = changesetsRes?.total ?? changesets.length;
  const recentChangesets = changesets.slice(0, 5);

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-9 sm:py-7">
      {isDemo && <DemoProjectTour orgSlug={slug} />}
      <PageHead
        dataTour="project-header"
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: 'Projects', href: `/orgs/${slug}/projects` },
          { label: project.name },
        ]}
        title={project.name}
        meta={
          <div className="flex flex-wrap items-center gap-3">
            {isDemo && <Chip kind="medium">DEMO</Chip>}
            {runsPaused && <Chip kind="high">PAUSED</Chip>}
            {project.connectedRepo && (
              <span className="font-mono text-[12px] text-muted">
                {project.connectedRepo.repoFullName} ·{' '}
                <span className="text-muted-2">
                  {project.connectedRepo.basePrBranch?.trim() ||
                    project.connectedRepo.defaultBranch}
                </span>
              </span>
            )}
            {project.description && (
              <span className="text-[13px] text-ink-2">{project.description}</span>
            )}
          </div>
        }
        actions={
          <>
            {!isDemo && (
              <LinkButton
                href={`/orgs/${slug}/projects/${projectSlug}/tasks`}
                variant="ghost"
                size="sm"
              >
                New task
              </LinkButton>
            )}
            <LinkButton
              href={`/orgs/${slug}/projects/${projectSlug}/digest`}
              variant="ghost"
              size="sm"
            >
              Today&apos;s digest
            </LinkButton>
            {!isDemo && !orgPaused && (
              <PauseRunsControl
                paused={runsPaused}
                pauseAction={pauseRunsActionBound}
                resumeAction={resumeRunsActionBound}
              />
            )}
            {!isDemo && runnable && (
              <RunNowDialog slug={slug} projectSlug={projectSlug} size="sm" />
            )}
            {!isDemo && (
              <RunNowForm
                orgSlug={slug}
                projectSlug={projectSlug}
                disabled={!runnable}
                disabledReason={runBlockedReason ?? undefined}
              />
            )}
          </>
        }
      />

      <div className="space-y-6">
        {isDemo && (
          <Card className="border-energy bg-energy-soft p-5" dataTour="setup-cta">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="font-medium text-energy-deep">This is a read-only demo project</div>
                <p className="text-[13px] text-ink-2">
                  Explore the seeded run, agent steps, and changeset. Set up your own project to
                  start runs on your repo.
                  {demoMode &&
                    ' Demo mode is on, so those runs return canned output too; the wizard says what to change for real work.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Link
                  href={`/orgs/${slug}/projects/${projectSlug}?tour=replay`}
                  className="text-[13px] text-ink-2 underline-offset-[3px] hover:text-accent hover:underline"
                >
                  Replay tour
                </Link>
                <LinkButton href={`/orgs/${slug}/onboarding`} variant="energy">
                  Set up your own project →
                </LinkButton>
              </div>
            </div>
          </Card>
        )}

        {!isDemo && (
          <OnboardingChecklist
            checklist={checklist}
            lastSkippedAt={schedule?.lastSkippedAt ?? null}
            wizardHref={wizardHref}
            runNow={<RunNowForm orgSlug={slug} projectSlug={projectSlug} />}
          />
        )}

        {orgPaused && (
          <div className="border border-energy bg-energy-soft p-4" role="status">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="text-[13.5px] font-medium text-energy-deep">
                  Org-wide pause is active
                </div>
                <p className="mt-1 text-[12.5px] text-energy-deep/80">
                  Paused {relativeTime(orgRes!.runsPausedAt!)}
                  {orgRes!.runsPauseReason ? ` — ${orgRes!.runsPauseReason}` : ''}. Org pause
                  overrides per-project resume; lift it from the org dashboard.
                </p>
              </div>
              <LinkButton href={`/orgs/${slug}`} variant="ghost">
                Open org dashboard
              </LinkButton>
            </div>
          </div>
        )}

        <SpendLimitBanner slug={slug} spendLimit={spendLimitRes} />

        {runsPaused && !orgPaused && (
          <div className="border border-energy bg-energy-soft p-4" role="status">
            <div className="text-[13.5px] font-medium text-energy-deep">
              Runs are paused for this project
            </div>
            <p className="mt-1 text-[12.5px] text-energy-deep/80">
              Paused {relativeTime(project.runsPausedAt!)}
              {project.runsPauseReason ? ` — ${project.runsPauseReason}` : ''}. Scheduled and manual
              runs will not fire until resumed.
            </p>
          </div>
        )}

        {!isDemo && promotionConfigured && digest && (
          // Anchor for the Digests page's Promote link.
          <div id="ready-to-promote" className="scroll-mt-4">
            <PromoteDigest
              orgSlug={slug}
              projectSlug={projectSlug}
              changesets={digest.changesets}
              latestRun={digest.latestRun}
              strategyKind={digest.strategy?.kind ?? null}
              basePrBranch={
                project.connectedRepo?.basePrBranch?.trim() ||
                project.connectedRepo?.defaultBranch ||
                null
              }
            />
          </div>
        )}

        {!isDemo && !promotionConfigured && (
          <Card className="p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="text-[14px] font-medium">Promotion not configured</div>
                <p className="mt-1 text-[12.5px] text-muted">
                  Pick how dev graduates to prod in settings before the daily promote ritual lights
                  up.
                </p>
              </div>
              <LinkButton
                href={`/orgs/${slug}/projects/${projectSlug}/settings`}
                variant="ghost"
                size="sm"
              >
                Configure promotion →
              </LinkButton>
            </div>
          </Card>
        )}

        <section className="grid grid-cols-1 gap-3 md:grid-cols-4">
          <Tile
            k="Latest run"
            v={latestRun ? latestRun.status : '—'}
            n={
              latestRun ? relativeTime(latestRun.startedAt ?? latestRun.scheduledAt) : 'No runs yet'
            }
            dataTour="latest-run"
          />
          <Tile
            k="Pending approvals"
            v={String(approvals.length)}
            n={approvals.length > 0 ? 'awaiting decision' : 'none'}
            energy={approvals.length > 0}
            dataTour="approvals"
          />
          <Tile
            k="Open changesets"
            v={String(openChangesetsCount)}
            n={`${totalChangesets} total`}
          />
          <Tile
            k="Status"
            v={statusTile.value}
            n={statusTile.note}
            accent={statusTile.tone === 'accent'}
            energy={statusTile.tone === 'energy'}
          />
        </section>

        {approvals.length > 0 && (
          <section>
            <div className="mb-3 font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
              Awaiting your decision
            </div>
            <Card>
              <ul className="m-0 list-none p-0">
                {approvals.map((a, i) => {
                  const pr = approvalPrLink(a);
                  const title = a.changeset?.title?.trim();
                  return (
                    <li
                      key={a.id}
                      className={i < approvals.length - 1 ? 'border-b border-hair-2' : ''}
                    >
                      <div className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="min-w-0">
                          <div className="text-[14px] font-medium">
                            {approvalLabel(a.reason, a.details)}
                          </div>
                          {title && (
                            <div className="truncate text-[13px] text-ink-2" title={title}>
                              {title}
                            </div>
                          )}
                          <div className="font-mono text-[11.5px] text-muted">
                            {pr && (
                              <>
                                <a
                                  href={pr.href}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-accent underline-offset-[3px] hover:underline"
                                >
                                  {pr.label} ↗
                                </a>
                                {' · '}
                              </>
                            )}
                            {relativeTime(a.createdAt)}
                          </div>
                        </div>
                        <LinkButton
                          href={approvalInboxHref(slug, a.id)}
                          variant="accent"
                          size="sm"
                          className="shrink-0"
                        >
                          Review
                        </LinkButton>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          </section>
        )}

        <section className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div>
            <div className="mb-3 flex items-center justify-between">
              <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
                Recent runs
              </div>
              <LinkButton
                href={`/orgs/${slug}/projects/${projectSlug}/runs`}
                variant="ghost"
                size="sm"
              >
                All runs
              </LinkButton>
            </div>
            {runSummary && (
              <div className="mb-2 font-mono text-[11.5px] text-muted">
                Spent, all time <b className="text-ink">{formatUsd(runSummary.spentAllTimeUsd)}</b>{' '}
                · this month (UTC){' '}
                <b className="text-ink">{formatUsd(runSummary.spentThisMonthUsd)}</b>
              </div>
            )}
            <Card>
              {runs.length === 0 ? (
                <div className="p-4 text-[13px] text-muted">No runs yet.</div>
              ) : (
                <ul className="m-0 list-none p-0">
                  {runs.map((r, i) => (
                    <li key={r.id} className={i < runs.length - 1 ? 'border-b border-hair-2' : ''}>
                      <Link
                        href={`/orgs/${slug}/projects/${projectSlug}/runs/${r.id}`}
                        className="flex items-center gap-3 px-4 py-3 text-[13px] text-ink no-underline hover:bg-paper-2"
                      >
                        <StatusDot status={runStatusToDot(r.status)} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">{runTitleOrFallback(r)}</div>
                          <div className="truncate font-mono text-[11.5px] text-muted">
                            {r.outcome?.text ?? r.status} ·{' '}
                            {relativeTime(r.startedAt ?? r.scheduledAt)}
                          </div>
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <div data-tour="changesets">
            <div className="mb-3 flex items-center justify-between">
              <div className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
                Recent changesets
              </div>
              <LinkButton
                href={`/orgs/${slug}/projects/${projectSlug}/changesets`}
                variant="ghost"
                size="sm"
              >
                All
              </LinkButton>
            </div>
            <Card>
              {recentChangesets.length === 0 ? (
                <div className="p-4 text-[13px] text-muted">No changesets yet.</div>
              ) : (
                <ChangesetList
                  items={recentChangesets}
                  slug={slug}
                  projectSlug={projectSlug}
                  compact
                />
              )}
            </Card>
          </div>
        </section>

        <section>
          <div className="mb-3 font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
            Manage
          </div>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <NavTile
              href={`/orgs/${slug}/projects/${projectSlug}/lifecycle`}
              title="Lifecycle"
              sub="Workflow graph"
              Icon={Workflow}
              dataTour="manage-lifecycle"
            />
            <NavTile
              href={`/orgs/${slug}/projects/${projectSlug}/agents`}
              title="Agents"
              sub="Roster & models"
              Icon={Bot}
            />
            <NavTile
              href={`/orgs/${slug}/projects/${projectSlug}/digest`}
              title="Digest"
              sub="Today's summary"
              Icon={Mail}
            />
            <NavTile
              href={`/orgs/${slug}/projects/${projectSlug}/settings`}
              title="Settings"
              sub="Repo, deploys, gates"
              Icon={SettingsIcon}
            />
          </div>
        </section>
      </div>
    </main>
  );
}

function NavTile({
  href,
  title,
  sub,
  Icon,
  dataTour,
}: {
  href: string;
  title: string;
  sub: string;
  Icon?: typeof Workflow;
  dataTour?: string;
}) {
  return (
    <Link href={href} data-tour={dataTour} className="no-underline">
      <div className="h-full border border-hair bg-paper p-4 transition-colors hover:border-accent hover:bg-paper-2">
        {Icon && <Icon className="mb-3 h-5 w-5 text-accent" aria-hidden />}
        <div className="text-[14px] font-medium text-ink">{title}</div>
        <div className="mt-[2px] text-[12.5px] text-muted">{sub}</div>
      </div>
    </Link>
  );
}

async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}
