/**
 * Pure helpers for one agent step's activity view (the panel the Live
 * page and the run page open on an agent): size caps for tool inputs
 * and outputs, and the agent's own text pulled out of its transcript.
 */

/** Characters of a tool call's input or output the panel gets. */
export const TOOL_IO_CAP = 20_000;
/** Characters of a step's structured output (a plan can be long). */
export const STEP_OUTPUT_CAP = 100_000;
/** Characters per transcript message, and messages per step. */
export const MESSAGE_CAP = 20_000;
export const MAX_MESSAGES = 200;
/** Tool calls per response; the client asks again with `afterSequence`. */
export const TOOL_CALL_PAGE = 100;

const MAX_DEPTH = 24;

/**
 * Shrink a JSON value so its strings, keys and scalars add up to at most
 * `cap` characters, keeping its shape: long strings are cut with a "…",
 * and arrays or objects that run past the budget end in a marker that
 * says how many entries were left out. `truncated` says whether anything
 * was cut.
 */
export function capJson(value: unknown, cap: number): { value: unknown; truncated: boolean } {
  let left = cap;
  let truncated = false;

  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || v === undefined) {
      left -= 4;
      return v ?? null;
    }
    if (typeof v === 'string') {
      if (v.length > left) {
        truncated = true;
        const s = `${v.slice(0, Math.max(0, left))}…`;
        left = 0;
        return s;
      }
      left -= v.length;
      return v;
    }
    if (typeof v === 'number' || typeof v === 'boolean') {
      left -= String(v).length;
      return v;
    }
    if (typeof v !== 'object') {
      left -= 4;
      return null;
    }
    if (depth >= MAX_DEPTH) {
      truncated = true;
      return '…';
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        if (left <= 0) {
          truncated = true;
          out.push(`… ${v.length - i} more`);
          break;
        }
        out.push(walk(v[i], depth + 1));
        left -= 1;
      }
      return out;
    }
    const entries = Object.entries(v as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < entries.length; i++) {
      const [k, x] = entries[i]!;
      if (left <= 0) {
        truncated = true;
        out['…'] = `${entries.length - i} more`;
        break;
      }
      left -= k.length + 1;
      out[k] = walk(x, depth + 1);
    }
    return out;
  };

  return { value: walk(value, 0), truncated };
}

export interface TranscriptMessage {
  text: string;
  truncated: boolean;
}

function isAssistant(m: Record<string, unknown>): boolean {
  return m.type === 'ai' || m.type === 'assistant' || m.role === 'assistant' || m.role === 'ai';
}

/** The text of one assistant message: its text blocks, no thinking, signatures or tool use. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    const b = block as { type?: unknown; text?: unknown } | null;
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n\n');
}

/**
 * The agent's own words from a stored transcript (`{ messages: [...] }`
 * as the runner writes it), oldest first: every assistant message's text
 * blocks, skipping thinking, signatures and tool-use blocks, and
 * messages with no text. Capped per message and in count (the latest
 * messages are kept, since the end is where the answer is).
 */
export function transcriptMessages(doc: unknown): {
  messages: TranscriptMessage[];
  omitted: number;
} {
  const raw = (doc as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(raw)) return { messages: [], omitted: 0 };
  const all: TranscriptMessage[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object' || !isAssistant(m as Record<string, unknown>)) continue;
    const text = messageText((m as { content?: unknown }).content).trim();
    if (!text) continue;
    all.push(
      text.length > MESSAGE_CAP
        ? { text: `${text.slice(0, MESSAGE_CAP)}…`, truncated: true }
        : { text, truncated: false },
    );
  }
  const omitted = Math.max(0, all.length - MAX_MESSAGES);
  return { messages: omitted > 0 ? all.slice(omitted) : all, omitted };
}

/** Step statuses that mean the agent may still be working. */
export const LIVE_STEP_STATUSES = new Set([
  'pending',
  'running',
  'paused_gate',
  'paused_rate_limit',
]);

/**
 * Parse `?afterSequence=`: undefined when absent, a non-negative integer
 * otherwise; null for anything else (the caller answers 400).
 */
export function parseAfterSequence(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return null;
  return Number(raw);
}
