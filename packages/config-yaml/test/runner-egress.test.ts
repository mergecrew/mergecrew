/**
 * `runner.egress` in mergecrew.yaml: `allow` plus the optional
 * `registries` switch. Lifecycles written before `registries` existed
 * keep parsing to the same shape.
 */
import { describe, expect, it } from 'vitest';
import { parseMergecrewYaml, safeParseMergecrewYaml } from '../src/parse.js';

const yaml = (egress: string) => `version: 1
lifecycle:
  workflows:
    - id: multi-agent
      agents: [planner, coder, reviewer]
runner:
${egress}
`;

describe('runner.egress', () => {
  it('keeps the old shape when registries is not set', () => {
    const { parsed } = parseMergecrewYaml(yaml('  egress:\n    allow: [api.github.com]'));
    expect(parsed.runner?.egress).toEqual({ allow: ['api.github.com'] });
  });

  it('defaults allow to an empty list', () => {
    const { parsed } = parseMergecrewYaml(yaml('  egress: {}'));
    expect(parsed.runner?.egress).toEqual({ allow: [] });
  });

  it('accepts registries: false (opt out of the stack registries)', () => {
    const { parsed } = parseMergecrewYaml(yaml('  egress:\n    allow: []\n    registries: false'));
    expect(parsed.runner?.egress).toEqual({ allow: [], registries: false });
  });

  it('reports a non-boolean registries on its line', () => {
    const r = safeParseMergecrewYaml(yaml('  egress:\n    registries: nope'));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues[0]).toMatchObject({
      path: 'runner.egress.registries',
      line: 8,
      kind: 'schema',
    });
  });
});
