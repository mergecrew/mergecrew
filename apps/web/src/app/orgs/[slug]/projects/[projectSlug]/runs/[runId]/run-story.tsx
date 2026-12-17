import type { ReactNode } from 'react';
import Link from 'next/link';
import {
  Bot,
  CircleCheck,
  CircleDot,
  CircleX,
  ClipboardList,
  Cog,
  Compass,
  FilePen,
  FileText,
  FolderTree,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Hammer,
  Lightbulb,
  Link2,
  MinusCircle,
  Search,
  ShieldCheck,
  TriangleAlert,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { clsx } from 'clsx';
import { Card } from '@/components/ui';
import { StepActivityButton } from '@/components/agent-activity-panel';
import { MarkdownView } from '@/components/markdown-view';
import {
  humanDuration,
  plural,
  usd,
  type ActivityKind,
  type ActivityLine,
  type CostRow,
  type RunStory,
  type StepResult,
  type StoryStep,
  type Tone,
} from '@/lib/run-story';
import type { RunCostMetrics } from '@/lib/run-cost';
import { LiveRefresh } from './live-refresh';
import { CostPanel } from './cost-panel';

/**
 * The run's default view: what was asked, who did what, how it ended
 * and what it cost, in plain words. Everything here is derived from
 * `buildRunStory`; the Raw tab keeps the full machine log.
 */
export function RunStoryView({
  story,
  streamUrl,
  rawHref,
  networkBlocked,
  costMetrics = null,
  activity = null,
}: {
  story: RunStory;
  streamUrl: string;
  rawHref: string;
  networkBlocked: number;
  /** Cost and cache numbers from the run's model calls; the per-agent breakdown below is the fallback. */
  costMetrics?: RunCostMetrics | null;
  /** Where each step's activity panel loads from; no buttons without it. */
  activity?: ActivityScope | null;
}) {
  return (
    <div className="space-y-5">
      <StoryHeader story={story} streamUrl={streamUrl} />

      {networkBlocked > 0 && (
        <p className="flex items-start gap-2 border border-energy bg-energy-soft px-3 py-2 text-[13px] text-energy-deep">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            {plural(networkBlocked, 'network request was', 'network requests were')} blocked during
            this run.{' '}
            <Link href={rawHref} className="underline">
              See which hosts
            </Link>
            .
          </span>
        </p>
      )}

      <section aria-labelledby="story-steps">
        <h2
          id="story-steps"
          className="mb-3 text-sm font-medium uppercase tracking-wide text-muted"
        >
          What happened
        </h2>
        {story.steps.length === 0 ? (
          <Card>
            <p className="text-sm text-ink-2">
              {story.live ? 'Waiting for the first agent to start…' : 'No agent ran in this run.'}
            </p>
          </Card>
        ) : (
          <ol className="space-y-3">
            {story.steps.map((s, i) => (
              <li key={s.id}>
                <StepCard step={s} index={i + 1} activity={activity} />
              </li>
            ))}
          </ol>
        )}
      </section>

      {costMetrics ? (
        <CostPanel metrics={costMetrics} />
      ) : (
        story.costs.length > 0 && <CostBreakdown costs={story.costs} total={story.usd} />
      )}

      <p className="text-[13px] text-muted">
        Want every tool call, model turn and raw event?{' '}
        <Link href={rawHref} className="underline decoration-dotted hover:text-ink">
          Open the Raw tab
        </Link>
        .
      </p>
    </div>
  );
}

/* ─────────────── header ─────────────── */

function StoryHeader({ story, streamUrl }: { story: RunStory; streamUrl: string }) {
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToneBadge tone={story.tone}>{story.statusLabel}</ToneBadge>
        {story.live && <LiveRefresh streamUrl={streamUrl} />}
      </div>
      <p className="mt-3 text-[15px] font-medium leading-snug text-ink">
        <InlineText text={story.outcome} />
      </p>
      {story.runFailure && (
        <div className="mt-3">
          <FailureBox failure={story.runFailure} />
        </div>
      )}
      {story.notices.map((n) => (
        <p
          key={n}
          role="note"
          className="mt-3 flex items-start gap-2 border border-energy bg-energy-soft px-3 py-2 text-[13.5px] text-energy-deep sm:px-4"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            <InlineText text={n} />
          </span>
        </p>
      ))}

      {story.task && (
        <div className="mt-4">
          <div className="font-mono text-[10.5px] uppercase tracking-widest text-muted">
            The task
          </div>
          <ExpandableText text={story.task} limit={420} className="mt-1 text-[14px] text-ink-2" />
        </div>
      )}

      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-hair-2 pt-4 sm:flex sm:flex-wrap">
        <Fact label="Took">{humanDuration(story.durationMs) ?? '—'}</Fact>
        <Fact label="Cost">{usd(story.usd)}</Fact>
        <Fact label={story.prs.length > 1 ? 'Pull requests' : 'Pull request'}>
          {story.prs.length === 0 ? (
            <span className="text-muted">None</span>
          ) : (
            <span className="flex flex-wrap gap-x-3">
              {story.prs.map((p) => (
                <OutLink
                  key={p.label}
                  href={p.href}
                  icon={GitPullRequest}
                  label={p.label}
                  note={p.note}
                />
              ))}
            </span>
          )}
        </Fact>
        {story.issues.length > 0 && (
          <Fact label={story.issues.length > 1 ? 'Issues' : 'Issue'}>
            <span className="flex flex-wrap gap-x-3">
              {story.issues.map((i) => (
                <OutLink key={i.label} href={i.href} icon={CircleDot} label={i.label} />
              ))}
            </span>
          </Fact>
        )}
      </dl>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="font-mono text-[10.5px] uppercase tracking-widest text-muted">{label}</dt>
      <dd className="mt-1 text-[14px] text-ink">{children}</dd>
    </div>
  );
}

