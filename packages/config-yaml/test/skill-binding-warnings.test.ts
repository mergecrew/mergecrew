/**
 * Skill bindings the runtime would drop come back as warnings with a
 * line number, and never stop the YAML from validating (#886).
 */
import { describe, expect, it } from 'vitest';
import { safeParseMergecrewYaml } from '../src/parse.js';
import { DEFAULT_MERGECREW_YAML } from '../src/default.js';

const YAML = `version: 1
lifecycle:
  workflows:
    - id: build
      agents: [planner, coder, reviewer]
agents:
  coder:
    kind: Coder
    skills:
      - repo.read_file
      - repo.write_file
      - tracker.create_issue
      - name: web.search
        config: { maxUses: 5 }
  reviewer:
    kind: Reviewer
    skills:
      - repo.read_file
      - repo.write_file
`;

describe('skill binding warnings', () => {
  it('flags the reviewer write binding on its line and still validates', () => {
    const r = safeParseMergecrewYaml(YAML);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatchObject({ path: 'agents.reviewer.skills.1', line: 19, kind: 'warning' });
    expect(r.warnings[0]!.message).toContain('never receives "repo.write_file"');
  });

  it("flags a custom skill's authRef on its line, even with a dotted name", () => {
    const r = safeParseMergecrewYaml(`version: 1
lifecycle:
  workflows: []
agents: {}
skills:
  acme.lookup:
    description: Look something up
    inputSchema: {}
    endpoint: https://example.com/hook
    authRef: ACME_TOKEN
`);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings).toEqual([
      {
        path: 'skills.acme.lookup.authRef',
        line: 10,
        kind: 'warning',
        message: expect.stringContaining("auth for custom skills isn't supported yet"),
      },
    ]);
  });

  it('the default lifecycle has no warnings', () => {
    const r = safeParseMergecrewYaml(DEFAULT_MERGECREW_YAML);
    expect(r.ok && r.warnings).toEqual([]);
  });
});
