import { describe, expect, it } from 'vitest';
import {
  ADAPTERS,
  deployTargetNote,
  isKnownAdapter,
  isOfferedAdapter,
  offeredAdapters,
} from '../src/lib/deploy-targets';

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

  it('offers operator-credential adapters only to orgs that can save them', () => {
    expect(offeredAdapters(false).map((a) => a.id)).toEqual(['external-ci', 'github-actions']);
    expect(offeredAdapters(true)).toEqual(ADAPTERS);
    expect(isOfferedAdapter('vercel', false)).toBe(false);
    expect(isOfferedAdapter('vercel', true)).toBe(true);
    expect(isOfferedAdapter('fly', true)).toBe(false);
  });

  it('flags a saved row on an adapter runs never use', () => {
    expect(deployTargetNote('dev', 'fly')).toMatch(/Runs don't deploy through fly/);
    expect(deployTargetNote('dev', 'railway')).toMatch(/Pick another adapter/);
  });

  it('flags a saved operator-credential row the org cannot use', () => {
    expect(deployTargetNote('dev', 'vercel', false)).toMatch(/Runs skip this target/);
    expect(deployTargetNote('dev', 'aws-direct')).toMatch(/External CI\/CD or GitHub Actions/);
    expect(deployTargetNote('dev', 'vercel', true)).toBeNull();
  });

  it('says prod and staging rows are not deployed by runs', () => {
    expect(deployTargetNote('prod')).toMatch(/reference only/);
    expect(deployTargetNote('staging', 'github-actions')).toMatch(/promotion strategy/);
    expect(deployTargetNote('dev', 'github-actions')).toBeNull();
    expect(deployTargetNote('dev')).toBeNull();
  });
});
