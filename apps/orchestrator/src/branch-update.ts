import type { Logger } from 'pino';
import { withTenant } from '@mergecrew/db';
import {
  failingCheckNames,
  type BranchComparison,
  type ConnectedRepoRef,
  type PullRequestSnapshot,
} from '@mergecrew/adapters-vcs';
import {
  branchUpdateDecision,
  branchUpdateOf,
  branchUpdateOutcomeOf,
  parseIssueSourceKey,
  scanText,
  type BranchUpdateAttempt,
  type BranchUpdateGaveUpReason,
  type BranchUpdateMode,
  type BranchUpdateWhy,
} from '@mergecrew/domain';
import {
  issuesClientFor,
  loadIssueSyncTarget,
  type IssueSyncTarget,
} from './github-issue-client.js';
import { quotePlanGap, runPageUrl, type RunCommentClient } from './issue-run-comments.js';

/**
 * Keeping open mergecrew pull requests up to date with their base
 * (rules: branch-update.ts in @mergecrew/domain). The auto-merge pass
 * reads its candidates' PR snapshots; this picks the PRs that conflict
 * with their base, whose CI failed while they are behind their base,
 * or (with `autoMerge.updateBranches: behind`) that fell behind a base
 * the repo requires them to be up to date with, and starts a branch
 * update run for one of them. The orchestrator runs it
 * (Orchestrator.startBranchUpdate) and hands the PR back to its owner
 * here when it can't.
 */

/** What the auto-merge pass knows about one candidate. */
export interface BranchUpdateCandidate {
  changesetId: string;
  prNumber: number;
  branch: string;
  dailyRunId: string;
  workflowRunId: string | null;
  runDone: boolean;
  reviewApproved: boolean;
}

/** A branch update the orchestrator should start. */
export interface StartBranchUpdate {
  organizationId: string;
  projectId: string;
  changesetId: string;
  sourceRunId: string;
  sourceWorkflowRunId: string | null;
  prNumber: number;
  prUrl: string | null;
  branch: string;
  baseBranch: string;
  previousHeadSha: string;
  attempt: number;
  why: BranchUpdateWhy;
  /** The base tip the update starts from, when it was read. */
  baseSha?: string | null;
  /** Checks that failed (`behind_failing`), for the Coder. */
  failingChecks?: string[];
}

export interface BranchUpdateDeps {
  logger: Logger;
  /** Earlier branch update runs per changeset. */
  listAttempts(changesetIds: string[]): Promise<Map<string, BranchUpdateAttempt[]>>;
  /** REST merge state (`behind`, `dirty`, ...), for `behind` mode only. */
  mergeStateOf?(prNumber: number): Promise<string | null>;
  /** The PR head compared with the base branch, for PRs whose CI failed. */
  compareWithBase?(headSha: string): Promise<BranchComparison | null>;
  /** Start the run; returns its id, or null when it wasn't started. */
  start(req: StartBranchUpdate): Promise<string | null>;
}

/** Stands in for the base tip while probing whether a compare call is worth it. */
const UNREAD_BASE = '(unread)';

/** Most branch updates one auto-merge pass starts for a project. */
export const BRANCH_UPDATES_PER_PASS = 1;

/**
 * Start a branch update for the first candidate that needs one (oldest
 * first, like merges). Returns the started runs.
 */
