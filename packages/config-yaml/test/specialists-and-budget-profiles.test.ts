/**
 * YAML-level checks for conditional agents (`runWhen`) and budget
 * profiles: the editor's inline markers point at the offending line,
 * and `mergeWithDefault` keeps the project-only blocks.
 */
import { describe, expect, it } from 'vitest';
import { parseMergecrewYaml, safeParseMergecrewYaml } from '../src/parse.js';
import { mergeWithDefault } from '../src/merge.js';

const YAML_OK = `version: 1
lifecycle:
  workflows:
    - id: multi-agent
      agents: [planner, coder, reviewer, source-checker]
agents:
  source-checker:
    kind: Reviewer
    runWhen:
      changedPaths: ["docs/specs/**", "data/prices*.csv"]
budgetProfiles:
  default: {}
  research:
    run: { usd: 4 }
    agents:
      planner: { usd: 1.5 }
      coder: { usd: 3 }
runner:
  egress:
    allow: [api.github.com]
`;

describe('runWhen + budgetProfiles in mergecrew.yaml', () => {
  it('parses', () => {
    const { parsed } = parseMergecrewYaml(YAML_OK);
    expect(parsed.agents['source-checker']!.runWhen!.changedPaths).toHaveLength(2);
    expect(parsed.budgetProfiles!.research!.run).toEqual({ usd: 4 });
  });

  it('reports a bad glob on its line', () => {
    const bad = YAML_OK.replace('"data/prices*.csv"', '"/data/prices*.csv"');
    const r = safeParseMergecrewYaml(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues).toEqual([
      {
        message: 'invalid glob "/data/prices*.csv": globs are repo-relative; drop the leading "/"',
        line: 10,
        path: 'agents.source-checker.runWhen.changedPaths.1',
        kind: 'schema',
      },
    ]);
  });

  it('reports an unknown workflow agent on its line', () => {
    const bad = YAML_OK.replace('reviewer, source-checker]', 'reviewer, source-checkr]');
    const r = safeParseMergecrewYaml(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues[0]).toMatchObject({
      path: 'lifecycle.workflows.0.agents.3',
      line: 5,
      kind: 'schema',
    });
    expect(r.issues[0]!.message).toContain('unknown agent "source-checkr"');
  });

  it('reports a budget profile naming an unknown workflow on its line', () => {
    const bad = YAML_OK.replace('  research:\n', '  quick:\n    workflow: quick\n  research:\n');
    const r = safeParseMergecrewYaml(bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues[0]).toMatchObject({
      path: 'budgetProfiles.quick.workflow',
      line: 14,
      kind: 'schema',
    });
    expect(r.issues[0]!.message).toContain('unknown workflow "quick"');

    const ok = bad.replace(
      '      agents: [planner, coder, reviewer, source-checker]\n',
      '      agents: [planner, coder, reviewer, source-checker]\n    - id: quick\n      agents: [coder, reviewer]\n',
    );
    expect(parseMergecrewYaml(ok).parsed.budgetProfiles!.quick!.workflow).toBe('quick');
  });

  it('mergeWithDefault keeps budgetProfiles and runner', () => {
    const merged = mergeWithDefault(parseMergecrewYaml(YAML_OK).parsed);
    expect(merged.budgetProfiles?.research?.agents.coder).toEqual({ usd: 3 });
    expect(merged.runner?.egress?.allow).toEqual(['api.github.com']);
    expect(merged.agents['source-checker']!.runWhen).toBeDefined();
  });
});
