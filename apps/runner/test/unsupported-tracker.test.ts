import { describe, expect, it } from 'vitest';
import { findStockSkill } from '@mergecrew/skills';
import { unsupportedTracker } from '../src/unsupported-tracker.js';

/**
 * A project that saved Linear before it was withdrawn: every tracker
 * skill fails with the same clear message instead of half working.
 */
describe('unsupportedTracker', () => {
  const ctx = {
    organizationId: 'org',
    projectId: 'project',
    workspacePath: '/tmp',
    abortSignal: new AbortController().signal,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    adapters: { tracker: unsupportedTracker('linear') },
  } as any;

  it.each([
    ['tracker.list_issues', {}],
    ['tracker.get_issue', { id: '1' }],
    ['tracker.create_issue', { title: 'Follow-up', body: 'x' }],
    ['tracker.comment_issue', { id: '1', body: 'x' }],
  ])('%s says Linear is not supported', async (name, input) => {
    const skill = findStockSkill(name)!;
    await expect(skill.execute(input, ctx)).rejects.toThrow(
      "Linear isn't supported as an issue tracker yet",
    );
  });

  it('frees the issue-filing slot it reserved', async () => {
    let reserved = 0;
    const issueFiling = {
      maxPerRun: 5,
      proposedLabel: 'mergecrew:proposed',
      approvalLabel: 'mergecrew:ready',
      reserve: async () => (reserved++, true),
      release: () => void reserved--,
    };
    await expect(
      findStockSkill('tracker.create_issue')!.execute(
        { title: 'Follow-up' },
        { ...ctx, config: { issueFiling } },
      ),
    ).rejects.toThrow(/isn't supported/);
    expect(reserved).toBe(0);
  });
});