export async function startBranchUpdates(opts: {
  organizationId: string;
  projectId: string;
  repo: ConnectedRepoRef;
  mode: BranchUpdateMode;
  candidates: BranchUpdateCandidate[];
  snapshots: Map<number, PullRequestSnapshot>;
  deps: BranchUpdateDeps;
}): Promise<Array<{ changesetId: string; prNumber: number; runId: string }>> {
  const { mode, candidates, snapshots, deps } = opts;
  const started: Array<{ changesetId: string; prNumber: number; runId: string }> = [];
  if (mode === 'off' || candidates.length === 0) return started;
  const attempts = await deps.listAttempts(candidates.map((c) => c.changesetId));
  for (const c of candidates) {
    if (started.length >= BRANCH_UPDATES_PER_PASS) break;
    const pr = snapshots.get(c.prNumber);
    if (!pr) continue;
    const input = {
      mode,
      pr: {
        state: pr.state,
        isDraft: pr.isDraft,
        baseBranch: pr.baseBranch,
        headBranch: pr.headBranch,
        headSha: pr.headSha,
        mergeable: pr.mergeable ?? null,
        behind: null as boolean | null,
        ci: pr.ci?.state ?? null,
        behindBase: null as boolean | null,
        baseSha: null as string | null,
        headAuthorEmail: pr.headAuthorEmail ?? null,
      },
      baseBranch: opts.repo.defaultBranch,
      changesetBranch: c.branch,
      runDone: c.runDone,
      reviewApproved: c.reviewApproved,
      attempts: attempts.get(c.changesetId) ?? [],
    };
    let decision = branchUpdateDecision(input);
    // Failing CI on a PR behind its base: the base moved and broke it.
    // One compare call, only for failing PRs that would be updated if
    // they were behind (every other guard passes).
    if (
      !decision.update &&
      decision.reason === 'up_to_date' &&
      input.pr.ci === 'failing' &&
      pr.headSha &&
      deps.compareWithBase &&
      branchUpdateDecision({
        ...input,
        pr: { ...input.pr, behindBase: true, baseSha: UNREAD_BASE },
      }).update
    ) {
      const cmp = await deps.compareWithBase(pr.headSha).catch(() => null);
      if (cmp) {
        input.pr.behindBase = cmp.behindBy > 0;
        input.pr.baseSha = cmp.baseSha;
        decision = branchUpdateDecision(input);
      }
    }
    // `behind` is one REST call per PR: only for PRs that pass every other check.
    if (
      !decision.update &&
      decision.reason === 'up_to_date' &&
      mode === 'behind' &&
      deps.mergeStateOf
    ) {
      const state = await deps.mergeStateOf(c.prNumber).catch(() => null);
      decision = branchUpdateDecision({
        ...input,
        pr: { ...input.pr, behind: state === 'behind' },
      });
    }
    if (!decision.update) {
      if (decision.reason !== 'up_to_date') {
        deps.logger.debug(
          { projectId: opts.projectId, prNumber: c.prNumber, reason: decision.reason },
          'branch update: skipped',
        );
      }
      continue;
    }
    const runId = await deps.start({
      organizationId: opts.organizationId,
      projectId: opts.projectId,
      changesetId: c.changesetId,
      sourceRunId: c.dailyRunId,
      sourceWorkflowRunId: c.workflowRunId,
      prNumber: c.prNumber,
      prUrl: pr.url || null,
      branch: c.branch,
      baseBranch: opts.repo.defaultBranch,
      previousHeadSha: pr.headSha!,
      attempt: decision.attempt,
      why: decision.why,
      ...(input.pr.baseSha ? { baseSha: input.pr.baseSha } : {}),
      ...(decision.why === 'behind_failing'
        ? { failingChecks: failingCheckNames(pr.ci).slice(0, 20) }
        : {}),
    });
    if (runId) {
      started.push({ changesetId: c.changesetId, prNumber: c.prNumber, runId });
      deps.logger.info(
        {
          projectId: opts.projectId,
          prNumber: c.prNumber,
          runId,
          why: decision.why,
          attempt: decision.attempt,
        },
        'branch update: started',
      );
    }
  }
  return started;
}

