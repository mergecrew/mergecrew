/**
 * Shared output-format instructions (#1000). The runtime side (prompts the
 * model actually receives, and that the parsers accept the examples) is
 * pinned in packages/agent-runtime/test/output-formats.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  AGENT_OUTPUT_FORMATS,
  agentOutputFormat,
  promptAsksForOutputFormat,
  withAgentOutputFormat,
} from '../src/agent-output-formats.js';
import { DEFAULT_MERGECREW_YAML } from '../src/default-mergecrew-yaml.js';
import { MergecrewConfig } from '../src/lifecycle.js';

describe('agentOutputFormat', () => {
  it('knows the kinds whose output the runner parses', () => {
    expect(Object.keys(AGENT_OUTPUT_FORMATS).sort()).toEqual(
      ['BugTriage', 'DesignReviewer', 'DocWriter', 'Observation', 'QA', 'Reviewer'].sort(),
    );
  });

  it('has nothing for other kinds, including inherited object keys', () => {
    for (const kind of ['Coder', 'Planner', 'SRE', 'MyKind', 'toString', 'constructor']) {
      expect(agentOutputFormat(kind)).toBeUndefined();
      expect(withAgentOutputFormat(kind, 'x')).toBe('x');
    }
  });

  it('every instruction satisfies its own check', () => {
    for (const [kind, f] of Object.entries(AGENT_OUTPUT_FORMATS)) {
      expect(promptAsksForOutputFormat(kind, f.instruction)).toBe(true);
    }
  });
});

describe('promptAsksForOutputFormat', () => {
  it('needs every verdict value as a whole word', () => {
    expect(promptAsksForOutputFormat('Observation', 'VERDICT: unhealthy only')).toBe(false);
    expect(promptAsksForOutputFormat('Observation', 'VERDICT: healthy or unhealthy')).toBe(true);
    expect(promptAsksForOutputFormat('QA', 'VERDICT: tests_pass')).toBe(false);
  });
});

describe('withAgentOutputFormat', () => {
  it('appends after a blank line and is idempotent', () => {
    const once = withAgentOutputFormat('DocWriter', 'Keep the docs current.\n\n');
    expect(once).toBe(`Keep the docs current.\n\n${AGENT_OUTPUT_FORMATS.DocWriter.instruction}`);
    expect(withAgentOutputFormat('DocWriter', once)).toBe(once);
  });
});

describe('default lifecycle', () => {
  const cfg = MergecrewConfig.parse(parseYaml(DEFAULT_MERGECREW_YAML));

  it('every parsed-kind agent overrides the prompt and still asks for its format verbatim', () => {
    let checked = 0;
    for (const agent of Object.values(cfg.agents)) {
      const f = agentOutputFormat(agent.kind);
      if (!f) continue;
      checked++;
      expect(agent.systemPrompt).toContain(f.instruction);
      expect(withAgentOutputFormat(agent.kind, agent.systemPrompt!)).toBe(agent.systemPrompt);
    }
    expect(checked).toBe(5);
  });
});
