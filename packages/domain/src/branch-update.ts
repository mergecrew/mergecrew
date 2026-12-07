import { MERGECREW_BRANCH_PREFIX } from './auto-merge.js';
import { isPlanGapOutput, planGapText } from './plan-gap.js';

/**
 * Keeping open mergecrew pull requests up to date with their base.
 *
 * When another pull request merges first and touches the same lines, an
 * open mergecrew PR becomes conflicting: GitHub runs no CI on it and
 * auto-merge never fires. When the other PR merges cleanly but changes
 * something this PR's tests pin, the PR stays mergeable but its CI (run
 * on the merge with the base) fails, and it sits red. The auto-merge
 * pass spots both and starts a branch update run for the changeset: a
 * Coder step with a fixed instruction merges the base branch into the
 * PR branch, resolves the conflicts or fixes what the base change broke
 * (re-recording pinned values from a real run of the combined code),
 * runs the checks and pushes only when they pass. The new head then
 * goes through the same reviewers as a normal round, so auto-merge can
 * merge it.
 *
 * Pure: the orchestrator and the runner gather the inputs.
 */

/** Attempts on one PR head before mergecrew hands the PR back to its owner. */
export const BRANCH_UPDATE_MAX_ATTEMPTS = 3;

/**
 * Why a branch update started: the PR conflicts with its base; its CI
 * failed and its head is behind the base (`behind_failing`); or it is
 * merely behind a base it must be up to date with (`behind` mode).
 */
export type BranchUpdateWhy = 'conflicting' | 'behind_failing' | 'behind';

/**
 * When the auto-merge pass updates a PR (mergecrew.yaml
 * `autoMerge.updateBranches`):
 * - `conflicting` (default): it conflicts with its base, or its CI failed
 *   while its head is behind the base (the base moved and broke it);
 * - `behind`: also when it is merely behind a base the repository
 *   requires branches to be up to date with;
 * - `off`: never.
 */
export const BRANCH_UPDATE_MODES = ['conflicting', 'behind', 'off'] as const;
export type BranchUpdateMode = (typeof BRANCH_UPDATE_MODES)[number];
export const DEFAULT_BRANCH_UPDATE_MODE: BranchUpdateMode = 'conflicting';

/** The project's mode from its parsed lifecycle; the default when unset or unknown. */
export function branchUpdateModeOf(cfg: unknown): BranchUpdateMode {
  const v = obj(obj(cfg)?.autoMerge)?.updateBranches;
  return typeof v === 'string' && (BRANCH_UPDATE_MODES as readonly string[]).includes(v)
    ? (v as BranchUpdateMode)
    : DEFAULT_BRANCH_UPDATE_MODE;
}

/**
 * What a branch update run works on, stored on the run as
 * `daily_runs.metadata.branchUpdate`.
 */
export interface BranchUpdateRequest {
  changesetId: string;
  /** The run that opened the pull request (the changeset's run). */
  sourceRunId: string;
  prNumber: number;
  prUrl?: string | null;
  /** The PR branch (`mergecrew/…`). */
  branch: string;
  /** The branch the PR merges into. */
  baseBranch: string;
  /** The PR head when the update was started; the update builds on it. */
  previousHeadSha: string;
  /** Workflow of the run that opened the PR: its reviewers review the update. */
  workflowId?: string | null;
  /** 1-based attempt on `previousHeadSha`. */
  attempt: number;
  /** Why the update started. */
  why: BranchUpdateWhy;
  /** The base branch's tip when the update started (null in older runs). */
  baseSha?: string | null;
  /** Names of the CI checks that failed (`behind_failing` only). */
  failingChecks?: string[];
}

/** How a branch update run ended, stored next to the request when it ends. */
export interface BranchUpdateOutcome {
  /** The update was pushed (`headSha`), whatever the review said after. */
  pushed: boolean;
  headSha?: string | null;
  /** Set when the update didn't reach an approved head. */
  gaveUpReason?: BranchUpdateGaveUpReason | null;
  /** mergecrew stopped retrying this head and posted on the PR's issue. */
  handedBack: boolean;
}

