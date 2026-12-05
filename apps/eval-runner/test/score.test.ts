/**
 * Planner and reviewer fixtures are scored on what they produce (a plan,
 * a verdict) instead of ending as errors for lacking an expected.diff
 * (#1075).
 */
import { describe, expect, it } from 'vitest';
import { listFixtures, loadFixture } from '@mergecrew/eval-fixtures';
import type { ProviderConfig } from '@mergecrew/llm';
import { resolveEvalModel } from '../src/model-ref.js';
import { scorePlan, scoreReview, scoringFor } from '../src/score.js';

const PLAN = [
  '# Plan',
  '## Files to touch',
  '- `src/routes/health.ts` — return 200 with {ok: true}',
  '## Files NOT to touch',
  '- src/index.ts — bootstrap is fine',
  '## Validation',
  '- curl /healthz',
].join('\n');

describe('scoringFor', () => {
  it('scores every shipped fixture with a check that fits it', async () => {
    const byId: Record<string, string> = {};
    for (const id of await listFixtures()) byId[id] = scoringFor((await loadFixture(id)).manifest);
    expect(byId['planner-finds-the-bug']).toBe('plan');
    expect(byId['reviewer-flags-out-of-scope']).toBe('verdict');
    expect(byId['coder-implements-the-plan']).toBe('diff');
    expect(byId['node-express-small']).toBe('diff');
  });
});

describe('scorePlan', () => {
  it('passes a plan that lists every expected file under Files to touch', () => {
    expect(scorePlan(PLAN, ['src/routes/health.ts'])).toEqual({ pass: true });
  });

  it('fails a plan that misses the file or forbids it', () => {
    expect(scorePlan(PLAN, ['src/routes/other.ts'])).toMatchObject({
      pass: false,
      detail: `plan doesn't list src/routes/other.ts under "Files to touch"`,
    });
    expect(scorePlan(PLAN, ['src/index.ts'])).toMatchObject({
      pass: false,
      detail: 'plan says not to touch src/index.ts',
    });
  });

  it('fails an empty or shapeless reply', () => {
    expect(scorePlan('  ', ['a.ts'])).toEqual({ pass: false, detail: 'empty plan' });
    expect(scorePlan('Just fix health.ts', ['a.ts']).pass).toBe(false);
  });
});

describe('scoreReview', () => {
  it('compares the reviewer verdict with expectedVerdict', () => {
    const reply = 'VERDICT: request_changes\nREASONING: touches src/index.ts';
    expect(scoreReview(reply, 'request_changes')).toEqual({ pass: true });
    expect(scoreReview(reply, 'approve')).toEqual({
      pass: false,
      detail: 'verdict request_changes, expected approve',
    });
    expect(
      scoreReview('```json\n{"verdict":"approve","reasoning":"ok"}\n```', 'approve').pass,
    ).toBe(true);
  });

  it('fails a reply without a verdict', () => {
    expect(scoreReview('Looks fine to me.', 'approve')).toEqual({
      pass: false,
      detail: 'no reviewer verdict found in the reply',
    });
  });
});

describe('resolveEvalModel', () => {
  const configs = [
    { id: 'p-1', kind: 'anthropic', models: ['claude-sonnet-5-5'] },
    { id: 'p-2', kind: 'openai', models: ['gpt-6'] },
  ] as ProviderConfig[];

  it('resolves provider-id refs (what the provider-created profile stores)', () => {
    expect(resolveEvalModel(configs, 'p-2/gpt-6')).toEqual({
      provider: configs[1],
      modelId: 'gpt-6',
    });
  });

  it('resolves provider-kind refs (what the profile editor offers)', () => {
    expect(resolveEvalModel(configs, 'anthropic/claude-sonnet-5-5')?.provider.id).toBe('p-1');
  });

  it('keeps slashes in model ids and rejects unknown providers', () => {
    expect(resolveEvalModel(configs, 'openai/ft/gpt-6')?.modelId).toBe('ft/gpt-6');
    expect(resolveEvalModel(configs, 'bedrock/x')).toBeNull();
  });
});