/** Earlier branch update runs of these changesets, from the database. */
export async function prismaBranchUpdateAttempts(
  organizationId: string,
  projectId: string,
  changesetIds: string[],
): Promise<Map<string, BranchUpdateAttempt[]>> {
  const out = new Map<string, BranchUpdateAttempt[]>();
  if (changesetIds.length === 0) return out;
  const wanted = new Set(changesetIds);
  const rows = await withTenant(organizationId, (tx) =>
    tx.dailyRun.findMany({
      where: {
        projectId,
        OR: changesetIds.map((id) => ({
          metadata: { path: ['branchUpdate', 'changesetId'], equals: id },
        })),
      },
      select: { status: true, metadata: true },
    }),
  );
  for (const r of rows) {
    const req = branchUpdateOf(r.metadata);
    if (!req || !wanted.has(req.changesetId)) continue;
    const list = out.get(req.changesetId) ?? [];
    list.push({
      previousHeadSha: req.previousHeadSha,
      baseSha: req.baseSha ?? null,
      status: r.status,
      handedBack: branchUpdateOutcomeOf(r.metadata)?.handedBack ?? false,
    });
    out.set(req.changesetId, list);
  }
  return out;
}

// ─── Hand-back ──────────────────────────────────────────────────────────

/** Why the update stopped, as the issue comment says it. */
export function gaveUpSentence(reason: BranchUpdateGaveUpReason, attempts: number): string {
  switch (reason) {
    case 'plan_gap':
      return 'the Coder could not resolve the conflicts without guessing';
    case 'review_not_approved':
      return "the reviewers didn't approve the merge";
    case 'checks_failed':
      return `the checks still failed after the merge (${attempts} attempt${attempts === 1 ? '' : 's'})`;
    case 'checks_not_run':
      return `the checks were not run on the merged code (${attempts} attempt${attempts === 1 ? '' : 's'})`;
    default:
      return `it gave up after ${attempts} attempt${attempts === 1 ? '' : 's'}`;
  }
}

/** What was wrong with the PR, as the hand-back comment opens. */
function branchUpdateProblem(why: BranchUpdateWhy, prNumber: number, baseBranch: string): string {
  switch (why) {
    case 'behind_failing':
      return `The checks of pull request #${prNumber} failed after \`${baseBranch}\` moved on`;
    case 'behind':
      return `Pull request #${prNumber} is behind \`${baseBranch}\``;
    default:
      return `Pull request #${prNumber} conflicts with \`${baseBranch}\``;
  }
}

/** The hand-back comment. Product-level only, like the run comments. */
export function branchUpdateHandBackBody(opts: {
  updateRunId: string;
  /** Why the update started (default: the PR conflicted). */
  why?: BranchUpdateWhy;
  prNumber: number;
  baseBranch: string;
  reason: BranchUpdateGaveUpReason;
  attempts: number;
  runUrl: string | null;
  /** The Coder's PLAN_GAP text (quoted), unless withheld. */
  text?: string | null;
  textWithheld?: boolean;
}): string {
  const run = opts.runUrl ? `[mergecrew run](${opts.runUrl})` : 'mergecrew run';
  const lines = [
    `<!-- mergecrew:branch-update:${opts.updateRunId} -->`,
    `${branchUpdateProblem(opts.why ?? 'conflicting', opts.prNumber, opts.baseBranch)}, and the ${run} that tried to update it stopped: ${gaveUpSentence(opts.reason, opts.attempts)}. The pull request was left as it was.`,
  ];
  if (opts.textWithheld) {
    lines.push('', "The agent's explanation was withheld: it looked like it contained a secret.");
  } else if (opts.text) {
    lines.push('', 'It said:', '', quotePlanGap(opts.text));
  }
  lines.push(
    '',
    `**What to do:** merge \`${opts.baseBranch}\` into the pull request's branch, re-record any values the tests pin from a real test run, and push. mergecrew leaves a branch a person pushed to alone. Or close the pull request and queue the task again.`,
  );
  return lines.join('\n');
}

export interface HandBackDeps {
  logger: Logger;
  webBaseUrl?: string;
  loadTarget?: (organizationId: string, projectId: string) => Promise<IssueSyncTarget | null>;
  clientFor?: (
    target: IssueSyncTarget,
  ) => Promise<Pick<RunCommentClient, 'postComment' | 'addLabel'> | null>;
  /** Issue tasks (source keys) the run that opened the PR picked up. */
  issueSourceKeys?: (organizationId: string, sourceRunId: string) => Promise<string[]>;
  slugs?: (
    organizationId: string,
    projectId: string,
  ) => Promise<{ org: string; project: string } | null>;
}