export type BranchUpdateGaveUpReason =
  | 'plan_gap'
  | 'checks_not_run'
  | 'checks_failed'
  | 'merge_incomplete'
  | 'nothing_to_push'
  | 'head_moved'
  | 'blocked'
  | 'push_failed'
  | 'unsupported_runner'
  | 'prepare_failed'
  | 'review_not_approved'
  | 'step_failed';

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** The run's branch update request, or null for any other run. */
export function branchUpdateOf(metadata: unknown): BranchUpdateRequest | null {
  const raw = obj(obj(metadata)?.branchUpdate);
  if (!raw) return null;
  const changesetId = str(raw.changesetId);
  const sourceRunId = str(raw.sourceRunId);
  const branch = str(raw.branch);
  const baseBranch = str(raw.baseBranch);
  const previousHeadSha = str(raw.previousHeadSha);
  const prNumber =
    typeof raw.prNumber === 'number' && Number.isInteger(raw.prNumber) ? raw.prNumber : null;
  if (
    !changesetId ||
    !sourceRunId ||
    !branch ||
    !baseBranch ||
    !previousHeadSha ||
    prNumber === null
  ) {
    return null;
  }
  if (!branch.startsWith(MERGECREW_BRANCH_PREFIX)) return null;
  const attempt = typeof raw.attempt === 'number' && raw.attempt >= 1 ? Math.floor(raw.attempt) : 1;
  return {
    changesetId,
    sourceRunId,
    prNumber,
    prUrl: str(raw.prUrl),
    branch,
    baseBranch,
    previousHeadSha,
    workflowId: str(raw.workflowId),
    attempt,
    why: raw.why === 'behind' || raw.why === 'behind_failing' ? raw.why : 'conflicting',
    baseSha: str(raw.baseSha),
    failingChecks: Array.isArray(raw.failingChecks)
      ? raw.failingChecks
          .filter((n): n is string => typeof n === 'string')
          .slice(0, 20)
          .map((n) => n.slice(0, 200))
      : [],
  };
}

/** The stored outcome of a branch update run, or null while it hasn't ended. */
export function branchUpdateOutcomeOf(metadata: unknown): BranchUpdateOutcome | null {
  const raw = obj(obj(obj(metadata)?.branchUpdate)?.outcome);
  if (!raw) return null;
  return {
    pushed: raw.pushed === true,
    headSha: str(raw.headSha),
    gaveUpReason: (str(raw.gaveUpReason) as BranchUpdateGaveUpReason | null) ?? null,
    handedBack: raw.handedBack === true,
  };
}

/**
 * Commits mergecrew writes are authored as `mergecrew@<org>.mergecrew.dev`
 * (agents) or `…@mergecrew.dev` (bot flows). Any other author on the PR
 * head means a person pushed to the branch, and the PR is theirs now.
 */
export function isMergecrewCommitAuthor(email: string | null | undefined): boolean {
  if (typeof email !== 'string') return false;
  const e = email.trim().toLowerCase();
  return e.endsWith('@mergecrew.dev') || e.endsWith('.mergecrew.dev');
}

// ─── Detection ──────────────────────────────────────────────────────────

export type BranchUpdateSkipReason =
  | 'off'
  | 'not_open'
  | 'draft'
  | 'base_not_default'
  | 'not_mergecrew_branch'
  | 'run_not_done'
  | 'not_reviewed'
  | 'no_head'
  | 'up_to_date'
  | 'person_pushed'
  | 'in_flight'
  | 'handed_back'
  | 'attempts_exhausted'
  | 'tried_on_base';

export type BranchUpdateDecision =
  | { update: true; why: BranchUpdateWhy; attempt: number }
  | { update: false; reason: BranchUpdateSkipReason };

/** An earlier branch update run of the same changeset. */
export interface BranchUpdateAttempt {
  previousHeadSha: string;
  /** The base tip the attempt started from (null in older runs). */
  baseSha?: string | null;
  /** The run's status (pending / running / paused_* / done / failed / cancelled). */
  status: string;
  handedBack: boolean;
}

const ENDED = new Set(['done', 'failed', 'cancelled']);

export interface BranchUpdateInput {
  mode: BranchUpdateMode;
  pr: {
    state: 'open' | 'closed' | 'merged';
    isDraft: boolean;
    baseBranch: string;
    headBranch: string;
    headSha: string | null;
    /** GitHub's `mergeable`: null while GitHub hasn't worked it out. */
    mergeable: 'mergeable' | 'conflicting' | 'unknown' | null;
    /** The branch is behind a base it must be up to date with (null: not checked). */
    behind?: boolean | null;
    /** Rolled-up CI state of the head (null: unknown). */
    ci?: 'passing' | 'failing' | 'pending' | 'none' | null;
    /**
     * The base has commits the head lacks (compare `behind_by` > 0),
     * whatever branch protection says. Null: not checked.
     */
    behindBase?: boolean | null;
    /** The base branch's tip when `behindBase` was checked. */
    baseSha?: string | null;
    /** Author email of the head commit (null: unknown). */
    headAuthorEmail: string | null;
  };
  /** Branch mergecrew opens pull requests against. */
  baseBranch: string;
  changesetBranch: string;
  /** The run that opened the PR finished (`done`). */
  runDone: boolean;
  /** The PR's latest review approved it (at any head). */
  reviewApproved: boolean;
  /** This changeset's earlier branch update runs. */
  attempts: readonly BranchUpdateAttempt[];
  maxAttempts?: number;
}

