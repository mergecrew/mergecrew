import type { Logger } from 'pino';
import {
  gitBranchUpdateDiff,
  gitCheckoutRemoteBranch,
  gitCurrentBranch,
  gitHeadContainsRemote,
  gitHeadSha,
  gitMergeInProgress,
  gitMergeRemoteBranch,
  gitRemoteTrackingSha,
  gitUnmergedPaths,
  type ConnectedRepoRef,
  type NumstatEntry,
  type VcsProvider,
} from '@mergecrew/adapters-vcs';
import {
  branchUpdatePushGate,
  checkBlastRadius,
  type BlastRadiusLimits,
  type BranchUpdateCheck,
  type BranchUpdateRequest,
  type BranchUpdateStepResult,
} from '@mergecrew/domain';

/**
 * The runner's side of a branch update run (see branch-update.ts in
 * @mergecrew/domain): the run checks out the pull request's branch,
 * merges the base into it, and a Coder with a fixed instruction resolves
 * what git couldn't, runs the checks and commits. The runner pushes only
 * when the merge is finished and the checks passed, never with force.
 * The reviewers then review only what the update changed.
 */

/** `mode` on the Coder's and reviewers' input in a branch update run. */
export const BRANCH_UPDATE_MODE = 'branch-update';

/** Who the merge commit the runner makes is authored by (same as agent commits). */
export function mergeAuthor(organizationId: string): { name: string; email: string } {
  return { name: 'Mergecrew Bot', email: `mergecrew@${organizationId}.mergecrew.dev` };
}

/** Appended to the Coder's system prompt in a branch update run. */
export const CODER_BRANCH_UPDATE_NOTE = [
  'BRANCH UPDATE: there is no plan and no new task in this run.',
  'Ignore what these instructions say about following a plan and its "Files to touch" lists.',
  'Your pull request was already reviewed and approved, but its base branch moved on. The runner merged the base branch into the pull request branch; your input says which files git could not merge on its own (`conflicted`).',
  'Your job is to finish that merge so the combined code works:',
  '- In each conflicted file, read both sides and the common ancestor (the conflict markers are diff3-style: `<<<<<<<` ours, `|||||||` ancestor, `=======`, `>>>>>>>` theirs). Keep the intent of both sides. Two copies of the same declaration or import become one; two different additions are both kept.',
  '- Values that tests pin (snapshots, hashes, per-sample counts or ids) are never picked from either side: run the tests on the combined code, then re-record the pinned values from that real run. Never weaken or delete an assertion.',
  '- Remove every conflict marker. Do not change anything the merge does not need.',
  '- Run the checks that apply (unit tests, typecheck; the build when the project has one). Fix what the merge broke and run them again until they pass.',
  '- Commit when they pass (`repo.git.commit`). With conflicts, that commit concludes the merge.',
  '- If git merged cleanly (`conflicted` is empty), the merge is already committed: run the checks, fix and re-pin only what the combined code broke, and commit only if you changed something.',
  "- If your input says CI failed on the combined code (`ciFailedOnCombinedCode`), the base change broke something this pull request relies on (often a value its tests pin). Run the tests and find what fails (`failingChecks` names the CI checks that failed), fix what the base change broke while keeping both sides' intent, re-record pinned values from a real run of the combined code (never weaken an assertion), and commit.",
  "If you can't resolve a conflict without guessing what someone meant, or the checks still fail and you can't tell why, stop and reply with a single message starting `PLAN_GAP:` that says what is in the way. Nothing is pushed then, and the owner is asked to update the branch.",
].join('\n');

/** The Coder's system prompt for a branch update. */
export function withBranchUpdateCoderNote(systemPrompt: string): string {
  return `${systemPrompt.trimEnd()}\n\n${CODER_BRANCH_UPDATE_NOTE}`;
}

