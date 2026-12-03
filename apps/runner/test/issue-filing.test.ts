/** The per-run issue cap and the PR-body backlog note (synthetic fixtures). */
import { describe, expect, it } from 'vitest';
import { createIssueFilingPolicy } from '../src/issue-filing.js';
import { buildPrBody } from '../src/pr-body.js';

const labels = { proposedLabel: 'mergecrew:proposed', approvalLabel: 'mergecrew:ready' };

describe('createIssueFilingPolicy', () => {
  it('caps a run across steps and within parallel calls of one step', async () => {
    let counted = 0;
    const p = createIssueFilingPolicy({
      ...labels,
      maxPerRun: 5,
      countFiled: async () => {
        counted++;
        return 3;
      },
    });
    const results = await Promise.all([p.reserve(), p.reserve(), p.reserve()]);
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(counted).toBe(1);
  });

  it('gives a slot back when filing did not happen', async () => {
    const p = createIssueFilingPolicy({ ...labels, maxPerRun: 1, countFiled: async () => 0 });
    expect(await p.reserve()).toBe(true);
    expect(await p.reserve()).toBe(false);
    p.release();
    expect(await p.reserve()).toBe(true);
  });

  it('files nothing when the count can not be read', async () => {
    const p = createIssueFilingPolicy({
      ...labels,
      maxPerRun: 5,
      countFiled: async () => {
        throw new Error('db down');
      },
    });
    expect(await p.reserve()).toBe(false);
  });
});

describe('buildPrBody backlog note', () => {
  const cs = { id: 'cs-1', title: 'T', whyParagraph: null, testSummary: null };

  it('flags backlog-style files for reviewers', () => {
    const body = buildPrBody(cs, [], { backlogFiles: ['BACKLOG.md', 'docs/TODO.md'] });
    expect(body).toContain('### Reviewer note');
    expect(body).toContain('- `BACKLOG.md`\n- `docs/TODO.md`');
  });

  it('says nothing without backlog edits', () => {
    expect(buildPrBody(cs, [], { backlogFiles: [] })).not.toContain('Reviewer note');
  });
});
