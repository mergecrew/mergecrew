/**
 * Builds the "Story" view of a run from the structured data the API
 * already returns: steps in order, who did what, the result of each
 * step, and where the money went. Pure and synchronous (no LLM calls),
 * so it runs on every render and is easy to test.
 */
import { safeVcsUrl } from '../pr-links';
import { explainFailure, type FailureExplanation } from './failures';
import { summarizeActivity, type ActivityLine } from './skills';
import { firstSentences, humanizeRef, paragraphs, stripMarkdown, truncate } from './text';
import type { StoryAgentStep, StoryEvent, StoryInput } from './types';

export type StepResult =
  | { type: 'plan'; summary: string | null; points: string[]; morePoints: number; full: string }
  | {
      type: 'review';
      verdict: 'approved' | 'changes' | 'rejected' | 'other';
      verdictLabel: string;
      summary: string;
      full: string;
      requestedChanges: string[];
    }
  | { type: 'note'; summary: string; full: string }
  | { type: 'directions'; count: number };

export type Tone = 'positive' | 'negative' | 'live' | 'neutral';

export interface StoryStep {
  id: string;
  /** "Planner", "Reviewer · source-checker". */
  label: string;
  kind: string;
  /** 1 for the first time this agent ran, 2 for its second round, … */
  round: number;
  /** What the agent was trying to do. */
  goal: string;
  status: string;
  statusLabel: string;
  tone: Tone;
  live: boolean;
  startedAt: string | null;
  durationMs: number | null;
  usd: number;
  toolCalls: number;
  activity: ActivityLine[];
  result: StepResult | null;
  failure: FailureExplanation | null;
  skipped: string | null;
}

export interface StoryLink {
  label: string;
  href: string | null;
  note?: string;
}

export interface CostRow {
  label: string;
  kind: string;
  usd: number;
  /** 0..1 of the run's total. */
  share: number;
  runs: number;
  turns: number;
}

export interface RunStory {
  /** Short title for the page head. */
  title: string;
  /** The full task text, when known. */
  task: string | null;
  statusLabel: string;
  tone: Tone;
  live: boolean;
  durationMs: number | null;
  usd: number;
  prs: StoryLink[];
  issues: StoryLink[];
  /** One sentence: how the run ended (or where it is). */
  outcome: string;
  /** Why the run itself failed, when that isn't a step's failure. */
  runFailure: FailureExplanation | null;
  /**
   * Things the user should know that didn't stop the run, such as a
   * repo mergecrew.yaml that wasn't applied (CONFIG_NOT_APPLIED).
   */
  notices: string[];
  steps: StoryStep[];
  costs: CostRow[];
}

const LIVE_STATUSES = new Set(['pending', 'queued', 'running', 'scheduled', 'dispatched']);

/* ─────────────── labels ─────────────── */

/** "Reviewer · source-checker" for specialists, "Reviewer" for stock agents. */
export function stepLabel(step: Pick<StoryAgentStep, 'agentKind' | 'input'>): string {
  const ref = (step.input as { agentRef?: unknown } | null)?.agentRef;
  if (typeof ref !== 'string') return step.agentKind;
  const norm = (v: string) => v.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return norm(ref) === norm(step.agentKind) ? step.agentKind : `${step.agentKind} · ${ref}`;
}

function specialistRef(step: StoryAgentStep): string | null {
  const label = stepLabel(step);
  const i = label.indexOf(' · ');
  return i === -1 ? null : label.slice(i + 3);
}

function goalFor(step: StoryAgentStep, round: number): string {
  const ref = specialistRef(step);
  switch (step.agentKind) {
    case 'Planner':
      return round > 1 ? 'Revised the plan.' : 'Read the code and wrote a plan for the task.';
    case 'Coder':
      return round > 1
        ? 'Went back to fix what the reviewer asked for.'
        : 'Made the changes the plan called for and committed them.';
    case 'Reviewer':
      if (ref) return `Checked the changes as the ${humanizeRef(ref)} specialist.`;
      return round > 1
        ? 'Checked the changes again.'
        : 'Checked the changes against the plan and the task.';
    case 'PM':
      return 'Turned the request into a spec the engineers can build.';
    case 'Discovery':
      return 'Looked for what to work on next.';
    default:
      return ref ? `Worked on the task as ${humanizeRef(ref)}.` : 'Worked on the task.';
  }
}

