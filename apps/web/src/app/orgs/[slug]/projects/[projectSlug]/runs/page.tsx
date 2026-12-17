import Link from 'next/link';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { Card, PageHead, Tile, LinkButton, Button } from '@/components/ui';
import { relativeTime } from '@/lib/format';
import { SpendLimitBanner, type SpendLimitState } from '@/components/spend-limit-banner';
import { safeVcsUrl } from '@/lib/pr-links';
import {
  OUTCOME_TONE_CLASS,
  RUN_STATUS_FILTERS,
  agentsLabel,
  formatDuration,
  formatUsd,
  hasActiveFilters,
  parseRunFilters,
  runListApiQuery,
  runTitleOrFallback,
  runsHref,
  spendNote,
  spendTiles,
  type RunListItem,
  type RunListResponse,
} from '@/lib/runs-list';
import { EFFICIENCY_NOTE, costLine, costTooltip, efficiencyTiles, type Efficiency } from '@/lib/run-cost';

const PAGE_SIZE = 30;

const STATUS_TONES: Record<string, string> = {
  done: 'bg-positive text-white',
  completed: 'bg-positive text-white',
  running: 'bg-accent text-white animate-step-pulse',
  failed: 'bg-energy-soft text-energy-deep border border-energy',
  cancelled: 'bg-bg text-ink-2 border border-hair-strong',
  skipped: 'bg-bg text-muted border border-hair',
  scheduled: 'bg-bg text-ink-2 border border-hair',
};

const STATUS_WORDS: Record<string, string> = {
  pending: 'waiting',
  paused_rate_limit: 'paused',
  paused_gate: 'approval',
};

function StatusPill({ status, quiet }: { status: string; quiet?: boolean }) {
  // A run can finish ("done") after its agents stopped early; the outcome
  // line says why, so the pill drops its green there.
  const cls = quiet
    ? 'bg-bg text-ink-2 border border-hair-strong'
    : (STATUS_TONES[status] ?? 'bg-bg text-ink-2 border border-hair');
  return (
    <span
      className={`inline-block whitespace-nowrap px-[10px] py-[3px] font-mono text-[10.5px] uppercase tracking-[0.06em] ${cls}`}
    >
      {STATUS_WORDS[status] ?? status}
    </span>
  );
}

const PR_STATE_CLASS: Record<string, string> = {
  merged: 'text-positive-deep',
  open: 'text-accent-deep',
  draft: 'text-ink-2',
  closed: 'text-muted',
};

const selectCls =
  'h-[36px] border border-hair bg-paper-2 px-2 text-[13px] text-ink outline-hidden focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]';

