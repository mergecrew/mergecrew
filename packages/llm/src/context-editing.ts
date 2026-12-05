/**
 * Server-side context editing for Claude (`clear_tool_uses_20250919`).
 *
 * The API clears old tool results itself, before the prompt reaches the
 * model. The client keeps sending the full history, so nothing it sent
 * changes: thinking blocks on models with preserved thinking stay valid,
 * which a client-side edit of earlier messages would break. Supported on
 * the Anthropic API and on Bedrock (through Converse's
 * `additionalModelRequestFields`, beta in `anthropic_beta`).
 */
import type { AIMessage } from '@langchain/core/messages';

export const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';

export interface ContextEditingOptions {
  /** Prompt tokens above which old tool results are cleared. */
  trigger: number;
  /** Most recent tool uses kept. */
  keep: number;
  /** Minimum tokens one clear must free, or it is not applied. */
  clearAtLeast: number;
  /** Tool names (as sent on the wire) whose results are never cleared. */
  excludeTools: string[];
}

/**
 * Claude models with context editing: every 5.x model, Opus 4.5+, Sonnet
 * 4.6+ and Haiku 4.5. Matches Bedrock IDs and inference profiles too.
 */
export function supportsContextEditing(providerKind: string, modelId: string): boolean {
  if (providerKind !== 'anthropic' && providerKind !== 'bedrock') return false;
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=$|[-:@])/.exec(modelId);
  if (!m) return false;
  const major = Number(m[2]);
  const minor = m[3] ? Number(m[3]) : 0;
  if (major >= 5) return true;
  if (major !== 4) return false;
  return m[1] === 'sonnet' ? minor >= 6 : minor >= 5;
}

/** The `context_management` request field for clearing old tool results. */
export function contextManagementField(o: ContextEditingOptions): {
  edits: Record<string, unknown>[];
} {
  return {
    edits: [
      {
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: o.trigger },
        keep: { type: 'tool_uses', value: o.keep },
        clear_at_least: { type: 'input_tokens', value: o.clearAtLeast },
        ...(o.excludeTools.length ? { exclude_tools: o.excludeTools } : {}),
      },
    ],
  };
}

/**
 * Tool results the API cleared for this reply, from the response's
 * `context_management.applied_edits` (Anthropic: response_metadata;
 * Bedrock: additionalModelResponseFields). Null when nothing was cleared.
 */
export function appliedToolClears(
  msg: AIMessage,
): { clearedToolUses: number; clearedInputTokens: number } | null {
  const meta = (msg.response_metadata ?? {}) as Record<string, any>;
  const cm = meta.context_management ?? meta.additionalModelResponseFields?.context_management;
  const edits: unknown = cm?.applied_edits;
  if (!Array.isArray(edits)) return null;
  const edit = edits.find(
    (e) => typeof e?.type === 'string' && e.type.startsWith('clear_tool_uses'),
  );
  if (!edit) return null;
  return {
    clearedToolUses: Number(edit.cleared_tool_uses ?? 0),
    clearedInputTokens: Number(edit.cleared_input_tokens ?? 0),
  };
}