/** Appended to a reviewer's system prompt in a branch update run. */
export const REVIEWER_BRANCH_UPDATE_NOTE = [
  'BRANCH UPDATE REVIEW: there is no plan in this run, and the pull request itself was already approved.',
  'Its base branch moved on, so the base was merged into the pull request branch. Review only what that update changed beyond a plain merge: the conflict resolutions and any commits after the merge (`updateDiff` in your input). Ignore what these instructions say about the plan and its "Files to touch".',
  "Approve when both sides' intent is kept, no conflict marker is left, nothing unrelated changed, and pinned test values (snapshots, hashes, counts) were re-recorded rather than copied from one side.",
  "Request changes when a resolution drops one side's change, duplicates code, weakens or deletes an assertion, or edits more than the merge needed.",
].join('\n');

/** A reviewer's system prompt for a branch update. */
export function withBranchUpdateReviewerNote(systemPrompt: string): string {
  return `${systemPrompt.trimEnd()}\n\n${REVIEWER_BRANCH_UPDATE_NOTE}`;
}

// ─── Workspace ──────────────────────────────────────────────────────────

export type PrepareBranchUpdateResult =
  | {
      kind: 'ready';
      /** Files left with conflict markers (the merge is in progress). */
      conflicted: string[];
      /** The base was already in the branch: nothing was merged. */
      alreadyContained: boolean;
      /** The workspace was already prepared by an earlier step of the run. */
      reused: boolean;
    }
  | { kind: 'failed'; reason: 'head_moved' | 'prepare_failed'; message: string };

/**
 * Put the workspace on the PR branch with the base merged in. Once per
 * run: a later step (reviewer, a Coder round after changes were
 * requested, a re-dispatch) finds HEAD on the branch already and keeps
 * the work there. Refuses when the remote branch is no longer the head
 * the update was started for (someone pushed since).
 */
export async function prepareBranchUpdateWorkspace(opts: {
  workspacePath: string;
  vcs: Pick<VcsProvider, 'fetchUpdate'>;
  repo: ConnectedRepoRef;
  request: BranchUpdateRequest;
  organizationId: string;
  logger: Logger;
}): Promise<PrepareBranchUpdateResult> {
  const { workspacePath: ws, vcs, repo, request, logger } = opts;
  try {
    if ((await gitCurrentBranch(ws)) === request.branch) {
      return {
        kind: 'ready',
        conflicted: await gitUnmergedPaths(ws),
        alreadyContained: false,
        reused: true,
      };
    }
    await vcs.fetchUpdate(ws, request.branch, repo);
    await vcs.fetchUpdate(ws, request.baseBranch, repo);
    const remoteHead = await gitRemoteTrackingSha(ws, request.branch);
    if (!remoteHead) {
      return {
        kind: 'failed',
        reason: 'prepare_failed',
        message: `branch ${request.branch} is gone`,
      };
    }
    if (remoteHead !== request.previousHeadSha) {
      return {
        kind: 'failed',
        reason: 'head_moved',
        message: `${request.branch} moved since the update started (${request.previousHeadSha.slice(0, 7)} → ${remoteHead.slice(0, 7)})`,
      };
    }
    await gitCheckoutRemoteBranch(ws, request.branch);
    if (await gitHeadContainsRemote(ws, request.baseBranch)) {
      return { kind: 'ready', conflicted: [], alreadyContained: true, reused: false };
    }
    const author = mergeAuthor(opts.organizationId);
    const merged = await gitMergeRemoteBranch(ws, request.baseBranch, {
      message: `Merge ${request.baseBranch} into ${request.branch}`,
      authorName: author.name,
      authorEmail: author.email,
    });
    logger.info(
      { branch: request.branch, base: request.baseBranch, conflicted: merged.conflicted.length },
      merged.committed
        ? 'branch update: base merged cleanly'
        : 'branch update: merge has conflicts',
    );
    return { kind: 'ready', conflicted: merged.conflicted, alreadyContained: false, reused: false };
  } catch (err) {
    return {
      kind: 'failed',
      reason: 'prepare_failed',
      message: (err as Error)?.message ?? String(err),
    };
  }
}

