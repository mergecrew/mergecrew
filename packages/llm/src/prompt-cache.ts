/**
 * Anthropic prompt caching for multi-turn tool loops.
 *
 * An agent step re-sends the same prefix on every turn: tool definitions,
 * the system prompt, and the conversation so far. Without `cache_control`
 * markers the API bills all of it at the full input rate each time. With
 * them, a turn reads the prefix the previous turn wrote at ~0.1x the input
 * price and only writes what was appended since (1.25x, 5-minute TTL).
 *
 * Two breakpoints per request (the API allows four):
 *   1. The last system block. Tools render before system, so this caches
 *      tools + system together. It is a stable read point that another
 *      step of the same agent (same tools, same system prompt) can reuse.
 *   2. The last cacheable block of the newest message. It moves forward
 *      every turn; the next request finds the entry it wrote and reads the
 *      whole conversation up to it.
 *
 * The transform works on the final Messages API request and never mutates
 * it: earlier blocks (thinking, tool_use, tool_result) go out exactly as
 * they came back, so the prefix stays byte-identical between turns. The
 * only difference between two consecutive requests' overlap is where the
 * moving marker sits, which does not invalidate anything.
 *
 * Prefixes under the model's minimum (512 tokens on the Claude 5.5 models)
 * are simply not cached; the API does not error.
 */

export const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' } as const;

/** The API rejects more than this many `cache_control` markers per request. */
export const MAX_CACHE_BREAKPOINTS = 4;

/**
 * Block types that accept `cache_control`. Thinking blocks do not, so the
 * moving marker walks back past them.
 */
const CACHEABLE_BLOCK_TYPES = new Set([
  'text',
  'image',
  'document',
  'search_result',
  'tool_use',
  'tool_result',
]);

type Block = Record<string, unknown> & { type?: unknown; cache_control?: unknown };
type Message = { role?: unknown; content?: unknown } & Record<string, unknown>;

interface CacheableRequest {
  system?: unknown;
  messages?: unknown;
  tools?: unknown;
  cache_control?: unknown;
}

function hasMarker(b: unknown): boolean {
  return !!b && typeof b === 'object' && (b as Block).cache_control != null;
}

/** Count explicit + automatic breakpoints already on a request. */
export function countCacheBreakpoints(request: CacheableRequest): number {
  let n = request.cache_control != null ? 1 : 0;
  if (Array.isArray(request.tools)) n += request.tools.filter(hasMarker).length;
  if (Array.isArray(request.system)) n += request.system.filter(hasMarker).length;
  if (Array.isArray(request.messages)) {
    for (const m of request.messages as Message[]) {
      if (Array.isArray(m?.content)) n += (m.content as unknown[]).filter(hasMarker).length;
    }
  }
  return n;
}

function markSystem(system: unknown): { system: unknown; added: boolean } {
  if (typeof system === 'string') {
    if (!system) return { system, added: false };
    return {
      system: [{ type: 'text', text: system, cache_control: EPHEMERAL_CACHE_CONTROL }],
      added: true,
    };
  }
  if (!Array.isArray(system) || system.length === 0) return { system, added: false };
  const last = system[system.length - 1] as Block;
  if (hasMarker(last) || last?.type !== 'text') return { system, added: false };
  return {
    system: [...system.slice(0, -1), { ...last, cache_control: EPHEMERAL_CACHE_CONTROL }],
    added: true,
  };
}

function markLastTool(tools: unknown): { tools: unknown; added: boolean } {
  if (!Array.isArray(tools) || tools.length === 0) return { tools, added: false };
  const last = tools[tools.length - 1] as Block;
  if (!last || typeof last !== 'object' || hasMarker(last)) return { tools, added: false };
  return {
    tools: [...tools.slice(0, -1), { ...last, cache_control: EPHEMERAL_CACHE_CONTROL }],
    added: true,
  };
}

function markNewestMessage(messages: unknown): { messages: unknown; added: boolean } {
  if (!Array.isArray(messages)) return { messages, added: false };
  // The newest user/assistant turn. Mid-conversation `role: "system"`
  // messages are skipped; the marker belongs on the turn before them.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Message;
    if (msg?.role !== 'user' && msg?.role !== 'assistant') continue;
    const content = msg.content;
    if (typeof content === 'string') {
      if (!content) return { messages, added: false };
      const next = [...messages];
      next[i] = {
        ...msg,
        content: [{ type: 'text', text: content, cache_control: EPHEMERAL_CACHE_CONTROL }],
      };
      return { messages: next, added: true };
    }
    if (!Array.isArray(content)) return { messages, added: false };
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j] as Block;
      if (hasMarker(block)) return { messages, added: false };
      if (!block || !CACHEABLE_BLOCK_TYPES.has(String(block.type))) continue;
      if (block.type === 'text' && !block.text) continue;
      const nextContent = [...content];
      nextContent[j] = { ...block, cache_control: EPHEMERAL_CACHE_CONTROL };
      const next = [...messages];
      next[i] = { ...msg, content: nextContent };
      return { messages: next, added: true };
    }
    return { messages, added: false };
  }
  return { messages, added: false };
}

/**
 * Return a copy of an Anthropic Messages API request with prompt-cache
 * breakpoints on the system prompt (or, without one, the last tool) and on
 * the newest message. Markers the caller already placed are kept, and the
 * total never exceeds {@link MAX_CACHE_BREAKPOINTS}.
 */
export function applyPromptCaching<T extends CacheableRequest>(request: T): T {
  let budget = MAX_CACHE_BREAKPOINTS - countCacheBreakpoints(request);
  const out: CacheableRequest = { ...request };

  if (budget > 0) {
    const s = markSystem(out.system);
    if (s.added) {
      out.system = s.system;
      budget--;
    } else if (out.system == null) {
      const t = markLastTool(out.tools);
      if (t.added) {
        out.tools = t.tools;
        budget--;
      }
    }
  }

  // Top-level (automatic) caching already moves a breakpoint along the
  // conversation; adding an explicit one too would be redundant.
  if (budget > 0 && out.cache_control == null) {
    const m = markNewestMessage(out.messages);
    if (m.added) out.messages = m.messages;
  }

  return out as T;
}
