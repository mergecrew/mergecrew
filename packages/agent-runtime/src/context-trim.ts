/**
 * Client-side clearing of old tool results in long agent steps, for
 * models without server-side context editing (Claude models with it have
 * the API clear them instead: see `@mergecrew/llm` context-editing.ts).
 *
 * Every model call re-sends the whole conversation, so a step that reads
 * many files pays for each old result again on every turn (as cache reads
 * with prompt caching on). Once the conversation passes `trigger` tokens,
 * the oldest results of re-runnable read tools are replaced, in what is
 * sent to the model only, with a short stub that names the call. The
 * tool_use / tool_result pairing stays intact; only the result's content
 * changes. The last `keep` results are never touched.
 *
 * Cache-friendly by design, like the API's server-side
 * `clear_tool_uses` context editing: a clear changes the prompt from that
 * point on, so it happens rarely and in large chunks. It needs at least
 * `clearAtLeast` tokens of clearable results, then clears oldest first
 * until the conversation is back under `trigger - clearAtLeast`. Cleared
 * results stay cleared, so the prefix is stable again afterwards.
 *
 * Reasoning blocks can be tied to the content before them (Claude's
 * preserved thinking checks this; a Claude model without context editing,
 * or Bedrock reasoning, may land here). Clearing a result changes that
 * content, so later assistant turns are sent without their reasoning
 * blocks (left out from the newest end), and stay that way.
 */
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';

export interface ContextTrimOptions {
  /** Estimated context tokens above which old results are cleared. */
  trigger: number;
  /** Most recent tool results never cleared. */
  keep: number;
  /** Minimum tokens one clear must free, or it does not happen. */
  clearAtLeast: number;
}

export const DEFAULT_CONTEXT_TRIM: ContextTrimOptions = {
  trigger: 60_000,
  keep: 6,
  clearAtLeast: 20_000,
};

type ContextTrimConfig = boolean | { trigger?: number; keep?: number; clearAtLeast?: number };

/** The agent's `contextTrim` setting as options, or null when it is off. */
export function resolveContextTrim(cfg: ContextTrimConfig | undefined): ContextTrimOptions | null {
  if (cfg === false) return null;
  if (cfg === undefined || cfg === true) return DEFAULT_CONTEXT_TRIM;
  const trigger = cfg.trigger ?? DEFAULT_CONTEXT_TRIM.trigger;
  return {
    trigger,
    keep: cfg.keep ?? DEFAULT_CONTEXT_TRIM.keep,
    clearAtLeast:
      cfg.clearAtLeast ?? Math.min(DEFAULT_CONTEXT_TRIM.clearAtLeast, Math.floor(trigger / 3)),
  };
}

/**
 * Tools whose results may be cleared: reads that are cheap to run again
 * and change nothing. Side-effect class alone is not enough: builds,
 * tests and `llm.*` skills are classed `read` but are slow or cost money
 * to repeat, and their output is what the model acts on.
 */
export const CLEARABLE_TOOL_RESULTS: ReadonlySet<string> = new Set([
  'repo.read_file',
  'repo.search',
  'repo.list_paths',
  'web.fetch_url',
  'tracker.get_issue',
  'tracker.list_issues',
  'memory.recall',
  'history.search',
  'history.read',
  'history.describe',
]);

/** Rough token count of a text: chars / 4. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function contentText(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

/** Rough token count of messages as sent (content, plus tool calls kept outside it). */
export function estimateMessagesTokens(messages: readonly BaseMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += contentText(m.content).length;
    const calls = (m as AIMessage).tool_calls;
    // Anthropic replies carry tool_use blocks in content already.
    if (typeof m.content === 'string' && calls?.length) chars += JSON.stringify(calls).length;
  }
  return Math.ceil(chars / 4);
}

/** Content block types that hold a model's reasoning (Anthropic, Bedrock Converse). */
const REASONING_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning_content']);

export interface ContextTrimState {
  /** tool_call_ids whose results are cleared. */
  readonly cleared: ReadonlySet<string>;
  /** Indexes of assistant messages sent without their reasoning blocks. */
  readonly noReasoning: ReadonlySet<number>;
}

export const EMPTY_CONTEXT_TRIM_STATE: ContextTrimState = {
  cleared: new Set(),
  noReasoning: new Set(),
};

export interface TrimToolResultsArgs {
  /** The full conversation; never modified. */
  messages: readonly BaseMessage[];
  /** What earlier calls of this step cleared. */
  state: ContextTrimState;
  options: ContextTrimOptions;
  /** Whether a tool's results may be cleared, by skill name. */
  isClearable: (skillName: string) => boolean;
  /** Skill name for the tool name the model used (wire names are sanitized). */
  toolName?: (wireName: string) => string;
  /**
   * Size of the request as it would be sent with `state` applied, when
   * known from the provider's usage. Falls back to chars / 4.
   */
  contextTokens?: number;
}

export interface TrimToolResultsResult {
  /** What to send the model. The input array itself when nothing is cleared. */
  messages: BaseMessage[];
  state: ContextTrimState;
  /** Set when this call cleared new results. */
  trimmed?: {
    results: number;
    tokensCleared: number;
    contextTokens: number;
    reasoningDropped: number;
  };
}

/** Stub sent in place of a cleared result. */
export function clearedResultStub(skillName: string, input: unknown): string {
  return `[output of ${skillName}(${callSummary(input)}) cleared to save context; call the tool again if you need it]`;
}

