import { describe, expect, it } from 'vitest';
import { matchSentryTargets } from '../src/sentry-webhook.js';

const t = (org: string, config: unknown, disabledAt: Date | null = null) => ({
  organizationId: org,
  projectId: `p-${org}`,
  config,
  disabledAt,
});

describe('matchSentryTargets', () => {
  const victim = t('victim', { org: 'acme', project: 'javascript-nextjs', sentryProjectId: '4501' });
  // Claims the same slugs, but never proved access: no sentryProjectId.
  const squatter = t('attacker', { org: 'acme', project: 'javascript-nextjs' });
  // Forged id in config (the API strips client-sent ids; defense in depth).
  const other = t('other', { org: 'x', project: 'y', sentryProjectId: '9999' });

  it('routes only on the verified Sentry project id, never on slugs', () => {
    expect(matchSentryTargets([squatter, victim, other], '4501')).toEqual([victim]);
    expect(matchSentryTargets([squatter], '4501')).toEqual([]);
  });

  it('refuses missing / malformed ids and disabled targets', () => {
    expect(matchSentryTargets([victim], undefined)).toEqual([]);
    expect(matchSentryTargets([victim], 'javascript-nextjs')).toEqual([]);
    expect(matchSentryTargets([t('v', { sentryProjectId: '4501' }, new Date())], '4501')).toEqual([]);
  });
});
