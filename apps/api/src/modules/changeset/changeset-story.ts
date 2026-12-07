/**
 * Pure helpers that turn what a run left behind (the task, the Planner's
 * plan, the Coder's report, the Reviewer's verdicts, timeline events and
 * the live PR) into a readable story for the changeset pages. Nothing
 * here calls an LLM or the network; every input may be missing, so each
 * helper degrades to null / an empty list for old changesets.
 */
import type { CiState, CiSummary, PullRequestDetail, PullRequestSnapshot } from '@mergecrew/adapters-vcs';

/**
 * One status a person can act on, folded from the stored status, the
 * live PR, CI and the agent reviewer's latest verdict.
 */
export type ChangesetDisplayStatus =
  | 'merged'
  | 'shipped'
  | 'closed'
  | 'ci_failing'
  | 'changes_requested'
  | 'in_review'
  | 'open'
  | 'rolled_back'
  | 'dropped'
  | 'blocked'
  | 'deferred'
  | 'tests_failed'
  | 'dry_run'
  | 'in_progress';

export type ReviewVerdict = 'approve' | 'request_changes';

export function deriveDisplayStatus(input: {
  status: string;
  isDryRun?: boolean | null;
  droppedAt?: Date | string | null;
  prNumber?: number | null;
  pr?: Pick<PullRequestSnapshot, 'state' | 'isDraft'> | null;
  ci?: CiState | null;
  reviewVerdict?: ReviewVerdict | null;
}): ChangesetDisplayStatus {
  const { status, pr } = input;
  if (status === 'rolled_back') return 'rolled_back';
  if (input.droppedAt) return 'dropped';
  if (status === 'blocked') return 'blocked';
  if (pr?.state === 'merged') return status === 'promoted' ? 'shipped' : 'merged';
  if (pr?.state === 'closed') return 'closed';
  if (status === 'promoted') return 'shipped';
  if (input.isDryRun && !input.prNumber) return 'dry_run';
  // pr_open / dev_deployed mean the change reached review even when an
  // older row never stored the PR number.
  if (input.prNumber || pr || status === 'pr_open' || status === 'dev_deployed') {
    if (input.ci === 'failing') return 'ci_failing';
    if (input.reviewVerdict === 'request_changes') return 'changes_requested';
    if (input.reviewVerdict === 'approve' && !pr?.isDraft) return 'open';
    return 'in_review';
  }
  if (status === 'deferred') return 'deferred';
  if (status === 'tests_failed') return 'tests_failed';
  return 'in_progress';
}

// ─── text ────────────────────────────────────────────────────────────────

/** Markdown → plain prose: no code fences, comments, headings, emphasis or link syntax. */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** Trim to `max` characters at a word boundary, with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
}

/**
 * The first sentence of the first real paragraph: skips headings (a
 * plan's "# Plan") so the line says something.
 */
