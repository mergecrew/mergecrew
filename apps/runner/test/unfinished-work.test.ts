/**
 * Unfinished work: a code-writing step that runs out of turns never
 * loses what it changed.
 *
 *   - its uncommitted changes are committed as WIP on the run branch
 *     (agent author, no hooks); a clean workspace commits nothing
 *   - the changeset's draft PR is held by an `unfinished` approval, and
 *     the task goes back to the queue to continue
 *   - the next run that claims the task checks out the same branch,
 *     takes the changeset over and is told how far the last run got
 *   - past the continuation cap the task is handed back to the owner
 *
 * The git parts run against a real workspace; the database parts need
 * DATABASE_URL (CI runs them).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';
import { findStockSkill } from '@mergecrew/skills';
import { MAX_CONTINUATIONS, unfinishedStopOf } from '@mergecrew/domain';
import {
  afterUnfinishedSave,
  commitUnfinishedWork,
  failOnUncommittedToolCallLimit,
  holdUnfinishedChangeset,
  lastAgentNotes,
  loadRunContinuation,
  resolveUnfinishedHold,
  resumeContinuation,
  withContinuation,
  type UnfinishedSave,
} from '../src/unfinished-work.js';

const hasDb = !!process.env.DATABASE_URL;
const prisma = hasDb ? buildClientForUrl(process.env.DATABASE_URL!) : (null as never);
const PREFIX = `unfinished-${Date.now()}`;
const logger = pino({ level: 'silent' });

const gitEnv = (home: string) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@x.y',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@x.y',
});

/** A clone of a one-commit repo, on `main`, with an https origin (safe-git requires one). */
async function workspace(): Promise<{ ws: string; git: (...args: string[]) => string }> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'unfinished-'));
  const env = gitEnv(root);
  const seedDir = path.join(root, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seedDir], { env });
  await fs.writeFile(path.join(seedDir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '-A'], { cwd: seedDir, env });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: seedDir, env });
  execFileSync('git', ['clone', '-q', '--bare', seedDir, path.join(root, 'origin.git')], { env });
  const ws = path.join(root, 'ws');
  execFileSync('git', ['clone', '-q', path.join(root, 'origin.git'), ws], { env });
  execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/o/r.git'], {
    cwd: ws,
    env,
  });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ws, env, encoding: 'utf8' }).trim();
  return { ws, git };
}

