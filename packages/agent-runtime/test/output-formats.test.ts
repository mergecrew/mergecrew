/**
 * Agents whose final message the runner parses must be asked for exactly
 * that format (#1000): a VERDICT block for Reviewer, QA, DesignReviewer,
 * Observation and DocWriter, a JSON report for BugTriage. The format text
 * lives once in @mergecrew/domain; these tests render the prompt each agent
 * actually gets and check it against its kind's parser.
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_OUTPUT_FORMATS,
  CODER_SCRATCH_FILES_INSTRUCTION,
  MergecrewConfig,
  PLANNER_PLAN_GAP_INSTRUCTION,
  PLANNER_PINNED_TESTS_INSTRUCTION,
  REVIEWER_DIFF_SCOPE_INSTRUCTION,
  STOCK_LIFECYCLE_TEMPLATES,
  findStockLifecycleTemplate,
  type AgentDefinition,
  type ParsedOutputAgentKind,
} from '@mergecrew/domain';
import {
  BUG_TRIAGE_SYSTEM_PROMPT,
  CODER_SYSTEM_PROMPT,
  DESIGN_REVIEWER_SYSTEM_PROMPT,
  DOC_WRITER_SYSTEM_PROMPT,
  OBSERVATION_SYSTEM_PROMPT,
  QA_SYSTEM_PROMPT,
  REVIEWER_SYSTEM_PROMPT,
  defaultSystemPrompt,
  parseBugTriageReport,
  parseDesignReviewVerdict,
  parseDocWriterReport,
  parseObservationReport,
  parseQaVerdict,
  parseReviewerVerdict,
  resolveSystemPrompt,
} from '../src/loop.js';

/** Each parsed kind's parser, reduced to the value the runner routes on. */
const PARSERS: Record<ParsedOutputAgentKind, (text: string) => string | null> = {
  Reviewer: (t) => parseReviewerVerdict(t)?.verdict ?? null,
  QA: (t) => parseQaVerdict(t)?.verdict ?? null,
  DesignReviewer: (t) => parseDesignReviewVerdict(t)?.verdict ?? null,
  Observation: (t) => parseObservationReport(t)?.verdict ?? null,
  DocWriter: (t) => parseDocWriterReport(t)?.verdict ?? null,
  BugTriage: (t) => {
    const r = parseBugTriageReport(t);
    return r ? `scanned=${r.scanned} intents=${r.intents.length}` : null;
  },
};

/** What each example block in the format instruction must parse to. */
const EXPECTED_EXAMPLES: Record<ParsedOutputAgentKind, string[]> = {
  Reviewer: ['approve', 'request_changes'],
  QA: ['tests_pass', 'tests_fail'],
  DesignReviewer: ['looks_correct', 'visual_regression'],
  Observation: ['healthy', 'unhealthy'],
  DocWriter: ['docs_updated', 'no_op'],
  BugTriage: ['scanned=12 intents=1'],
};

const BUILT_IN: Record<ParsedOutputAgentKind, string> = {
  Reviewer: REVIEWER_SYSTEM_PROMPT,
  QA: QA_SYSTEM_PROMPT,
  DesignReviewer: DESIGN_REVIEWER_SYSTEM_PROMPT,
  Observation: OBSERVATION_SYSTEM_PROMPT,
  DocWriter: DOC_WRITER_SYSTEM_PROMPT,
  BugTriage: BUG_TRIAGE_SYSTEM_PROMPT,
};

const KINDS = Object.keys(AGENT_OUTPUT_FORMATS) as ParsedOutputAgentKind[];