export function firstSentence(md: string | null | undefined, max = 200): string | null {
  if (!md || typeof md !== 'string') return null;
  const paragraphs = md
    .replace(/```[\s\S]*?```/g, '\n\n')
    .split(/\n\s*\n/)
    .map((p) => plainText(p.replace(/^\s{0,3}#{1,6}\s.*$/gm, '')).replace(/\s*\n\s*/g, ' '))
    .filter((p) => p.length > 0);
  const para = paragraphs[0];
  if (!para) return null;
  const m = /^(.+?[.!?])(?=\s+[A-Z0-9"'(`]|\s*$)/.exec(para);
  return clip((m ? m[1]! : para).trim(), max);
}

/**
 * The part of a PR body a person wrote, without mergecrew's own
 * scaffolding (marker comment, title heading, separator, footer).
 */
export function prBodyText(body: string | null | undefined, title?: string | null): string | null {
  if (!body) return null;
  const titleLine = title ? title.trim().toLowerCase() : null;
  const kept = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (/^_?authored by a mergecrew agent/i.test(t)) return false;
      if (titleLine && /^#{1,6}\s/.test(t) && t.replace(/^#{1,6}\s+/, '').toLowerCase() === titleLine) {
        return false;
      }
      return true;
    })
    .join('\n');
  const text = plainText(kept);
  return text.length > 0 ? kept.trim() : null;
}

/** The task's headline: its first line, clipped. */
export function taskHeadline(task: string | null | undefined, max = 160): string | null {
  if (!task) return null;
  const line = task.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  return line ? clip(plainText(line), max) : null;
}

/**
 * One-line summary of what the change did, from what exists, in order:
 * the Coder's report, the PR body, the plan, then the task itself.
 */
export function deriveSummary(input: {
  coderReport?: string | null;
  prBody?: string | null;
  plan?: string | null;
  task?: string | null;
}): string | null {
  return (
    firstSentence(input.coderReport) ??
    firstSentence(input.prBody) ??
    firstSentence(input.plan) ??
    firstSentence(input.task)
  );
}

// ─── steps & cost ────────────────────────────────────────────────────────

export interface StoryStep {
  id: string;
  agentKind: string;
  graphNodeKey: string | null;
  status: string;
  attempt?: number;
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  totalUsdEstimate: unknown;
  output: unknown;
  failureReason?: string | null;
}

export function usd(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Display name for a step's agent ("planner" → "Planner"). */
export function agentName(step: Pick<StoryStep, 'agentKind' | 'graphNodeKey'>): string {
  const raw = step.graphNodeKey || step.agentKind || 'agent';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function costByAgent(steps: StoryStep[]): Array<{ agent: string; usd: number; steps: number }> {
  const by = new Map<string, { agent: string; usd: number; steps: number }>();
  for (const s of steps) {
    const agent = agentName(s);
    const row = by.get(agent) ?? { agent, usd: 0, steps: 0 };
    row.usd += usd(s.totalUsdEstimate);
    row.steps += 1;
    by.set(agent, row);
  }
  return [...by.values()];
}

export function planOf(step: Pick<StoryStep, 'output'> | undefined): string | null {
  const o = step?.output as { planMarkdown?: unknown } | null | undefined;
  return o && typeof o === 'object' && typeof o.planMarkdown === 'string' ? o.planMarkdown : null;
}

/** The Coder's final message. Stored as a JSON string; tolerate `{summary|text|message}` objects. */
export function coderReportOf(step: Pick<StoryStep, 'output'> | undefined): string | null {
  const o = step?.output;
  if (typeof o === 'string') return o.trim() || null;
  if (o && typeof o === 'object') {
    for (const k of ['summary', 'text', 'message', 'report'] as const) {
      const v = (o as Record<string, unknown>)[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return null;
}

export function reviewOf(step: Pick<StoryStep, 'output'> | undefined): {
  verdict: ReviewVerdict | null;
  reasoning: string | null;
  requestedChanges: string[];
} {
  const o = (step?.output ?? null) as
    | { verdict?: unknown; reasoning?: unknown; requestedChanges?: unknown }
    | null;
  const verdict = o?.verdict === 'approve' || o?.verdict === 'request_changes' ? o.verdict : null;
  const reasoning = typeof o?.reasoning === 'string' ? o.reasoning : null;
  const requestedChanges = Array.isArray(o?.requestedChanges)
    ? o!.requestedChanges.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
    : [];
  return { verdict, reasoning, requestedChanges };
}

// ─── timeline ────────────────────────────────────────────────────────────

export type StoryEventKind =
  | 'planned'
  | 'coded'
  | 'reviewed'
  | 'step_failed'
  | 'commit'
  | 'pr_opened'
  | 'ready_for_review'
  | 'deployed'
  | 'loop_exhausted'
  | 'branch_update'
  | 'ci'
  | 'merged'
  | 'closed'
  | 'promoted'
  | 'rolled_back'
  | 'dropped';

export interface StoryEvent {
  kind: StoryEventKind;
  at: string | null;
  title: string;
  detail?: string | null;
  /** Full text behind `detail` (plan, report, reasoning), shown on demand. */
  body?: string | null;
  agent?: string;
  costUsd?: number;
  /** 1-based coder/reviewer round, so rework loops read as "round 2". */
  round?: number;
  verdict?: ReviewVerdict | null;
  requestedChanges?: string[];
  sha?: string | null;
  url?: string | null;
  ci?: CiSummary | null;
}

export interface StoryTimelineEvent {
  type: string;
  occurredAt: Date | string;
  payload: unknown;
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

/**
 * Planned → coded (commits) → reviewed (verdicts, rework rounds) → PR
 * opened → CI → merged, each with its time and the agent's cost.
 */
export function buildTimeline(input: {
  steps: StoryStep[];
  events: StoryTimelineEvent[];
  pr?: Pick<PullRequestDetail, 'state' | 'mergedAt' | 'closedAt' | 'commits' | 'ci' | 'url'> | null;
}): StoryEvent[] {
  const out: StoryEvent[] = [];
  const steps = [...input.steps].sort(
    (a, b) => (Date.parse(String(a.startedAt ?? '')) || 0) - (Date.parse(String(b.startedAt ?? '')) || 0),
  );
  let coderRound = 0;
  let reviewRound = 0;
  for (const s of steps) {
    const agent = agentName(s);
    const costUsd = usd(s.totalUsdEstimate);
    const at = iso(s.finishedAt ?? s.startedAt);
    const kind = (s.graphNodeKey || s.agentKind || '').toLowerCase();
    if (s.status === 'failed') {
      out.push({
        kind: 'step_failed',
        at,
        agent,
        costUsd,
        title: `${agent} stopped with an error`,
        detail: s.failureReason ? clip(s.failureReason, 300) : null,
      });
      continue;
    }
    if (s.status !== 'done') continue;
    if (kind.includes('planner')) {
      const plan = planOf(s);
      out.push({ kind: 'planned', at, agent, costUsd, title: `${agent} wrote the plan`, detail: firstSentence(plan, 240), body: plan });
    } else if (kind.includes('coder')) {
      coderRound += 1;
      const report = coderReportOf(s);
      out.push({
        kind: 'coded',
        at,
        agent,
        costUsd,
        round: coderRound,
        title: coderRound === 1 ? `${agent} made the change` : `${agent} reworked the change (round ${coderRound})`,
        detail: firstSentence(report, 240),
        body: report,
      });
    } else if (kind.includes('review')) {
      reviewRound += 1;
      const r = reviewOf(s);
      out.push({
        kind: 'reviewed',
        at,
        agent,
        costUsd,
        round: reviewRound,
        verdict: r.verdict,
        requestedChanges: r.requestedChanges,
        title:
          r.verdict === 'approve'
            ? `${agent} approved`
            : r.verdict === 'request_changes'
              ? `${agent} asked for changes`
              : `${agent} reviewed`,
        detail: firstSentence(r.reasoning, 240),
        body: r.reasoning,
      });
    } else {
      out.push({ kind: 'coded', at, agent, costUsd, title: `${agent} finished`, detail: firstSentence(coderReportOf(s), 240) });
    }
  }

  const prCommits = input.pr?.commits ?? [];
  const seenSha = new Set<string>();
  for (const c of prCommits) {
    seenSha.add(c.sha);
    out.push({
      kind: 'commit',
      at: iso(c.committedAt),
      title: `Commit ${c.sha.slice(0, 7)}`,
      detail: c.headline,
      sha: c.sha,
      url: c.url,
    });
  }

  for (const e of input.events) {
    const p = (e.payload ?? {}) as Record<string, any>;
    const at = iso(e.occurredAt);
    switch (e.type) {
      case 'CHANGESET_OPENED':
        if (typeof p.prNumber === 'number') {
          out.push({
            kind: 'pr_opened',
            at,
            title: `Pull request #${p.prNumber} opened`,
            ...(p.source === 'blocked_override'
              ? {
                  detail:
                    'An admin opened it anyway after the guardrails blocked it. It is a draft held for approval.',
                }
              : {}),
            url: typeof p.prUrl === 'string' ? p.prUrl : null,
          });
        } else if (typeof p.sha === 'string' && ![...seenSha].some((s) => s.startsWith(p.sha) || p.sha.startsWith(s))) {
          out.push({ kind: 'commit', at, title: `Commit ${p.sha.slice(0, 7)}`, detail: typeof p.title === 'string' ? p.title : null, sha: p.sha });
        }
        break;
      case 'CHANGESET_REVIEW_POSTED':
        if (p.flippedToReady) out.push({ kind: 'ready_for_review', at, title: 'Pull request marked ready for review' });
        break;
      case 'CHANGESET_DEV_DEPLOYED':
        out.push({ kind: 'deployed', at, title: 'Dev deploy started', url: typeof p.url === 'string' ? p.url : null });
        break;
      case 'REVIEW_LOOP_EXHAUSTED':
        out.push({
          kind: 'loop_exhausted',
          at,
          title: `Review loop stopped after ${Number(p.coderRounds ?? p.cap ?? 0) || 'several'} rounds`,
          detail: 'The reviewer still wanted changes, so the pull request was left for a person to finish.',
        });
        break;
      case 'BRANCH_UPDATE_STARTED':
        out.push({
          kind: 'branch_update',
          at,
          title: `Updating the branch with ${typeof p.baseBranch === 'string' ? p.baseBranch : 'its base'}`,
          detail:
            p.why === 'behind_failing'
              ? 'The base branch moved on and the checks failed on the combined code, so mergecrew merges the base into the pull request, fixes what broke and runs the checks.'
              : p.why === 'behind'
                ? 'The pull request fell behind its base branch, so mergecrew merges the base into it and runs the checks.'
                : 'The pull request conflicted with its base branch, so mergecrew merges the base into it and runs the checks.',
        });
        break;
      case 'BRANCH_UPDATE_PUSHED':
        out.push({
          kind: 'branch_update',
          at,
          title: 'Branch updated',
          detail:
            Array.isArray(p.conflicted) && p.conflicted.length > 0
              ? `Resolved conflicts in ${p.conflicted.length} file${p.conflicted.length === 1 ? '' : 's'}; the reviewers review the update.`
              : 'Merged cleanly; the reviewers review the update.',
        });
        break;
      case 'BRANCH_UPDATE_GAVE_UP':
        out.push({
          kind: 'loop_exhausted',
          at,
          title: 'Branch update stopped',
          detail: p.handedBack
            ? 'mergecrew stopped updating this pull request and asked the owner to do it.'
            : 'mergecrew tries again on a later pass.',
        });
        break;
      case 'CHANGESET_PROMOTED':
        out.push({ kind: 'promoted', at, title: 'Promoted to production' });
        break;
      case 'CHANGESET_ROLLED_BACK':
        out.push({ kind: 'rolled_back', at, title: 'Rolled back', url: typeof p.revertPrUrl === 'string' ? p.revertPrUrl : null });
        break;
      case 'CHANGESET_DROPPED':
        out.push(
          p.reason === 'dismissed'
            ? {
                kind: 'dropped',
                at,
                title: 'Dismissed',
                detail: 'Blocked by the guardrails and dismissed without a pull request.',
              }
            : p.reason === 'run_again'
              ? {
                  kind: 'dropped',
                  at,
                  title: 'Dismissed; the task was queued again',
                  detail: 'The next run picks the task up and makes a fresh change.',
                }
              : {
                  kind: 'dropped',
                  at,
                  title: 'Dropped from promotion',
                  url: typeof p.revertPrUrl === 'string' ? p.revertPrUrl : null,
                },
        );
        break;
      default:
        break;
    }
  }

  const ci = input.pr?.ci;
  if (ci && ci.state !== 'none') {
    const done = ci.checks.map((c) => Date.parse(c.completedAt ?? c.startedAt ?? '') || 0);
    const latest = done.length ? Math.max(...done) : 0;
    const failing = ci.checks.filter((c) => c.status === 'completed' && c.conclusion && c.conclusion !== 'success' && c.conclusion !== 'skipped' && c.conclusion !== 'neutral');
    out.push({
      kind: 'ci',
      at: latest ? new Date(latest).toISOString() : null,
      title: ci.state === 'passing' ? 'CI passed' : ci.state === 'failing' ? 'CI failed' : 'CI is running',
      detail:
        ci.state === 'failing'
          ? `Failing: ${failing.map((c) => (c.workflowName ? `${c.workflowName} / ${c.name}` : c.name)).join(', ')}`
          : `${ci.checks.length} check${ci.checks.length === 1 ? '' : 's'}`,
      ci,
    });
  }
  if (input.pr?.state === 'merged') {
    const byMergecrew = input.events.some((e) => e.type === 'CHANGESET_MERGED');
    out.push({
      kind: 'merged',
      at: iso(input.pr.mergedAt),
      title: byMergecrew ? 'Merged by mergecrew' : 'Merged',
      url: input.pr.url,
    });
  } else if (input.pr?.state === 'closed') {
    out.push({ kind: 'closed', at: iso(input.pr.closedAt), title: 'Closed without merging', url: input.pr.url });
  }

  // Stable sort by time; undated entries keep their place at the end.
  return out
    .map((e, i) => ({ e, i, t: e.at ? Date.parse(e.at) : Number.POSITIVE_INFINITY }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ e }) => e);
}
