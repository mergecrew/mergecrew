import Link from 'next/link';
import type { ComponentType } from 'react';
import {
  CircleCheck,
  CircleDot,
  CircleX,
  ClipboardList,
  CodeXml,
  Eye,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Rocket,
  Server,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import { api, apiOr404, type Session } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { hasRole } from '@/lib/role';
import { Card, Chip, PageHead, LinkButton, ExternalLinkButton, Label } from '@/components/ui';
import { LocalTime } from '@/components/local-time';
import { MarkdownLite } from '@/components/markdown-lite';
import { ChangesetStatusChip, changesetTitle } from '@/components/changeset-list';
import { prLinkFor, safeVcsUrl } from '@/lib/pr-links';
import { formatUsd, plural, prFileUrl, statusView } from '@/lib/changeset-view';
import { canRollBack } from '@/lib/digest-actions';
import { RollbackButton } from './rollback-button';
import { BlockedActions } from './blocked-actions';
import { BlockedChangesetPanel } from '@/components/blocked-changeset';
import {
  blockedActions,
  blockedView,
  guardrailSettingsHref,
  raisedLimits,
  type BlockedPatch,
  type BlockedReason,
} from '@/lib/blocked-changeset';

interface CiCheck {
  name: string;
  workflowName: string | null;
  status: string;
  conclusion: string | null;
  url: string | null;
}

interface StoryEvent {
  kind: string;
  at: string | null;
  title: string;
  detail?: string | null;
  body?: string | null;
  agent?: string;
  costUsd?: number;
  round?: number;
  verdict?: 'approve' | 'request_changes' | null;
  requestedChanges?: string[];
  sha?: string | null;
  url?: string | null;
  ci?: { state: string; checks: CiCheck[] } | null;
}

/** The detail endpoint's response. Story fields are optional so an older API still renders. */
interface ChangesetDetail {
  id: string;
  title?: string | null;
  status: string;
  branch?: string | null;
  prNumber?: number | null;
  prUrl?: string | null;
  revertPrNumber?: number | null;
  revertPrUrl?: string | null;
  dropRevertPrUrl?: string | null;
  isDryRun?: boolean;
  blockedReason?: unknown;
  droppedAt?: string | null;
  whyParagraph?: string | null;
  riskChip?: string | null;
  estimatedUsd?: string | number | null;
  createdAt?: string;
  updatedAt: string;
  agentReview?: { verdict: 'approve' | 'request_changes'; flippedToReady: boolean; at: string | null } | null;
  displayStatus?: string | null;
  summary?: string | null;
  task?: string | null;
  taskHeadline?: string | null;
  plan?: string | null;
  coderReport?: string | null;
  prBody?: string | null;
  costUsd?: number | null;
  costByAgent?: { agent: string; usd: number; steps: number }[];
  filesChanged?: number | null;
  additions?: number | null;
  deletions?: number | null;
  linesChanged?: number | null;
  files?: { path: string; additions: number; deletions: number; changeType: string }[];
  commits?: { sha: string; headline: string; url: string | null }[];
  pr?: {
    title?: string | null;
    state?: string;
    isDraft?: boolean;
    mergedAt?: string | null;
    baseBranch?: string | null;
    ci?: { state: string; checks: CiCheck[] } | null;
  } | null;
  prUnavailable?: boolean;
  timeline?: StoryEvent[];
  runs?: { id: string; status: string; startedAt: string | null; finishedAt: string | null }[];
}

/**
 * The blocked-changeset panel: why, the kept diff and (admins) the
 * actions. Fetches the kept patch and the project's current limits only
 * for admins.
 */
async function BlockedSection({
  cs,
  slug,
  projectSlug,
  isAdmin,
  session,
}: {
  cs: ChangesetDetail;
  slug: string;
  projectSlug: string;
  isAdmin: boolean;
  session: Session;
}) {
  const reason = (cs.blockedReason ?? null) as BlockedReason | null;
  const view = blockedView(reason);
  const dismissed = !!cs.droppedAt;
  const base = `/v1/orgs/${slug}/projects/${projectSlug}`;
  const [patch, project] =
    isAdmin && !dismissed
      ? await Promise.all([
          view.kind === 'denied_path' || view.patchKept
            ? api<BlockedPatch>(`${base}/changesets/${cs.id}/blocked/patch`, { session }).catch(
                () => null,
              )
            : Promise.resolve(null),
          view.kind === 'size'
            ? api<{ maxFilesChanged?: number; maxLinesChanged?: number }>(base, { session }).catch(
                () => null,
              )
            : Promise.resolve(null),
        ])
      : [null, null];
  const actions = blockedActions({
    isAdmin,
    dismissed,
    reason,
    hasTask: !!cs.task,
    patch,
    currentLimits: project,
  });
  return (
    <BlockedChangesetPanel
      view={view}
      patch={patch}
      isAdmin={isAdmin}
      dismissed={dismissed}
      actions={
        actions.length > 0 ? (
          <BlockedActions
            slug={slug}
            projectSlug={projectSlug}
            csId={cs.id}
            actions={actions}
            limits={raisedLimits(reason, project)}
            settingsHref={guardrailSettingsHref(slug, projectSlug, view.settingsAnchor)}
            deniedPathsTouched={view.deniedHits.map((h) => h.path)}
          />
        ) : null
      }
    />
  );
}

function Section({
  id,
  title,
  hint,
  children,
}: {
  id: string;
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id}>
      <Card className="p-4 sm:p-5">
        <h2 id={id} className="m-0 text-[16px] font-medium tracking-[-0.01em] text-ink">
          {title}
        </h2>
        {hint && <p className="m-0 mt-1 text-[12.5px] text-muted">{hint}</p>}
        <div className="mt-3">{children}</div>
      </Card>
    </section>
  );
}

