/**
 * Backlog mode in the runner (synthetic fixtures, in-memory database):
 *
 *   - input selection: empty queue + GitHub Issues tracker + history →
 *     backlog mode; no tracker, no history, a queued task or a run
 *     instruction → not (discovery / the usual input, as before)
 *   - the granted skills reach the step's policy allowlist
 *   - the step records `{ mode: 'backlog', issues }` and the run's title
 *   - the approval label is applied on create only in backlog mode with
 *     `queueBacklogIssues` on (fake tracker)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateIssueInput, TrackerProvider } from '@mergecrew/adapters-tracker';
import { findStockSkill } from '@mergecrew/skills';

interface Db {
  tracker: { config: Record<string, unknown> } | null;
  queued: number;
  runTasks: number;
  changesets: number;
  toolOutputs: unknown[];
  runUpdates: Array<Record<string, unknown>>;
}
const db: Db = {
  tracker: null,
  queued: 0,
  runTasks: 0,
  changesets: 0,
  toolOutputs: [],
  runUpdates: [],
};

vi.mock('@mergecrew/db', () => ({
  withTenant: (_org: string, fn: (tx: unknown) => unknown) =>
    fn({
      trackerTarget: {
        findFirst: async ({ where }: { where: { adapterId?: string } }) =>
          where.adapterId === 'github-issues' ? db.tracker : null,
      },
      intentInboxItem: {
        count: async ({ where }: { where: { status?: string; pickedUpRunId?: string } }) =>
          where.pickedUpRunId ? db.runTasks : db.queued,
      },
      changeset: { count: async () => db.changesets },
      dailyRun: {
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          db.runUpdates.push(data);
          return { count: 1 };
        },
      },
      toolCall: {
        findMany: async () => db.toolOutputs.map((output) => ({ output })),
        count: async () => 0,
      },
    }),
}));

const {
  backlogModeInput,
  finishBacklogModeStep,
  grantBacklogModeSkills,
  isBacklogModeInput,
  loadBacklogModeInput,
} = await import('../src/backlog-mode.js');
const { issueFilingPolicyForRun } = await import('../src/issue-filing.js');

const args = { organizationId: 'org', projectId: 'proj', runId: 'run', agentRef: 'planner' };

beforeEach(() => {
  db.tracker = { config: { repoFullName: 'acme/shop' } };
  db.queued = 0;
  db.runTasks = 0;
  db.changesets = 4;
  db.toolOutputs = [];
  db.runUpdates = [];
});

describe('backlog-mode input selection', () => {
  it('empty queue + GitHub Issues tracker + history: backlog mode, titled as such', async () => {
    const input = await loadBacklogModeInput({ ...args, hasRunInstruction: false });
    expect(isBacklogModeInput(input)).toBe(true);
    expect(input).toMatchObject({
      mode: 'backlog',
      maxIssues: 5,
      agentRef: 'planner',
      runId: 'run',
    });
    expect(String(input!.instruction)).toMatch(/Do not write code/);
    expect(String(input!.instruction)).toMatch(/wait for a maintainer/);
    expect(db.runUpdates).toEqual([{ taskTitle: 'Writing backlog issues', taskGoal: null }]);
  });

  it('uses the project issue cap and says when filed issues are queued', async () => {
    db.tracker = { config: { maxIssuesPerRun: 3, queueBacklogIssues: true } };
    const input = await loadBacklogModeInput({ ...args, hasRunInstruction: false });
    expect(input).toMatchObject({ maxIssues: 3 });
    expect(String(input!.instruction)).toMatch(/queues the issues you file/);
  });

  it('no issue tracker: not backlog mode', async () => {
    db.tracker = null;
    expect(await loadBacklogModeInput({ ...args, hasRunInstruction: false })).toBeNull();
    expect(db.runUpdates).toEqual([]);
  });

  it('no history: not backlog mode (discovery handles a new project)', async () => {
    db.changesets = 0;
    expect(await loadBacklogModeInput({ ...args, hasRunInstruction: false })).toBeNull();
  });

  it('a queued task, a task this run already took, or a run instruction: not backlog mode', async () => {
    db.queued = 1;
    expect(await loadBacklogModeInput({ ...args, hasRunInstruction: false })).toBeNull();
    db.queued = 0;
    db.runTasks = 1;
    expect(await loadBacklogModeInput({ ...args, hasRunInstruction: false })).toBeNull();
    db.runTasks = 0;
    expect(await loadBacklogModeInput({ ...args, hasRunInstruction: true })).toBeNull();
  });

  it('only a backlog-mode input is recognised as one', () => {
    expect(
      isBacklogModeInput(
        backlogModeInput({ runId: 'r', agentRef: 'pm', maxIssues: 5, queueIssues: false }),
      ),
    ).toBe(true);
    expect(isBacklogModeInput({ mode: 'discovery' })).toBe(false);
    expect(
      isBacklogModeInput({ runId: 'r', instruction: 'Plan and execute your scoped task.' }),
    ).toBe(false);
  });
});

describe('backlog-mode skill grant', () => {
  it('adds the tracker skills to the step allowlist once', () => {
    const allowed = ['repo.read_file', 'tracker.list_issues'];
    const granted = grantBacklogModeSkills(allowed);
    expect(granted).toEqual(['tracker.list_issues', 'tracker.create_issue']);
    expect(allowed).toEqual(['repo.read_file', 'tracker.list_issues', 'tracker.create_issue']);
  });
});

describe('finishing a backlog-mode step', () => {
  it('records the filed issues and retitles the run', async () => {
    db.toolOutputs = [
      {
        output: {
          id: '41',
          title: 'Add CSV export',
          url: 'https://github.com/acme/shop/issues/41',
        },
        brief: 'created 41',
      },
      {
        output: { id: '42', title: 'Export docs', url: 'https://github.com/acme/shop/issues/42' },
        brief: 'created 42',
      },
    ];
    const out = await finishBacklogModeStep({
      organizationId: 'org',
      runId: 'run',
      stepId: 's',
      markdown: '- #41\n- #42',
    });
    expect(out).toEqual({
      mode: 'backlog',
      issues: [
        { id: '41', title: 'Add CSV export', url: 'https://github.com/acme/shop/issues/41' },
        { id: '42', title: 'Export docs', url: 'https://github.com/acme/shop/issues/42' },
      ],
      markdown: '- #41\n- #42',
    });
    expect(db.runUpdates).toEqual([{ taskTitle: 'Wrote 2 backlog issues', taskGoal: null }]);
  });
});

describe('labels applied when a backlog-mode step files an issue', () => {
  function fakeTracker() {
    const created: CreateIssueInput[] = [];
    const tracker: TrackerProvider = {
      id: 'github-issues',
      async listIssues() {
        return [];
      },
      async listOpenIssueTitles() {
        return [];
      },
      async createIssue(input) {
        created.push(input);
        return {
          id: String(created.length),
          title: input.title,
          labels: input.labels ?? [],
          createdAt: '',
        };
      },
      async commentIssue() {},
    };
    return { tracker, created };
  }
  const skill = findStockSkill('tracker.create_issue')!;
  const file = async (config: Record<string, unknown>, backlogMode: boolean) => {
    const t = fakeTracker();
    const issueFiling = issueFilingPolicyForRun('org', 'run', config, { backlogMode });
    await skill.execute({ title: 'Add CSV export' }, {
      adapters: { tracker: t.tracker },
      config: { issueFiling },
    } as any);
    return t.created[0]!.labels;
  };

  it('queueBacklogIssues on + backlog mode: proposed and approval labels', async () => {
    expect(await file({ queueBacklogIssues: true }, true)).toEqual([
      'mergecrew:proposed',
      'mergecrew:ready',
    ]);
    expect(await file({ queueBacklogIssues: true, approvalLabel: 'go' }, true)).toEqual([
      'mergecrew:proposed',
      'go',
    ]);
  });

  it('setting off (default), or a step not in backlog mode: proposed label only', async () => {
    expect(await file({}, true)).toEqual(['mergecrew:proposed']);
    expect(await file({ queueBacklogIssues: true }, false)).toEqual(['mergecrew:proposed']);
  });
});