export function runStatusLabel(status: string): { label: string; tone: Tone } {
  switch (status) {
    case 'done':
    case 'completed':
    case 'succeeded':
      return { label: 'Finished', tone: 'positive' };
    case 'failed':
      return { label: 'Failed', tone: 'negative' };
    case 'running':
    case 'dispatched':
      return { label: 'Running', tone: 'live' };
    case 'pending':
    case 'queued':
    case 'scheduled':
      return { label: 'Waiting to start', tone: 'live' };
    case 'cancelled':
      return { label: 'Cancelled', tone: 'neutral' };
    case 'skipped':
      return { label: 'Skipped', tone: 'neutral' };
    default:
      if (status.startsWith('paused')) return { label: 'Paused', tone: 'neutral' };
      return { label: status.replace(/_/g, ' '), tone: 'neutral' };
  }
}

/* ─────────────── results ─────────────── */

/** The plan's opening paragraph and its top-level bullet points. */
export function planKeyPoints(
  md: string,
  maxPoints = 6,
): { summary: string | null; points: string[]; more: number } {
  const paras = paragraphs(md).filter(
    (p) => !/^#{1,6}\s/.test(p) && !/^\s*([-*+]|\d+\.)\s/.test(p),
  );
  const summary = paras[0] ? firstSentences(stripMarkdown(paras[0]), 3, 360) : null;
  const points: string[] = [];
  for (const line of md.split('\n')) {
    // Top-level bullets only (no indent), numbered or not.
    const m = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (!m) continue;
    const text = firstSentences(stripMarkdown(m[1]!), 1, 160);
    if (text) points.push(text);
  }
  return {
    summary,
    points: points.slice(0, maxPoints),
    more: Math.max(0, points.length - maxPoints),
  };
}

function verdictOf(v: unknown): {
  verdict: 'approved' | 'changes' | 'rejected' | 'other';
  label: string;
} {
  const s = String(v ?? '').toLowerCase();
  if (s === 'approve' || s === 'approved') return { verdict: 'approved', label: 'Approved' };
  if (/change/.test(s) || s === 'request_changes' || s === 'revise') {
    return { verdict: 'changes', label: 'Asked for changes' };
  }
  if (s === 'reject' || s === 'rejected') return { verdict: 'rejected', label: 'Rejected' };
  return { verdict: 'other', label: s ? s.replace(/_/g, ' ') : 'No verdict' };
}

function resultFor(step: StoryAgentStep): StepResult | null {
  const out = step.output;
  if (out === null || out === undefined) return null;
  if (typeof out === 'string') {
    const text = out.trim();
    if (!text) return null;
    const first = paragraphs(text)[0] ?? text;
    return { type: 'note', summary: firstSentences(stripMarkdown(first), 3, 360), full: text };
  }
  if (typeof out !== 'object') return null;
  const o = out as Record<string, unknown>;
  if (o.mode === 'discovery' && Array.isArray(o.directions)) {
    return { type: 'directions', count: o.directions.length };
  }
  if (typeof o.planMarkdown === 'string' && o.planMarkdown.trim()) {
    const kp = planKeyPoints(o.planMarkdown);
    return {
      type: 'plan',
      summary: kp.summary,
      points: kp.points,
      morePoints: kp.more,
      full: o.planMarkdown,
    };
  }
  if ('verdict' in o) {
    const v = verdictOf(o.verdict);
    const reasoning = typeof o.reasoning === 'string' ? o.reasoning.trim() : '';
    const changes = Array.isArray(o.requestedChanges)
      ? o.requestedChanges.filter((c): c is string => typeof c === 'string' && c.trim() !== '')
      : [];
    return {
      type: 'review',
      verdict: v.verdict,
      verdictLabel: v.label,
      summary: reasoning ? firstSentences(stripMarkdown(reasoning), 3, 360) : '',
      full: reasoning,
      requestedChanges: changes.map((c) => stripMarkdown(c)),
    };
  }
  for (const k of ['summary', 'message', 'markdown', 'text']) {
    if (typeof o[k] === 'string' && (o[k] as string).trim()) {
      const text = (o[k] as string).trim();
      return {
        type: 'note',
        summary: firstSentences(stripMarkdown(paragraphs(text)[0] ?? text), 3, 360),
        full: text,
      };
    }
  }
  return null;
}

