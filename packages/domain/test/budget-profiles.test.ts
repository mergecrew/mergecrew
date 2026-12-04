/**
 * Per-task budget profiles: how a task picks a profile and how the
 * profile overrides agent budgets for one run.
 */
import { describe, expect, it } from 'vitest';
import {
  applyBudgetProfile,
  budgetTokens,
  parseIntentBudgetTag,
  runBudgetReached,
  selectBudgetProfile,
} from '../src/budget-profiles.js';
import { clampBudgetForRun } from '../src/stock-agents.js';
import { MergecrewConfig } from '../src/lifecycle.js';

const cfg = MergecrewConfig.parse({
  version: 1,
  lifecycle: { workflows: [{ id: 'multi-agent', agents: ['planner', 'coder', 'reviewer'] }] },
  agents: {
    planner: { kind: 'Planner', budget: { tokens: 2_000_000, usd: 6 }, runBudget: { tokens: 2_000_000, usd: 6 } },
    coder: { kind: 'Coder', budget: { tokens: 5_000_000, usd: 15 }, runBudget: { tokens: 12_000_000, usd: 35 } },
    reviewer: { kind: 'Reviewer', budget: { usd: 1 } },
  },
  budgetProfiles: {
    default: {},
    research: { run: { usd: 4 }, agents: { planner: { usd: 1.5 }, coder: { usd: 3 } } },
    big: { agents: { coder: { budget: { usd: 25 }, runBudget: { tokens: 20_000_000 } } } },
  },
});

describe('parseIntentBudgetTag', () => {
  it.each([
    ['[research] Compare queue libraries', 'research'],
    ['  [Research]   Compare queue libraries', 'research'],
    ['[big-run] x', 'big-run'],
    ['Compare queue libraries [research]', null],
    ['[] empty', null],
    ['', null],
    [null, null],
  ])('%j → %j', (body, tag) => {
    expect(parseIntentBudgetTag(body)).toBe(tag);
  });
});

describe('selectBudgetProfile', () => {
  it('picks the profile named by the leading tag', () => {
    expect(selectBudgetProfile(cfg, '[research] Find the API rate limits')).toEqual({
      name: 'research',
      source: 'intent-tag',
    });
  });

  it('falls back to default without a tag', () => {
    expect(selectBudgetProfile(cfg, 'Add a settings page')).toEqual({ name: 'default', source: 'default' });
  });

  it('falls back to default on an unknown tag and records it', () => {
    expect(selectBudgetProfile(cfg, '[bug] fix the login redirect')).toEqual({
      name: 'default',
      source: 'default',
      unknownTag: 'bug',
    });
  });

  it('no profiles defined: no profile, whatever the tag', () => {
    const plain = MergecrewConfig.parse({ version: 1, lifecycle: { workflows: [] } });
    expect(selectBudgetProfile(plain, '[research] x')).toBeNull();
    expect(selectBudgetProfile(plain, null)).toBeNull();
  });

  it('profiles without default: untagged runs get no profile', () => {
    const noDefault = { budgetProfiles: { research: cfg.budgetProfiles!.research! } };
    expect(selectBudgetProfile(noDefault, 'plain task')).toBeNull();
    expect(selectBudgetProfile(noDefault, '[research] x')?.name).toBe('research');
  });
});

describe('applyBudgetProfile', () => {
  const planner = cfg.agents.planner!;
  const coder = cfg.agents.coder!;

  it('no profile means the agent budgets, unchanged', () => {
    expect(applyBudgetProfile(coder, 'coder', undefined)).toEqual({
      budget: coder.budget,
      runBudget: coder.runBudget,
    });
    expect(applyBudgetProfile(coder, 'coder', cfg.budgetProfiles!.default)).toEqual({
      budget: coder.budget,
      runBudget: coder.runBudget,
    });
  });

  it('shorthand usd overrides both the per-step and per-run usd, keeping tokens', () => {
    expect(applyBudgetProfile(planner, 'planner', cfg.budgetProfiles!.research)).toEqual({
      budget: { tokens: 2_000_000, usd: 1.5 },
      runBudget: { tokens: 2_000_000, usd: 1.5 },
    });
    expect(applyBudgetProfile(coder, 'coder', cfg.budgetProfiles!.research)).toEqual({
      budget: { tokens: 5_000_000, usd: 3 },
      runBudget: { tokens: 12_000_000, usd: 3 },
    });
  });

  it('agents the profile does not name keep their budgets', () => {
    const reviewer = cfg.agents.reviewer!;
    expect(applyBudgetProfile(reviewer, 'reviewer', cfg.budgetProfiles!.research)).toEqual({
      budget: { usd: 1 },
      runBudget: undefined,
    });
  });

  it('explicit form overrides per dimension and can raise a budget', () => {
    expect(applyBudgetProfile(coder, 'coder', cfg.budgetProfiles!.big)).toEqual({
      budget: { tokens: 5_000_000, usd: 25 },
      runBudget: { tokens: 20_000_000, usd: 35 },
    });
  });
});

describe('whole-run cap', () => {
  it('is reached on any capped dimension', () => {
    expect(runBudgetReached({ usd: 4 }, { tokens: 10, usd: 3.99 })).toBe(false);
    expect(runBudgetReached({ usd: 4 }, { tokens: 10, usd: 4 })).toBe(true);
    expect(runBudgetReached({ tokens: 100 }, { tokens: 100, usd: 0 })).toBe(true);
    expect(runBudgetReached(undefined, { tokens: 1e9, usd: 1e9 })).toBe(false);
  });

  it('clamps a step to what is left of the run (reusing clampBudgetForRun)', () => {
    // research coder: $3 per step, run already spent $1.40 of $4.
    expect(clampBudgetForRun({ perStep: { usd: 3 }, runBudget: { usd: 4 }, prior: { tokens: 0, usd: 1.4 } })).toEqual({
      usd: 2.6,
    });
    // Plenty left: the agent's own budget binds.
    expect(clampBudgetForRun({ perStep: { usd: 1 }, runBudget: { usd: 4 }, prior: { tokens: 0, usd: 0.5 } })).toEqual({
      usd: 1,
    });
  });
});

describe('budgetTokens', () => {
  it('counts uncached input, cache writes and output; not cache reads', () => {
    expect(budgetTokens({ inputTokens: 100, outputTokens: 50, cacheWriteTokens: 1_000 })).toBe(1_150);
    expect(
      budgetTokens({ inputTokens: 100, outputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 90_000 } as never),
    ).toBe(150);
    expect(budgetTokens({ inputTokens: 7, outputTokens: 3 })).toBe(10);
  });
});