function fencedBlocks(text: string): string[] {
  return [...text.matchAll(/```(?:json)?\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

describe('the shared format text matches what the parsers read', () => {
  for (const kind of KINDS) {
    it(`${kind}: every example in the instruction parses to its value`, () => {
      const examples = fencedBlocks(AGENT_OUTPUT_FORMATS[kind].instruction);
      expect(examples.map(PARSERS[kind])).toEqual(EXPECTED_EXAMPLES[kind]);
    });
  }
});

describe('built-in prompts carry the shared format text', () => {
  for (const kind of KINDS) {
    it(kind, () => {
      expect(BUILT_IN[kind]).toContain(AGENT_OUTPUT_FORMATS[kind].instruction);
      expect(defaultSystemPrompt(kind)).toBe(BUILT_IN[kind]);
    });
  }
});

describe('default lifecycle prompts ask for the parsed formats', () => {
  const roster = MergecrewConfig.parse(findStockLifecycleTemplate('roster')!.parsed);
  const parsedAgents = Object.entries(roster.agents).filter(
    ([, a]) => a.kind in AGENT_OUTPUT_FORMATS,
  );

  it('covers every parsed kind except Reviewer (the roster has no reviewer)', () => {
    expect(new Set(parsedAgents.map(([, a]) => a.kind))).toEqual(
      new Set(['QA', 'DesignReviewer', 'Observation', 'DocWriter', 'BugTriage']),
    );
  });

  for (const [ref, agent] of parsedAgents) {
    it(`${ref} (${agent.kind}) prescribes exactly the shared format`, () => {
      const kind = agent.kind as ParsedOutputAgentKind;
      expect(agent.systemPrompt).toBeDefined();
      expect(agent.systemPrompt).toContain(AGENT_OUTPUT_FORMATS[kind].instruction);
      // Nothing is appended at run time: the prompt is already complete.
      expect(resolveSystemPrompt(agent)).toBe(agent.systemPrompt);
    });
  }

  it('BugTriage reports intents rather than filing issues itself', () => {
    const triage = roster.agents.bug_triage!;
    expect(triage.systemPrompt).not.toMatch(/tracker\.create_issue/);
    expect(triage.skills).not.toContain('tracker.create_issue');
  });

  for (const tpl of STOCK_LIFECYCLE_TEMPLATES) {
    it(`${tpl.id}: every parsed-kind agent's prompt names its format`, () => {
      const cfg = MergecrewConfig.parse(tpl.parsed);
      for (const agent of Object.values(cfg.agents)) {
        const format = AGENT_OUTPUT_FORMATS[agent.kind as ParsedOutputAgentKind];
        if (!format) continue;
        expect(resolveSystemPrompt(agent)).toContain(format.instruction);
      }
    });
  }
});

