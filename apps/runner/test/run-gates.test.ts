/**
 * Runner gates for conditional agents (`runWhen`) and budget profiles,
 * against a real database and a real git workspace:
 *
 *   - changed paths come from the run branch vs origin/<base>
 *   - a non-matching specialist is recorded as skipped (approve, no cost)
 *   - the PR is marked ready only once every applicable reviewer approved
 *   - a run picks its budget profile from the intent tag, records it,
 *     and keeps it for later steps; no profiles → nothing recorded
 *   - run spend sums every step's model turns; reaching the cap closes
 *     the run's PR and blocks its changesets
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import pino from 'pino';
import { buildClientForUrl } from '@mergecrew/db';
import { MergecrewConfig, effectiveRunCap, evaluateRunWhen, runBudgetReached, runCapSource } from '@mergecrew/domain';
import type { Eventlog } from '@mergecrew/eventlog';
import type { VcsProvider } from '@mergecrew/adapters-vcs';
import {
  allApplicableReviewersApproved,
  changedPathsForRun,
  closeRunChangesetsForBudget,
  loadOrgSpendLimit,
  loadRunOptions,
  loadRunSpend,
  resolveRunBudgetProfile,
  runBudgetStopReason,
  skipStepForRunWhen,
  withRunInstruction,
} from '../src/run-gates.js';

const hasDb = !!process.env.DATABASE_URL;
const prisma = hasDb ? buildClientForUrl(process.env.DATABASE_URL!) : (null as never);
const PREFIX = `run-gates-${Date.now()}`;
const logger = pino({ level: 'silent' });

const events: Array<{ type: string; payload?: any; agentStepId?: string | null }> = [];
const eventlog = {
  emit: async (e: { type: string; payload?: any; agentStepId?: string | null }) => {
    events.push({ type: e.type, payload: e.payload, agentStepId: e.agentStepId ?? null });
  },
} as unknown as Eventlog;

const cfg = MergecrewConfig.parse({
  version: 1,
  lifecycle: {
    workflows: [
      {
        id: 'multi-agent',
        agents: ['planner', 'coder', 'reviewer', 'security-reviewer', 'source-checker'],
      },
    ],
  },
  agents: {
    'security-reviewer': {
      kind: 'Reviewer',
      runWhen: { changedPaths: ['src/auth/session.ts', 'src/billing/charge*.ts'] },
    },
    'source-checker': { kind: 'Reviewer', runWhen: { changedPaths: ['docs/specs/**'] } },
  },
  budgetProfiles: {
    default: {},
    research: { run: { usd: 4 }, agents: { planner: { usd: 1.5 }, coder: { usd: 3 } } },
  },
});

interface Seed {
  organizationId: string;
  projectId: string;
  runId: string;
  workflowRunId: string;
  providerId: string;
}
const orgIds: string[] = [];

async function seed(suffix: string): Promise<Seed> {
  const org = await prisma.organization.create({ data: { slug: `${PREFIX}-${suffix}`, name: suffix } });
  orgIds.push(org.id);
  const project = await prisma.project.create({
    data: { organizationId: org.id, slug: 'p', name: 'P', graphProfile: 'careful' },
  });
  const lc = await prisma.lifecycle.create({
    data: { organizationId: org.id, projectId: project.id, version: 1, sourceYaml: '', parsed: cfg as any },
  });
  const run = await prisma.dailyRun.create({
    data: {
      organizationId: org.id,
      projectId: project.id,
      lifecycleId: lc.id,
      scheduledAt: new Date(),
      status: 'running',
      metadata: { manual: true },
    },
  });
  const wfr = await prisma.workflowRun.create({
    data: { organizationId: org.id, dailyRunId: run.id, workflowId: 'multi-agent', status: 'running' },
  });
  const provider = await prisma.llmProvider.create({
    data: { organizationId: org.id, kind: 'anthropic', label: 'test' },
  });
  return {
    organizationId: org.id,
    projectId: project.id,
    runId: run.id,
    workflowRunId: wfr.id,
    providerId: provider.id,
  };
}

let stepSeq = 0;
async function step(
  s: Seed,
  agentRef: string,
  agentKind: string,
  opts: { status?: string; output?: unknown; finishedAt?: Date; usd?: number[] } = {},
) {
  const row = await prisma.agentStep.create({
    data: {
      organizationId: s.organizationId,
      workflowRunId: s.workflowRunId,
      agentKind,
      agentInstanceId: `00000000-0000-4000-a000-${String(++stepSeq).padStart(12, '0')}`,
      status: opts.status ?? 'done',
      input: { agentRef, workflowRunId: s.workflowRunId },
      ...(opts.output !== undefined ? { output: opts.output as any } : {}),
      finishedAt: opts.finishedAt ?? new Date(),
    },
  });
  for (const [i, usd] of (opts.usd ?? []).entries()) {
    await prisma.modelTurn.create({
      data: {
        organizationId: s.organizationId,
        agentStepId: row.id,
        sequence: i + 1,
        providerId: s.providerId,
        modelId: 'claude-sonnet-5',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 50,
        latencyMs: 10,
        usdEstimate: usd,
      },
    });
  }
  return row;
}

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

/** origin (bare) with main, cloned into a workspace with the run branch changing `files`. */
async function workspaceWithChanges(runBranch: string, files: string[]): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'run-gates-'));
  const env = gitEnv(root);
  const seedDir = path.join(root, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seedDir], { env });
  await fs.writeFile(path.join(seedDir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '-A'], { cwd: seedDir, env });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: seedDir, env });
  execFileSync('git', ['clone', '-q', '--bare', seedDir, path.join(root, 'origin.git')], { env });
  const ws = path.join(root, 'ws');
  execFileSync('git', ['clone', '-q', path.join(root, 'origin.git'), ws], { env });
  // safe-git only accepts an https origin in .git/config; the fetched
  // refs/remotes/origin/main stays.
  execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/o/r.git'], { cwd: ws, env });
  execFileSync('git', ['checkout', '-q', '-b', runBranch], { cwd: ws, env });
  for (const f of files) {
    await fs.mkdir(path.dirname(path.join(ws, f)), { recursive: true });
    await fs.writeFile(path.join(ws, f), 'x\n');
  }
  execFileSync('git', ['add', '-A'], { cwd: ws, env });
  execFileSync('git', ['commit', '-q', '-m', 'change'], { cwd: ws, env });
  return ws;
}