describe('commitUnfinishedWork', () => {
  it('commits uncommitted work on the run branch as the agent, without hooks', async () => {
    const { ws, git } = await workspace();
    await fs.writeFile(path.join(ws, 'README.md'), 'hello, edited\n');
    await fs.mkdir(path.join(ws, 'src'));
    await fs.writeFile(path.join(ws, 'src', 'new.ts'), 'export const x = 1;\n');
    // A failing pre-commit hook must not stop the save.
    await fs.writeFile(path.join(ws, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });

    const r = await commitUnfinishedWork({
      workspacePath: ws,
      runBranch: 'mergecrew/run-1',
      organizationId: 'org-1',
      message: 'WIP: unfinished (turn limit reached)',
    });
    expect(r).toMatchObject({ branch: 'mergecrew/run-1', paths: ['README.md', 'src/new.ts'] });
    expect(git('rev-parse', 'HEAD')).toBe(r!.sha);
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe('mergecrew/run-1');
    expect(git('log', '-1', '--format=%s|%an|%ae')).toBe(
      'WIP: unfinished (turn limit reached)|Mergecrew Bot|mergecrew@org-1.mergecrew.dev',
    );
    expect(git('status', '--porcelain')).toBe('');
  });

  it('saves deletions and renames made with repo.delete_file / repo.move_file', async () => {
    const { ws, git } = await workspace();
    await fs.mkdir(path.join(ws, 'src'));
    await fs.writeFile(path.join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(ws, 'tmpprobe.test.ts'), "it.skip('scratch', () => {});\n");
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@x.y', 'commit', '-q', '-m', 'probe');
    const skill = (name: string) => findStockSkill(name)!;
    const ctx = { workspacePath: ws } as never;
    await skill('repo.delete_file').execute({ path: 'tmpprobe.test.ts' }, ctx);
    await skill('repo.move_file').execute({ from: 'src/a.ts', to: 'src/b.ts' }, ctx);

    const r = await commitUnfinishedWork({
      workspacePath: ws,
      runBranch: 'mergecrew/run-mv',
      organizationId: 'org-1',
      message: 'WIP',
    });
    expect(r!.paths.sort()).toEqual(['src/a.ts', 'src/b.ts', 'tmpprobe.test.ts']);
    const status = git('show', '--name-status', '--find-renames', '--format=', 'HEAD')
      .split('\n')
      .sort();
    expect(status).toEqual(['D\ttmpprobe.test.ts', 'R100\tsrc/a.ts\tsrc/b.ts']);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('commits nothing when the workspace is clean', async () => {
    const { ws, git } = await workspace();
    const head = git('rev-parse', 'HEAD');
    const r = await commitUnfinishedWork({
      workspacePath: ws,
      runBranch: 'mergecrew/run-2',
      organizationId: 'org-1',
      message: 'WIP',
    });
    expect(r).toBeNull();
    expect(git('rev-parse', 'HEAD')).toBe(head);
  });

  it('refuses paths the guard refuses, leaving nothing staged', async () => {
    const { ws, git } = await workspace();
    await fs.writeFile(path.join(ws, '.env'), 'SECRET=1\n');
    const head = git('rev-parse', 'HEAD');
    await expect(
      commitUnfinishedWork({
        workspacePath: ws,
        runBranch: 'mergecrew/run-3',
        organizationId: 'org-1',
        message: 'WIP',
        guardStagedPaths: (paths) => {
          if (paths.includes('.env')) throw new Error('commit refused: .env');
        },
      }),
    ).rejects.toThrow('commit refused');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('diff', '--cached', '--name-only')).toBe('');
  });
});

describe('failOnUncommittedToolCallLimit', () => {
  const graceAnswer = () => ({
    kind: 'completed',
    output: 'Done part of it; left: the tests.',
    toolCallLimitReached: true,
  });

  it('turns a code-writing grace answer with uncommitted work into the tool-call-limit stop', async () => {
    const { ws } = await workspace();
    await fs.writeFile(path.join(ws, 'new.ts'), 'export const y = 2;\n');
    const outcome: { kind: string; reason?: string; toolCallLimitReached?: boolean } =
      graceAnswer();
    expect(await failOnUncommittedToolCallLimit(outcome, true, ws)).toBe(true);
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'tool_call_budget_exhausted' });
    expect(unfinishedStopOf(outcome)).toBe('tool_call_limit');
  });

  it('leaves the step completed when everything was committed', async () => {
    const { ws } = await workspace();
    const outcome = graceAnswer();
    expect(await failOnUncommittedToolCallLimit(outcome, true, ws)).toBe(false);
    expect(outcome.kind).toBe('completed');
  });

  it('leaves read-only steps and steps that did not run out alone', async () => {
    const { ws } = await workspace();
    await fs.writeFile(path.join(ws, 'README.md'), 'edited\n');
    const readOnly = graceAnswer();
    expect(await failOnUncommittedToolCallLimit(readOnly, false, ws)).toBe(false);
    expect(readOnly.kind).toBe('completed');
    const normal = { kind: 'completed', output: 'done' };
    expect(await failOnUncommittedToolCallLimit(normal, true, ws)).toBe(false);
    expect(normal.kind).toBe('completed');
  });
});

describe('lastAgentNotes', () => {
  it('takes the last thing the agent said', () => {
    expect(
      lastAgentNotes([
        { type: 'human', content: 'task' },
        {
          type: 'ai',
          content: [{ type: 'text', text: 'Parser done; CLI flag left.' }, { type: 'tool_use' }],
        },
        { type: 'tool', content: 'ok' },
        { type: 'ai', content: [{ type: 'tool_use' }] },
      ]),
    ).toBe('Parser done; CLI flag left.');
    expect(lastAgentNotes(undefined)).toBe('');
  });
});

describe('withContinuation', () => {
  it('adds the continuation and a note to the instruction', () => {
    const d = {
      intentId: 't',
      branch: 'mergecrew/run-a',
      saves: 1,
      stop: 'turn_limit' as const,
      agentKind: 'Coder',
      runId: 'run-a',
      stepId: 's',
      summary: '1 file changed (+1 -0): a.ts (+1 -0).',
      notes: 'left: tests',
      prNumber: 7,
      prUrl: null,
    };
    const out = withContinuation({ instruction: 'Plan it.', seedGoal: 'x' }, d) as any;
    expect(out.seedGoal).toBe('x');
    expect(out.instruction).toMatch(/^Plan it\. A previous run already worked on this task/);
    expect(out.instruction).toContain('`mergecrew/run-a`');
    expect(out.continuation).toMatchObject({
      branch: 'mergecrew/run-a',
      diffSoFar: d.summary,
      previousNotes: 'left: tests',
      previousRunId: 'run-a',
    });
    expect(withContinuation({ instruction: 'x' }, null)).toEqual({ instruction: 'x' });
  });
});

// ─── Database ───────────────────────────────────────────────────────────