// ─── Agent input ────────────────────────────────────────────────────────

interface ChangesetInfo {
  id: string;
  title: string;
  whyParagraph?: string | null;
}

/** The Coder's input in a branch update run. */
export function branchUpdateCoderInput(opts: {
  runId: string;
  agentRef: string;
  request: BranchUpdateRequest;
  changeset: ChangesetInfo | null;
  conflicted: readonly string[];
  /** The task the pull request was made for, for intent. */
  task?: { id: string; body: string } | null;
  reviewerFeedback?: { reasoning: string; requestedChanges: string[] } | null;
}): Record<string, unknown> {
  const { request, conflicted } = opts;
  const ciFailed = request.why === 'behind_failing';
  const situation = ciFailed
    ? `fell behind \`${request.baseBranch}\`, and CI failed on the combined code (the pull request merged with \`${request.baseBranch}\`)`
    : request.why === 'behind'
      ? `fell behind \`${request.baseBranch}\`, which it must be up to date with`
      : `fell behind \`${request.baseBranch}\` and conflicts with it`;
  const what =
    conflicted.length > 0
      ? `Git could not merge ${conflicted.length} file(s) on its own; they hold conflict markers and the merge is in progress. Resolve them, run the checks, and commit to conclude the merge.` +
        (ciFailed
          ? ' CI had already failed on the combined code: fix what the base change broke too.'
          : '')
      : ciFailed
        ? `Git merged \`${request.baseBranch}\` cleanly and the merge is committed, but CI failed on the combined code. Run the tests and fix what the base change broke: re-pin pinned values from a real run of the combined code, keeping both sides' intent. Then commit.`
        : `Git merged \`${request.baseBranch}\` cleanly and the merge is committed. Run the checks; fix and re-pin only what the combined code broke.`;
  return {
    runId: opts.runId,
    agentRef: opts.agentRef,
    mode: BRANCH_UPDATE_MODE,
    instruction:
      `You are the ${opts.agentRef} coder. Pull request #${request.prNumber} (branch \`${request.branch}\`) ${situation}, so \`${request.baseBranch}\` was merged into it. ${what}` +
      (opts.reviewerFeedback
        ? ' A reviewer asked for changes to your last update: address them (`carefulReviewerFeedback`).'
        : ''),
    pullRequest: {
      number: request.prNumber,
      branch: request.branch,
      baseBranch: request.baseBranch,
      title: opts.changeset?.title ?? null,
      why: opts.changeset?.whyParagraph ?? null,
    },
    conflicted: [...conflicted],
    ...(ciFailed
      ? { ciFailedOnCombinedCode: true, failingChecks: [...(request.failingChecks ?? [])] }
      : {}),
    ...(opts.task ? { task: opts.task } : {}),
    ...(opts.reviewerFeedback ? { carefulReviewerFeedback: opts.reviewerFeedback } : {}),
  };
}

/** A reviewer's input in a branch update run. */
export function branchUpdateReviewerInput(opts: {
  runId: string;
  agentRef: string;
  request: BranchUpdateRequest;
  changeset: ChangesetInfo & { branch: string };
  conflicted: readonly string[];
  updateDiff: string | null;
}): Record<string, unknown> {
  const { request } = opts;
  return {
    runId: opts.runId,
    agentRef: opts.agentRef,
    mode: BRANCH_UPDATE_MODE,
    instruction:
      (opts.agentRef === 'reviewer'
        ? 'You are the Reviewer agent.'
        : `You are the ${opts.agentRef} reviewer.`) +
      ` Pull request #${request.prNumber} was approved at ${request.previousHeadSha.slice(0, 7)}; \`${request.baseBranch}\` was merged into it since. Review only what that update changed (\`updateDiff\`: conflict resolutions and commits after the merge) and give your verdict.` +
      (opts.updateDiff
        ? ''
        : ' The merge was clean and nothing changed after it: approve unless the files show a problem.'),
    changeset: {
      id: opts.changeset.id,
      title: opts.changeset.title,
      branch: opts.changeset.branch,
    },
    previouslyApprovedSha: request.previousHeadSha,
    baseBranch: request.baseBranch,
    conflicted: [...opts.conflicted],
    updateDiff: opts.updateDiff ?? '',
  };
}