afterAll(async () => {
  if (!hasDb) return;
  for (const id of orgIds) {
    await prisma.changeset.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.connectedRepo.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.intentInboxItem.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.modelTurn.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.llmInvocation.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.agentStep.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.workflowRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.dailyRun.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.lifecycle.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.llmProvider.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { organizationId: id } }).catch(() => {});
    await prisma.organization.delete({ where: { id } }).catch(() => {});
  }
  await prisma.$disconnect();
});

beforeAll(() => {
  events.length = 0;
});

describe.skipIf(!hasDb)('conditional agents (runWhen)', () => {
  it('reads changed paths from the run branch and skips a specialist when none match', async () => {
    const s = await seed('skip');
    await prisma.connectedRepo.create({
      data: {
        organizationId: s.organizationId,
        projectId: s.projectId,
        vcsProvider: 'github',
        installationId: '1',
        repoId: '1',
        repoFullName: 'o/r',
        defaultBranch: 'main',
      },
    });
    const branch = `mergecrew/${s.runId}`;
    const ws = await workspaceWithChanges(branch, ['src/pages/home.tsx', 'docs/specs/queue.md']);
    const changed = await changedPathsForRun({ ...s, workspacePath: ws });
    expect(changed?.sort()).toEqual(['docs/specs/queue.md', 'src/pages/home.tsx']);

    const security = cfg.agents['security-reviewer']!;
    const sourceChecker = cfg.agents['source-checker']!;
    expect(evaluateRunWhen(sourceChecker.runWhen, changed).run).toBe(true);
    const decision = evaluateRunWhen(security.runWhen, changed);
    expect(decision.run).toBe(false);

    const row = await step(s, 'security-reviewer', 'Reviewer', { status: 'running' });
    events.length = 0;
    const outcome = await skipStepForRunWhen({
      ...s,
      stepId: row.id,
      agentRef: 'security-reviewer',
      agentDef: security,
      decision,
      eventlog,
    });
    expect(outcome).toMatchObject({ kind: 'completed', totalTokens: 0, toolCallsMade: 0 });
    const after = await prisma.agentStep.findUnique({ where: { id: row.id } });
    expect(after?.output).toMatchObject({
      skipped: true,
      verdict: 'approve',
      skipReason: 'none of the 2 changed path(s) match runWhen.changedPaths',
    });
    expect(await prisma.modelTurn.count({ where: { agentStepId: row.id } })).toBe(0);
    expect(events).toEqual([
      {
        type: 'AGENT_STEP_SKIPPED',
        agentStepId: row.id,
        payload: {
          agentRef: 'security-reviewer',
          agentKind: 'Reviewer',
          reason: 'none of the 2 changed path(s) match runWhen.changedPaths',
        },
      },
    ]);
  });

  it('changed paths are unknown (null) without a connected repo', async () => {
    const s = await seed('norepo');
    expect(await changedPathsForRun({ ...s, workspacePath: tmpdir() })).toBeNull();
  });

  it('marks the PR ready only when every applicable reviewer approved the current diff', async () => {
    const s = await seed('ready');
    const t = (min: number) => new Date(Date.UTC(2026, 11, 2, 10, min));
    const approve = { verdict: 'approve', reasoning: 'ok', requestedChanges: [] };
    const changed = ['src/auth/session.ts', 'docs/specs/queue.md'];
    await step(s, 'coder', 'Coder', { finishedAt: t(1) });
    await step(s, 'reviewer', 'Reviewer', { output: approve, finishedAt: t(2) });

    // Main reviewer approved, both specialists apply: not ready.
    let r = await allApplicableReviewersApproved({ ...s, agentRef: 'reviewer', cfg, changedPaths: changed });
    expect(r).toEqual({ ready: false, pending: ['security-reviewer', 'source-checker'] });

    await step(s, 'security-reviewer', 'Reviewer', { output: approve, finishedAt: t(3) });
    // source-checker is the last applicable reviewer: when it approves, ready.
    r = await allApplicableReviewersApproved({ ...s, agentRef: 'source-checker', cfg, changedPaths: changed });
    expect(r).toEqual({ ready: true, pending: [] });

    // A specialist that doesn't apply never blocks.
    r = await allApplicableReviewersApproved({
      ...s,
      agentRef: 'security-reviewer',
      cfg,
      changedPaths: ['src/auth/session.ts'],
    });
    expect(r.ready).toBe(true);

    // Rework after the approvals: they no longer count.
    await step(s, 'coder', 'Coder', { finishedAt: t(4) });
    r = await allApplicableReviewersApproved({ ...s, agentRef: 'source-checker', cfg, changedPaths: changed });
    expect(r.pending).toEqual(['reviewer', 'security-reviewer']);
  });
});

