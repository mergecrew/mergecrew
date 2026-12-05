import { describe, expect, it } from 'vitest';
import { ADAPTERS, deployTargetNote, isKnownAdapter } from '../src/lib/deploy-targets';

describe('deploy-target picker', () => {
  it('offers only adapters runs deploy through', () => {
    const ids = ADAPTERS.map((a) => a.id);
    expect(ids).toEqual([
      'external-ci',
      'github-actions',
      'vercel',
      'netlify',
      'render',
      'aws-direct',
    ]);
    expect(isKnownAdapter('fly')).toBe(false);
    expect(isKnownAdapter('railway')).toBe(false);
    expect(isKnownAdapter(undefined)).toBe(false);
  });

  it('flags a saved row on an adapter runs never use', () => {
    expect(deployTargetNote('dev', 'fly')).toMatch(/Runs don't deploy through fly/);
    expect(deployTargetNote('dev', 'railway')).toMatch(/Pick another adapter/);
  });

  it('says prod and staging rows are not deployed by runs', () => {
    expect(deployTargetNote('prod')).toMatch(/reference only/);
    expect(deployTargetNote('staging', 'github-actions')).toMatch(/promotion strategy/);
    expect(deployTargetNote('dev', 'github-actions')).toBeNull();
    expect(deployTargetNote('dev')).toBeNull();
  });
});
