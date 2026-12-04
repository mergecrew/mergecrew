import { budgetTokens } from '@mergecrew/domain';

export interface BudgetSpec {
  tokens?: number;
  usd?: number;
}

/**
 * One step's spend against its budget. Tokens count only what is new in
 * each call (`budgetTokens`: uncached input, cache writes, output), so a
 * conversation read back from the prompt cache isn't charged again every
 * turn. USD is each call's priced cost (cache reads and writes at their
 * own rates), the same figure recorded on `llm_invocations`.
 */
export class BudgetTracker {
  private tokens = 0;
  private usd = 0;

  constructor(private spec: BudgetSpec | undefined) {}

  add(
    usage: { inputTokens: number; outputTokens: number; cacheWriteTokens?: number | null },
    usdEstimate: number,
  ): void {
    this.tokens += budgetTokens(usage);
    this.usd += usdEstimate;
  }

  exhausted(): { exhausted: boolean; reason?: 'tokens' | 'usd' } {
    if (this.spec?.tokens !== undefined && this.tokens >= this.spec.tokens) return { exhausted: true, reason: 'tokens' };
    if (this.spec?.usd !== undefined && this.usd >= this.spec.usd) return { exhausted: true, reason: 'usd' };
    return { exhausted: false };
  }

  snapshot(): { tokens: number; usd: number } {
    return { tokens: this.tokens, usd: this.usd };
  }
}
