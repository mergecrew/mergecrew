/**
 * Server-side context editing (`clear_tool_uses_20250919`) on the Claude
 * adapters: the Anthropic API (beta messages endpoint + header) and
 * Bedrock (Converse `additionalModelRequestFields`).
 */
import { describe, expect, it } from 'vitest';
import { HumanMessage, type AIMessage } from '@langchain/core/messages';
import {
  CONTEXT_MANAGEMENT_BETA,
  appliedToolClears,
  buildChatModel,
  contextManagementField,
  supportsContextEditing,
  type ContextEditingOptions,
  type ProviderConfig,
} from '../src/index.js';

const EDITING: ContextEditingOptions = {
  trigger: 60_000,
  keep: 6,
  clearAtLeast: 20_000,
  excludeTools: ['repo_write_file', 'build_run_unit_tests'],
};

const EDIT = {
  type: 'clear_tool_uses_20250919',
  trigger: { type: 'input_tokens', value: 60_000 },
  keep: { type: 'tool_uses', value: 6 },
  clear_at_least: { type: 'input_tokens', value: 20_000 },
  exclude_tools: ['repo_write_file', 'build_run_unit_tests'],
};

const APPLIED = {
  applied_edits: [
    { type: 'clear_tool_uses_20250919', cleared_tool_uses: 8, cleared_input_tokens: 50_000 },
  ],
};

const anthropicCfg: ProviderConfig = { id: 'a', kind: 'anthropic', apiKey: 'sk-test', models: [] };
const bedrockCfg: ProviderConfig = {
  id: 'b',
  kind: 'bedrock',
  awsRegion: 'us-west-2',
  awsCredentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'secret' },
  models: [],
};

describe('supportsContextEditing', () => {
  it.each([
    ['anthropic', 'claude-sonnet-5-5', true],
    ['anthropic', 'claude-opus-5-5', true],
    ['anthropic', 'claude-haiku-4-5-20251001', true],
    ['anthropic', 'claude-opus-4-5-20251101', true],
    ['anthropic', 'claude-sonnet-4-6', true],
    ['anthropic', 'claude-sonnet-4-5', false],
    ['anthropic', 'claude-3-5-haiku-latest', false],
    ['bedrock', 'global.anthropic.claude-sonnet-5-5', true],
    ['bedrock', 'us.anthropic.claude-opus-4-6-v1:0', true],
    ['bedrock', 'global.amazon.ergo-1.0', false],
    ['openai', 'gpt-6', false],
    ['ollama', 'claude-sonnet-5-5', false],
  ])('%s %s -> %s', (kind, model, expected) => {
    expect(supportsContextEditing(kind, model)).toBe(expected);
  });

  it('builds the edit, leaving exclude_tools out when empty', () => {
    expect(contextManagementField(EDITING)).toEqual({ edits: [EDIT] });
    const { exclude_tools: _omit, ...rest } = EDIT;
    expect(contextManagementField({ ...EDITING, excludeTools: [] })).toEqual({ edits: [rest] });
  });
});

describe('Anthropic adapter', () => {
  function fakeClient() {
    const calls: Array<{ beta: boolean; body: any }> = [];
    const respond = (beta: boolean) => async (body: any) => {
      calls.push({ beta, body: structuredClone(body) });
      return {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
        ...(body.context_management ? { context_management: APPLIED } : {}),
      };
    };
    return {
      calls,
      client: {
        messages: { create: respond(false) },
        beta: { messages: { create: respond(true) } },
      },
    };
  }

  async function invoke(modelId: string, contextEditing?: ContextEditingOptions) {
    const { calls, client } = fakeClient();
    const m = buildChatModel(anthropicCfg, modelId, { promptCaching: true, contextEditing }) as any;
    m.createClient = () => client;
    const ai = (await m.invoke([new HumanMessage('hi')])) as AIMessage;
    return { call: calls[0]!, ai };
  }

  it('sends the edit with the beta header on the beta endpoint', async () => {
    const { call, ai } = await invoke('claude-sonnet-5-5', EDITING);
    expect(call.beta).toBe(true);
    expect(call.body.betas).toEqual([CONTEXT_MANAGEMENT_BETA]);
    expect(call.body.context_management).toEqual({ edits: [EDIT] });
    // No thinking edit: the model's default keeps all thinking.
    expect(
      call.body.context_management.edits.some((e: any) => e.type.startsWith('clear_thinking')),
    ).toBe(false);
    expect(appliedToolClears(ai)).toEqual({ clearedToolUses: 8, clearedInputTokens: 50_000 });
  });

  it('sends nothing when not asked, or for a model without context editing', async () => {
    for (const [model, editing] of [
      ['claude-sonnet-5-5', undefined],
      ['claude-sonnet-4-5', EDITING],
    ] as const) {
      const { call, ai } = await invoke(model, editing);
      expect(call.beta).toBe(false);
      expect(call.body.context_management).toBeUndefined();
      expect(call.body.betas).toBeUndefined();
      expect(appliedToolClears(ai)).toBeNull();
    }
  });
});

describe('Bedrock adapter', () => {
  async function invoke(modelId: string, contextEditing?: ContextEditingOptions) {
    const inputs: any[] = [];
    const m = buildChatModel(bedrockCfg, modelId, { contextEditing }) as any;
    m.client = {
      send: async (cmd: any) => {
        inputs.push(cmd.input);
        return {
          output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          ...(cmd.input.additionalModelRequestFields?.context_management
            ? { additionalModelResponseFields: { context_management: APPLIED } }
            : {}),
        };
      },
    };
    const ai = (await m.invoke([new HumanMessage('hi')])) as AIMessage;
    return { input: inputs[0], ai };
  }

  it('puts the edit and the beta in the Claude request body', async () => {
    const { input, ai } = await invoke('global.anthropic.claude-sonnet-5-5', EDITING);
    expect(input.additionalModelRequestFields).toEqual({
      anthropic_beta: [CONTEXT_MANAGEMENT_BETA],
      context_management: { edits: [EDIT] },
    });
    expect(input.additionalModelResponseFieldPaths).toEqual(['/context_management']);
    expect(appliedToolClears(ai)).toEqual({ clearedToolUses: 8, clearedInputTokens: 50_000 });
  });

  it('sends nothing for non-Claude models or when not asked', async () => {
    for (const [model, editing] of [
      ['global.amazon.ergo-1.0', EDITING],
      ['global.anthropic.claude-sonnet-5-5', undefined],
    ] as const) {
      const { input } = await invoke(model, editing);
      expect(input.additionalModelRequestFields).toBeUndefined();
      expect(input.additionalModelResponseFieldPaths).toBeUndefined();
    }
  });
});
