import { WEB_SEARCH_SKILL, WEB_SEARCH_USD_PER_REQUEST } from './web-search.js';

/**
 * Anthropic server tools (web search, web fetch) run on Anthropic's side
 * inside a single model turn: the reply carries a `server_tool_use` block
 * (what the model asked for) and a matching `*_tool_result` block (what it
 * got back). Nothing goes through the loop's tools node, so without this
 * they never reached `tool_calls` or the AGENT_TOOL_CALL events and the
 * run's Story tab and raw log didn't show them.
 *
 * These helpers turn the blocks of a turn into tool-call records shaped
 * like a client skill's result (`{ output, brief }`, or `{ error, brief }`
 * with `isError`), so they are stored and shown the same way.
 */

/** Skill name a server tool is recorded under. */
export const WEB_FETCH_SERVER_SKILL = 'web.fetch';

const SKILL_FOR_SERVER_TOOL: Record<string, string> = {
  web_search: WEB_SEARCH_SKILL,
  web_fetch: WEB_FETCH_SERVER_SKILL,
};

export function serverToolSkillName(name: string): string {
  return SKILL_FOR_SERVER_TOOL[name] ?? `server.${name}`;
}

/** A `server_tool_use` block waiting for its result. */
export interface PendingServerToolUse {
  name: string;
  input: Record<string, unknown>;
}

export interface ServerToolCallRecord {
  /** The `server_tool_use` block id (`srvtoolu_…`). */
  id: string;
  skillName: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  isError: boolean;
}

type Block = Record<string, any>;

function asObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim()) {
    // A streamed server_tool_use carries its input as a JSON string.
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      /* fall through */
    }
  }
  return {};
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function errorRecord(id: string, use: PendingServerToolUse, code: string): ServerToolCallRecord {
  return {
    id,
    skillName: serverToolSkillName(use.name),
    input: use.input,
    output: { error: code, brief: `error: ${code}` },
    isError: true,
  };
}

/** Error code of a result whose `content` is an error object. */
function errorCode(content: unknown): string | null {
  const c = asObject(content);
  if (typeof c.type === 'string' && /error$/.test(c.type)) return str(c.error_code) ?? 'unknown_error';
  return null;
}

function webSearchRecord(id: string, use: PendingServerToolUse, block: Block): ServerToolCallRecord {
  // Success: `content` is a list of web_search_result; failure: one
  // web_search_tool_result_error object (HTTP 200, not a thrown error).
  if (!Array.isArray(block.content)) return errorRecord(id, use, errorCode(block.content) ?? 'unknown_error');
  const results = block.content
    .filter((r: Block) => r?.type === 'web_search_result')
    .map((r: Block) => ({
      url: str(r.url),
      title: str(r.title),
      ...(str(r.page_age) ? { pageAge: r.page_age } : {}),
    }));
  return {
    id,
    skillName: serverToolSkillName(use.name),
    input: use.input,
    output: {
      output: {
        query: str(use.input.query),
        resultCount: results.length,
        results,
        costUsd: WEB_SEARCH_USD_PER_REQUEST,
      },
      brief: `${results.length} result${results.length === 1 ? '' : 's'}`,
    },
    isError: false,
  };
}

function webFetchRecord(id: string, use: PendingServerToolUse, block: Block): ServerToolCallRecord {
  const content = asObject(block.content);
  const code = errorCode(content);
  if (code || content.type !== 'web_fetch_result') return errorRecord(id, use, code ?? 'unknown_error');
  const doc = asObject(content.content);
  const url = str(content.url) ?? str(use.input.url);
  return {
    id,
    skillName: serverToolSkillName(use.name),
    input: use.input,
    output: {
      output: {
        url,
        title: str(doc.title),
        ...(str(content.retrieved_at) ? { retrievedAt: content.retrieved_at } : {}),
      },
      brief: 'fetched',
    },
    isError: false,
  };
}

function otherRecord(id: string, use: PendingServerToolUse, block: Block): ServerToolCallRecord {
  const code = errorCode(block.content);
  if (code) return errorRecord(id, use, code);
  return {
    id,
    skillName: serverToolSkillName(use.name),
    input: use.input,
    output: { output: { resultType: str(block.type) }, brief: 'ok' },
    isError: false,
  };
}

/**
 * Server tool calls completed in this turn's content. `pending` carries
 * `server_tool_use` blocks across turns: a turn that stops with
 * `pause_turn` can end on a use whose result arrives in the next turn.
 * Blocks without a result stay in `pending` (see `unfinishedServerToolCalls`).
 */
export function serverToolCalls(
  content: unknown,
  pending: Map<string, PendingServerToolUse>,
): ServerToolCallRecord[] {
  if (!Array.isArray(content)) return [];
  const out: ServerToolCallRecord[] = [];
  for (const block of content as Block[]) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'server_tool_use' && typeof block.id === 'string') {
      pending.set(block.id, { name: String(block.name ?? 'unknown'), input: asObject(block.input) });
      continue;
    }
    if (typeof block.type !== 'string' || !block.type.endsWith('_tool_result')) continue;
    if (typeof block.tool_use_id !== 'string') continue;
    const use = pending.get(block.tool_use_id);
    // A client tool's tool_result lives in a user message, never here; a
    // result we have no use for is skipped rather than guessed at.
    if (!use) continue;
    pending.delete(block.tool_use_id);
    if (block.type === 'web_search_tool_result') out.push(webSearchRecord(block.tool_use_id, use, block));
    else if (block.type === 'web_fetch_tool_result') out.push(webFetchRecord(block.tool_use_id, use, block));
    else out.push(otherRecord(block.tool_use_id, use, block));
  }
  return out;
}

/** Server tool uses that never got a result before the step ended. */
export function unfinishedServerToolCalls(pending: Map<string, PendingServerToolUse>): ServerToolCallRecord[] {
  const out = [...pending.entries()].map(([id, use]) => errorRecord(id, use, 'no_result'));
  pending.clear();
  return out;
}
