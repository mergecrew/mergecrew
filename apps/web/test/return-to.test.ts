import { describe, expect, it } from 'vitest';
import { safeReturnTo, withReturnTo } from '../src/lib/return-to';

describe('safeReturnTo', () => {
  it('accepts paths inside the current org', () => {
    expect(safeReturnTo('/orgs/acme/onboarding', 'acme')).toBe('/orgs/acme/onboarding');
    expect(safeReturnTo('/orgs/acme', 'acme')).toBe('/orgs/acme');
    expect(safeReturnTo('/orgs/acme/onboarding?from=runner#step', 'acme')).toBe(
      '/orgs/acme/onboarding?from=runner#step',
    );
  });

  it('rejects missing or non-string values', () => {
    expect(safeReturnTo(undefined, 'acme')).toBeNull();
    expect(safeReturnTo(null, 'acme')).toBeNull();
    expect(safeReturnTo('', 'acme')).toBeNull();
    expect(safeReturnTo(['/orgs/acme/onboarding'], 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme/onboarding', '')).toBeNull();
  });

  it('rejects absolute and protocol-relative URLs', () => {
    expect(safeReturnTo('https://evil.example/orgs/acme/onboarding', 'acme')).toBeNull();
    expect(safeReturnTo('//evil.example/orgs/acme/onboarding', 'acme')).toBeNull();
    expect(safeReturnTo('javascript:alert(1)', 'acme')).toBeNull();
    expect(safeReturnTo('/\\evil.example', 'acme')).toBeNull();
    expect(safeReturnTo('/\t/evil.example', 'acme')).toBeNull();
  });

  it('rejects paths outside the org', () => {
    expect(safeReturnTo('/orgs/other/onboarding', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme-evil/onboarding', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acmeonboarding', 'acme')).toBeNull();
    expect(safeReturnTo('/settings', 'acme')).toBeNull();
    expect(safeReturnTo('orgs/acme/onboarding', 'acme')).toBeNull();
  });

  it('rejects dot segments and encoded separators', () => {
    expect(safeReturnTo('/orgs/acme/../other/onboarding', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme/%2e%2e/other', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme/%2F%2Fevil.example', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme//evil.example', 'acme')).toBeNull();
    expect(safeReturnTo('/orgs/acme/%E0%A4%A', 'acme')).toBeNull();
  });

  it('rejects overly long values', () => {
    expect(safeReturnTo(`/orgs/acme/${'a'.repeat(600)}`, 'acme')).toBeNull();
  });
});

describe('withReturnTo', () => {
  it('adds the param and keeps the fragment last', () => {
    expect(withReturnTo('/orgs/acme/settings#llm', '/orgs/acme/onboarding')).toBe(
      '/orgs/acme/settings?returnTo=%2Forgs%2Facme%2Fonboarding#llm',
    );
  });

  it('appends to an existing query string', () => {
    expect(withReturnTo('/orgs/acme/settings/runner?tab=x', '/orgs/acme/onboarding')).toBe(
      '/orgs/acme/settings/runner?tab=x&returnTo=%2Forgs%2Facme%2Fonboarding',
    );
  });

  it('round-trips through safeReturnTo', () => {
    const href = withReturnTo('/orgs/acme/settings/runner', '/orgs/acme/onboarding');
    const parsed = new URL(href, 'http://localhost').searchParams.get('returnTo');
    expect(safeReturnTo(parsed, 'acme')).toBe('/orgs/acme/onboarding');
  });
});