const orgIds: string[] = [];
const events: Array<{ type: string; payload?: any; dailyRunId?: string | null }> = [];
const eventlog = {
  emit: async (e: { type: string; payload?: any; dailyRunId?: string | null }) => {
    events.push({ type: e.type, payload: e.payload, dailyRunId: e.dailyRunId ?? null });
  },
} as unknown as Eventlog;

async function seedProject(suffix: string) {
  const org = await prisma.organization.create({
    data: { slug: `${PREFIX}-${suffix}`, name: suffix },
  });
  orgIds.push(org.id);
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P' },
  });
  const lc = await prisma.lifecycle.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      version: 1,
      sourceYaml: '',
      parsed: {} as any,
    },
  });
  const run = async () => {
    const r = await prisma.dailyRun.create({
      data: {
        organizationId: org.id,
        projectId: project.id,
        lifecycleId: lc.id,
        scheduledAt: new Date(),
        status: 'running',
      },
    });
    const w = await prisma.workflowRun.create({
      data: { organizationId: org.id, dailyRunId: r.id, workflowId: 'wf', status: 'running' },
    });
    return { runId: r.id, workflowRunId: w.id };
  };
  return { organizationId: org.id, projectId: project.id, run };
}

const save: UnfinishedSave = {
  stop: 'turn_limit',
  agentKind: 'Coder',
  stepId: 'step-1',
  summary: '1 file changed (+1 -0): a.ts (+1 -0).',
  notes: 'Parser done; the CLI flag is left.',
};

afterAll(async () => {
  if (!hasDb) return;
  for (const id of orgIds) {
    await prisma.approvalRequest.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.changeset.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.intentInboxItem.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
  }
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.$disconnect();
});

