import { describe, expect, it } from 'vitest';
import { findStockSkill } from '../src/catalog.js';

/** `repo.git.open_pr` closes the issues the run's tasks came from (synthetic fixtures). */
function ctx(closes?: number[]) {
  const opened: Array<{ body: string }> = [];
  const c: any = {
    workspacePath: '/tmp/ws-open-pr-test',
    adapters: {
      vcs: {
        async push() {},
        async openPullRequest(_repo: unknown, pr: { body: string }) {
          opened.push(pr);
          return { number: 7, url: 'https://github.com/acme/web/pull/7' };
        },
      },
    },
    config: {
      repoMeta: {
        connectedRepo: { installationId: '1', repoFullName: 'acme/web', defaultBranch: 'main' },
        branch: 'mergecrew/feature',
      },
      ...(closes ? { closesIssues: async () => closes } : {}),
    },
  };
  return { c, opened };
}

describe('repo.git.open_pr', () => {
  const skill = findStockSkill('repo.git.open_pr')!;

  it('appends `Closes #<n>` for each issue the body does not already close', async () => {
    const { c, opened } = ctx([3, 5]);
    await skill.execute({ title: 'T', body: 'Does a thing.\n\nFixes #3' }, c);
    expect(opened[0]!.body).toBe('Does a thing.\n\nFixes #3\n\nCloses #5');
  });

  it('leaves the body alone when the run has no issue tasks', async () => {
    for (const closes of [undefined, []]) {
      const { c, opened } = ctx(closes);
      await skill.execute({ title: 'T', body: 'Does a thing.' }, c);
      expect(opened[0]!.body).toBe('Does a thing.');
    }
  });
});