function callSummary(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const args = input as Record<string, unknown>;
  for (const key of ['path', 'dir', 'query', 'url', 'number', 'id']) {
    const v = args[key];
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v);
      return s.length > 120 ? `${s.slice(0, 117)}...` : s;
    }
  }
  return '';
}

/**
 * The messages to send the model this turn, with old read results
 * cleared when the context is over the trigger. Pure: returns the new
 * state for the caller to pass on the next call.
 */
export function trimToolResults(args: TrimToolResultsArgs): TrimToolResultsResult {
  const { messages, state, options, isClearable } = args;
  const toolName = args.toolName ?? ((n: string) => n);

  // tool_call_id -> the call, from the assistant turns.
  const calls = new Map<string, { name: string; input: unknown }>();
  const toolIdx: number[] = [];
  messages.forEach((m, i) => {
    if (isAi(m)) {
      for (const tc of m.tool_calls ?? []) {
        if (tc.id) calls.set(tc.id, { name: toolName(tc.name), input: tc.args });
      }
    } else if (isTool(m)) {
      toolIdx.push(i);
    }
  });

  const stubFor = (m: ToolMessage): string | null => {
    const call = calls.get(m.tool_call_id);
    return call ? clearedResultStub(call.name, call.input) : null;
  };

  let contextTokens = args.contextTokens ?? estimateMessagesTokens(apply(messages, state, stubFor));
  let cleared = state.cleared;
  let noReasoning = state.noReasoning;
  let trimmed: TrimToolResultsResult['trimmed'];

  if (contextTokens > options.trigger) {
    const candidates: Array<{ index: number; id: string; saving: number }> = [];
    const keepFrom = Math.max(0, toolIdx.length - options.keep);
    for (const index of toolIdx.slice(0, keepFrom)) {
      const m = messages[index] as ToolMessage;
      if (cleared.has(m.tool_call_id)) continue;
      const call = calls.get(m.tool_call_id);
      if (!call || !isClearable(call.name)) continue;
      const saving = estimateTokens(contentText(m.content)) - estimateTokens(stubFor(m)!);
      if (saving > 0) candidates.push({ index, id: m.tool_call_id, saving });
    }
    const available = candidates.reduce((n, c) => n + c.saving, 0);
    if (available >= options.clearAtLeast) {
      const target = options.trigger - options.clearAtLeast;
      const newly = new Set(cleared);
      let freed = 0;
      let first = -1;
      let results = 0;
      for (const c of candidates) {
        if (contextTokens - freed <= target) break;
        newly.add(c.id);
        freed += c.saving;
        results++;
        if (first < 0) first = c.index;
      }
      // Reasoning produced after the first newly cleared result was about
      // content that changed: leave it out from here on.
      const dropped = new Set(noReasoning);
      let reasoningDropped = 0;
      for (let i = first + 1; i < messages.length; i++) {
        const m = messages[i]!;
        if (isAi(m) && !dropped.has(i) && withoutReasoning(m) !== m) {
          dropped.add(i);
          reasoningDropped++;
        }
      }
      cleared = newly;
      noReasoning = dropped;
      contextTokens -= freed;
      trimmed = { results, tokensCleared: freed, contextTokens, reasoningDropped };
    }
  }

  const next: ContextTrimState =
    cleared === state.cleared && noReasoning === state.noReasoning
      ? state
      : { cleared, noReasoning };
  return { messages: apply(messages, next, stubFor), state: next, ...(trimmed ? { trimmed } : {}) };
}

function isAi(m: BaseMessage): m is AIMessage {
  return m.getType() === 'ai';
}

function isTool(m: BaseMessage): m is ToolMessage {
  return m.getType() === 'tool';
}

function apply(
  messages: readonly BaseMessage[],
  state: ContextTrimState,
  stubFor: (m: ToolMessage) => string | null,
): BaseMessage[] {
  if (state.cleared.size === 0 && state.noReasoning.size === 0) return messages as BaseMessage[];
  return messages.map((m, i) => {
    if (isTool(m) && state.cleared.has(m.tool_call_id)) {
      const stub = stubFor(m);
      if (stub === null) return m;
      return new ToolMessage({
        tool_call_id: m.tool_call_id,
        content: stub,
        ...(m.name ? { name: m.name } : {}),
        ...(m.status ? { status: m.status } : {}),
      });
    }
    if (isAi(m) && state.noReasoning.has(i)) return withoutReasoning(m);
    return m;
  });
}

/** The message without reasoning blocks; the same message when it has none. */
function withoutReasoning(m: AIMessage): AIMessage {
  if (!Array.isArray(m.content)) return m;
  const kept = m.content.filter(
    (b) =>
      !(
        b &&
        typeof b === 'object' &&
        REASONING_BLOCK_TYPES.has((b as { type?: string }).type ?? '')
      ),
  );
  // An assistant turn needs some content; keep one that is only reasoning.
  if (kept.length === m.content.length || kept.length === 0) return m;
  return new AIMessage({
    content: kept,
    tool_calls: m.tool_calls,
    invalid_tool_calls: m.invalid_tool_calls,
    additional_kwargs: m.additional_kwargs,
    response_metadata: m.response_metadata,
    usage_metadata: m.usage_metadata,
    id: m.id,
    ...(m.name ? { name: m.name } : {}),
  });
}