describe.skipIf(!hasDb)('budget profiles', () => {
  it('picks the profile from the intent tag, records it, and reuses it on later steps', async () => {
    const s = await seed('tag');
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: '[research] API rate limits' },
    });
    events.length = 0;
    const first = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'planner', 'Planner')).id, cfg, eventlog });
    expect(first?.name).toBe('research');
    expect(first?.source).toBe('intent-tag');
    expect(first?.profile.run).toEqual({ usd: 4 });
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.metadata).toMatchObject({
      manual: true,
      budgetProfile: { name: 'research', source: 'intent-tag', run: { usd: 4 } },
    });
    expect(events.map((e) => e.type)).toEqual(['BUDGET_PROFILE_APPLIED']);

    // The planner picked the intent up; a later step still sees research,
    // even if a new untagged intent is queued meanwhile.
    await prisma.intentInboxItem.updateMany({
      where: { projectId: s.projectId },
      data: { status: 'picked_up', pickedUpRunId: s.runId },
    });
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: 'untagged follow-up' },
    });
    events.length = 0;
    const later = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'coder', 'Coder')).id, cfg, eventlog });
    expect(later?.name).toBe('research');
    expect(events).toEqual([]);
  });

  it('a profile picked when the run was started beats the task tag', async () => {
    const s = await seed('run-option');
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { metadata: { manual: true, runOptions: { budgetProfile: 'research', usdCap: 2 } } },
    });
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: 'untagged task' },
    });
    events.length = 0;
    const p = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'planner', 'Planner')).id, cfg, eventlog });
    expect(p).toMatchObject({ name: 'research', source: 'run-option' });
    expect(events[0]?.payload).toMatchObject({ profile: 'research', source: 'run-option' });
    const opts = await loadRunOptions(s.organizationId, s.runId);
    expect(opts).toEqual({ budgetProfile: 'research', usdCap: 2 });
    // The hard cap ($2) is lower than the profile's run cap ($4): it wins.
    const cap = effectiveRunCap(p?.profile.run, opts.usdCap);
    expect(cap).toEqual({ usd: 2 });
    const label = runCapSource({ profileName: p?.name, profileRun: p?.profile.run, usdCap: opts.usdCap });
    expect(runBudgetStopReason(label, cap!, { tokens: 10, usd: 2.01 })).toBe(
      'run_budget_exhausted: budget cap reached, run spent $2.01 of $2.00 (run cap $2.00, budget profile "research")',
    );
  });

  it('a profile the lifecycle no longer defines falls back to the task tag / default', async () => {
    const s = await seed('run-option-gone');
    await prisma.dailyRun.update({
      where: { id: s.runId },
      data: { metadata: { manual: true, runOptions: { budgetProfile: 'removed' } } },
    });
    const p = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'planner', 'Planner')).id, cfg, eventlog });
    expect(p).toMatchObject({ name: 'default', source: 'default' });
  });

  it('untagged task → default profile', async () => {
    const s = await seed('default');
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: '[bug] fix the login redirect' },
    });
    const p = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'planner', 'Planner')).id, cfg, eventlog });
    expect(p).toMatchObject({ name: 'default', source: 'default', unknownTag: 'bug' });
    expect(p?.profile.run).toBeUndefined();
  });

  it('no profiles in the lifecycle → no profile and nothing recorded (unchanged behavior)', async () => {
    const s = await seed('none');
    const plain = MergecrewConfig.parse({ ...cfg, budgetProfiles: undefined });
    await prisma.intentInboxItem.create({
      data: { organizationId: s.organizationId, projectId: s.projectId, body: '[research] x' },
    });
    const p = await resolveRunBudgetProfile({ ...s, stepId: (await step(s, 'planner', 'Planner')).id, cfg: plain, eventlog });
    expect(p).toBeNull();
    const run = await prisma.dailyRun.findUnique({ where: { id: s.runId } });
    expect(run?.metadata).toEqual({ manual: true });
  });

  it('sums the whole run, closes its PR and blocks its changesets when the cap is reached', async () => {
    const s = await seed('cap');
    await prisma.connectedRepo.create({
      data: {
        organizationId: s.organizationId,
        projectId: s.projectId,
        vcsProvider: 'github',
        installationId: '1',
        repoId: '1',
        repoFullName: 'o/r',
        defaultBranch: 'main',
      },
    });
    await step(s, 'planner', 'Planner', { usd: [0.6, 0.9] });
    await step(s, 'coder', 'Coder', { usd: [2.5] });
    const spent = await loadRunSpend(s.organizationId, s.runId);
    expect(spent.usd).toBeCloseTo(4.0, 6);
    // New tokens per turn: 1000 uncached input + 100 output; the 50
    // cache-read tokens aren't counted again (#888).
    expect(spent.tokens).toBe(3 * 1100);
    expect(runBudgetReached({ usd: 4 }, spent)).toBe(true);

    await prisma.changeset.create({
      data: {
        id: `cs-${s.runId.slice(0, 8)}`,
        organizationId: s.organizationId,
        projectId: s.projectId,
        dailyRunId: s.runId,
        workflowRunId: s.workflowRunId,
        title: 'research: rate limits',
        branch: `mergecrew/${s.runId}`,
        status: 'pr_open',
        prNumber: 77,
        prUrl: 'https://github.com/o/r/pull/77',
      },
    });
    const calls: string[] = [];
    const vcs = {
      postReview: async (_r: unknown, n: number) => void calls.push(`comment ${n}`),
      closePullRequest: async (_r: unknown, n: number) => void calls.push(`close ${n}`),
    } as unknown as VcsProvider;
    const reason = runBudgetStopReason('budget profile "research"', { usd: 4 }, spent);
    expect(reason).toBe('run_budget_exhausted: budget cap reached, run spent $4.00 of $4.00 (budget profile "research")');
    const closed = await closeRunChangesetsForBudget({ ...s, vcs, reason, eventlog, logger });
    expect(closed).toEqual([77]);
    expect(calls).toEqual(['comment 77', 'close 77']);
    const cs = await prisma.changeset.findFirst({ where: { dailyRunId: s.runId } });
    expect(cs?.status).toBe('blocked');
    expect(cs?.blockedReason).toMatchObject({ kind: 'run_budget_exhausted', prClosed: true });
  });
});

