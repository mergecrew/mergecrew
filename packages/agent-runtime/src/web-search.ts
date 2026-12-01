import type { AIMessage } from '@langchain/core/messages';

/**
 * `web.search` is a provider-native skill: an agent that lists it gets
 * Anthropic's server-side web search tool when its step routes to an
 * Anthropic provider. The search runs on Anthropic's side (no egress
 * from the runner) and is billed to the provider's API key. Other
 * providers have no equivalent, so the binding is ignored there and the
 * agent falls back to `web.fetch_url` on URLs it already knows.
 */
export const WEB_SEARCH_SKILL = 'web.search';

/** Searches per model turn unless the binding sets `config.maxUses`. */
export const DEFAULT_WEB_SEARCH_MAX_USES = 5;

/** Anthropic bills web search at $10 per 1,000 requests. */
export const WEB_SEARCH_USD_PER_REQUEST = 0.01;

type SkillBinding = string | { name: string; config?: Record<string, unknown> };

/** The agent's `web.search` binding, or null when it has none. */
export function webSearchBinding(skills: readonly SkillBinding[]): { maxUses: number } | null {
  for (const s of skills) {
    const name = typeof s === 'string' ? s : s.name;
    if (name !== WEB_SEARCH_SKILL) continue;
    const raw = typeof s === 'string' ? undefined : s.config?.maxUses;
    const maxUses =
      typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? Math.min(raw, 20) : DEFAULT_WEB_SEARCH_MAX_USES;
    return { maxUses };
  }
  return null;
}

/**
 * Tool definition for the model. The `20260209` version filters results
 * with code before they reach the context (fewer tokens) but only runs on
 * Sonnet / Opus 4.6 and later; everything else gets the basic version.
 */
export function anthropicWebSearchTool(modelId: string, maxUses: number) {
  const m = /claude-(opus|sonnet)-(\d+)(?:-(\d{1,2}))?(?=$|[-:@])/.exec(modelId);
  const major = m ? Number(m[2]) : 0;
  const minor = m?.[3] ? Number(m[3]) : 0;
  const dynamic = major >= 5 || (major === 4 && minor >= 6);
  return {
    type: dynamic ? 'web_search_20260209' : 'web_search_20250305',
    name: 'web_search',
    max_uses: maxUses,
  };
}

function anthropicUsage(msg: AIMessage): Record<string, any> | undefined {
  return (msg.response_metadata as { usage?: Record<string, any> } | undefined)?.usage;
}

/** Web search requests made during this model turn. */
export function webSearchRequests(msg: AIMessage): number {
  const n = Number(anthropicUsage(msg)?.server_tool_use?.web_search_requests ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * A long server-tool turn can stop with `pause_turn`; the model expects
 * the same conversation (its partial reply included) to be sent again.
 */
export function isPauseTurn(msg: AIMessage | undefined): boolean {
  const meta = msg?.response_metadata as { stop_reason?: string } | undefined;
  return meta?.stop_reason === 'pause_turn';
}