function skipReason(step: StoryAgentStep): string | null {
  const out = step.output as { skipped?: unknown; skipReason?: unknown } | null;
  if (!out || typeof out !== 'object' || out.skipped !== true) return null;
  return typeof out.skipReason === 'string' ? out.skipReason : "its run condition didn't match";
}

/* ─────────────── links ─────────────── */

const ISSUE_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/g;

function issueLinks(input: StoryInput, steps: StoryAgentStep[]): StoryLink[] {
  const urls: string[] = [];
  if (input.intent?.issueUrl) urls.push(input.intent.issueUrl);
  if (input.intent?.body) urls.push(...(input.intent.body.match(ISSUE_URL_RE) ?? []));
  for (const s of steps) {
    for (const c of s.toolCalls) {
      if (!c.skillName.startsWith('tracker.') || c.isError) continue;
      if (c.skillName !== 'tracker.get_issue' && c.skillName !== 'tracker.create_issue') continue;
      const o = (c.output ?? {}) as Record<string, unknown>;
      const r = (o.output ?? o) as Record<string, unknown>;
      if (typeof r?.url === 'string') urls.push(r.url);
    }
  }
  const seen = new Set<string>();
  const links: StoryLink[] = [];
  for (const u of urls) {
    const href = safeVcsUrl(u);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const n = /\/issues\/(\d+)/.exec(href)?.[1];
    links.push({ label: n ? `Issue #${n}` : 'Issue', href });
  }
  return links;
}

function prLinks(input: StoryInput): StoryLink[] {
  const links: StoryLink[] = [];
  const seen = new Set<string>();
  for (const cs of input.changesets ?? []) {
    const href = safeVcsUrl(cs.prUrl);
    const n = cs.prNumber ?? (href ? Number(/\/pull\/(\d+)/.exec(href)?.[1]) || null : null);
    const key = href ?? cs.id;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!href && n === null) continue;
    links.push({
      label: n !== null ? `PR #${n}` : 'Pull request',
      href,
      note: cs.status.replace(/_/g, ' '),
    });
  }
  for (const e of input.events ?? []) {
    if (e.type !== 'CHANGESET_OPENED' && e.type !== 'BRANCH_UPDATE_STARTED') continue;
    const p = (e.payload ?? {}) as { prUrl?: unknown; prNumber?: unknown };
    const href = safeVcsUrl(p.prUrl);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    links.push({
      label: typeof p.prNumber === 'number' ? `PR #${p.prNumber}` : 'Pull request',
      href,
    });
  }
  return links;
}

/* ─────────────── title ─────────────── */

/** A short title from the task text: its first line, cut at a sentence or word boundary. */
export function taskTitle(task: string, max = 90): string {
  const firstLine = stripMarkdown(task.split('\n').find((l) => l.trim()) ?? task);
  const sentence = /^(.+?[.!?:])(\s|$)/.exec(firstLine)?.[1] ?? firstLine;
  return truncate(sentence.replace(/[.:]$/, ''), max);
}

/* ─────────────── build ─────────────── */

function ms(start: string | null, end: string | null, now: number): number | null {
  if (!start) return null;
  const a = new Date(start).getTime();
  const b = end ? new Date(end).getTime() : now;
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
}