/**
 * Tell the owner on the PR's issue (the task the run that opened it
 * came from) that mergecrew stopped updating the PR: a comment that says
 * why, and the needs-owner label. Best effort: GitHub errors are logged.
 * Returns the issue numbers commented on.
 */
export async function handBackBranchUpdate(
  req: {
    organizationId: string;
    projectId: string;
    sourceRunId: string;
    updateRunId: string;
    prNumber: number;
    baseBranch: string;
    why?: BranchUpdateWhy;
    reason: BranchUpdateGaveUpReason;
    attempts: number;
    text?: string | null;
  },
  deps: HandBackDeps,
): Promise<number[]> {
  const done: number[] = [];
  const target = await (deps.loadTarget ?? loadIssueSyncTarget)(req.organizationId, req.projectId);
  if (!target) return done;
  const keys = await (deps.issueSourceKeys ?? prismaIssueSourceKeys)(
    req.organizationId,
    req.sourceRunId,
  );
  const issues = keys
    .map((k) => parseIssueSourceKey(k))
    .filter(
      (i): i is NonNullable<typeof i> =>
        !!i && i.repoFullName.toLowerCase() === target.repoFullName.toLowerCase(),
    );
  if (issues.length === 0) return done;
  const client = await (deps.clientFor ?? issuesClientFor)(target);
  if (!client) {
    deps.logger.warn(
      { runId: req.updateRunId },
      'branch update hand-back: GitHub App not configured; skipping',
    );
    return done;
  }
  const withheld = !!req.text && scanText(req.text, 'PLAN_GAP quote').length > 0;
  const slugs = await (deps.slugs ?? prismaSlugs)(req.organizationId, req.projectId).catch(
    () => null,
  );
  const runUrl = slugs
    ? runPageUrl(
        deps.webBaseUrl ?? process.env.WEB_BASE_URL,
        slugs.org,
        slugs.project,
        req.updateRunId,
      )
    : null;
  const body = branchUpdateHandBackBody({
    updateRunId: req.updateRunId,
    prNumber: req.prNumber,
    baseBranch: req.baseBranch,
    why: req.why,
    reason: req.reason,
    attempts: req.attempts,
    runUrl,
    text: withheld ? null : req.text,
    textWithheld: withheld,
  });
  for (const issue of issues) {
    try {
      await client.addLabel(issue.number, target.settings.needsOwnerLabel);
    } catch (err) {
      deps.logger.warn(
        { issue: issue.number, err: (err as Error)?.message ?? err },
        'branch update hand-back: label failed',
      );
    }
    try {
      await client.postComment(issue.number, body);
      done.push(issue.number);
    } catch (err) {
      deps.logger.warn(
        { issue: issue.number, err: (err as Error)?.message ?? err },
        'branch update hand-back: comment failed',
      );
    }
  }
  return done;
}

async function prismaIssueSourceKeys(
  organizationId: string,
  sourceRunId: string,
): Promise<string[]> {
  const rows = await withTenant(organizationId, (tx) =>
    tx.intentInboxItem.findMany({
      where: { pickedUpRunId: sourceRunId, sourceKey: { startsWith: 'github:issue:' } },
      select: { sourceKey: true },
    }),
  );
  return rows.map((r) => r.sourceKey).filter((k): k is string => typeof k === 'string');
}

async function prismaSlugs(
  organizationId: string,
  projectId: string,
): Promise<{ org: string; project: string } | null> {
  const p = await withTenant(organizationId, (tx) =>
    tx.project.findFirst({
      where: { id: projectId },
      select: { slug: true, organization: { select: { slug: true } } },
    }),
  );
  return p ? { org: p.organization.slug, project: p.slug } : null;
}