/** The update's own diff for reviewers; null when there is none or it can't be read. */
export async function branchUpdateDiffFor(
  workspacePath: string,
  request: BranchUpdateRequest,
): Promise<string | null> {
  try {
    const text = await gitBranchUpdateDiff(workspacePath, request.previousHeadSha);
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

// ─── Push ───────────────────────────────────────────────────────────────

/**
 * After the Coder step: push the updated branch when the gate allows it
 * (finished merge, new commits, checks ran and passed), the change still
 * avoids denied paths and carries no secret. Never force: a branch that
 * moved on the remote refuses the push. Returns what the step records.
 */
export async function pushBranchUpdate(opts: {
  workspacePath: string;
  request: BranchUpdateRequest;
  coderOutput: unknown;
  checks: readonly BranchUpdateCheck[];
  conflicted: readonly string[];
  vcs: Pick<VcsProvider, 'push'>;
  repo: ConnectedRepoRef;
  protectedBranches: string[];
  limits: BlastRadiusLimits;
  stats: (branch: string, base: string) => Promise<NumstatEntry[]>;
  scan: (branch: string, base: string) => Promise<Array<{ kind: string }>>;
  logger: Logger;
}): Promise<BranchUpdateStepResult & { stats?: NumstatEntry[] }> {
  const { workspacePath: ws, request } = opts;
  const base = {
    previousHeadSha: request.previousHeadSha,
    conflicted: [...opts.conflicted],
  };
  const headSha = await gitHeadSha(ws).catch(() => null);
  const gate = branchUpdatePushGate({
    coderOutput: opts.coderOutput,
    mergeInProgress: await gitMergeInProgress(ws).catch(() => true),
    unmergedPaths: await gitUnmergedPaths(ws).catch(() => ['?']),
    baseMerged: await gitHeadContainsRemote(ws, request.baseBranch).catch(() => false),
    headChanged: !!headSha && headSha !== request.previousHeadSha,
    checks: opts.checks,
  });
  if (!gate.push) {
    return { ...base, pushed: false, reason: gate.reason, headSha, text: gate.text ?? null };
  }
  // Same gates as any push of a changeset branch.
  const stats = await opts.stats(request.branch, request.baseBranch);
  const verdict = checkBlastRadius({ files: stats }, opts.limits);
  if (!verdict.ok && verdict.deniedHits.length > 0) {
    opts.logger.info(
      { branch: request.branch, deniedHits: verdict.deniedHits },
      'branch update: denied path; not pushing',
    );
    return { ...base, pushed: false, reason: 'blocked', headSha };
  }
  const leaks = await opts.scan(request.branch, request.baseBranch);
  if (leaks.length > 0) {
    opts.logger.warn(
      { branch: request.branch, kinds: [...new Set(leaks.map((l) => l.kind))] },
      'branch update: outbound secret scan; not pushing',
    );
    return { ...base, pushed: false, reason: 'blocked', headSha };
  }
  try {
    await opts.vcs.push(ws, request.branch, opts.repo, {
      protectedBranches: opts.protectedBranches,
    });
  } catch (err) {
    opts.logger.info(
      { branch: request.branch, err: (err as Error)?.message ?? err },
      'branch update: push refused',
    );
    return { ...base, pushed: false, reason: 'push_failed', headSha };
  }
  return { ...base, pushed: true, headSha, stats };
}
