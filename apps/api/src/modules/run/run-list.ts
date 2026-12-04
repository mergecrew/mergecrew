/**
 * What the runs list says about each run (#958): a human title, a
 * one-line outcome, its PRs with their state, a linked GitHub issue,
 * and the agents that ran. Pure functions so the wording is tested
 * without a database.
 */
import type { PullRequestState } from '@mergecrew/adapters-vcs';

export type OutcomeTone = 'positive' | 'neutral' | 'warning' | 'negative' | 'active';

export interface RunOutcome {
  tone: OutcomeTone;
  text: string;
}

export interface RunPr {
  number: number;
  url: string;
  /** State on GitHub when it could be read; null when unknown. */
  state: PullRequestState | null;
  /** Short words for the state ("merged", "open", "deployed to dev"). */
  label: string | null;
}

export interface RunIssue {
  number: number;
  url: string;
}

export interface RunAgent {
  name: string;
  steps: number;
}

export interface StepLike {
  agentKind: string;
  status: string;
  failureReason: string | null;
  startedAt: Date | string | null;
}

export interface ChangesetLike {
  title: string;
  status: string;
  prNumber: number | null;
  prUrl: string | null;
}

export interface IntentLike {
  body: string;
  sourceKey: string | null;
  /** Set on tasks queued from a GitHub issue. */
  issueUrl?: string | null;
  issueNumber?: number | null;
}

const TITLE_MAX = 120;

/** Leading `[tag]` budget-profile markers on an intent body. */
const LEADING_TAGS = /^(\s*\[[A-Za-z0-9][A-Za-z0-9_-]*\]\s*)+/;

/**
 * First meaningful line of free text, as a title: markdown markers and
 * leading `[tag]`s dropped, whitespace collapsed, cut at a word boundary.
 */
export function firstLine(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw
      .replace(LEADING_TAGS, '')
      .replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line) return truncate(line, TITLE_MAX);
  }
  return null;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

/**
 * Title for a run: the task saved on the run, else the task it picked
 * up (first line of the intent), else the goal its plan states, else the
 * title of the change it made.
 */
export function runTitle(opts: {
  taskTitle?: string | null;
  intents: IntentLike[];
  planGoal: string | null;
  changesets: ChangesetLike[];
}): { title: string | null; source: 'task' | 'plan' | 'change' | null } {
  const fromTask = firstLine(opts.taskTitle);
  if (fromTask) return { title: fromTask, source: 'task' };
  const fromIntent = firstLine(opts.intents[0]?.body);
  if (fromIntent) return { title: fromIntent, source: 'task' };
  const fromPlan = firstLine(opts.planGoal);
  if (fromPlan) return { title: fromPlan, source: 'plan' };
  const fromChange = firstLine(opts.changesets[0]?.title);
  if (fromChange) return { title: fromChange, source: 'change' };
  return { title: null, source: null };
}

/** Words for a PR state: GitHub's when known, else what mergecrew recorded. */
export function prLabel(state: PullRequestState | null, changesetStatus: string): string | null {
  if (state) return state;
  switch (changesetStatus) {
    case 'pr_open':
      return 'open';
    case 'dev_deployed':
      return 'deployed to dev';
    case 'promoted':
      return 'shipped';
    case 'rolled_back':
      return 'rolled back';
    default:
      return null;
  }
}

export function runPrs(changesets: ChangesetLike[], states: Map<number, PullRequestState>): RunPr[] {
  const seen = new Set<number>();
  const out: RunPr[] = [];
  for (const c of changesets) {
    if (!c.prUrl || c.prNumber == null || seen.has(c.prNumber)) continue;
    seen.add(c.prNumber);
    const state = states.get(c.prNumber) ?? null;
    out.push({ number: c.prNumber, url: c.prUrl, state, label: prLabel(state, c.status) });
  }
  return out;
}

/**
 * Plain words for why a step stopped. `stopped` is a limit or a person
 * saying no (the run behaved); `failed` is something breaking.
 */