export function buildRunStory(input: StoryInput, now: number = Date.now()): RunStory {
  const allSteps = input.workflows.flatMap((w) => w.agentSteps);
  // Story order is wall-clock order; steps that haven't started go last.
  const ordered = allSteps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const at = a.s.startedAt ? new Date(a.s.startedAt).getTime() : Number.MAX_SAFE_INTEGER;
      const bt = b.s.startedAt ? new Date(b.s.startedAt).getTime() : Number.MAX_SAFE_INTEGER;
      return at - bt || a.i - b.i;
    })
    .map(({ s }) => s);

  const rounds = new Map<string, number>();
  const steps: StoryStep[] = ordered.map((s) => {
    const label = stepLabel(s);
    const round = (rounds.get(label) ?? 0) + 1;
    rounds.set(label, round);
    const skipped = skipReason(s);
    const st = runStatusLabel(skipped ? 'skipped' : s.status);
    const live = !skipped && LIVE_STATUSES.has(s.status);
    return {
      id: s.id,
      label,
      kind: s.agentKind,
      round,
      goal: goalFor(s, round),
      status: s.status,
      statusLabel: live && s.status === 'running' ? 'Working' : st.label,
      tone: st.tone,
      live,
      startedAt: s.startedAt,
      durationMs: ms(s.startedAt, s.finishedAt, now),
      usd: Number(s.totalUsdEstimate ?? 0),
      toolCalls: s.toolCalls.length,
      activity: summarizeActivity(s.toolCalls),
      result: skipped ? null : resultFor(s),
      failure: s.status === 'failed' ? explainFailure(s.failureReason ?? 'failed') : null,
      skipped,
    };
  });

  const usdTotal = steps.reduce((a, s) => a + s.usd, 0);
  const costMap = new Map<string, CostRow>();
  for (const s of ordered) {
    const label = stepLabel(s);
    const row = costMap.get(label) ?? {
      label,
      kind: s.agentKind,
      usd: 0,
      share: 0,
      runs: 0,
      turns: 0,
    };
    row.usd += Number(s.totalUsdEstimate ?? 0);
    row.runs += 1;
    row.turns += s.modelTurns.length;
    costMap.set(label, row);
  }
  const costs = [...costMap.values()]
    .map((r) => ({ ...r, share: usdTotal > 0 ? r.usd / usdTotal : 0 }))
    .sort((a, b) => b.usd - a.usd);

  const status = runStatusLabel(input.run.status);
  const live = LIVE_STATUSES.has(input.run.status) || steps.some((s) => s.live);
  const savedTitle = input.run.taskTitle?.trim() || null;
  const savedGoal = input.run.taskGoal?.trim() || null;
  // The full task text when the run picked one up; else what was saved
  // on the run when it started (a run that stopped before claiming it).
  const task =
    input.intent?.body?.trim() ||
    (savedTitle ? (savedGoal ? `${savedTitle}\n\n${savedGoal}` : savedTitle) : null);
  const prs = prLinks(input);
  const plan = steps.find((s) => s.result?.type === 'plan');
  const title = savedTitle
    ? truncate(stripMarkdown(savedTitle), 90)
    : task
    ? taskTitle(task)
    : input.changesets?.[0]?.title
      ? truncate(input.changesets[0].title, 90)
      : `Run ${input.run.id.slice(0, 8)}`;

  const meta = input.run.metadata ?? {};
  const runReason = typeof meta.failureReason === 'string' ? meta.failureReason : null;
  const runDetail = typeof meta.failureDetail === 'string' ? meta.failureDetail : null;
  const failedStep = steps.find((s) => s.failure);
  const runFailure =
    runReason && !failedStep
      ? explainFailure(runDetail ? `${runReason}: ${runDetail}` : runReason)
      : null;

  // A run that ended "done" with a failed agent is one recorded before
  // the engine derived the final status from its steps; a run where the
  // review loop gave up still ends "done". Say so instead of "Finished".
  const stoppedEarly =
    !live &&
    status.tone === 'positive' &&
    (failedStep !== undefined ||
      (input.events ?? []).some((e) => e.type === 'REVIEW_LOOP_EXHAUSTED'));

  return {
    title,
    task,
    statusLabel:
      live && status.tone !== 'live' ? 'Running' : stoppedEarly ? 'Stopped early' : status.label,
    tone: live ? 'live' : stoppedEarly ? 'negative' : status.tone,
    live,
    durationMs: ms(input.run.startedAt, input.run.finishedAt, now),
    usd: usdTotal,
    prs,
    issues: issueLinks(input, allSteps),
    outcome: outcomeOf(input, steps, prs, live, plan !== undefined),
    runFailure,
    notices: noticesOf(input.events ?? []),
    steps,
    costs,
  };
}