export default async function RunsListPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; projectSlug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug, projectSlug } = await params;
  const filters = parseRunFilters((await searchParams) ?? {});
  const session = await requireSession();
  const base = `/orgs/${slug}/projects/${projectSlug}/runs`;
  const [list, efficiency, spendLimit] = await Promise.all([
    api<RunListResponse>(`/v1/orgs/${slug}/projects/${projectSlug}/runs?${runListApiQuery(filters, PAGE_SIZE)}`, {
      session,
    }).catch(() => ({ items: [] }) as RunListResponse),
    api<Efficiency>(`/v1/orgs/${slug}/projects/${projectSlug}/runs/efficiency?last=20`, { session }).catch(() => null),
    api<SpendLimitState>(`/v1/orgs/${slug}/spend-cap`, { session }).catch(() => null),
  ]);

  const items = list.items ?? [];
  const total = list.total ?? items.length;
  const page = list.page ?? filters.page;
  const pageSize = list.pageSize ?? PAGE_SIZE;
  const firstShown = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const lastShown = (page - 1) * pageSize + items.length;
  const hasPrev = page > 1;
  const hasNext = lastShown < total;
  const summary = list.summary;
  const filtered = hasActiveFilters(filters);

  return (
    <main className="mx-auto max-w-[1280px] px-4 py-5 sm:px-9 sm:py-7">
      <PageHead
        crumb={[
          { label: slug, href: `/orgs/${slug}` },
          { label: projectSlug, href: `/orgs/${slug}/projects/${projectSlug}` },
          { label: 'Runs' },
        ]}
        title="Runs"
        meta="Every time the agents worked on this project: what they were asked to do, how it ended, and what it cost."
      />

      {spendLimit?.exceeded && (
        <div className="mb-6">
          <SpendLimitBanner slug={slug} spendLimit={spendLimit} />
        </div>
      )}

      {summary && (
        <section aria-label="Project totals" className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Tile
            k="Runs, all time"
            v={String(summary.runs)}
            n={`${summary.byStatus.failed ?? 0} failed · ${summary.byStatus.running ?? 0} running`}
          />
          <Tile
            k="Opened a PR"
            v={String(summary.withPr)}
            n={`of ${summary.runs} ${summary.runs === 1 ? 'run' : 'runs'}`}
            positive={summary.withPr > 0}
          />
          {spendTiles(summary).map((t, i) => (
            <Tile key={t.k} k={t.k} v={t.v} n={t.n} accent={i === 0} />
          ))}
          <p className="col-span-2 m-0 text-[12.5px] text-ink-2 md:col-span-4">{spendNote(summary)}</p>
        </section>
      )}

      {efficiency && efficiency.runs > 0 && (
        <section aria-labelledby="efficiency-heading" className="mb-6">
          <h2
            id="efficiency-heading"
            className="m-0 mb-2 font-mono text-[11px] font-normal uppercase tracking-widest text-muted"
          >
            Efficiency · last {efficiency.runs} {efficiency.runs === 1 ? 'run' : 'runs'}
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {efficiencyTiles(efficiency).map((t) => (
              <Tile key={t.k} k={t.k} v={t.v} n={t.n} />
            ))}
          </div>
          <p className="m-0 mt-2 text-[12.5px] text-ink-2">{EFFICIENCY_NOTE}</p>
        </section>
      )}

      <form
        method="get"
        action={base}
        role="search"
        aria-label="Filter runs"
        className="mb-4 flex flex-wrap items-end gap-2"
      >
        <label className="flex min-w-[200px] flex-1 flex-col gap-1">
          <span className="font-mono text-[10.5px] uppercase tracking-widest text-muted">
            Search
          </span>
          <input
            type="search"
            name="q"
            defaultValue={filters.q ?? ''}
            placeholder="Task, change title or PR number"
            className="h-[36px] w-full border border-hair bg-paper-2 px-3 text-[13.5px] text-ink outline-hidden focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-mono text-[10.5px] uppercase tracking-widest text-muted">
            Status
          </span>
          <select name="status" defaultValue={filters.status ?? ''} className={selectCls}>
            <option value="">Any status</option>
            {RUN_STATUS_FILTERS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-mono text-[10.5px] uppercase tracking-widest text-muted">
            Pull request
          </span>
          <select name="pr" defaultValue={filters.pr ?? ''} className={selectCls}>
            <option value="">With or without</option>
            <option value="yes">Opened a PR</option>
            <option value="no">No PR</option>
          </select>
        </label>
        <Button type="submit" variant="primary" size="md">
          Apply
        </Button>
        {filtered && (
          <LinkButton href={base} variant="ghost" size="md">
            Clear
          </LinkButton>
        )}
      </form>

      <p className="mb-3 font-mono text-[12px] text-muted" aria-live="polite">
        {total === 0
          ? filtered
            ? 'No runs match these filters.'
            : 'No runs yet.'
          : `Showing ${firstShown}–${lastShown} of ${total} ${filtered ? 'matching ' : ''}${total === 1 ? 'run' : 'runs'}, newest first`}
      </p>

      <Card className="p-0">
        {items.length === 0 ? (
          <div className="p-5 text-[13px] text-muted">
            {filtered ? (
              <>
                Try a different search or{' '}
                <Link href={base} className="text-accent-deep">
                  clear the filters
                </Link>
                .
              </>
            ) : (
              'Start a run from the project page and it will show up here.'
            )}
          </div>
        ) : (
          <ul className="m-0 list-none p-0">
            {items.map((r, i) => (
              <RunRow
                key={r.id}
                run={r}
                href={`${base}/${r.id}`}
                last={i === items.length - 1}
              />
            ))}
          </ul>
        )}
      </Card>

      {(hasPrev || hasNext) && (
        <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
          {hasPrev ? (
            <LinkButton href={runsHref(base, filters, { page: page - 1 })} variant="ghost" size="sm">
              ← Newer
            </LinkButton>
          ) : (
            <span />
          )}
          <span className="font-mono text-[12px] text-muted">
            Page {page} of {Math.max(1, Math.ceil(total / pageSize))}
          </span>
          {hasNext ? (
            <LinkButton href={runsHref(base, filters, { page: page + 1 })} variant="ghost" size="sm">
              Older →
            </LinkButton>
          ) : (
            <span />
          )}
        </nav>
      )}

      <div className="mt-6 text-[12.5px] text-muted">
        Need a live run?{' '}
        <LinkButton href={`/orgs/${slug}/projects/${projectSlug}/timeline`} variant="ghost" size="sm">
          Jump to latest →
        </LinkButton>
      </div>
    </main>
  );
}