function OutLink({
  href,
  icon: Icon,
  label,
  note,
}: {
  href: string | null;
  icon: LucideIcon;
  label: string;
  note?: string;
}) {
  const body = (
    <>
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      {label}
      {note && <span className="text-[12px] text-muted">({note})</span>}
    </>
  );
  if (!href) return <span className="inline-flex items-center gap-1">{body}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-accent underline decoration-dotted hover:opacity-80"
    >
      {body}
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/* ─────────────── steps ─────────────── */

const AGENT_ICONS: Record<string, { Icon: LucideIcon; accent: string }> = {
  Planner: { Icon: ClipboardList, accent: 'text-accent' },
  Coder: { Icon: Hammer, accent: 'text-ink' },
  Reviewer: { Icon: ShieldCheck, accent: 'text-energy-deep' },
  Discovery: { Icon: Compass, accent: 'text-accent' },
};

interface ActivityScope {
  orgSlug: string;
  projectSlug: string;
  runId: string;
}

function StepCard({
  step,
  index,
  activity,
}: {
  step: StoryStep;
  index: number;
  activity: ActivityScope | null;
}) {
  const ic = AGENT_ICONS[step.kind] ?? { Icon: Bot, accent: 'text-ink-2' };
  const headingId = `step-${step.id}`;
  return (
    <Card className={clsx('p-4 sm:p-5', step.skipped && 'opacity-80')}>
      <article aria-labelledby={headingId}>
        <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={clsx(
                'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center border border-hair bg-bg-2',
                ic.accent,
              )}
              aria-hidden
            >
              <ic.Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h3
                id={headingId}
                className="m-0 text-[15px] font-semibold tracking-[-0.01em] text-ink"
              >
                <span className="sr-only">Step {index}: </span>
                {step.label}
                {step.round > 1 && (
                  <span className="ml-1.5 font-normal text-muted">· round {step.round}</span>
                )}
              </h3>
              <p className="mt-0.5 text-[13.5px] text-ink-2">{step.goal}</p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-muted">
            <ToneBadge tone={step.live ? 'live' : step.skipped ? 'neutral' : step.tone}>
              {step.statusLabel}
            </ToneBadge>
            {!step.skipped && humanDuration(step.durationMs) && (
              <span>{humanDuration(step.durationMs)}</span>
            )}
            {step.usd > 0 && <span className="font-mono">{usd(step.usd)}</span>}
            {activity && !step.skipped && (
              <StepActivityButton
                orgSlug={activity.orgSlug}
                projectSlug={activity.projectSlug}
                runId={activity.runId}
                stepId={step.id}
                label={step.round > 1 ? `${step.label} · round ${step.round}` : step.label}
                live={step.live}
              />
            )}
          </div>
        </header>

        {step.skipped && (
          <p className="mt-3 flex items-start gap-2 text-[13.5px] text-ink-2">
            <MinusCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span>
              Didn&apos;t need to run: <InlineText text={step.skipped} />. This counts as an
              approval.
            </span>
          </p>
        )}

        {step.activity.length > 0 && (
          <div className="mt-4">
            <h4 className="m-0 font-mono text-[10.5px] uppercase tracking-widest text-muted">
              What {step.live ? 'it has done so far' : 'it did'}
            </h4>
            <ul className="mt-2 space-y-1.5">
              {step.activity.map((a) => (
                <li key={a.key}>
                  <ActivityRow line={a} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {step.activity.length === 0 && !step.skipped && !step.result && !step.failure && (
          <p className="mt-3 text-[13.5px] text-muted">
            {step.live ? 'Thinking…' : 'No tool calls or result were recorded for this step.'}
          </p>
        )}

        {step.result && (
          <div className="mt-4">
            <StepResultView result={step.result} />
          </div>
        )}

        {step.failure && (
          <div className="mt-4">
            <FailureBox failure={step.failure} />
          </div>
        )}
      </article>
    </Card>
  );
}

const ACTIVITY_ICONS: Record<ActivityKind, LucideIcon> = {
  read: FileText,
  search: Search,
  list: FolderTree,
  edit: FilePen,
  commit: GitCommitHorizontal,
  'web-search': Globe,
  'web-fetch': Link2,
  tracker: CircleDot,
  build: Wrench,
  other: Cog,
};

function ActivityRow({ line }: { line: ActivityLine }) {
  const Icon = ACTIVITY_ICONS[line.kind];
  const summary = (
    <>
      <Icon className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 wrap-break-word">
        {line.href ? (
          <a
            href={line.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="underline decoration-dotted hover:text-accent"
          >
            {line.text}
          </a>
        ) : (
          line.text
        )}
        {line.note && <span className="ml-1.5 text-[12.5px] text-muted">· {line.note}</span>}
        {line.failed > 0 && line.failed < line.calls && (
          <span className="ml-1.5 text-[12.5px] text-energy-deep">· {line.failed} failed</span>
        )}
        {line.failed > 0 && line.failed === line.calls && line.calls > 1 && (
          <span className="ml-1.5 text-[12.5px] text-energy-deep">· all failed</span>
        )}
      </span>
    </>
  );
  const hasDetail =
    line.items.length > 1 ||
    line.errors.length > 0 ||
    (line.items.length === 1 && line.items[0]!.note);
  if (!hasDetail) {
    return <div className="flex items-start gap-2 text-[14px] text-ink">{summary}</div>;
  }
  return (
    <details className="group text-[14px] text-ink">
      <summary className="flex cursor-pointer list-none items-start gap-2 [&::-webkit-details-marker]:hidden">
        {summary}
        <span className="ml-auto shrink-0 pl-2 text-[12px] text-muted group-open:hidden">
          details
        </span>
        <span className="ml-auto hidden shrink-0 pl-2 text-[12px] text-muted group-open:inline">
          hide
        </span>
      </summary>
      <div className="ml-[22px] mt-1.5 border-l border-hair pl-3">
        {line.errors.length > 0 && (
          <ul className="mb-2 space-y-1">
            {line.errors.map((e) => (
              <li key={e} className="text-[12.5px] text-energy-deep">
                <span className="font-medium">Error:</span> <InlineText text={e} />
              </li>
            ))}
          </ul>
        )}
        <ul className="max-h-72 space-y-0.5 overflow-y-auto">
          {line.items.map((it, i) => (
            <li
              key={i}
              className="wrap-break-word font-mono text-[12px] leading-relaxed text-ink-2"
            >
              {it.href ? (
                <a
                  href={it.href}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="underline decoration-dotted hover:text-accent"
                >
                  {it.text}
                </a>
              ) : (
                <span className={clsx(it.failed && 'text-energy-deep')}>{it.text}</span>
              )}
              {it.note && (
                <span
                  className={clsx('ml-2 font-sans', it.failed ? 'text-energy-deep' : 'text-muted')}
                >
                  {it.note}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function StepResultView({ result }: { result: StepResult }) {
  switch (result.type) {
    case 'plan':
      return (
        <ResultBlock title="The plan">
          {result.summary && (
            <p className="text-[14px] text-ink-2">
              <InlineText text={result.summary} />
            </p>
          )}
          {result.points.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-[14px] text-ink">
              {result.points.map((p, i) => (
                <li key={i}>
                  <InlineText text={p} />
                </li>
              ))}
              {result.morePoints > 0 && (
                <li className="list-none text-muted">
                  …and {result.morePoints} more in the full plan
                </li>
              )}
            </ul>
          )}
          <FullText label="Read the full plan" text={result.full} />
        </ResultBlock>
      );
    case 'review': {
      const tone: Tone =
        result.verdict === 'approved'
          ? 'positive'
          : result.verdict === 'other'
            ? 'neutral'
            : 'negative';
      const Icon =
        result.verdict === 'approved'
          ? CircleCheck
          : result.verdict === 'other'
            ? Lightbulb
            : CircleX;
      return (
        <ResultBlock
          title="Verdict"
          badge={
            <ToneBadge tone={tone}>
              <Icon className="h-3 w-3" aria-hidden />
              {result.verdictLabel}
            </ToneBadge>
          }
        >
          {result.summary && (
            <p className="text-[14px] text-ink-2">
              <InlineText text={result.summary} />
            </p>
          )}
          {result.requestedChanges.length > 0 && (
            <>
              <div className="mt-3 text-[13px] font-medium text-ink">Requested changes</div>
              <ol className="mt-1 list-decimal space-y-1 pl-5 text-[14px] text-ink">
                {result.requestedChanges.map((c, i) => (
                  <li key={i}>
                    <InlineText text={c} />
                  </li>
                ))}
              </ol>
            </>
          )}
          {result.full !== result.summary && (
            <FullText label="Read the full review" text={result.full} />
          )}
        </ResultBlock>
      );
    }
    case 'note':
      return (
        <ResultBlock title="In its own words">
          <p className="text-[14px] text-ink-2">
            <InlineText text={result.summary} />
          </p>
          {result.full.trim() !== result.summary && (
            <FullText label="Read the full note" text={result.full} />
          )}
        </ResultBlock>
      );
    case 'directions':
      return (
        <ResultBlock title="Result">
          <p className="text-[14px] text-ink-2">
            Suggested {plural(result.count, 'direction')} to work on next. Pick one above to start a
            run.
          </p>
        </ResultBlock>
      );
  }
}

function ResultBlock({
  title,
  badge,
  children,
}: {
  title: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="border border-hair-2 bg-bg-2 px-3 py-3 sm:px-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h4 className="m-0 font-mono text-[10.5px] uppercase tracking-widest text-muted">
          {title}
        </h4>
        {badge}
      </div>
      {children}
    </div>
  );
}

function FullText({ label, text }: { label: string; text: string }) {
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-[13px] text-accent hover:opacity-80">{label}</summary>
      <MarkdownView text={text} className="mt-2" />
    </details>
  );
}

function FailureBox({ failure }: { failure: { title: string; fix: string | null; raw: string } }) {
  return (
    <div
      role="note"
      className="border border-energy bg-energy-soft px-3 py-3 text-[14px] text-energy-deep sm:px-4"
    >
      <p className="m-0 flex items-start gap-2 font-medium">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>{failure.title}</span>
      </p>
      {failure.fix && (
        <p className="m-0 mt-1.5 pl-6 text-ink">
          <span className="font-medium">Likely fix:</span> {failure.fix}
        </p>
      )}
      <details className="mt-1.5 pl-6">
        <summary className="cursor-pointer text-[12.5px] text-ink-2">Details</summary>
        <pre className="mt-1 whitespace-pre-wrap wrap-break-word font-mono text-[12px] text-ink-2">
          {failure.raw}
        </pre>
      </details>
    </div>
  );
}

/* ─────────────── cost ─────────────── */

function CostBreakdown({ costs: all, total }: { costs: CostRow[]; total: number }) {
  // Agents that cost nothing (skipped specialists) are noise here.
  const costs = all.filter((c) => c.usd > 0);
  const max = Math.max(...costs.map((c) => c.usd), 0);
  return (
    <section aria-labelledby="story-cost">
      <h2 id="story-cost" className="mb-3 text-sm font-medium uppercase tracking-wide text-muted">
        Where the money went
      </h2>
      <Card>
        {total <= 0 ? (
          <p className="text-sm text-ink-2">No model spend was recorded for this run.</p>
        ) : (
          <table className="w-full text-[14px]">
            <caption className="sr-only">Cost per agent, total {usd(total)}</caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">Share</th>
                <th scope="col">Cost</th>
              </tr>
            </thead>
            <tbody>
              {costs.map((c) => (
                <tr key={c.label} className="align-middle">
                  <th
                    scope="row"
                    className="w-[38%] py-1.5 pr-3 text-left font-normal text-ink sm:w-[28%]"
                  >
                    <span className="block truncate">{c.label}</span>
                    <span className="block text-[12px] text-muted">
                      {[
                        c.runs > 1 ? `${c.runs} rounds` : null,
                        c.turns > 0 ? plural(c.turns, 'model turn') : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </th>
                  <td className="py-1.5 pr-3">
                    <div className="h-2 w-full bg-bg-2" aria-hidden>
                      <div
                        className="h-2 rounded-r-sm bg-accent"
                        style={{ width: `${max > 0 ? Math.max(1, (c.usd / max) * 100) : 0}%` }}
                      />
                    </div>
                  </td>
                  <td className="w-[1%] whitespace-nowrap py-1.5 text-right font-mono tabular-nums text-ink">
                    {usd(c.usd)}
                    <span className="ml-2 text-[12px] text-muted">
                      {Math.round(c.share * 100)}%
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-hair-2">
                <th scope="row" className="pt-2 text-left font-medium text-ink">
                  Total
                </th>
                <td />
                <td className="whitespace-nowrap pt-2 text-right font-mono font-medium tabular-nums text-ink">
                  {usd(total)}
                </td>
              </tr>
            </tfoot>
          </table>
        )}
      </Card>
    </section>
  );
}

/* ─────────────── small pieces ─────────────── */

function ToneBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1.5 px-[8px] py-[2px] font-mono text-[10.5px] uppercase tracking-[0.06em]',
        tone === 'positive' && 'bg-positive-soft text-positive-deep',
        tone === 'negative' && 'bg-energy-soft text-energy-deep',
        tone === 'live' && 'bg-accent-soft text-accent-deep',
        tone === 'neutral' && 'border border-hair bg-bg text-ink-2',
      )}
    >
      {children}
    </span>
  );
}

/** Text with `inline code` spans rendered as code. React escapes the rest. */
function InlineText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.length > 2 && p.startsWith('`') && p.endsWith('`') ? (
          <code
            key={i}
            className="wrap-break-word bg-paper-2 px-1 py-px font-mono text-[0.9em] text-ink"
          >
            {p.slice(1, -1)}
          </code>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/** Long text with a "Show all" disclosure past `limit` characters. */
function ExpandableText({
  text,
  limit,
  className,
}: {
  text: string;
  limit: number;
  className?: string;
}) {
  if (text.length <= limit) {
    return <p className={clsx('whitespace-pre-wrap wrap-break-word', className)}>{text}</p>;
  }
  const cut = text.slice(0, limit);
  const at = cut.lastIndexOf(' ');
  return (
    <details className={clsx('group', className)}>
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="whitespace-pre-wrap wrap-break-word group-open:hidden">
          {at > limit * 0.6 ? cut.slice(0, at) : cut}…{' '}
        </span>
        <span className="text-[13px] text-accent group-open:hidden">Show all</span>
        <span className="hidden text-[13px] text-accent group-open:inline">Show less</span>
      </summary>
      <p className="mt-1 whitespace-pre-wrap wrap-break-word">{text}</p>
    </details>
  );
}