describe.skipIf(!hasDb)('org monthly spend limit', () => {
  async function invocation(s: Seed, usd: number, occurredAt = new Date()) {
    await prisma.llmInvocation.create({
      data: {
        organizationId: s.organizationId,
        projectId: s.projectId,
        runId: s.runId,
        providerId: s.providerId,
        modelId: 'claude-sonnet-5',
        inputTokens: 10,
        outputTokens: 10,
        latencyMs: 1,
        usdEstimate: usd,
        occurredAt,
      },
    });
  }

  it('an org that set nothing has the $100 default, counted from the 1st (UTC)', async () => {
    const s = await seed('org-limit-default');
    const now = new Date();
    // Spend from last month doesn't count.
    await invocation(s, 500, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1000));
    await invocation(s, 60);
    let limit = await loadOrgSpendLimit(s.organizationId);
    expect(limit).toMatchObject({ limitUsd: 100, source: 'default', monthToDateUsd: 60, reached: false });
    await invocation(s, 40);
    limit = await loadOrgSpendLimit(s.organizationId);
    expect(limit).toMatchObject({ monthToDateUsd: 100, remainingUsd: 0, reached: true });
  });

  it('a custom limit applies, and only turning it off removes it', async () => {
    const s = await seed('org-limit-custom');
    await invocation(s, 30);
    await prisma.organization.update({
      where: { id: s.organizationId },
      data: { monthlySpendCapUsd: 25, monthlySpendCapSetAt: new Date() },
    });
    expect(await loadOrgSpendLimit(s.organizationId)).toMatchObject({
      limitUsd: 25,
      source: 'custom',
      reached: true,
    });
    await prisma.organization.update({
      where: { id: s.organizationId },
      data: { monthlySpendCapDisabledAt: new Date() },
    });
    expect(await loadOrgSpendLimit(s.organizationId)).toMatchObject({ limitUsd: null, source: 'off', reached: false });
  });

  it('closes what the run opened with the spend-limit reason', async () => {
    const s = await seed('org-limit-close');
    await prisma.changeset.create({
      data: {
        id: `cs-${s.runId.slice(0, 8)}`,
        organizationId: s.organizationId,
        projectId: s.projectId,
        dailyRunId: s.runId,
        workflowRunId: s.workflowRunId,
        title: 'feat: thing',
        branch: `mergecrew/${s.runId}`,
        status: 'proposed',
      },
    });
    const closed = await closeRunChangesetsForBudget({
      ...s,
      vcs: undefined,
      reason: 'org_spend_limit_reached: monthly spend limit reached',
      eventlog,
      logger,
      kind: 'org_spend_limit_reached',
    });
    expect(closed).toEqual([]);
    const cs = await prisma.changeset.findFirst({ where: { dailyRunId: s.runId } });
    expect(cs?.blockedReason).toMatchObject({ kind: 'org_spend_limit_reached', prClosed: false });
  });
});

describe('run instruction', () => {
  it('adds the instruction next to the agent input without touching the task', () => {
    const input = { runId: 'r', instruction: 'Plan the task.', seedGoal: 'Add a /health endpoint' };
    const out = withRunInstruction(input, 'Keep the change under 50 lines.');
    expect(out.seedGoal).toBe('Add a /health endpoint');
    expect((out as Record<string, unknown>).runInstruction).toBe('Keep the change under 50 lines.');
    expect(out.instruction).toMatch(/^Plan the task\. The person who started this run added an instruction/);
  });

  it('leaves the input alone without an instruction', () => {
    const input = { runId: 'r', instruction: 'x' };
    expect(withRunInstruction(input, undefined)).toBe(input);
    expect(withRunInstruction('text input', 'y')).toBe('text input');
  });
});
