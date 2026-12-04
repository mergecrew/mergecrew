import { describe, expect, it } from 'vitest';
import { effectiveOrgConcurrencyCap, orgConcurrencyCapMax } from '../src/org-limits.js';

const TRUSTED = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const env = { MERGECREW_TRUSTED_ORG_IDS: TRUSTED };

describe('effectiveOrgConcurrencyCap', () => {
  it('an untrusted org never gets unlimited: 0 means the ceiling', () => {
    expect(effectiveOrgConcurrencyCap(0, TENANT, env)).toBe(4);
  });

  it('clamps untrusted values above the ceiling and keeps lower ones', () => {
    expect(effectiveOrgConcurrencyCap(50, TENANT, env)).toBe(4);
    expect(effectiveOrgConcurrencyCap(2, TENANT, env)).toBe(2);
  });

  it('honors ORG_CONCURRENCY_CAP_MAX', () => {
    const e = { ...env, ORG_CONCURRENCY_CAP_MAX: '8' };
    expect(orgConcurrencyCapMax(e)).toBe(8);
    expect(effectiveOrgConcurrencyCap(0, TENANT, e)).toBe(8);
    expect(orgConcurrencyCapMax({ ORG_CONCURRENCY_CAP_MAX: 'lots' })).toBe(4);
  });

  it('trusted orgs keep their stored value, including 0 = unlimited', () => {
    expect(effectiveOrgConcurrencyCap(0, TRUSTED, env)).toBe(0);
    expect(effectiveOrgConcurrencyCap(50, TRUSTED, env)).toBe(50);
  });
});
