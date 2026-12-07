/**
 * Branch update runs on the runner side: preparing the workspace (check
 * out the PR branch, merge the base), the Coder's and reviewers' input,
 * and the push gate. Real git against a local "remote" repository.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import type { BranchUpdateRequest } from '@mergecrew/domain';
import { gitStagedPathsDifferingFrom } from '@mergecrew/adapters-vcs';
import {
  BRANCH_UPDATE_MODE,
  CODER_BRANCH_UPDATE_NOTE,
  branchUpdateCoderInput,
  branchUpdateDiffFor,
  branchUpdateReviewerInput,
  prepareBranchUpdateWorkspace,
  pushBranchUpdate,
  withBranchUpdateCoderNote,
  withBranchUpdateReviewerNote,
} from '../src/branch-update.js';

const logger = pino({ level: 'silent' });
const BRANCH = 'mergecrew/run-1';
const BOT = { name: 'Mergecrew Bot', email: 'mergecrew@org-1.mergecrew.dev' };
const repo = { installationId: '1', repoFullName: 'acme/widgets', defaultBranch: 'main' };

let tmp: string;
let remote: string;
let ws: string;

function git(cwd: string, args: string[], who = BOT): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
    },
  });
}

async function commit(
  cwd: string,
  file: string,
  body: string,
  msg = `edit ${file}`,
): Promise<string> {
  await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
  await fs.writeFile(path.join(cwd, file), body);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', msg]);
  return git(cwd, ['rev-parse', 'HEAD']).trim();
}

/** Stands in for the GitHub provider: fetches from the local remote, records pushes. */
function fakeVcs() {
  const pushes: string[] = [];
  return {
    pushes,
    vcs: {
      async fetchUpdate(workspace: string, ref: string) {
        git(workspace, [
          'fetch',
          '-q',
          '--',
          remote,
          `+refs/heads/${ref}:refs/remotes/origin/${ref}`,
        ]);
      },
      async push(_workspace: string, branch: string) {
        pushes.push(branch);
      },
    },
  };
}

let prHead: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mc-branch-update-')));
  remote = path.join(tmp, 'remote');
  ws = path.join(tmp, 'ws');
  await fs.mkdir(remote);
  git(remote, ['init', '-q', '-b', 'main']);
  await commit(remote, 'pins.txt', 'sample-3: aaa\n');
  await commit(remote, 'src/app.ts', 'export const a = 1;\n');
  // The PR re-pins the value.
  git(remote, ['checkout', '-q', '-b', BRANCH]);
  prHead = await commit(remote, 'pins.txt', 'sample-3: bbb\n', 'feat: change sample output');
  git(remote, ['checkout', '-q', 'main']);
  // The workspace: a fresh "clone" of main (no origin remote in its config).
  await fs.mkdir(ws);
  git(ws, ['init', '-q', '-b', 'main']);
  git(ws, ['fetch', '-q', '--', remote, '+refs/heads/main:refs/remotes/origin/main']);
  git(ws, ['checkout', '-q', '-B', 'main', 'refs/remotes/origin/main']);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function request(over: Partial<BranchUpdateRequest> = {}): BranchUpdateRequest {
  return {
    changesetId: 'cs-1',
    sourceRunId: 'run-1',
    prNumber: 12,
    prUrl: null,
    branch: BRANCH,
    baseBranch: 'main',
    previousHeadSha: prHead,
    workflowId: 'daily',
    attempt: 1,
    why: 'conflicting',
    ...over,
  };
}

const prepare = (vcs: ReturnType<typeof fakeVcs>['vcs'], req = request()) =>
  prepareBranchUpdateWorkspace({
    workspacePath: ws,
    vcs,
    repo,
    request: req,
    organizationId: 'org-1',
    logger,
  });

const push = (
  vcs: ReturnType<typeof fakeVcs>['vcs'],
  coderOutput: unknown,
  checks = [{ skill: 'build.run_unit_tests', failed: false }],
) =>
  pushBranchUpdate({
    workspacePath: ws,
    request: request(),
    coderOutput,
    checks,
    conflicted: ['pins.txt'],
    vcs,
    repo,
    protectedBranches: ['main'],
    limits: { maxFilesChanged: 25, maxLinesChanged: 1000, deniedPaths: ['**/.env'] },
    stats: async () => [{ path: 'pins.txt', additions: 1, deletions: 1 }],
    scan: async () => [],
    logger,
  });

