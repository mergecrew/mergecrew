/**
 * Demo replay for the Live page (#957): a synthetic recording of five
 * runs in a made-up repo, so the animation can be seen (and tested)
 * without real runs. Nothing here comes from a real project.
 *
 * `demoSnapshotAt(ms)` returns what the live snapshot endpoint would
 * have returned `ms` into the recording, so the page replays it through
 * the exact code path it uses for real snapshots.
 */
import type { LiveEvent, LiveRunSummary, LiveSnapshot, LiveStep } from './types';
import type { ParsedLifecycleLike } from './graph';

export const DEMO_LIFECYCLE: ParsedLifecycleLike = {
  lifecycle: {
    workflows: [{ id: 'multi-agent', agents: ['planner', 'coder', 'reviewer', 'security_reviewer'] }],
  },
  agents: {
    security_reviewer: { kind: 'Reviewer', runWhen: { changedPaths: ['src/auth/**'] } },
  },
};

type Step =
  | { t: 'tool'; name: string; brief: string; isError?: boolean }
  | { t: 'event'; type: string; p?: LiveEvent['p']; agentKind?: string };

interface Segment {
  ref: string;
  kind: string;
  /** Skipped conditional agent: no steps, just the skip event. */
  skipped?: boolean;
  steps: Step[];
}

interface DemoRunDef {
  id: string;
  title: string;
  startMs: number;
  /** Time spent queued (status pending) before the run starts. */
  queuedMs: number;
  prNumber: number;
  segments: Segment[];
}

const tool = (name: string, brief: string, isError?: boolean): Step => ({ t: 'tool', name, brief, isError });
const ev = (type: string, agentKind?: string, p?: LiveEvent['p']): Step => ({ t: 'event', type, agentKind, p });

function planner(...extra: Step[]): Segment {
  return {
    ref: 'planner',
    kind: 'Planner',
    steps: [...extra, tool('repo.list_paths', '84 paths'), tool('repo.search', '6 hits'), ev('PLAN_PROPOSED', 'Planner')],
  };
}

function coder(files: string[], commit: string): Segment {
  return {
    ref: 'coder',
    kind: 'Coder',
    steps: [
      tool('repo.read_file', `read ${files[0]} lines 1-120 of 240`),
      ...files.map((f) => tool('repo.edit_file', `edited ${f} (1 replacement)`)),
      tool('repo.git.commit', `commit 3f9a1c2 ${commit}`),
    ],
  };
}

function reviewer(ref: string, approve: boolean): Segment {
  return {
    ref,
    kind: 'Reviewer',
    steps: [
      tool('repo.read_file', 'read src/index.ts lines 1-80 of 80'),
      tool('repo.search', '3 hits'),
      ev(approve ? 'REVIEW_APPROVED' : 'REVIEW_CHANGES_REQUESTED', 'Reviewer'),
    ],
  };
}

const skip = (ref: string): Segment => ({ ref, kind: 'Reviewer', skipped: true, steps: [] });

const RUNS: DemoRunDef[] = [
  {
    id: 'demo-run-1',
    title: 'Add a dark mode toggle to the settings page',
    startMs: 0,
    queuedMs: 0,
    prNumber: 41,
    segments: [
      planner(tool('repo.read_file', 'read src/settings/page.tsx lines 1-90 of 90')),
      coder(['src/settings/page.tsx', 'src/theme/tokens.css'], 'feat(settings): add a dark mode toggle'),
      reviewer('reviewer', true),
      skip('security_reviewer'),
    ],
  },
  {
    id: 'demo-run-2',
    title: 'Fix the off-by-one in pagination on the orders list',
    startMs: 3_000,
    queuedMs: 0,
    prNumber: 42,
    segments: [
      planner(),
      coder(['src/orders/paginate.ts'], 'fix(orders): last page no longer drops a row'),
      reviewer('reviewer', false),
      coder(['src/orders/paginate.test.ts'], 'test(orders): cover the last page'),
      reviewer('reviewer', true),
      skip('security_reviewer'),
    ],
  },
  {
    id: 'demo-run-3',
    title: 'Research the payment provider’s new rate limits and document them',
    startMs: 7_000,
    queuedMs: 0,
    prNumber: 43,
    segments: [
      planner(
        tool('web.search', ''),
        tool('web.fetch_url', '200 https://docs.example.com/rate-limits'),
        tool('web.fetch_url', '404 https://docs.example.com/old-limits', true),
      ),
      coder(['docs/payments/rate-limits.md'], 'docs(payments): document the new rate limits'),
      reviewer('reviewer', true),
      skip('security_reviewer'),
    ],
  },
  {
    id: 'demo-run-4',
    title: 'Rotate session tokens on password change',
    startMs: 12_000,
    queuedMs: 6_000,
    prNumber: 44,
    segments: [
      planner(tool('repo.read_file', 'read src/auth/session.ts lines 1-200 of 310')),
      coder(['src/auth/session.ts', 'src/auth/password.ts'], 'fix(auth): rotate sessions on password change'),
      reviewer('reviewer', true),
      reviewer('security_reviewer', false),
      coder(['src/auth/session.ts'], 'fix(auth): revoke refresh tokens too'),
      reviewer('reviewer', true),
      reviewer('security_reviewer', true),
    ],
  },
  {
    id: 'demo-run-5',
    title: 'Write unit tests for the price calculator',
    startMs: 20_000,
    queuedMs: 9_000,
    prNumber: 45,
    segments: [
      planner(),
      coder(['src/pricing/calc.test.ts'], 'test(pricing): cover discounts and rounding'),
      reviewer('reviewer', true),
      skip('security_reviewer'),
    ],
  },
];