describe('custom systemPrompt overrides', () => {
  const agent = (kind: string, systemPrompt?: string) =>
    ({ kind, systemPrompt }) as Pick<AgentDefinition, 'kind' | 'systemPrompt'>;

  for (const kind of KINDS) {
    it(`${kind}: a prompt without the format gets it appended`, () => {
      const custom = 'You check the change against our house rules. Be brief.';
      const resolved = resolveSystemPrompt(agent(kind, custom));
      expect(resolved.startsWith(custom)).toBe(true);
      expect(resolved).toContain(AGENT_OUTPUT_FORMATS[kind].instruction);
      // Appending once is enough: resolving the result again changes nothing.
      expect(resolveSystemPrompt(agent(kind, resolved))).toBe(resolved);
    });
  }

  it('a prompt that already prescribes the format is used as written', () => {
    const custom = [
      'You are a specialist reviewer. Check one thing only.',
      '',
      'Your final message must be exactly this shape:',
      '',
      '```',
      'VERDICT: approve',
      'REASONING: <what you checked>',
      '```',
      '',
      'or',
      '',
      '```',
      'VERDICT: request_changes',
      'REASONING: <one paragraph>',
      'REQUESTED_CHANGES:',
      '- <specific change>',
      '```',
    ].join('\n');
    // Only the Reviewer's standing diff-scope rule is added.
    expect(resolveSystemPrompt(agent('Reviewer', custom))).toBe(
      `${custom}\n\n${REVIEWER_DIFF_SCOPE_INSTRUCTION}`,
    );
  });

  it('a prompt that names only some verdict values still gets the format', () => {
    const custom = 'Reply with VERDICT: tests_pass when everything is green.';
    expect(resolveSystemPrompt(agent('QA', custom))).toContain(AGENT_OUTPUT_FORMATS.QA.instruction);
  });

  it('kinds whose output is not parsed and that have no standing rule are left alone', () => {
    for (const kind of [
      'SRE',
      'PM',
      'Discovery',
      'MyCustomKind',
    ]) {
      expect(resolveSystemPrompt(agent(kind, 'Custom prompt.'))).toBe('Custom prompt.');
    }
  });

  it("a Planner's custom prompt gets the PLAN_GAP way out, unless it mentions PLAN_GAP", () => {
    expect(resolveSystemPrompt(agent('Planner', 'Custom prompt.'))).toBe(
      `Custom prompt.\n\n${PLANNER_PLAN_GAP_INSTRUCTION}\n\n${PLANNER_PINNED_TESTS_INSTRUCTION}`,
    );
    expect(resolveSystemPrompt(agent('Planner', 'Say PLAN_GAP when stuck.'))).toBe(
      `Say PLAN_GAP when stuck.\n\n${PLANNER_PINNED_TESTS_INSTRUCTION}`,
    );
  });

  it('agents without a systemPrompt get the built-in prompt', () => {
    expect(resolveSystemPrompt(agent('QA'))).toBe(QA_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(agent('Reviewer'))).toBe(REVIEWER_SYSTEM_PROMPT);
    expect(resolveSystemPrompt(agent('Coder'))).toBe(CODER_SYSTEM_PROMPT);
  });
});

describe('standing rules: scratch files and the review scope', () => {
  const agent = (kind: string, systemPrompt?: string) =>
    ({ kind, systemPrompt }) as Pick<AgentDefinition, 'kind' | 'systemPrompt'>;

  it('the built-in Coder prompt says to delete scratch files with repo.delete_file before committing', () => {
    expect(CODER_SCRATCH_FILES_INSTRUCTION).toMatch(/repo\.delete_file before you commit/);
    expect(resolveSystemPrompt(agent('Coder'))).toContain(CODER_SCRATCH_FILES_INSTRUCTION);
  });

  it('custom prompts of code-writing kinds get the scratch-file rule once', () => {
    for (const kind of ['Coder', 'BackendEngineer', 'FrontendEngineer']) {
      const resolved = resolveSystemPrompt(agent(kind, 'Custom prompt.'));
      expect(resolved).toBe(`Custom prompt.\n\n${CODER_SCRATCH_FILES_INSTRUCTION}`);
      expect(resolveSystemPrompt(agent(kind, resolved))).toBe(resolved);
    }
  });

  it('the Reviewer judges the diff against its base; untouched files are notes, not change requests', () => {
    expect(REVIEWER_DIFF_SCOPE_INSTRUCTION).toMatch(/diff against its base/);
    expect(REVIEWER_DIFF_SCOPE_INSTRUCTION).toMatch(/not a reason to request changes/);
    expect(resolveSystemPrompt(agent('Reviewer'))).toContain(REVIEWER_DIFF_SCOPE_INSTRUCTION);
    const custom = resolveSystemPrompt(agent('Reviewer', 'Custom prompt.'));
    expect(custom).toContain(REVIEWER_DIFF_SCOPE_INSTRUCTION);
    expect(resolveSystemPrompt(agent('Reviewer', custom))).toBe(custom);
  });

  it('other kinds get neither rule', () => {
    for (const kind of ['Planner', 'QA', 'DesignReviewer', 'SRE']) {
      const resolved = resolveSystemPrompt(agent(kind));
      expect(resolved).not.toContain(CODER_SCRATCH_FILES_INSTRUCTION);
      expect(resolved).not.toContain(REVIEWER_DIFF_SCOPE_INSTRUCTION);
    }
  });
});