function Expandable({ summary, children }: { summary: string; children: React.ReactNode }) {
  return (
    <details className="group mt-3 border border-hair bg-paper-2">
      <summary className="cursor-pointer select-none px-3 py-2 text-[13px] font-medium text-accent hover:text-accent-deep">
        {summary}
      </summary>
      <div className="max-h-[480px] overflow-y-auto border-t border-hair px-3 py-3">{children}</div>
    </details>
  );
}

const EVENT_ICONS: Record<string, { Icon: ComponentType<{ className?: string }>; tone: string }> = {
  planned: { Icon: ClipboardList, tone: 'text-accent' },
  coded: { Icon: CodeXml, tone: 'text-accent' },
  commit: { Icon: GitCommitHorizontal, tone: 'text-ink-2' },
  pr_opened: { Icon: GitPullRequest, tone: 'text-accent' },
  ready_for_review: { Icon: Eye, tone: 'text-accent' },
  deployed: { Icon: Server, tone: 'text-ink-2' },
  loop_exhausted: { Icon: TriangleAlert, tone: 'text-energy-deep' },
  branch_update: { Icon: GitMerge, tone: 'text-accent' },
  step_failed: { Icon: TriangleAlert, tone: 'text-energy-deep' },
  merged: { Icon: GitMerge, tone: 'text-positive-deep' },
  closed: { Icon: CircleX, tone: 'text-ink-2' },
  promoted: { Icon: Rocket, tone: 'text-positive-deep' },
  rolled_back: { Icon: Undo2, tone: 'text-ink-2' },
  dropped: { Icon: Undo2, tone: 'text-ink-2' },
};

function eventIcon(e: StoryEvent) {
  if (e.kind === 'reviewed') {
    return e.verdict === 'approve'
      ? { Icon: CircleCheck, tone: 'text-positive-deep' }
      : e.verdict === 'request_changes'
        ? { Icon: CircleX, tone: 'text-energy-deep' }
        : { Icon: Eye, tone: 'text-ink-2' };
  }
  if (e.kind === 'ci') {
    return e.ci?.state === 'passing'
      ? { Icon: CircleCheck, tone: 'text-positive-deep' }
      : e.ci?.state === 'failing'
        ? { Icon: CircleX, tone: 'text-energy-deep' }
        : { Icon: CircleDot, tone: 'text-warn' };
  }
  return EVENT_ICONS[e.kind] ?? { Icon: CircleDot, tone: 'text-muted' };
}

function checkLabel(c: CiCheck): string {
  const name = c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
  const result = c.status !== 'completed' ? 'running' : (c.conclusion ?? 'done').replace(/_/g, ' ');
  return `${name}: ${result}`;
}

