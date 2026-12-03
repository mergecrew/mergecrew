/**
 * Runs list helpers (#958): the response shape of
 * `GET /v1/orgs/:slug/projects/:projectSlug/runs`, filter URLs, and the
 * wording for spend, durations and agents. Kept free of `@/` imports so
 * vitest can load it directly.
 */

export type OutcomeTone = 'positive' | 'neutral' | 'warning' | 'negative' | 'active';
export type PrState = 'open' | 'draft' | 'closed' | 'merged';

export type RunListItem = {
  id: string;
  status: string;
  scheduledAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  title?: string | null;
  titleSource?: 'task' | 'plan' | 'change' | null;
  /** The task's goal as one short line (the task text after its title). */
  goal?: string | null;
  outcome?: { tone: OutcomeTone; text: string } | null;
  prs?: Array<{ number: number; url: string; state: PrState | null; label: string | null }>;
  issue?: { number: number; url: string } | null;
  agents?: Array<{ name: string; steps: number }>;
  durationMs?: number | null;
  totalUsdEstimate?: number | null;
  branch?: string | null;
  trigger?: string | null;
  prCount?: number | null;
  /** Cost and cache metrics from the same usage rows as totalUsdEstimate (lib/run-cost.ts). */
  cost?: import('./run-cost').CostSummary | null;
};

export type RunListSummary = {
  runs: number;
  byStatus: Record<string, number>;
  withPr: number;
  spentAllTimeUsd: number;
  spentThisMonthUsd: number;
  monthStart: string;
};

export type RunListResponse = {
  items: RunListItem[];
  total?: number;
  page?: number;
  pageSize?: number;
  summary?: RunListSummary;
};

export const RUN_STATUS_FILTERS = [
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed' },
  { value: 'running', label: 'Running' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'paused_gate', label: 'Waiting for approval' },
] as const;

export type RunFilters = {
  status: string | null;
  /** 'yes': only runs that opened a PR; 'no': only runs that didn't. */
  pr: 'yes' | 'no' | null;
  q: string | null;
  page: number;
};

type SearchParams = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | null {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() !== '' ? s.trim() : null;
}

export function parseRunFilters(sp: SearchParams): RunFilters {
  const status = one(sp.status);
  const pr = one(sp.pr);
  const page = Number(one(sp.page) ?? '1');
  return {
    status: status && RUN_STATUS_FILTERS.some((s) => s.value === status) ? status : null,
    pr: pr === 'yes' || pr === 'no' ? pr : null,
    q: one(sp.q)?.slice(0, 200) ?? null,
    page: Number.isInteger(page) && page > 0 ? page : 1,
  };
}

/** Query string for the API call. */
export function runListApiQuery(f: RunFilters, pageSize: number): string {
  const q = new URLSearchParams({ limit: String(pageSize), page: String(f.page) });
  if (f.status) q.set('status', f.status);
  if (f.pr) q.set('hasPr', f.pr === 'yes' ? 'true' : 'false');
  if (f.q) q.set('q', f.q);
  return q.toString();
}

/** Link to the runs page with the current filters changed by `patch`. Changing a filter goes back to page 1. */
export function runsHref(base: string, f: RunFilters, patch: Partial<RunFilters>): string {
  const next = { ...f, ...(('page' in patch) ? {} : { page: 1 }), ...patch };
  const q = new URLSearchParams();
  if (next.q) q.set('q', next.q);
  if (next.status) q.set('status', next.status);
  if (next.pr) q.set('pr', next.pr);
  if (next.page > 1) q.set('page', String(next.page));
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

export function hasActiveFilters(f: RunFilters): boolean {
  return Boolean(f.status || f.pr || f.q);
}

export function formatUsd(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** "Planner · Coder ×3 · Reviewer ×2" */
export function agentsLabel(agents: RunListItem['agents']): string | null {
  if (!agents || agents.length === 0) return null;
  return agents.map((a) => (a.steps > 1 ? `${a.name} ×${a.steps}` : a.name)).join(' · ');
}

/** "Dec 1", in UTC, to name where the spend month starts. */
export function utcMonthStartLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'the 1st';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * The two spend tiles, labelled with what they cover. Both are the
 * whole project's LLM spend, not the rows on screen, and the monthly
 * one is the same number the org's spend cap counts.
 */
export function spendTiles(s: RunListSummary): Array<{ k: string; v: string; n: string }> {
  return [
    {
      k: 'Spent, all time',
      v: formatUsd(s.spentAllTimeUsd),
      n: `All ${s.runs} ${s.runs === 1 ? 'run' : 'runs'}`,
    },
    {
      k: 'Spent this month',
      v: formatUsd(s.spentThisMonthUsd),
      n: `Since ${utcMonthStartLabel(s.monthStart)} (UTC)`,
    },
  ];
}

/** One sentence under the tiles saying where the spend numbers come from. */
export function spendNote(s: RunListSummary): string {
  return `Spend is the model cost recorded for every run in this project, not just the runs listed below. This month starts ${utcMonthStartLabel(s.monthStart)} (UTC), the same window your org's monthly spend cap counts.`;
}

/** Fallback title when a run recorded no task, plan goal or change. */
export function runTitleOrFallback(r: Pick<RunListItem, 'title' | 'trigger'>): string {
  if (r.title) return r.title;
  return r.trigger === 'manual' ? 'Manual run (no task recorded)' : 'Scheduled run (no task recorded)';
}

export const OUTCOME_TONE_CLASS: Record<OutcomeTone, string> = {
  positive: 'text-positive-deep',
  neutral: 'text-ink-2',
  warning: 'text-energy-deep',
  negative: 'text-energy-deep',
  active: 'text-accent-deep',
};
