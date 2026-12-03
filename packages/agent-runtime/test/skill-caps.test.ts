import { describe, expect, it } from 'vitest';
import { MAX_SKILL_USES_PER_STEP, skillUseCaps } from '../src/skill-caps.js';
import { READ_ONLY_KIND_NETWORK_PROBES, readOnlyKindMayUse } from '../src/loop.js';

describe('skillUseCaps', () => {
  it('reads config.maxUses for client skills, ignoring web.search and bad values', () => {
    const caps = skillUseCaps([
      'repo.read_file',
      { name: 'web.fetch_url', config: { maxUses: 12 } },
      { name: 'web.search', config: { maxUses: 5 } },
      { name: 'repo.search', config: { maxUses: 0 } },
      { name: 'repo.list_paths', config: { maxUses: 2.5 } },
      { name: 'web.smoke_check', config: { maxUses: 999 } },
    ]);
    expect([...caps.entries()]).toEqual([
      ['web.fetch_url', 12],
      ['web.smoke_check', MAX_SKILL_USES_PER_STEP],
    ]);
  });
});

describe('read-only kinds and web.fetch_url', () => {
  it('stays hidden unless bound with a maxUses cap', () => {
    expect(READ_ONLY_KIND_NETWORK_PROBES.has('web.fetch_url')).toBe(false);
    expect(readOnlyKindMayUse('web.fetch_url', 'write_external', new Map())).toBe(false);
    expect(readOnlyKindMayUse('web.fetch_url', 'write_external', new Map([['web.fetch_url', 12]]))).toBe(true);
  });

  it('a cap does not open other write skills', () => {
    const caps = new Map([['repo.write_file', 3], ['web.fetch_url', 3]]);
    expect(readOnlyKindMayUse('repo.write_file', 'write_workspace', caps)).toBe(false);
    expect(readOnlyKindMayUse('repo.git.commit', 'write_external', caps)).toBe(false);
  });

  it('read skills and probes are unchanged', () => {
    expect(readOnlyKindMayUse('repo.read_file', 'read', new Map())).toBe(true);
    expect(readOnlyKindMayUse('web.smoke_check', 'write_external', new Map())).toBe(true);
  });
});
