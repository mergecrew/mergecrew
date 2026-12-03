import { describe, expect, it } from 'vitest';
import { landingPath } from '../src/lib/landing';

describe('landingPath', () => {
  it('lands on the remembered project', () => {
    expect(landingPath({ orgSlug: 'acme', projectSlug: 'web-app' })).toBe(
      '/orgs/acme/projects/web-app',
    );
  });

  it('lands on the org home when there is no project', () => {
    expect(landingPath({ orgSlug: 'acme', projectSlug: null })).toBe('/orgs/acme');
  });

  it('returns null when the user has no org', () => {
    expect(landingPath({ orgSlug: null, projectSlug: null })).toBeNull();
    expect(landingPath({ orgSlug: '', projectSlug: 'web-app' })).toBeNull();
  });

  it('never produces an off-site or path-traversing redirect', () => {
    expect(landingPath({ orgSlug: '//evil.example', projectSlug: null })).toBeNull();
    expect(landingPath({ orgSlug: '../admin', projectSlug: null })).toBeNull();
    expect(landingPath({ orgSlug: 'acme', projectSlug: '../../x' })).toBe('/orgs/acme');
    expect(landingPath({ orgSlug: 'acme', projectSlug: 'a/b' })).toBe('/orgs/acme');
  });
});
