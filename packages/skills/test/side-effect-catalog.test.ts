/**
 * `STOCK_SKILL_SIDE_EFFECTS` in @mergecrew/domain lets lifecycle
 * validation (which also runs in the browser) know each stock skill's
 * side-effect class without loading the skills. It must match the real
 * definitions, or validation and the runtime tool filter would disagree.
 */
import { describe, expect, it } from 'vitest';
import { STOCK_SKILL_SIDE_EFFECTS } from '@mergecrew/domain';
import { stockSkills } from '../src/catalog.js';

describe('stock skill side-effect catalog', () => {
  it('lists every stock skill with its side-effect class, and nothing else', () => {
    const fromSkills = Object.fromEntries(stockSkills.map((s) => [s.name, s.sideEffectClass]));
    expect(STOCK_SKILL_SIDE_EFFECTS).toEqual(fromSkills);
  });
});