export function describeFailure(reason: string | null | undefined): RunOutcome {
  const r = (reason ?? '').trim();
  const stopped = (text: string): RunOutcome => ({ tone: 'warning', text: `Stopped: ${text}` });
  const failed = (text: string): RunOutcome => ({ tone: 'negative', text: `Failed: ${text}` });
  if (!r) return { tone: 'negative', text: 'Failed' };
  if (/daily budget/i.test(r)) return stopped('daily spend budget reached');
  if (/monthly (spend )?(cap|limit)|^org_spend_limit_reached/i.test(r)) return stopped('monthly spend limit reached');
  if (r === 'run_budget_exhausted') return stopped('run budget reached');
  if (r === 'tokens') return stopped('token limit reached');
  if (r === 'usd') return stopped('step cost limit reached');
  if (r === 'tool_call_budget_exhausted') return stopped('tool-call limit reached');
  if (r === 'step_iteration_budget_exhausted') return stopped('step limit reached');
  if (r === 'run_cancelled') return { tone: 'neutral', text: 'Cancelled' };
  if (/^gate|operator closed|declined|rejected/i.test(r)) return stopped('approval declined');
  if (r === 'clone_failed') return failed("couldn't clone the repo");
  if (r.startsWith('runner_dead')) return failed('runner stopped responding');
  if (r.startsWith('runner_threw')) return failed('runner error');
  if (/^\d{3}\s*\{|rate.?limit|overloaded|invalid_request_error/i.test(r)) return failed('model API error');
  return failed(truncate(r.replace(/_/g, ' ').replace(/\s+/g, ' '), 60));
}

function time(v: Date | string | null): number {
  if (!v) return Number.POSITIVE_INFINITY;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

function byStart<T extends { startedAt: Date | string | null }>(steps: T[]): T[] {
  return [...steps].sort((a, b) => time(a.startedAt) - time(b.startedAt));
}

/** One line on how the run ended. */
export function runOutcome(opts: {
  status: string;
  steps: StepLike[];
  changesets: ChangesetLike[];
  prs: RunPr[];
}): RunOutcome {
  switch (opts.status) {
    case 'pending':
      return { tone: 'neutral', text: 'Waiting to start' };
    case 'running':
      return { tone: 'active', text: 'Running now' };
    case 'paused_rate_limit':
      return { tone: 'warning', text: 'Paused: model rate limit' };
    case 'paused_gate':
      return { tone: 'warning', text: 'Waiting for your approval' };
    case 'cancelled':
      return { tone: 'neutral', text: 'Cancelled' };
  }
  if (opts.prs.length > 0) {
    const [first, ...rest] = opts.prs;
    const more = rest.length > 0 ? ` and ${rest.length} more` : '';
    const label = first!.label ? ` · ${first!.label}` : '';
    return {
      tone: first!.state === 'closed' ? 'neutral' : 'positive',
      text: `Opened PR #${first!.number}${more}${label}`,
    };
  }
  const firstFailed = byStart(opts.steps).find((s) => s.status === 'failed');
  if (firstFailed) return describeFailure(firstFailed.failureReason);
  const cs = opts.changesets[0];
  if (cs) {
    if (cs.status === 'blocked') return { tone: 'warning', text: 'Blocked: change over the size limit' };
    if (cs.status === 'tests_failed') return { tone: 'negative', text: 'Tests failed, no PR opened' };
    return { tone: 'neutral', text: 'Made changes, no PR opened' };
  }
  if (opts.status === 'failed') return { tone: 'negative', text: 'Failed' };
  return { tone: 'neutral', text: 'Finished with no changes' };
}

/** Agents in the order they first ran, with how many steps each took. */
export function runAgents(steps: StepLike[]): RunAgent[] {
  const out: RunAgent[] = [];
  for (const s of byStart(steps)) {
    const name = s.agentKind;
    const hit = out.find((a) => a.name === name);
    if (hit) hit.steps += 1;
    else out.push({ name, steps: 1 });
  }
  return out;
}

/** `github:issue:<n>`, or `github:issue:<owner>/<repo>#<n>` (issues as the backlog). */
const ISSUE_KEY = /^(?:github|gh):issue:(?:([^/\s#]+\/[^/\s#]+)#)?(\d+)$/i;
const ISSUE_REF = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|issue)\s*:?\s+#(\d+)\b/i;

/**
 * The GitHub issue a run's task came from, when the task says so: a
 * `github:issue:[<owner>/<repo>#]<n>` source key, a link to an issue in the connected
 * repo, or "fixes #12" / "issue #12" in the text. Only for GitHub repos.
 */
export function linkedIssue(
  intents: IntentLike[],
  repo: { vcsProvider: string; repoFullName: string } | null,
): RunIssue | null {
  if (!repo || repo.vcsProvider !== 'github' || !repo.repoFullName) return null;
  const base = `https://github.com/${repo.repoFullName}/issues/`;
  const make = (n: string | undefined): RunIssue | null => {
    const number = Number(n);
    return Number.isInteger(number) && number > 0 ? { number, url: `${base}${number}` } : null;
  };
  const urlRe = new RegExp(
    `https://github\\.com/${repo.repoFullName.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/issues/(\\d+)`,
    'i',
  );
  for (const i of intents) {
    const fromKey = i.sourceKey ? ISSUE_KEY.exec(i.sourceKey) : null;
    // An issue key for another repo isn't this project's issue.
    if (fromKey && (!fromKey[1] || fromKey[1].toLowerCase() === repo.repoFullName.toLowerCase())) {
      return make(fromKey[2]);
    }
    const fromUrl = urlRe.exec(i.body);
    if (fromUrl) return make(fromUrl[1]);
    const fromRef = ISSUE_REF.exec(i.body);
    if (fromRef) return make(fromRef[1]);
  }
  return null;
}

const GOAL_MAX = 240;

/** The task's goal as one short line for the runs list, or null. */
export function runGoal(goal: string | null | undefined): string | null {
  if (!goal) return null;
  const text = goal
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? truncate(text, GOAL_MAX) : null;
}

export function durationMs(
  startedAt: Date | string | null | undefined,
  finishedAt: Date | string | null | undefined,
): number | null {
  if (!startedAt || !finishedAt) return null;
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}