function Timeline({ events }: { events: StoryEvent[] }) {
  return (
    <ol className="m-0 list-none p-0">
      {events.map((e, i) => {
        const { Icon, tone } = eventIcon(e);
        const cost = formatUsd(e.costUsd);
        const url = safeVcsUrl(e.url);
        return (
          <li key={i} className="relative flex gap-3 pb-5 last:pb-0">
            {i < events.length - 1 && (
              <span aria-hidden className="absolute bottom-0 left-[11px] top-7 w-px bg-hair-strong" />
            )}
            <span
              aria-hidden
              className={`relative z-1 mt-[2px] flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-hair bg-paper ${tone}`}
            >
              <Icon className="h-[14px] w-[14px]" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-[14px] font-medium text-ink">
                  {url ? (
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-ink underline decoration-dotted hover:text-accent-deep"
                    >
                      {e.title} ↗
                    </a>
                  ) : (
                    e.title
                  )}
                </span>
                {e.at && <LocalTime value={e.at} format="datetime" className="font-mono text-[11.5px] text-muted" />}
                {cost && (
                  <span className="font-mono text-[11.5px] text-ink-2" title={`${e.agent ?? 'Agent'} cost for this step`}>
                    {cost}
                  </span>
                )}
              </div>
              {e.detail && (
                <p className="m-0 mt-1 wrap-break-word text-[13px] leading-[1.55] text-ink-2">
                  {e.detail}
                </p>
              )}
              {e.requestedChanges && e.requestedChanges.length > 0 && (
                <div className="mt-2 border-l-2 border-energy pl-3">
                  <div className="text-[12px] font-medium text-energy-deep">
                    Asked for {plural(e.requestedChanges.length, 'change')}:
                  </div>
                  <ul className="m-0 mt-1 list-disc space-y-1 pl-4 text-[12.5px] leading-normal text-ink-2">
                    {e.requestedChanges.map((c, j) => (
                      <li key={j} className="wrap-break-word">
                        {c}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {e.kind === 'ci' && e.ci && e.ci.checks.length > 0 && (
                <ul className="m-0 mt-1 list-none space-y-[2px] p-0 font-mono text-[12px] text-ink-2">
                  {e.ci.checks.map((c, j) => {
                    const href = safeVcsUrl(c.url);
                    return (
                      <li key={j} className="wrap-break-word">
                        {href ? (
                          <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline decoration-dotted">
                            {checkLabel(c)} ↗
                          </a>
                        ) : (
                          checkLabel(c)
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {e.body && e.body.length > (e.detail?.length ?? 0) + 20 && (
                <Expandable
                  summary={
                    e.kind === 'planned'
                      ? 'Read the full plan'
                      : e.kind === 'reviewed'
                        ? "Read the reviewer's reasoning"
                        : 'Read the full report'
                  }
                >
                  <MarkdownLite text={e.body} />
                </Expandable>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default async function ChangesetDetail({
  params,
}: {
  params: Promise<{ slug: string; projectSlug: string; csId: string }>;
}) {
  const { slug, projectSlug, csId } = await params;
  const session = await requireSession();
  const cs = await apiOr404<ChangesetDetail>(
    `/v1/orgs/${slug}/projects/${projectSlug}/changesets/${csId}`,
    { session },
  );
  const isAdmin = await hasRole(slug, session, 'admin');
  const canRollback = isAdmin && canRollBack(cs);
  // Only https links on the VCS host are rendered (never a raw stored string).
  const pr = prLinkFor(cs.prUrl, cs.prNumber);
  const revertPr = prLinkFor(cs.revertPrUrl, cs.revertPrNumber);
  const dropRevertPr = prLinkFor(cs.dropRevertPrUrl);
  const status = statusView(cs);
  const title = changesetTitle(cs);
  const files = cs.files ?? [];
  const timeline = cs.timeline ?? [];
  const runs = cs.runs ?? [];
  const cost = formatUsd(cs.costUsd ?? cs.estimatedUsd);
  const projectBase = `/orgs/${slug}/projects/${projectSlug}`;

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-9 sm:py-7">
      <PageHead
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: projectSlug, href: projectBase },
          { label: 'Changesets', href: `${projectBase}/changesets` },
          { label: cs.prNumber ? `#${cs.prNumber}` : cs.id.slice(0, 8) },
        ]}
        title={title}
        meta={
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 font-mono text-[12px] text-muted">
              <ChangesetStatusChip row={cs} />
              {cs.isDryRun && <Chip kind="medium">DRY RUN</Chip>}
              {pr && (
                <a
                  href={pr.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline decoration-dotted hover:text-accent-deep"
                >
                  {pr.label} ↗
                </a>
              )}
              {cs.branch && (
                <span className="break-all">
                  branch <code className="text-ink">{cs.branch}</code>
                  {cs.pr?.baseBranch && (
                    <>
                      {' '}
                      → <code className="text-ink">{cs.pr.baseBranch}</code>
                    </>
                  )}
                </span>
              )}
              {revertPr && (
                <a
                  href={revertPr.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline decoration-dotted hover:text-accent-deep"
                >
                  revert {revertPr.label} ↗
                </a>
              )}
            </div>
            <p className="text-[13px] text-ink-2">{status.explain}</p>
            {/* In the meta block, not PageHead's actions slot, so the title keeps the full width on phones. */}
            {(pr || canRollback || cs.prNumber) && (
              <div className="flex flex-wrap items-center gap-[10px] pt-1">
                {pr && (
                  <ExternalLinkButton href={pr.href} variant="accent" size="sm">
                    Open {pr.label} ↗
                  </ExternalLinkButton>
                )}
                {canRollback && <RollbackButton slug={slug} projectSlug={projectSlug} csId={csId} />}
                {cs.prNumber && (
                  <LinkButton href={`${projectBase}/changesets/${csId}/diff`} variant="ghost" size="sm">
                    View diff
                  </LinkButton>
                )}
              </div>
            )}
          </div>
        }
      />

      <div className="space-y-4">
        {revertPr && (
          <div className="border border-ink bg-ink p-3 text-[13.5px] text-paper">
            <strong>Rolled back via revert PR.</strong>{' '}
            <a
              href={revertPr.href}
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-dotted hover:text-accent-soft"
            >
              {revertPr.number != null ? `#${revertPr.number}` : 'Open'} →
            </a>
          </div>
        )}
        {dropRevertPr && (
          <div className="border border-hair-strong bg-paper-2 p-3 text-[13.5px] text-ink">
            <strong>Dropped from promotion.</strong> Merge the revert PR to remove it from the base
            branch:{' '}
            <a
              href={dropRevertPr.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent underline decoration-dotted hover:text-accent-deep"
            >
              {dropRevertPr.label} ↗
            </a>
          </div>
        )}
        {cs.isDryRun && (
          <div className="border border-warn bg-warn/20 p-4 text-[13.5px] text-ink">
            <strong>This changeset was produced in dry-run mode.</strong> The agent ran, generated
            the diff, and recorded the changeset — but the runner skipped <code>git push</code>,
            PR creation, and deploy. Turn off dry-run in project settings to ship the next run for
            real.
          </div>
        )}
        {cs.status === 'blocked' && (
          <BlockedSection
            cs={cs}
            slug={slug}
            projectSlug={projectSlug}
            isAdmin={isAdmin}
            session={session}
          />
        )}

        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="min-w-0 space-y-4">
            <Section id="asked" title="What was asked">
              {cs.task ? (
                <MarkdownLite text={cs.task} />
              ) : cs.whyParagraph ? (
                <p className="m-0 whitespace-pre-wrap text-[13.5px] leading-[1.6] text-ink-2">{cs.whyParagraph}</p>
              ) : (
                <p className="m-0 text-[13.5px] text-muted">
                  No task was recorded for this run, so the Planner chose the work itself.
                  {cs.plan ? ' Its plan is under “What changed”.' : ''}
                </p>
              )}
            </Section>

            <Section id="changed" title="What changed">
              {cs.summary ? (
                <p className="m-0 text-[14px] leading-[1.6] text-ink">{cs.summary}</p>
              ) : (
                <p className="m-0 text-[13.5px] text-muted">No summary was recorded for this change.</p>
              )}

              {cs.prBody && (
                <Expandable summary="Read the pull request description">
                  <MarkdownLite text={cs.prBody} />
                </Expandable>
              )}
              {cs.coderReport && (
                <Expandable summary="Read the Coder's full report">
                  <MarkdownLite text={cs.coderReport} />
                </Expandable>
              )}
              {cs.plan && (
                <Expandable summary="Read the Planner's plan">
                  <MarkdownLite text={cs.plan} />
                </Expandable>
              )}

              <div className="mt-4">
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                  <Label>Files changed</Label>
                  {cs.additions != null && cs.deletions != null ? (
                    <span className="font-mono text-[12px] text-ink-2">
                      {cs.filesChanged != null && `${plural(cs.filesChanged, 'file')} · `}
                      <span className="text-positive-deep">+{cs.additions}</span>{' '}
                      <span className="text-energy-deep">−{cs.deletions}</span>
                    </span>
                  ) : cs.filesChanged != null ? (
                    <span className="font-mono text-[12px] text-ink-2">
                      {plural(cs.filesChanged, 'file')}
                      {cs.linesChanged != null && ` · ${plural(cs.linesChanged, 'line')} changed`}
                    </span>
                  ) : null}
                </div>
                {files.length > 0 ? (
                  <ul className="m-0 list-none divide-y divide-hair-2 border border-hair p-0">
                    {files.map((f) => {
                      const href = prFileUrl(cs.prUrl, f.path);
                      return (
                        <li key={f.path} className="flex items-center gap-3 px-3 py-2 font-mono text-[12.5px]">
                          <span className="min-w-0 flex-1 break-all">
                            {href ? (
                              <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-ink underline decoration-dotted hover:text-accent-deep"
                              >
                                {f.path}
                              </a>
                            ) : (
                              <span className="text-ink">{f.path}</span>
                            )}
                            {f.changeType !== 'modified' && (
                              <span className="ml-2 text-[11px] uppercase tracking-[0.06em] text-muted">
                                {f.changeType}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 whitespace-nowrap">
                            <span className="text-positive-deep">+{f.additions}</span>{' '}
                            <span className="text-energy-deep">−{f.deletions}</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="m-0 text-[13px] text-muted">
                    {cs.prUnavailable
                      ? "Couldn't load the file list from GitHub right now. Open the pull request to see it."
                      : cs.prNumber
                        ? 'No file list available.'
                        : 'No pull request was opened, so there is no file list.'}
                  </p>
                )}
              </div>
            </Section>

            <Section
              id="how"
              title="How it went"
              hint="From plan to merge, with what each agent spent along the way."
            >
              {timeline.length > 0 ? (
                <Timeline events={timeline} />
              ) : (
                <p className="m-0 text-[13px] text-muted">No steps were recorded for this changeset.</p>
              )}
            </Section>
          </div>

          <aside className="min-w-0 space-y-4" aria-label="Changeset facts">
            <Card className="p-4 sm:p-5">
              <Label className="mb-2 block">Cost</Label>
              <div className="font-mono text-[22px] text-ink">{cost ?? '$0.00'}</div>
              {cs.costByAgent && cs.costByAgent.length > 0 && (
                <table className="mt-3 w-full border-collapse text-[13px]">
                  <caption className="sr-only">Cost by agent</caption>
                  <tbody>
                    {cs.costByAgent.map((a) => (
                      <tr key={a.agent} className="border-t border-hair-2">
                        <th scope="row" className="py-[6px] text-left font-normal text-ink-2">
                          {a.agent}
                          {a.steps > 1 && <span className="text-muted"> · {a.steps} rounds</span>}
                        </th>
                        <td className="py-[6px] text-right font-mono text-ink">{formatUsd(a.usd) ?? '$0.00'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>

            <Card className="p-4 sm:p-5">
              <Label className="mb-2 block">{runs.length > 1 ? 'Runs' : 'Run'}</Label>
              {runs.length > 0 ? (
                <ul className="m-0 list-none space-y-2 p-0">
                  {runs.map((r) => (
                    <li key={r.id} className="text-[13px]">
                      <Link
                        href={`${projectBase}/runs/${r.id}`}
                        className="text-accent underline decoration-dotted hover:text-accent-deep"
                      >
                        Open the run that made this →
                      </Link>
                      <div className="mt-[2px] font-mono text-[11.5px] text-muted">
                        {r.status}
                        {r.startedAt && (
                          <>
                            {' · '}
                            <LocalTime value={r.startedAt} format="datetime" />
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 text-[13px] text-muted">No run recorded.</p>
              )}
            </Card>

            <Card className="p-4 sm:p-5">
              <Label className="mb-2 block">Risk</Label>
              <Chip kind={(cs.riskChip ?? 'low') as 'low' | 'medium' | 'high'}>{cs.riskChip ?? 'low'}</Chip>
              <p className="m-0 mt-2 text-[12px] text-muted">
                How much attention this needs, from its size and the files it touches.
              </p>
            </Card>
          </aside>
        </div>
      </div>
    </main>
  );
}
