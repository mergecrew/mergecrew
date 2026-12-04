import { defaultModelsForKind, defaultProbeModel } from './llm.service';

// Model IDs the providers have retired or scheduled for shutdown (#884).
// A default on this list breaks every new org's first run, so add an ID
// here as soon as its shutdown date is announced.
const RETIRED = [
  /^claude-3/,
  /claude-(opus|sonnet|haiku)-4-5/,
  /anthropic\.claude-3/,
  /^gpt-4o/,
  /^gpt-4\.1/,
  /^gpt-5(-mini|-nano|-pro|-codex)?$/,
  /^gpt-5\.1/,
  /^o[134](-|$)/,
];

describe('LLM provider defaults (#884)', () => {
  it.each(['anthropic', 'openai', 'bedrock', 'ollama'])('%s defaults avoid retired models', (kind) => {
    const ids = [...defaultModelsForKind(kind), defaultProbeModel(kind)].filter(Boolean) as string[];
    expect(ids.filter((id) => RETIRED.some((re) => re.test(id)))).toEqual([]);
  });

  it('defaults Anthropic and Bedrock to Claude Sonnet 5.5, with Haiku 5.5 as the cheap tier', () => {
    expect(defaultModelsForKind('anthropic')).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5']);
    expect(defaultProbeModel('anthropic')).toBe('claude-haiku-5-5');
    expect(defaultModelsForKind('bedrock')).toEqual([
      'global.anthropic.claude-sonnet-5-5',
      'global.anthropic.claude-haiku-5-5',
      'global.amazon.ergo-1.0',
    ]);
    expect(defaultProbeModel('bedrock')).toBe('global.anthropic.claude-haiku-5-5');
  });

  it('defaults OpenAI to GPT-6.2 Sol, with GPT-6 Luna as the small model', () => {
    expect(defaultModelsForKind('openai')).toEqual(['gpt-6.2-sol', 'gpt-6-luna']);
    expect(defaultProbeModel('openai')).toBe('gpt-6-luna');
  });
});