describe('prepareBranchUpdateWorkspace', () => {
  it('leaves conflicts in progress with both sides and the ancestor', async () => {
    await commit(remote, 'pins.txt', 'sample-3: ccc\n', 'fix: other change to sample output');
    const gh = fakeVcs();
    const r = await prepare(gh.vcs);
    expect(r).toEqual({
      kind: 'ready',
      conflicted: ['pins.txt'],
      alreadyContained: false,
      reused: false,
    });
    expect(git(ws, ['symbolic-ref', '--short', 'HEAD']).trim()).toBe(BRANCH);
    const text = await fs.readFile(path.join(ws, 'pins.txt'), 'utf8');
    expect(text).toContain('<<<<<<<');
    expect(text).toContain('|||||||');
    expect(text).toContain('sample-3: aaa');
    expect(text).toContain('sample-3: bbb');
    expect(text).toContain('sample-3: ccc');

    // A later step of the same run keeps the work.
    expect(await prepare(gh.vcs)).toMatchObject({
      kind: 'ready',
      reused: true,
      conflicted: ['pins.txt'],
    });

    // The Coder re-pins from a real run and commits: the merge is concluded.
    await fs.writeFile(path.join(ws, 'pins.txt'), 'sample-3: ddd\n');
    git(ws, ['add', '-A']);
    git(ws, ['commit', '-q', '--no-edit', '-m', 'Merge main; re-pin sample-3']);
    const result = await push(
      gh.vcs,
      'Resolved pins.txt and re-pinned sample-3 from the test run.',
    );
    expect(result).toMatchObject({
      pushed: true,
      previousHeadSha: prHead,
      conflicted: ['pins.txt'],
    });
    expect(result.headSha).toBe(git(ws, ['rev-parse', 'HEAD']).trim());
    expect(gh.pushes).toEqual([BRANCH]);

    // Reviewers see only the resolution.
    const diff = await branchUpdateDiffFor(ws, request());
    expect(diff).toContain('sample-3: ddd');
    expect(diff).not.toContain('src/app.ts');
  });

  it("gates the merge commit on the update's own paths, not on what the base changed", async () => {
    await commit(remote, '.github/workflows/ci.yml', 'on: push\n', 'ci: add workflow');
    await commit(remote, 'pins.txt', 'sample-3: ccc\n', 'fix: other change');
    const gh = fakeVcs();
    await prepare(gh.vcs);
    await fs.writeFile(path.join(ws, 'pins.txt'), 'sample-3: ddd\n');
    git(ws, ['add', '-A']);
    const stagedVsHead = git(ws, ['diff', '--cached', '--name-only']).trim().split('\n');
    expect(stagedVsHead).toEqual(['.github/workflows/ci.yml', 'pins.txt']);
    expect(await gitStagedPathsDifferingFrom(ws, 'main')).toEqual(['pins.txt']);
  });

  it('commits a clean merge as mergecrew', async () => {
    await commit(remote, 'src/other.ts', 'export const b = 2;\n', 'feat: unrelated');
    const gh = fakeVcs();
    expect(await prepare(gh.vcs)).toEqual({
      kind: 'ready',
      conflicted: [],
      alreadyContained: false,
      reused: false,
    });
    const parents = git(ws, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ');
    expect(parents).toHaveLength(3);
    expect(parents[1]).toBe(prHead);
    expect(git(ws, ['log', '-1', '--format=%ae %s']).trim()).toBe(
      `mergecrew@org-1.mergecrew.dev Merge main into ${BRANCH}`,
    );
    // Nothing to resolve; the update is just the merge.
    expect(await branchUpdateDiffFor(ws, request())).toBe(
      `merge ${parents[0]}\nMerge main into ${BRANCH}`,
    );
  });

  it('refuses when the branch moved since the update started', async () => {
    const gh = fakeVcs();
    expect(await prepare(gh.vcs, request({ previousHeadSha: 'f'.repeat(40) }))).toMatchObject({
      kind: 'failed',
      reason: 'head_moved',
    });
  });

  it('notices a base that is already in the branch', async () => {
    const gh = fakeVcs();
    expect(await prepare(gh.vcs)).toEqual({
      kind: 'ready',
      conflicted: [],
      alreadyContained: true,
      reused: false,
    });
  });
});

describe('pushBranchUpdate', () => {
  beforeEach(async () => {
    await commit(remote, 'pins.txt', 'sample-3: ccc\n', 'fix: other change');
  });

  it('never pushes a PLAN_GAP and leaves the PR untouched', async () => {
    const gh = fakeVcs();
    await prepare(gh.vcs);
    const r = await push(
      gh.vcs,
      'PLAN_GAP: both sides re-pinned sample-3; I cannot tell which run is right.',
    );
    expect(r).toMatchObject({ pushed: false, reason: 'plan_gap' });
    expect(r.text).toContain('PLAN_GAP: both sides');
    expect(gh.pushes).toEqual([]);
  });

  it('does not push an unfinished merge or red checks', async () => {
    const gh = fakeVcs();
    await prepare(gh.vcs);
    expect(await push(gh.vcs, 'done')).toMatchObject({ pushed: false, reason: 'merge_incomplete' });
    await fs.writeFile(path.join(ws, 'pins.txt'), 'sample-3: ddd\n');
    git(ws, ['add', '-A']);
    git(ws, ['commit', '-q', '--no-edit', '-m', 'merge']);
    expect(
      await push(gh.vcs, 'done', [{ skill: 'build.run_unit_tests', failed: true }]),
    ).toMatchObject({
      pushed: false,
      reason: 'checks_failed',
    });
    expect(await push(gh.vcs, 'done', [])).toMatchObject({
      pushed: false,
      reason: 'checks_not_run',
    });
    expect(gh.pushes).toEqual([]);
  });

  it('does not push a change that hits a denied path', async () => {
    const gh = fakeVcs();
    await prepare(gh.vcs);
    git(ws, ['add', '-A']);
    git(ws, ['commit', '-q', '--no-edit', '-m', 'merge']);
    const r = await pushBranchUpdate({
      workspacePath: ws,
      request: request(),
      coderOutput: 'done',
      checks: [{ skill: 'build.run_typecheck', failed: false }],
      conflicted: [],
      vcs: gh.vcs,
      repo,
      protectedBranches: ['main'],
      limits: { maxFilesChanged: 25, maxLinesChanged: 1000, deniedPaths: ['**/.env'] },
      stats: async () => [{ path: 'config/.env', additions: 1, deletions: 0 }],
      scan: async () => [],
      logger,
    });
    expect(r).toMatchObject({ pushed: false, reason: 'blocked' });
    expect(gh.pushes).toEqual([]);
  });
});

describe('branch update prompts and input', () => {
  it('appends the update rules to the Coder and reviewer prompts', () => {
    expect(withBranchUpdateCoderNote('You are the Coder.\n')).toBe(
      `You are the Coder.\n\n${CODER_BRANCH_UPDATE_NOTE}`,
    );
    expect(CODER_BRANCH_UPDATE_NOTE).toContain('re-record the pinned values from that real run');
    expect(CODER_BRANCH_UPDATE_NOTE).toContain('PLAN_GAP:');
    expect(withBranchUpdateReviewerNote('You are the Reviewer.')).toContain(
      'Review only what that update changed',
    );
  });

  it('tells the Coder what conflicts, for which PR, and passes review feedback', () => {
    const input = branchUpdateCoderInput({
      runId: 'run-2',
      agentRef: 'coder',
      request: request(),
      changeset: { id: 'cs-1', title: 'Change sample output', whyParagraph: 'Because.' },
      conflicted: ['pins.txt'],
      task: { id: 't-1', body: 'Change the sample output' },
      reviewerFeedback: { reasoning: 'Dropped a line', requestedChanges: ['keep both imports'] },
    });
    expect(input).toMatchObject({
      mode: BRANCH_UPDATE_MODE,
      conflicted: ['pins.txt'],
      pullRequest: {
        number: 12,
        branch: BRANCH,
        baseBranch: 'main',
        title: 'Change sample output',
      },
      task: { id: 't-1' },
      carefulReviewerFeedback: { requestedChanges: ['keep both imports'] },
    });
    expect(String(input.instruction)).toContain('Git could not merge 1 file(s)');
    const clean = branchUpdateCoderInput({
      runId: 'run-2',
      agentRef: 'coder',
      request: request(),
      changeset: null,
      conflicted: [],
    });
    expect(String(clean.instruction)).toContain('merged `main` cleanly');
    expect(clean).not.toHaveProperty('ciFailedOnCombinedCode');
  });

  it('tells the Coder CI failed on the combined code when the base moved and broke it', () => {
    const input = branchUpdateCoderInput({
      runId: 'run-2',
      agentRef: 'coder',
      request: request({ why: 'behind_failing', baseSha: 'base-2', failingChecks: ['ci / test'] }),
      changeset: null,
      conflicted: [],
    });
    const text = String(input.instruction);
    expect(text).toContain('CI failed on the combined code');
    expect(text).toContain('fix what the base change broke');
    expect(text).toContain('re-pin pinned values from a real run');
    expect(text).toContain("keeping both sides' intent");
    expect(text).not.toContain('conflicts with it');
    expect(input).toMatchObject({ ciFailedOnCombinedCode: true, failingChecks: ['ci / test'] });
    expect(CODER_BRANCH_UPDATE_NOTE).toContain('ciFailedOnCombinedCode');
  });

  it('gives reviewers the update diff against the approved head', () => {
    const input = branchUpdateReviewerInput({
      runId: 'run-2',
      agentRef: 'security',
      request: request(),
      changeset: { id: 'cs-1', title: 'Change sample output', branch: BRANCH },
      conflicted: ['pins.txt'],
      updateDiff: 'diff --cc pins.txt',
    });
    expect(input).toMatchObject({
      mode: BRANCH_UPDATE_MODE,
      previouslyApprovedSha: prHead,
      updateDiff: 'diff --cc pins.txt',
      changeset: { id: 'cs-1' },
    });
    expect(String(input.instruction)).toContain('You are the security reviewer.');
  });
});
