/**
 * Handing a pull request back to its owner when mergecrew stops trying
 * to update it with its base (synthetic fixtures, fake GitHub).
 */
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { issueIntakeSettings } from '@mergecrew/domain';
import { branchUpdateHandBackBody, handBackBranchUpdate } from '../src/branch-update.js';
import type { IssueSyncTarget } from '../src/github-issue-client.js';

const logger = pino({ level: 'silent' });

const target: IssueSyncTarget = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  installationId: '11',
  repoId: '22',
  repoFullName: 'acme/widgets',
  settings: issueIntakeSettings({ needsOwnerLabel: 'mergecrew:needs-owner' }),
};

function fakeClient() {
  const comments: Array<{ issue: number; body: string }> = [];
  const labels: Array<{ issue: number; label: string }> = [];
  return {
    comments,
    labels,
    client: {
      async postComment(issue: number, body: string) {
        comments.push({ issue, body });
        return { id: 1 };
      },
      async addLabel(issue: number, label: string) {
        labels.push({ issue, label });
      },
    },
  };
}

const req = {
  organizationId: 'org-1',
  projectId: 'proj-1',
  sourceRunId: 'run-1',
  updateRunId: 'run-2',
  prNumber: 12,
  baseBranch: 'main',
  reason: 'plan_gap' as const,
  attempts: 1,
  text: 'PLAN_GAP: both sides changed the expected hash for sample 3; @alice should decide (see #40).',
};

describe('handBackBranchUpdate', () => {
  it('comments on the issue the PR came from and adds the needs-owner label', async () => {
    const gh = fakeClient();
    const done = await handBackBranchUpdate(req, {
      logger,
      loadTarget: async () => target,
      clientFor: async () => gh.client,
      issueSourceKeys: async () => ['github:issue:acme/widgets#40', 'github:issue:other/repo#1'],
      slugs: async () => ({ org: 'acme', project: 'widgets' }),
      webBaseUrl: 'https://mergecrew.example',
    });
    expect(done).toEqual([40]);
    expect(gh.labels).toEqual([{ issue: 40, label: 'mergecrew:needs-owner' }]);
    expect(gh.comments).toHaveLength(1);
    const body = gh.comments[0]!.body;
    expect(body).toContain('<!-- mergecrew:branch-update:run-2 -->');
    expect(body).toContain('Pull request #12 conflicts with `main`');
    expect(body).toContain('https://mergecrew.example/orgs/acme/projects/widgets/runs/run-2');
    expect(body).toContain('could not resolve the conflicts without guessing');
    // The agent's text is quoted with mentions and issue links broken up.
    expect(body).toContain('> PLAN_GAP: both sides changed the expected hash');
    expect(body).not.toContain('@alice');
    expect(body).not.toContain('(see #40)');
    expect(body).toContain('**What to do:**');
  });

  it('does nothing for a task that did not come from an issue', async () => {
    const gh = fakeClient();
    const done = await handBackBranchUpdate(req, {
      logger,
      loadTarget: async () => target,
      clientFor: async () => gh.client,
      issueSourceKeys: async () => [],
    });
    expect(done).toEqual([]);
    expect(gh.comments).toEqual([]);
  });

  it('withholds a quote that looks like it holds a secret', async () => {
    const gh = fakeClient();
    await handBackBranchUpdate(
      { ...req, text: 'PLAN_GAP: the fixture uses AKIAABCDEFGHIJKLMNOP as a key' },
      {
        logger,
        loadTarget: async () => target,
        clientFor: async () => gh.client,
        issueSourceKeys: async () => ['github:issue:acme/widgets#40'],
        slugs: async () => null,
      },
    );
    expect(gh.comments[0]!.body).toContain('withheld');
    expect(gh.comments[0]!.body).not.toContain('AKIA');
  });

  it('keeps going when GitHub refuses the label', async () => {
    const gh = fakeClient();
    const done = await handBackBranchUpdate(req, {
      logger,
      loadTarget: async () => target,
      clientFor: async () => ({
        ...gh.client,
        addLabel: async () => {
          throw new Error('403');
        },
      }),
      issueSourceKeys: async () => ['github:issue:acme/widgets#40'],
      slugs: async () => null,
    });
    expect(done).toEqual([40]);
  });
});

describe('branchUpdateHandBackBody', () => {
  it('says why for each kind of stop', () => {
    const body = (reason: Parameters<typeof branchUpdateHandBackBody>[0]['reason'], attempts = 3) =>
      branchUpdateHandBackBody({
        updateRunId: 'r',
        prNumber: 3,
        baseBranch: 'main',
        reason,
        attempts,
        runUrl: null,
      });
    expect(body('checks_failed')).toContain('the checks still failed after the merge (3 attempts)');
    expect(body('review_not_approved', 1)).toContain("the reviewers didn't approve the merge");
    expect(body('step_failed')).toContain('it gave up after 3 attempts');
    expect(body('step_failed')).toContain('Pull request #3 conflicts with `main`');
  });

  it('says the checks failed after the base moved for a failing-CI update', () => {
    const text = branchUpdateHandBackBody({
      updateRunId: 'r',
      why: 'behind_failing',
      prNumber: 3,
      baseBranch: 'main',
      reason: 'checks_failed',
      attempts: 1,
      runUrl: null,
    });
    expect(text).toContain('The checks of pull request #3 failed after `main` moved on');
    expect(text).not.toContain('conflicts with');
  });
});
