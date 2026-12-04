/**
 * Output formats the runner parses, per agent kind (#1000).
 *
 * The runner reads a structured final message from some kinds: a
 * `VERDICT:` block (Reviewer, QA, DesignReviewer, Observation, DocWriter)
 * or a JSON report (BugTriage). The instruction text for each format lives
 * here once and is shared by:
 *
 * - the built-in prompts in `@mergecrew/agent-runtime`,
 * - the default lifecycle's `systemPrompt` blocks
 *   (`default-mergecrew-yaml.ts`),
 * - the runtime, which appends the instruction to a custom `systemPrompt`
 *   that doesn't ask for its kind's format (`withAgentOutputFormat`), so a
 *   custom prompt can't silently break parsing.
 *
 * Kinds whose output isn't parsed (Coder, BackendEngineer, SRE, custom
 * kinds, ...) have no entry and their prompts are left alone.
 */

export interface AgentOutputFormat {
  /** Prompt text that prescribes the format, ready to append to a prompt. */
  instruction: string;
  /**
   * Words a prompt must contain (case-sensitive, whole words) to count as
   * asking for this format already: the format's marker and every value
   * the parser routes on.
   */
  requiredTerms: readonly string[];
}

const REVIEWER_OUTPUT_FORMAT = [
  'Output your verdict as your final message in this exact shape:',
  '',
  '```',
  'VERDICT: approve',
  'REASONING: <one paragraph explaining why>',
  '```',
  '',
  'or',
  '',
  '```',
  'VERDICT: request_changes',
  'REASONING: <one paragraph>',
  'REQUESTED_CHANGES:',
  '- <specific change the coder should make>',
  '- <another>',
  '```',
].join('\n');

const QA_OUTPUT_FORMAT = [
  'Output your verdict as your final message in this exact shape:',
  '',
  '```',
  'VERDICT: tests_pass',
  'SUMMARY: <one-line aggregate (e.g. "12 passed, 0 failed")>',
  '```',
  '',
  'or',
  '',
  '```',
  'VERDICT: tests_fail',
  'SUMMARY: <one-line aggregate>',
  'FAILURES:',
  '- <failing step>: <one-line excerpt>',
  '```',
].join('\n');

const DESIGN_REVIEWER_OUTPUT_FORMAT = [
  'Output your verdict as your final message in this exact shape:',
  '',
  '```',
  'VERDICT: looks_correct',
  'SCREENSHOT_URL: <s3://, file://, or https:// URL the runtime persisted>',
  'FINDINGS:',
  '- <one-line observation>',
  '```',
  '',
  'or',
  '',
  '```',
  'VERDICT: visual_regression',
  'SCREENSHOT_URL: <url>',
  'FINDINGS:',
  '- <one-line observation per regression>',
  '```',
  '',
  'When vision is unavailable (or the dev URL is missing) emit `VERDICT: looks_correct` with a single FINDINGS line `vision not available` so the run-detail UI knows the verdict was a fallback rather than a real pass.',
].join('\n');

const OBSERVATION_OUTPUT_FORMAT = [
  'Output your verdict as your final message in this exact shape:',
  '',
  '```',
  'VERDICT: healthy',
  'STATUS_CODE: 200',
  'LATENCY_MS: 142',
  'FINDINGS:',
  '- <one-line observation>',
  '```',
  '',
  'or',
  '',
  '```',
  'VERDICT: unhealthy',
  'STATUS_CODE: 500',
  'LATENCY_MS: 8421',
  'FINDINGS:',
  '- <one-line per failure (assertion, mustContain miss, timeout, etc.)>',
  '```',
  '',
  'When no dev URL is available, emit `VERDICT: healthy` with `STATUS_CODE: 0`, `LATENCY_MS: 0`, and a single FINDINGS line `no dev deploy` so the run-detail UI knows the verdict was a fallback rather than a real pass.',
].join('\n');

const DOC_WRITER_OUTPUT_FORMAT = [
  'Output your verdict as your final message in this exact shape:',
  '',
  '```',
  'VERDICT: docs_updated',
  'FILES_CHANGED:',
  '- README.md',
  '- docs/api/foo.md',
  'SUMMARY: <one-line description of what you updated and why>',
  '```',
  '',
  'or, when nothing user-facing changed in the run:',
  '',
  '```',
  'VERDICT: no_op',
  'SUMMARY: <one-line: which change you considered and why no doc update was warranted>',
  '```',
].join('\n');

const BUG_TRIAGE_OUTPUT_FORMAT = [
  'Output your report as a single JSON code fence as your final message:',
  '',
  '```json',
  '{',
  '  "scanned": 12,',
  '  "intents": [',
  '    {',
  '      "title": "TypeError: cannot read property foo of undefined",',
  '      "fingerprint": "sentry-fp-abc123",',
  '      "body": "Stack:\\n  at handler (apps/api/src/foo.ts:42)\\n  at ...\\n\\nLast touched in changeset cs-xyz."',
  '    }',
  '  ]',
  '}',
  '```',
  '',
  'Return `scanned: 0, intents: []` when no errors were available to scan. The runner queues a task for each intent in this report — do not file the intents yourself with separate tool calls.',
].join('\n');

export const AGENT_OUTPUT_FORMATS = {
  Reviewer: {
    instruction: REVIEWER_OUTPUT_FORMAT,
    requiredTerms: ['VERDICT', 'approve', 'request_changes'],
  },
  QA: {
    instruction: QA_OUTPUT_FORMAT,
    requiredTerms: ['VERDICT', 'tests_pass', 'tests_fail'],
  },
  DesignReviewer: {
    instruction: DESIGN_REVIEWER_OUTPUT_FORMAT,
    requiredTerms: ['VERDICT', 'looks_correct', 'visual_regression'],
  },
  Observation: {
    instruction: OBSERVATION_OUTPUT_FORMAT,
    requiredTerms: ['VERDICT', 'healthy', 'unhealthy'],
  },
  DocWriter: {
    instruction: DOC_WRITER_OUTPUT_FORMAT,
    requiredTerms: ['VERDICT', 'docs_updated', 'no_op'],
  },
  BugTriage: {
    instruction: BUG_TRIAGE_OUTPUT_FORMAT,
    requiredTerms: ['scanned', 'intents', 'fingerprint'],
  },
} as const satisfies Readonly<Record<string, AgentOutputFormat>>;

export type ParsedOutputAgentKind = keyof typeof AGENT_OUTPUT_FORMATS;

/** The parsed output format for `kind`, or undefined when its output isn't parsed. */
export function agentOutputFormat(kind: string): AgentOutputFormat | undefined {
  return Object.prototype.hasOwnProperty.call(AGENT_OUTPUT_FORMATS, kind)
    ? AGENT_OUTPUT_FORMATS[kind as ParsedOutputAgentKind]
    : undefined;
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_])${word}($|[^A-Za-z0-9_])`).test(text);
}

/**
 * Does `prompt` already ask for `kind`'s parsed output format? True for
 * kinds without one.
 */
export function promptAsksForOutputFormat(kind: string, prompt: string): boolean {
  const format = agentOutputFormat(kind);
  if (!format) return true;
  return format.requiredTerms.every((t) => hasWord(prompt, t));
}

/**
 * `prompt` with `kind`'s output-format instruction appended when the
 * prompt doesn't already ask for it. Unchanged for kinds without a parsed
 * format and for prompts that already prescribe it.
 */
export function withAgentOutputFormat(kind: string, prompt: string): string {
  if (promptAsksForOutputFormat(kind, prompt)) return prompt;
  return `${prompt.trimEnd()}\n\n${agentOutputFormat(kind)!.instruction}`;
}