function noticesOf(events: StoryEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== 'CONFIG_NOT_APPLIED') continue;
    const message = (e.payload as { message?: unknown } | undefined)?.message;
    const text =
      typeof message === 'string' && message.trim()
        ? message.trim()
        : 'mergecrew.yaml in the repo was not applied.';
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function outcomeOf(
  input: StoryInput,
  steps: StoryStep[],
  prs: StoryLink[],
  live: boolean,
  hasPlan: boolean,
): string {
  const events = input.events ?? [];
  const lastReview = [...steps].reverse().find((s) => s.result?.type === 'review');
  const review = lastReview?.result?.type === 'review' ? lastReview.result : null;

  if (live) {
    const current = [...steps].reverse().find((s) => s.live);
    if (input.run.status.startsWith('paused')) return 'The run is paused.';
    return current
      ? `In progress: the ${current.label} is working on it now.`
      : 'In progress: waiting for the first agent to start.';
  }
  const gate = [...events].reverse().find((e) => e.type === 'RUN_PAUSED_GATE');
  if (input.run.status.startsWith('paused') && gate) {
    const reason = (gate.payload as { reason?: unknown } | undefined)?.reason;
    return `Waiting for approval${typeof reason === 'string' ? `: ${truncate(reason, 140)}` : '.'}`;
  }
  const update = branchUpdateOutcome(events, review?.verdict ?? null);
  if (update) return update;
  const exhausted = [...events].reverse().find((e) => e.type === 'REVIEW_LOOP_EXHAUSTED');
  const failedStep = steps.find((s) => s.failure);
  const prPart =
    prs.length > 0
      ? `Opened ${prs.map((p) => p.label.replace(/^PR /, 'pull request ')).join(' and ')}`
      : null;

  if (exhausted) {
    const rounds = (exhausted.payload as { coderRounds?: unknown } | undefined)?.coderRounds;
    const n = typeof rounds === 'number' ? `${rounds} rounds` : 'several rounds';
    return `${prPart ? `${prPart}, but the` : 'Stopped: the'} reviewer still wanted changes after ${n} of fixes.`;
  }
  if (failedStep?.failure) {
    const t = failedStep.failure.title;
    // "The organization reached its cap." isn't something the agent did.
    if (/^(The|No|This)\b/.test(t)) {
      return `${prPart ? `${prPart}, then it stopped` : 'Stopped'} while the ${failedStep.label} was working: ${lowerFirst(t)}`;
    }
    return `${prPart ? `${prPart}, then the` : 'Stopped: the'} ${failedStep.label} ${lowerFirst(t)}`;
  }
  if (input.run.status === 'failed') {
    const reason =
      typeof input.run.metadata?.failureReason === 'string'
        ? input.run.metadata.failureReason
        : null;
    return reason ? `Stopped: ${lowerFirst(explainFailure(reason)!.title)}` : 'The run failed.';
  }
  if (input.run.status === 'cancelled') {
    const why = input.run.metadata?.cancelReason;
    if (why === 'task_unavailable') {
      return 'Skipped: its task was cancelled or taken by another run before this run’s turn. Nothing was spent.';
    }
    if (why === 'issue_claimed') {
      return 'Stopped: someone else had already taken its GitHub issue (it was assigned or marked in progress). The issue was left as it was.';
    }
    if (why === 'issue_closed') {
      return 'Stopped: its GitHub issue was closed before work started. The issue was left as it was.';
    }
    if (why === 'batch_cancelled' || why === 'batch_stopped') {
      return 'Not started: an earlier run started with it was cancelled or stopped.';
    }
    if (why === 'paused') return 'Not started: runs were paused.';
    if (why === 'org_spend_limit_reached') {
      return 'Not started: the organization reached its monthly spend limit. Nothing was spent.';
    }
    return 'The run was cancelled.';
  }
  const directions = steps.find((s) => s.result?.type === 'directions');
  if (directions?.result?.type === 'directions') {
    return `Suggested ${directions.result.count} directions to work on next. Pick one below to start a run.`;
  }
  if (prPart) {
    if (review?.verdict === 'approved') return `${prPart} and the reviewer approved it.`;
    if (review?.verdict === 'changes') return `${prPart}; the reviewer asked for changes.`;
    return `${prPart}.`;
  }
  if (steps.length === 0) return 'Nothing ran.';
  const planOnly = (input.run.metadata?.runOptions as { planOnly?: unknown } | undefined)?.planOnly === true;
  if (planOnly) return 'Plan only: finished with a plan, no code was changed. The task is back in the queue.';
  if (hasPlan && !steps.some((s) => s.kind === 'Coder'))
    return 'Finished with a plan; no code was changed.';
  return 'Finished without opening a pull request.';
}

