import type { AIMessage } from '@langchain/core/messages';

/**
 * True when a reply stopped because it hit the output token limit, so
 * its text may be cut off mid-sentence and its last tool call may have
 * incomplete input. Reads the stop signal each provider integration
 * reports:
 *   - Anthropic: `stop_reason: "max_tokens"`
 *   - OpenAI Chat Completions: `finish_reason: "length"`
 *   - OpenAI Responses: `status: "incomplete"`, reason `max_output_tokens`
 *   - Bedrock Converse: `stopReason: "max_tokens"`
 *   - Ollama: `done_reason: "length"`
 * plus LangChain's provider-neutral `normalized_finish_reason: "length"`.
 */
export function isTruncatedReply(msg: AIMessage | undefined): boolean {
  if (!msg) return false;
  const meta = (msg.response_metadata ?? {}) as Record<string, any>;
  const kwargs = (msg.additional_kwargs ?? {}) as Record<string, any>;
  if (meta.normalized_finish_reason === 'length') return true;
  if (meta.stop_reason === 'max_tokens' || kwargs.stop_reason === 'max_tokens') return true;
  if (meta.stopReason === 'max_tokens') return true;
  if (meta.finish_reason === 'length' || meta.done_reason === 'length') return true;
  if (meta.status === 'incomplete' && meta.incomplete_details?.reason === 'max_output_tokens')
    return true;
  return false;
}