describe.skipIf(!hasDb)('unfinished work across runs', () => {
  /** Run A took the task, saved its work unfinished and opened draft PR #7. */
  async function savedByRunA(suffix: string) {
    const p = await seedProject(suffix);
    const a = await p.run();
    const task = await prisma.intentInboxItem.create({
      data: {
        organizationId: p.organizationId,
        projectId: p.projectId,
        body: 'Add a CSV export',
        status: 'picked_up',
        pickedUpRunId: a.runId,
      },
    });
    const branch = `mergecrew/${a.runId}`;
    const cs = await prisma.changeset.create({
      data: {
        id: `cs-${a.runId.slice(0, 8)}`,
        organizationId: p.organizationId,
        projectId: p.projectId,
        dailyRunId: a.runId,
        workflowRunId: a.workflowRunId,
        title: 'Add a CSV export',
        branch,
        status: 'pr_open',
        prNumber: 7,
        prUrl: 'https://github.com/o/r/pull/7',
      },
    });
    const details = await holdUnfinishedChangeset({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: a.runId,
      workflowRunId: a.workflowRunId,
      cs,
      prNumber: 7,
      prUrl: cs.prUrl,
      save,
      eventlog,
      logger,
    });
    return { p, a, task, cs, branch, details };
  }

  it('holds the draft and queues the task again to continue', async () => {
    const { p, a, task, cs, details } = await savedByRunA('continue');
    expect(details).toMatchObject({ intentId: task.id, saves: 1, prNumber: 7, notes: save.notes });
    const holds = await prisma.approvalRequest.findMany({ where: { changesetId: cs.id } });
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ reason: 'unfinished', resolvedAt: null });

    const next = await afterUnfinishedSave({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: a.runId,
      workflowRunId: a.workflowRunId,
      stepId: 'step-1',
      agentKind: 'Coder',
      stop: 'turn_limit',
      commit: { sha: 'abc', branch: cs.branch },
      eventlog,
      logger,
    });
    expect(next).toEqual({ kind: 'continue', continuation: 1 });
    expect(await prisma.intentInboxItem.findUnique({ where: { id: task.id } })).toMatchObject({
      status: 'queued',
      pickedUpRunId: null,
    });
    expect(
      events.find((e) => e.type === 'UNFINISHED_WORK_SAVED' && e.dailyRunId === a.runId)?.payload,
    ).toMatchObject({
      next: 'continue',
      saves: 1,
      pushed: true,
      prNumber: 7,
    });
  });

  it('lets the next run take the work over on the same branch', async () => {
    const { p, a, task, cs, branch } = await savedByRunA('resume');
    const b = await p.run();
    const { ws, git } = await workspace();
    // What the fetch brings in: the unfinished branch as origin/<branch>.
    git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
    const fetched: string[] = [];
    const resumed = await resumeContinuation({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: b.runId,
      workflowRunId: b.workflowRunId,
      stepId: 'step-b',
      intentId: task.id,
      workspacePath: ws,
      fetchBranch: async (br) => {
        fetched.push(br);
      },
      eventlog,
      logger,
    });
    expect(fetched).toEqual([branch]);
    expect(resumed).toMatchObject({ branch, resumedRunId: b.runId, runId: a.runId });
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe(branch);
    expect(await prisma.changeset.findUnique({ where: { id: cs.id } })).toMatchObject({
      dailyRunId: b.runId,
      workflowRunId: b.workflowRunId,
      prNumber: 7,
    });
    const c = await loadRunContinuation(p.organizationId, b.runId);
    expect(c).toMatchObject({ branch, saves: 1, notes: save.notes, summary: save.summary });
    expect(await loadRunContinuation(p.organizationId, a.runId)).toBeNull();
    expect(
      events.find((e) => e.type === 'CONTINUATION_STARTED' && e.dailyRunId === b.runId)?.payload,
    ).toMatchObject({
      intentId: task.id,
      branch,
      fromRunId: a.runId,
      attempt: 1,
    });

    // The continuation finished the work: the hold comes off.
    expect(
      await resolveUnfinishedHold({
        organizationId: p.organizationId,
        projectId: p.projectId,
        runId: b.runId,
        workflowRunId: b.workflowRunId,
        changesetId: cs.id,
        eventlog,
      }),
    ).toBe(true);
    const hold = await prisma.approvalRequest.findFirst({ where: { changesetId: cs.id } });
    expect(hold).toMatchObject({ resolution: 'approve' });
    expect(hold?.resolvedAt).not.toBeNull();
  });

  it('starts from scratch when the branch cannot be fetched', async () => {
    const { p, task, cs } = await savedByRunA('no-branch');
    const b = await p.run();
    const { ws } = await workspace();
    const resumed = await resumeContinuation({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: b.runId,
      workflowRunId: b.workflowRunId,
      stepId: 'step-b',
      intentId: task.id,
      workspacePath: ws,
      fetchBranch: async () => {
        throw new Error('not found');
      },
      eventlog,
      logger,
    });
    expect(resumed).toBeNull();
    expect((await prisma.changeset.findUnique({ where: { id: cs.id } }))?.dailyRunId).not.toBe(
      b.runId,
    );
  });

  it(`hands the task back to the owner after ${MAX_CONTINUATIONS} continuations`, async () => {
    const { p, a, task, cs } = await savedByRunA('cap');
    // Two continuations ran out too: this is the third save.
    for (let i = 0; i < MAX_CONTINUATIONS; i++) {
      await holdUnfinishedChangeset({
        organizationId: p.organizationId,
        projectId: p.projectId,
        runId: a.runId,
        workflowRunId: a.workflowRunId,
        cs,
        prNumber: 7,
        prUrl: cs.prUrl,
        save,
        eventlog,
        logger,
      });
    }
    const holds = await prisma.approvalRequest.findMany({ where: { changesetId: cs.id } });
    expect(holds).toHaveLength(1);
    expect((holds[0]!.details as any).saves).toBe(MAX_CONTINUATIONS + 1);

    const next = await afterUnfinishedSave({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: a.runId,
      workflowRunId: a.workflowRunId,
      stepId: 'step-1',
      agentKind: 'Coder',
      stop: 'turn_limit',
      commit: null,
      eventlog,
      logger,
    });
    expect(next).toEqual({ kind: 'hand_back' });
    expect((await prisma.intentInboxItem.findUnique({ where: { id: task.id } }))?.status).toBe(
      'picked_up',
    );
    const gap = events.find((e) => e.type === 'PLAN_GAP_REPORTED' && e.dailyRunId === a.runId);
    expect(gap?.payload).toMatchObject({
      agentKind: 'Coder',
      unfinished: true,
      saves: 3,
      prNumber: 7,
    });
    expect(gap?.payload.text).toMatch(/^PLAN_GAP: /);
  });

  it('records a save without a draft PR and queues nothing', async () => {
    const p = await seedProject('no-pr');
    const a = await p.run();
    const next = await afterUnfinishedSave({
      organizationId: p.organizationId,
      projectId: p.projectId,
      runId: a.runId,
      workflowRunId: a.workflowRunId,
      stepId: 'step-1',
      agentKind: 'Coder',
      stop: 'turn_limit',
      commit: { sha: 'abc', branch: `mergecrew/${a.runId}` },
      eventlog,
      logger,
    });
    expect(next).toEqual({ kind: 'none' });
    expect(
      events.find((e) => e.type === 'UNFINISHED_WORK_SAVED' && e.dailyRunId === a.runId)?.payload,
    ).toMatchObject({
      next: 'none',
      pushed: false,
    });
  });
});