/** Why a branch update stopped, in words (BRANCH_UPDATE_GAVE_UP `reason`). */
const BRANCH_UPDATE_REASONS: Record<string, string> = {
  plan_gap: 'the Coder could not resolve the conflicts without guessing',
  checks_failed: 'the checks still failed on the merged code',
  checks_not_run: 'the checks were not run on the merged code',
  merge_incomplete: 'the merge was not finished',
  nothing_to_push: 'there was nothing to push',
  head_moved: 'someone pushed to the branch in the meantime',
  blocked: 'the merged change hit a guardrail',
  push_failed: 'the push was refused',
  unsupported_runner: 'this runner can’t update branches',
  prepare_failed: 'the branch could not be checked out and merged',
  review_not_approved: 'the reviewers didn’t approve the merge',
  step_failed: 'an agent step failed',
};

/** The outcome of a branch update run, or null for any other run. */
function branchUpdateOutcome(events: StoryEvent[], verdict: string | null): string | null {
  const started = events.find((e) => e.type === 'BRANCH_UPDATE_STARTED');
  if (!started) return null;
  const p = (started.payload ?? {}) as { prNumber?: unknown; baseBranch?: unknown };
  const pr = typeof p.prNumber === 'number' ? `pull request #${p.prNumber}` : 'the pull request';
  const base = typeof p.baseBranch === 'string' ? p.baseBranch : 'its base branch';
  const gaveUp = [...events].reverse().find((e) => e.type === 'BRANCH_UPDATE_GAVE_UP');
  const pushed = events.some((e) => e.type === 'BRANCH_UPDATE_PUSHED');
  if (gaveUp) {
    const g = (gaveUp.payload ?? {}) as { reason?: unknown; handedBack?: unknown };
    const why = BRANCH_UPDATE_REASONS[String(g.reason)] ?? 'it gave up';
    const back = g.handedBack === true ? ' The owner was asked to update it.' : '';
    return `${pushed ? `Merged ${base} into ${pr}, but` : `Could not update ${pr} with ${base}:`} ${why}.${back}`;
  }
  if (pushed) {
    return verdict === 'approved'
      ? `Merged ${base} into ${pr} and the reviewer approved the update.`
      : `Merged ${base} into ${pr}.`;
  }
  return null;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