/**
 * Whether the auto-merge pass starts a branch update for one PR. Only
 * mergecrew's own approved PRs from finished runs, never a branch a
 * person pushed to, one update at a time, and at most `maxAttempts` on
 * the same head (a PLAN_GAP or a failed review hands it back sooner).
 *
 * A PR whose CI failed is updated only when its head is behind its base:
 * the base moved and the combined code broke. Failing CI on a head that
 * has the whole base is a genuine failure and is left alone. Such an
 * update runs once per (head, base) pair: after an attempt, the next one
 * waits for the base to move again.
 */
export function branchUpdateDecision(input: BranchUpdateInput): BranchUpdateDecision {
  const skip = (reason: BranchUpdateSkipReason): BranchUpdateDecision => ({
    update: false,
    reason,
  });
  const { pr } = input;
  if (input.mode === 'off') return skip('off');
  if (pr.state !== 'open') return skip('not_open');
  if (pr.isDraft) return skip('draft');
  if (pr.baseBranch !== input.baseBranch) return skip('base_not_default');
  if (
    !pr.headBranch.startsWith(MERGECREW_BRANCH_PREFIX) ||
    pr.headBranch !== input.changesetBranch
  ) {
    return skip('not_mergecrew_branch');
  }
  if (!input.runDone) return skip('run_not_done');
  if (!input.reviewApproved) return skip('not_reviewed');
  if (!pr.headSha) return skip('no_head');
  const conflicting = pr.mergeable === 'conflicting';
  const behindFailing =
    !conflicting && pr.ci === 'failing' && pr.behindBase === true && !!pr.baseSha;
  const behind = input.mode === 'behind' && pr.behind === true;
  if (!conflicting && !behindFailing && !behind) return skip('up_to_date');
  const why: BranchUpdateWhy = conflicting
    ? 'conflicting'
    : behindFailing
      ? 'behind_failing'
      : 'behind';
  // A person pushed to the branch: it's theirs now.
  if (!isMergecrewCommitAuthor(pr.headAuthorEmail)) return skip('person_pushed');
  if (input.attempts.some((a) => !ENDED.has(a.status))) return skip('in_flight');
  const onHead = input.attempts.filter((a) => a.previousHeadSha === pr.headSha);
  if (onHead.some((a) => a.handedBack)) return skip('handed_back');
  const max = input.maxAttempts ?? BRANCH_UPDATE_MAX_ATTEMPTS;
  if (onHead.length >= max) return skip('attempts_exhausted');
  if (why === 'behind_failing' && onHead.some((a) => a.baseSha === pr.baseSha)) {
    return skip('tried_on_base');
  }
  return { update: true, why, attempt: onHead.length + 1 };
}

// ─── The update step ────────────────────────────────────────────────────

/** What the runner records on the Coder step of a branch update run. */
export interface BranchUpdateStepResult {
  pushed: boolean;
  reason?: BranchUpdateGaveUpReason;
  headSha?: string | null;
  previousHeadSha?: string | null;
  /** Files git couldn't merge on its own. */
  conflicted?: string[];
  /** The Coder's own words when it stopped (PLAN_GAP text), trimmed. */
  text?: string | null;
}

/** The branch update result a step's output carries, or null. */
export function branchUpdateResultOf(output: unknown): BranchUpdateStepResult | null {
  const raw = obj(obj(output)?.branchUpdate);
  if (!raw) return null;
  return {
    pushed: raw.pushed === true,
    reason: (str(raw.reason) as BranchUpdateGaveUpReason | null) ?? undefined,
    headSha: str(raw.headSha),
    previousHeadSha: str(raw.previousHeadSha),
    conflicted: Array.isArray(raw.conflicted)
      ? raw.conflicted.filter((p): p is string => typeof p === 'string')
      : [],
    text: str(raw.text),
  };
}

/** One build / test tool call the Coder made in the update step. */
export interface BranchUpdateCheck {
  skill: string;
  failed: boolean;
}

/** Tool calls that count as "the checks ran" for a branch update. */
export const BRANCH_UPDATE_CHECK_SKILLS: readonly string[] = [
  'build.run_unit_tests',
  'build.run_typecheck',
  'build.run_integration_tests',
  'build.run_lint',
];

export type BranchUpdatePushGate =
  | { push: true }
  | { push: false; reason: BranchUpdateGaveUpReason; text?: string | null };

/**
 * Whether the runner pushes the updated branch after the Coder step.
 * Pushes only a finished merge (no merge in progress, no unmerged paths,
 * the base is in the branch) with new commits, and only when the Coder
 * ran the checks and the last run of each one passed. A PLAN_GAP answer
 * never pushes.
 */