const STEP_GAP_MS = 1_600;
const TOOL_GAP_MS = 1_900;
const COST_PER_TOOL: Record<string, number> = { Planner: 0.05, Coder: 0.08, Reviewer: 0.03 };

export interface DemoRecordedEvent {
  /** Offset from the start of the recording. */
  ms: number;
  event: Omit<LiveEvent, 'at'>;
  /** Spend this event adds to its run. */
  usd: number;
}

/** The whole recording, ordered by time. Deterministic. */
export function demoRecording(): DemoRecordedEvent[] {
  const out: DemoRecordedEvent[] = [];
  for (const run of RUNS) {
    let ms = run.startMs + run.queuedMs;
    let n = 0;
    const push = (type: string, extra: Partial<Omit<LiveEvent, 'at'>> = {}, usd = 0) => {
      n += 1;
      out.push({
        ms,
        usd,
        event: { id: `${run.id}-e${n}`, runId: run.id, type, stepId: null, agentKind: null, p: {}, ...extra },
      });
    };
    push('RUN_STARTED');
    push('WORKFLOW_STARTED', { p: { workflowId: 'multi-agent' } });
    let stepNo = 0;
    let prOpened = false;
    for (const seg of run.segments) {
      ms += STEP_GAP_MS;
      stepNo += 1;
      const stepId = `${run.id}-s${stepNo}`;
      if (seg.skipped) {
        push('AGENT_STEP_SKIPPED', { stepId, agentKind: seg.kind, p: { agentRef: seg.ref, reason: 'no changed path matches' } });
        continue;
      }
      push('AGENT_STEP_STARTED', { stepId, p: { agentRef: seg.ref } });
      ms += 700;
      push('SANDBOX_STARTED', { stepId });
      for (const s of seg.steps) {
        ms += TOOL_GAP_MS;
        if (s.t === 'tool') {
          push(
            'AGENT_TOOL_CALL',
            { stepId, agentKind: seg.kind, p: { name: s.name, brief: s.brief, ...(s.isError ? { isError: true } : {}) } },
            COST_PER_TOOL[seg.kind] ?? 0.03,
          );
        } else {
          push(s.type, { stepId, agentKind: s.agentKind ?? null, p: s.p ?? {} });
        }
      }
      ms += 600;
      push('AGENT_STEP_COMPLETED', { stepId });
      if (seg.kind === 'Coder' && !prOpened) {
        prOpened = true;
        push('CHANGESET_OPENED', {
          p: { prNumber: run.prNumber, prUrl: `https://github.com/example/shop/pull/${run.prNumber}` },
        });
      }
    }
    ms += STEP_GAP_MS;
    push('RUN_COMPLETED');
  }
  return out.sort((a, b) => a.ms - b.ms);
}

/** How long one pass of the recording lasts, including a pause at the end. */
export function demoLengthMs(rec = demoRecording()): number {
  return (rec[rec.length - 1]?.ms ?? 0) + 8_000;
}

