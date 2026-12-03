import { describe, expect, it } from 'vitest';
import { intakePolicyForRun, trustCacheForRun } from '../src/intake.js';

describe('trusted-only intake policy per run', () => {
  it('shares one permission cache per run id across steps', () => {
    const a = trustCacheForRun('run-a');
    expect(trustCacheForRun('run-a')).toBe(a);
    expect(trustCacheForRun('run-b')).not.toBe(a);
    expect(intakePolicyForRun('run-a', null).cache).toBe(a);
  });

  it('uses the tracker approval label, else the default, and the App bot login', () => {
    expect(intakePolicyForRun('r1', { approvalLabel: 'ai-ok' }, {})).toMatchObject({
      approvalLabel: 'ai-ok',
      appBotLogin: 'mergecrew[bot]',
    });
    expect(intakePolicyForRun('r1', { repoFullName: 'a/b' }, { GITHUB_APP_SLUG: 'mc-dev' })).toMatchObject({
      approvalLabel: 'mergecrew:ready',
      appBotLogin: 'mc-dev[bot]',
    });
  });

  it('keeps a bounded number of run caches', () => {
    const first = trustCacheForRun('old-run');
    for (let i = 0; i < 60; i++) trustCacheForRun(`run-${i}`);
    expect(trustCacheForRun('old-run')).not.toBe(first);
  });
});