export function branchUpdatePushGate(input: {
  coderOutput: unknown;
  mergeInProgress: boolean;
  unmergedPaths: readonly string[];
  baseMerged: boolean;
  headChanged: boolean;
  checks: readonly BranchUpdateCheck[];
}): BranchUpdatePushGate {
  if (isPlanGapOutput(input.coderOutput)) {
    return { push: false, reason: 'plan_gap', text: planGapText(input.coderOutput) };
  }
  if (input.mergeInProgress || input.unmergedPaths.length > 0 || !input.baseMerged) {
    return { push: false, reason: 'merge_incomplete' };
  }
  if (!input.headChanged) return { push: false, reason: 'nothing_to_push' };
  const last = new Map<string, boolean>();
  for (const c of input.checks) {
    if (BRANCH_UPDATE_CHECK_SKILLS.includes(c.skill)) last.set(c.skill, c.failed);
  }
  if (last.size === 0) return { push: false, reason: 'checks_not_run' };
  if ([...last.values()].some((failed) => failed)) return { push: false, reason: 'checks_failed' };
  return { push: true };
}

// ─── Routing the update run ─────────────────────────────────────────────

/**
 * The reviewers that review a branch update, in order: the graph's own
 * reviewer (or the workflow's first reviewer without a graph), then the
 * workflow's other reviewers, as a normal round.
 */
export function branchUpdateReviewChain(opts: {
  /** The workflow's Reviewer-kind agents, in workflow order. */
  workflowReviewers: readonly string[];
  /** Reviewer-kind agents bound to graph nodes (empty without a graph). */
  graphReviewers: readonly string[];
  /** Used when neither lists a reviewer. */
  fallback?: string | null;
}): string[] {
  const chain: string[] = [];
  const primary = opts.graphReviewers[0] ?? opts.workflowReviewers[0] ?? opts.fallback ?? null;
  if (primary) chain.push(primary);
  const inGraph = new Set(opts.graphReviewers);
  for (const ref of opts.workflowReviewers) {
    if (!inGraph.has(ref) && !chain.includes(ref)) chain.push(ref);
  }
  return chain;
}

export type BranchUpdateNext =
  | { kind: 'dispatch'; ref: string }
  | { kind: 'end'; reason: BranchUpdateGaveUpReason | null };

/**
 * What follows a finished step of a branch update run. Coder pushed →
 * the first reviewer; Coder didn't → the run ends (gave up). A reviewer
 * approving hands off to the next one, the last approval ends the run
 * (reason null: the new head is approved). Changes requested loop back
 * to the Coder until `coderRounds` reaches `loopCap`.
 */
export function nextBranchUpdateStep(opts: {
  step: { kind: string; ref: string; output: unknown };
  coderRef: string;
  chain: readonly string[];
  coderRounds: number;
  loopCap: number;
}): BranchUpdateNext {
  const { step, chain } = opts;
  if (step.kind === 'Coder') {
    const result = branchUpdateResultOf(step.output);
    if (!result) {
      return { kind: 'end', reason: isPlanGapOutput(step.output) ? 'plan_gap' : 'nothing_to_push' };
    }
    if (!result.pushed) return { kind: 'end', reason: result.reason ?? 'nothing_to_push' };
    const first = chain[0];
    return first ? { kind: 'dispatch', ref: first } : { kind: 'end', reason: null };
  }
  if (step.kind === 'Reviewer') {
    const verdict = (obj(step.output)?.verdict as string | undefined) ?? 'request_changes';
    if (verdict === 'approve') {
      const idx = chain.indexOf(step.ref);
      const next = idx >= 0 ? chain[idx + 1] : undefined;
      return next ? { kind: 'dispatch', ref: next } : { kind: 'end', reason: null };
    }
    if (opts.coderRounds >= opts.loopCap) return { kind: 'end', reason: 'review_not_approved' };
    return { kind: 'dispatch', ref: opts.coderRef };
  }
  return { kind: 'end', reason: null };
}

/**
 * Whether mergecrew stops retrying the head and tells the owner: the
 * Coder said it can't be done (PLAN_GAP), the reviewers didn't approve
 * the pushed update, or the attempts on this head ran out. An update
 * for failing CI (`behind_failing`) isn't retried on the same base, so
 * it hands back on its first failure.
 */
export function branchUpdateHandsBack(
  reason: BranchUpdateGaveUpReason | null,
  attemptsOnHead: number,
  maxAttempts = BRANCH_UPDATE_MAX_ATTEMPTS,
  why: BranchUpdateWhy = 'conflicting',
): boolean {
  if (reason === null) return false;
  if (reason === 'plan_gap' || reason === 'review_not_approved') return true;
  // Someone else moved the head: the next pass judges the new head.
  if (reason === 'head_moved') return false;
  if (why === 'behind_failing') return true;
  return attemptsOnHead >= maxAttempts;
}