/** The steps a run's recorded events so far describe, as the snapshot would list them. */
function demoSteps(evs: DemoRecordedEvent[], iso: (ms: number) => string): LiveStep[] {
  const steps = new Map<string, LiveStep>();
  const count = new Map<string, number>();
  for (const r of evs) {
    const { stepId, type, p, agentKind } = r.event;
    if (!stepId) continue;
    let s = steps.get(stepId);
    if (!s && (type === 'AGENT_STEP_STARTED' || type === 'AGENT_STEP_SKIPPED') && p.agentRef) {
      const attempt = (count.get(p.agentRef) ?? 0) + 1;
      count.set(p.agentRef, attempt);
      s = {
        id: stepId,
        ref: p.agentRef,
        kind: agentKind ?? p.agentRef,
        attempt,
        status: 'running',
        startedAt: iso(r.ms),
        finishedAt: null,
        usd: 0,
      };
      steps.set(stepId, s);
    }
    if (!s) continue;
    s.usd += r.usd;
    if (type === 'AGENT_STEP_COMPLETED')
      Object.assign(s, { status: 'done', finishedAt: iso(r.ms) });
    if (type === 'AGENT_STEP_SKIPPED')
      Object.assign(s, { status: 'skipped', finishedAt: iso(r.ms) });
  }
  return [...steps.values()];
}

const FINISHED: LiveRunSummary[] = [
  {
    id: 'demo-done-1',
    status: 'done',
    scheduledAt: '',
    startedAt: null,
    finishedAt: null,
    trigger: 'scheduled',
    title: 'Show a friendly empty state on the search page',
    totalUsd: 1.92,
    pr: { url: 'https://github.com/example/shop/pull/39', number: 39, title: null },
  },
  {
    id: 'demo-done-2',
    status: 'failed',
    scheduledAt: '',
    startedAt: null,
    finishedAt: null,
    trigger: 'manual',
    title: 'Speed up the product image thumbnails',
    totalUsd: 3.4,
    pr: null,
  },
  {
    id: 'demo-done-3',
    status: 'done',
    scheduledAt: '',
    startedAt: null,
    finishedAt: null,
    trigger: 'scheduled',
    title: 'Translate the checkout emails to Spanish',
    totalUsd: 0.88,
    pr: { url: 'https://github.com/example/shop/pull/38', number: 38, title: null },
  },
];

const QUEUED = [
  'Add an export to CSV button on the reports page',
  'Remove the unused feature flags',
  'Document how to run the app locally',
  'Show stock levels on the product card',
];

/**
 * What the snapshot endpoint would return `elapsedMs` into one pass of
 * the recording, with timestamps anchored at `t0` (epoch ms).
 */
export function demoSnapshotAt(elapsedMs: number, t0: number, rec = demoRecording()): LiveSnapshot {
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  const active: LiveSnapshot['active'] = [];
  const recent: LiveRunSummary[] = [];
  let spentToday = 18.4;
  let queuedRuns = 0;
  for (const run of RUNS) {
    const evs = rec.filter((r) => r.event.runId === run.id && r.ms <= elapsedMs);
    const usd = evs.reduce((s, r) => s + r.usd, 0);
    spentToday += usd;
    if (elapsedMs < run.startMs) {
      queuedRuns += 1;
      continue;
    }
    const startedMs = run.startMs + run.queuedMs;
    const done = evs.some((r) => r.event.type === 'RUN_COMPLETED');
    const pr = evs.find((r) => r.event.type === 'CHANGESET_OPENED')?.event.p;
    const summary: LiveRunSummary = {
      id: run.id,
      status: done ? 'done' : evs.length === 0 ? 'pending' : 'running',
      scheduledAt: iso(run.startMs),
      startedAt: evs.length > 0 ? iso(startedMs) : null,
      finishedAt: done ? iso(evs[evs.length - 1]!.ms) : null,
      trigger: 'scheduled',
      title: run.title,
      totalUsd: usd,
      pr: pr?.prUrl ? { url: pr.prUrl, number: pr.prNumber ?? null, title: null } : null,
      steps: demoSteps(evs, iso),
    };
    // A finished run stays in its lane briefly so its last handoff is seen.
    const lastMs = evs[evs.length - 1]?.ms ?? 0;
    if (done && elapsedMs - lastMs > 4_000) recent.unshift(summary);
    else active.push({ ...summary, events: evs.map((r) => ({ ...r.event, at: iso(r.ms) })) });
  }
  return {
    generatedAt: iso(elapsedMs),
    active,
    recent: [...recent, ...FINISHED].slice(0, 5),
    queued: {
      total: QUEUED.length + queuedRuns,
      items: QUEUED.slice(0, 3).map((title, i) => ({ id: `demo-q${i}`, title, createdAt: iso(-3_600_000 * (i + 1)) })),
    },
    spend: { todayUsd: spentToday, dailyCapUsd: 50 },
    schedule: { enabled: true, cron: '0 */2 * * *', timezone: 'UTC', nextFireAt: iso(elapsedMs + 47 * 60_000) },
    paused: false,
  };
}
