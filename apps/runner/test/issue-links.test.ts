/**
 * Issue ↔ run links on the runner side: the PR body closes the issues the
 * run's tasks came from, and claiming an issue-backed task emits one
 * TASK_CLAIMED event (synthetic fixtures).
 */
import { describe, expect, it } from 'vitest';
import { buildPrBody } from '../src/pr-body.js';
import { announceIssueClaim } from '../src/intent-claim.js';

const cs = { id: 'cs-1', title: 'Add dark mode', whyParagraph: 'Users asked.', testSummary: null };

describe('buildPrBody', () => {
  it('adds `Closes #<n>` for each issue, before the footer', () => {
    const body = buildPrBody(cs, [4, 9]);
    expect(body).toContain('Closes #4\nCloses #9');
    expect(body.indexOf('Closes #9')).toBeLessThan(body.indexOf('---'));
  });

  it('is unchanged without issues', () => {
    expect(buildPrBody(cs)).not.toMatch(/Closes/);
    expect(buildPrBody(cs, [])).toBe(buildPrBody(cs));
  });
});

describe('announceIssueClaim', () => {
  const base = {
    organizationId: 'org-1',
    projectId: 'proj-1',
    runId: 'run-1',
    workflowRunId: 'wf-1',
    stepId: 'step-1',
    logger: { warn: () => {} },
  };

  it('emits TASK_CLAIMED for an issue-backed task only', async () => {
    const events: any[] = [];
    const eventlog = { emit: async (e: any) => void events.push(e) } as any;
    expect(
      await announceIssueClaim({ ...base, eventlog, intent: { id: 'i-1', sourceKey: 'github:issue:acme/web#12' } }),
    ).toBe(true);
    expect(await announceIssueClaim({ ...base, eventlog, intent: { id: 'i-2', sourceKey: 'sentry:issue:3' } })).toBe(false);
    expect(await announceIssueClaim({ ...base, eventlog, intent: { id: 'i-3', sourceKey: null } })).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'TASK_CLAIMED',
      dailyRunId: 'run-1',
      payload: { intentId: 'i-1', issueNumber: 12 },
    });
  });

  it('never fails the step when the event can not be written', async () => {
    const eventlog = {
      emit: async () => {
        throw new Error('redis down');
      },
    } as any;
    await expect(
      announceIssueClaim({ ...base, eventlog, intent: { id: 'i-1', sourceKey: 'github:issue:acme/web#12' } }),
    ).resolves.toBe(false);
  });
});