function RunRow({ run: r, href, last }: { run: RunListItem; href: string; last: boolean }) {
  const title = runTitleOrFallback(r);
  const agents = agentsLabel(r.agents);
  const issueHref = r.issue ? safeVcsUrl(r.issue.url) : null;
  const prs = (r.prs ?? [])
    .map((p) => ({ ...p, href: safeVcsUrl(p.url) }))
    .filter((p): p is typeof p & { href: string } => Boolean(p.href));
  const when = r.startedAt ?? r.scheduledAt;
  return (
    <li className={`relative px-4 py-4 hover:bg-paper-2 sm:px-5 ${last ? '' : 'border-b border-hair-2'}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill
              status={r.status}
              quiet={r.status === 'done' && (r.outcome?.tone === 'warning' || r.outcome?.tone === 'negative')}
            />
            {/* The title link covers the whole row (after:inset-0); PR and issue links sit above it. */}
            <Link
              href={href}
              className={`min-w-0 wrap-break-word text-[14.5px] font-medium tracking-[-0.005em] no-underline after:absolute after:inset-0 after:content-[''] focus-visible:outline-hidden focus-visible:after:shadow-[inset_0_0_0_2px_var(--accent)] ${
                r.title ? 'text-ink' : 'text-ink-2'
              }`}
            >
              {title}
            </Link>
          </div>
          {r.goal && (
            <p className="mt-0.5 line-clamp-1 wrap-break-word text-[13px] text-ink-2">{r.goal}</p>
          )}
          {/* Outcome line. When the run opened PRs, the PRs themselves are the outcome: linked, with their state. */}
          <div className="relative z-10 mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px]">
            {prs.length > 0 ? (
              <>
                <span className="text-ink-2">Opened</span>
                {prs.map((p, i) => (
                  <span key={p.number}>
                    <a
                      href={p.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-accent-deep underline-offset-2 hover:underline"
                      aria-label={`Pull request #${p.number}${p.label ? `, ${p.label}` : ''}, opens GitHub in a new tab`}
                    >
                      PR #{p.number}
                    </a>
                    {p.label && (
                      <span className={PR_STATE_CLASS[p.state ?? ''] ?? 'text-ink-2'}> · {p.label}</span>
                    )}
                    {i < prs.length - 1 && <span className="text-muted">,</span>}
                  </span>
                ))}
              </>
            ) : (
              r.outcome && (
                <span className={OUTCOME_TONE_CLASS[r.outcome.tone] ?? 'text-ink-2'}>{r.outcome.text}</span>
              )
            )}
            {issueHref && r.issue && (
              <>
                <span className="text-muted" aria-hidden>
                  ·
                </span>
                <a
                  href={issueHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent-deep underline-offset-2 hover:underline"
                  aria-label={`From GitHub issue #${r.issue.number}, opens in a new tab`}
                >
                  from issue #{r.issue.number}
                </a>
              </>
            )}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11.5px] text-muted">
            <span title={new Date(when).toISOString()}>{relativeTime(when)}</span>
            <span>{formatDuration(r.durationMs)}</span>
            {agents && <span>{agents}</span>}
            <span>{r.trigger === 'manual' ? 'started by hand' : 'scheduled'}</span>
            <span className="text-muted-2">{r.id.slice(0, 8)}</span>
          </div>
        </div>
        <div className="shrink-0 text-right" title={costTooltip(r.cost)}>
          <div className="font-mono text-[13px] text-ink">{formatUsd(r.totalUsdEstimate)}</div>
          <div className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted">cost</div>
          {costLine(r.cost) && (
            <div className="mt-0.5 font-mono text-[10.5px] text-muted">{costLine(r.cost)}</div>
          )}
        </div>
      </div>
    </li>
  );
}
