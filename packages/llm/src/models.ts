import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { Embeddings } from '@langchain/core/embeddings';
import type { ModelCapability, ProviderKind } from '@mergecrew/domain';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatOpenAI, OpenAIEmbeddings, type ClientOptions } from '@langchain/openai';
import { ChatBedrockConverse, BedrockEmbeddings } from '@langchain/aws';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { ChatOllama, OllamaEmbeddings } from '@langchain/ollama';
import { ProviderUnavailableError } from '@mergecrew/domain';
import { createSafeFetch } from '@mergecrew/net';
import { applyPromptCaching } from './prompt-cache.js';
import {
  CONTEXT_MANAGEMENT_BETA,
  contextManagementField,
  supportsContextEditing,
  type ContextEditingOptions,
} from './context-editing.js';
import { defaultMaxTokens, modelSpec, type ModelSpec } from './model-catalog.js';

/** Explicit, tenant-owned AWS credentials for a Bedrock provider. */
export interface AwsProviderCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  apiKey?: string;
  endpoint?: string;
  /**
   * Bedrock only. Region and credentials come from the provider row —
   * never from the deployment's environment or the host's ambient
   * credential chain (instance role, ~/.aws, env keys).
   */
  awsRegion?: string;
  awsCredentials?: AwsProviderCredentials;
  /** Bedrock only: a Bedrock API key, used instead of `awsCredentials`. */
  awsBearerToken?: string;
  models: string[];
  capabilityOverrides?: Record<string, ModelCapability>;
}

export interface BuildModelOptions {
  temperature?: number;
  maxTokens?: number;
  thinkingBudgetTokens?: number;
  abortSignal?: AbortSignal;
  /**
   * Anthropic only: mark the system prompt and the newest message with
   * `cache_control` so a multi-turn loop reads its prefix from the prompt
   * cache instead of paying full input price every turn. Leave off for
   * one-shot calls: the cache write costs 1.25x and nothing would read it.
   */
  promptCaching?: boolean;
  /**
   * Claude on the Anthropic API or Bedrock: have the API clear old tool
   * results once the prompt passes `trigger` (see context-editing.ts).
   * Ignored for models without context editing.
   */
  contextEditing?: ContextEditingOptions;
}

/**
 * ChatAnthropic that adds prompt-cache breakpoints to every request it
 * sends (see `prompt-cache.ts`). Hooks the two methods that hand the final
 * request to the Anthropic SDK, so it sees exactly what goes on the wire.
 */
export class PromptCachingChatAnthropic extends ChatAnthropic {
  protected override completionWithRetry(
    ...args: Parameters<ChatAnthropic['completionWithRetry']>
  ): ReturnType<ChatAnthropic['completionWithRetry']> {
    const [request, options] = args;
    return super.completionWithRetry(applyPromptCaching(request), options);
  }

  protected override createStreamWithRetry(
    ...args: Parameters<ChatAnthropic['createStreamWithRetry']>
  ): ReturnType<ChatAnthropic['createStreamWithRetry']> {
    const [request, options] = args;
    return super.createStreamWithRetry(applyPromptCaching(request), options);
  }
}

/**
 * Tenant-supplied Ollama endpoints are untrusted destinations: every
 * request goes through `@mergecrew/net`'s safe fetch (DNS vetted, socket
 * pinned, redirects re-checked). Private/loopback endpoints require the
 * operator opt-in (`MERGECREW_ALLOW_PRIVATE_EGRESS=1`, or the host listed
 * in `MERGECREW_PRIVATE_EGRESS_ALLOW_HOSTS`). Generations stream for a
 * long time, so only the caller's abort signal bounds them.
 */
const ollamaFetch = createSafeFetch({ timeoutMs: null, maxResponseBytes: 64 * 1024 * 1024 });

function requireOllamaEndpoint(cfg: ProviderConfig): string {
  if (!cfg.endpoint) {
    throw new ProviderUnavailableError('ollama', `Ollama provider ${cfg.id} has no endpoint configured`);
  }
  return cfg.endpoint;
}

/**
 * An OpenAI provider's endpoint override is tenant-chosen too, so its
 * requests get the same safe fetch as Ollama's. The default endpoint
 * (api.openai.com) keeps the SDK's own fetch.
 */
const openAIEndpointFetch = createSafeFetch({
  timeoutMs: null,
  maxResponseBytes: 64 * 1024 * 1024,
});

/**
 * Client fields for an OpenAI provider: its key, and its endpoint when it
 * has one. A provider with an endpoint must bring its own key, because
 * LangChain and the OpenAI SDK otherwise fill in the deployment's
 * `OPENAI_API_KEY` and organization/project from the environment, and
 * would send them to the tenant's host.
 */
function openAIClientFields(cfg: ProviderConfig): {
  apiKey?: string;
  configuration?: ClientOptions;
} {
  if (!cfg.endpoint) return { apiKey: cfg.apiKey };
  if (!cfg.apiKey) {
    throw new ProviderUnavailableError(
      'openai',
      'This OpenAI provider has an endpoint but no API key. Add the API key for that endpoint.',
    );
  }
  return {
    apiKey: cfg.apiKey,
    configuration: {
      baseURL: cfg.endpoint,
      fetch: openAIEndpointFetch,
      organization: null,
      project: null,
    },
  };
}

export type BedrockAuth =
  | { region: string; credentials: AwsProviderCredentials; bearerToken?: undefined }
  | { region: string; bearerToken: string; credentials?: undefined };

/**
 * Bedrock fails closed: without per-provider credentials (AWS keys or a
 * Bedrock API key) *and* region we refuse to build a client rather than
 * let the AWS SDK fall back to the host's default credential chain
 * (which would bill the deployment).
 */
export function requireBedrockAuth(cfg: ProviderConfig): BedrockAuth {
  if (cfg.awsRegion && cfg.awsBearerToken) {
    return { region: cfg.awsRegion, bearerToken: cfg.awsBearerToken };
  }
  const c = cfg.awsCredentials;
  if (!c?.accessKeyId || !c.secretAccessKey || !cfg.awsRegion) {
    throw new ProviderUnavailableError(
      'bedrock',
      'Bedrock provider has no AWS credentials configured. Add a Bedrock API key, or an access key ID and secret access key, and a region to the provider.',
    );
  }
  return {
    region: cfg.awsRegion,
    credentials: {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}),
    },
  };
}

/**
 * The Bedrock runtime client for a provider, built here rather than by
 * LangChain, and with both its auth scheme and both identities pinned:
 * LangChain and the AWS SDK each pick up credentials and bearer tokens
 * from the process environment on their own, and a tenant's provider
 * must only ever use its own. The identity the provider doesn't use is
 * a provider that refuses, so nothing falls back to the host.
 */
export function buildBedrockClient(cfg: ProviderConfig): BedrockRuntimeClient {
  const auth = requireBedrockAuth(cfg);
  const refuse = (what: string) => async (): Promise<never> => {
    throw new ProviderUnavailableError(
      'bedrock',
      `this Bedrock provider does not authenticate with ${what}`,
    );
  };
  if (auth.bearerToken !== undefined) {
    const token = auth.bearerToken;
    return new BedrockRuntimeClient({
      region: auth.region,
      maxAttempts: 1,
      authSchemePreference: ['httpBearerAuth'],
      token: async () => ({ token }),
      credentials: refuse('AWS access keys'),
    });
  }
  return new BedrockRuntimeClient({
    region: auth.region,
    maxAttempts: 1,
    authSchemePreference: ['sigv4'],
    credentials: auth.credentials,
    token: refuse('a Bedrock API key'),
  });
}

/**
 * Claude Opus 4.7 and every Claude 5.x model reject `temperature` /
 * `top_p` / `top_k` and budgeted thinking, and the newest ones (Sonnet 5.5,
 * Opus 5.5) also reject disabled thinking — all with a 400. Keyed off the
 * family version in the ID, so Bedrock IDs and inference profiles
 * (`global.anthropic.claude-sonnet-5-5`) match too.
 */
export function isAdaptiveThinkingClaude(modelId: string): boolean {
  const m = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=$|[-:@])/.exec(modelId);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] ? Number(m[2]) : 0;
  return major >= 5 || (major === 4 && minor >= 7);
}

/**
 * Adaptive thinking counts toward `max_tokens`, so the 4096 default would
 * truncate replies. Kept under the Anthropic SDK's non-streaming ceiling.
 */
const ADAPTIVE_THINKING_MIN_MAX_TOKENS = 16_000;

function adaptiveMaxTokens(maxTokens: number | undefined): number {
  return Math.max(maxTokens ?? 0, ADAPTIVE_THINKING_MIN_MAX_TOKENS);
}

/**
 * OpenAI reasoning models: the o-series, GPT-5 and GPT-6 (not their
 * `-chat` variants). They reject non-default `temperature`, count
 * reasoning tokens toward the output limit, and (GPT-6) only support
 * function calling on the Responses API.
 * https://developers.openai.com/api/docs/guides/reasoning
 */
export function isOpenAIReasoningModel(modelId: string): boolean {
  if (/^o\d/.test(modelId)) return true;
  const m = /^gpt-(\d+)/.exec(modelId);
  if (!m || Number(m[1]) < 5) return false;
  return !/^gpt-\d+(?:\.\d+)?-chat/.test(modelId);
}

/**
 * Build a LangChain BaseChatModel for a given provider config + modelId.
 * The runner instantiates this per agent step (BYOK keys live only as long as
 * the step) — do not cache instances across requests.
 */
export function buildChatModel(
  cfg: ProviderConfig,
  modelId: string,
  opts: BuildModelOptions = {},
): BaseChatModel {
  switch (cfg.kind) {
    case 'anthropic': {
      const Anthropic = opts.promptCaching ? PromptCachingChatAnthropic : ChatAnthropic;
      const editing =
        opts.contextEditing && supportsContextEditing('anthropic', modelId)
          ? {
              contextManagement: contextManagementField(opts.contextEditing) as any,
              betas: [CONTEXT_MANAGEMENT_BETA] as any,
            }
          : {};
      if (isAdaptiveThinkingClaude(modelId)) {
        // No sampling params; LangChain's default `{ type: 'disabled' }`
        // thinking is a 400 on these models, so ask for adaptive explicitly.
        return new Anthropic({
          apiKey: cfg.apiKey,
          model: modelId,
          maxTokens: adaptiveMaxTokens(opts.maxTokens ?? defaultMaxTokens('anthropic', modelId)),
          thinking: { type: 'adaptive' } as any,
          ...editing,
        });
      }
      return new Anthropic({
        apiKey: cfg.apiKey,
        model: modelId,
        temperature: opts.temperature ?? 0.2,
        maxTokens: opts.maxTokens ?? defaultMaxTokens('anthropic', modelId),
        ...(opts.thinkingBudgetTokens
          ? { thinking: { type: 'enabled', budget_tokens: opts.thinkingBudgetTokens } as any }
          : {}),
        ...editing,
      });
    }
    case 'openai':
      if (isOpenAIReasoningModel(modelId)) {
        // No sampling params. The Responses API is the one that supports
        // function calling on these models; it takes `max_output_tokens`,
        // which also covers reasoning tokens, hence the same floor as
        // adaptive-thinking Claude.
        //
        // The Responses API stores responses by default. `zdrEnabled`
        // sends `store: false` on every request and replays earlier turns
        // statelessly; the encrypted reasoning content lets a tool-calling
        // turn carry its reasoning forward without anything stored.
        return new ChatOpenAI({
          ...openAIClientFields(cfg),
          model: modelId,
          maxTokens: adaptiveMaxTokens(opts.maxTokens ?? defaultMaxTokens('openai', modelId)),
          useResponsesApi: true,
          zdrEnabled: true,
          modelKwargs: { include: ['reasoning.encrypted_content'] },
        });
      }
      return new ChatOpenAI({
        ...openAIClientFields(cfg),
        model: modelId,
        temperature: opts.temperature ?? 0.2,
        maxTokens: opts.maxTokens ?? defaultMaxTokens('openai', modelId),
      });
    case 'bedrock': {
      // Converse sends no thinking config, which these models run as
      // adaptive (Claude) or at the model's default reasoning effort (Ergo).
      const adaptive =
        isAdaptiveThinkingClaude(modelId) ||
        modelSpec('bedrock', modelId)?.thinking === 'adaptive-only';
      const maxTokens = opts.maxTokens ?? defaultMaxTokens('bedrock', modelId);
      return new ChatBedrockConverse({
        client: buildBedrockClient(cfg),
        region: cfg.awsRegion,
        model: modelId,
        ...(adaptive
          ? { maxTokens: adaptiveMaxTokens(maxTokens) }
          : { temperature: opts.temperature ?? 0.2, maxTokens }),
        // Converse passes these through to the Claude request body; the
        // response path brings back which edits were applied.
        ...(opts.contextEditing && supportsContextEditing('bedrock', modelId)
          ? {
              additionalModelRequestFields: {
                anthropic_beta: [CONTEXT_MANAGEMENT_BETA],
                context_management: contextManagementField(opts.contextEditing),
              } as any,
              additionalModelResponseFieldPaths: ['/context_management'],
            }
          : {}),
      });
    }
    case 'ollama':
      return new ChatOllama({
        baseUrl: requireOllamaEndpoint(cfg),
        fetch: ollamaFetch,
        model: modelId,
        temperature: opts.temperature ?? 0.2,
        numPredict: opts.maxTokens ?? 4096,
      });
  }
}

/**
 * Build a LangChain Embeddings model for an embedding-capable provider config.
 * Anthropic does not ship an embeddings model — use OpenAI, Bedrock, or Ollama.
 * The runner instantiates per skill execution; do not cache instances.
 */
export function buildEmbeddingsModel(
  cfg: ProviderConfig,
  modelId: string,
): Embeddings {
  switch (cfg.kind) {
    case 'openai':
      return new OpenAIEmbeddings({
        ...openAIClientFields(cfg),
        model: modelId,
      });
    case 'bedrock':
      return new BedrockEmbeddings({
        client: buildBedrockClient(cfg),
        region: cfg.awsRegion,
        model: modelId,
      });
    case 'ollama':
      return new OllamaEmbeddings({
        baseUrl: requireOllamaEndpoint(cfg),
        fetch: ollamaFetch,
        model: modelId,
      });
    case 'anthropic':
      throw new Error(
        'Anthropic does not provide an embeddings model; use openai, bedrock, or ollama',
      );
  }
}

/**
 * Routing capabilities of a catalogued model (`model-catalog.ts`).
 * `longContext` is the router's coarse bucket: 1M for 1M-token models,
 * otherwise 200K.
 */
function capabilityFromSpec(spec: ModelSpec, extra: ModelCapability = {}): ModelCapability {
  const thinks = spec.thinking !== 'none';
  return {
    tools: true,
    parallelTools: true,
    vision: spec.vision,
    thinking: thinks,
    ...(spec.thinking === 'adaptive-only' || spec.thinking === 'adaptive' ? { reasoning: true } : {}),
    longContext: spec.contextWindow >= 1_000_000 ? 1_000_000 : 200_000,
    ...extra,
  };
}

/**
 * Capabilities are declared by the provider config (stored in the DB) or
 * inferred from the model catalog (`model-catalog.ts`), then from prefix
 * rules for models the catalog doesn't list. Used by the CapabilityRouter
 * to pick a model whose features match what the agent needs.
 */
export function capabilitiesFor(
  cfg: ProviderConfig,
  modelId: string,
): ModelCapability {
  const override = cfg.capabilityOverrides?.[modelId];
  if (override) return override;

  const spec = modelSpec(cfg.kind, modelId);
  switch (cfg.kind) {
    case 'anthropic':
      if (spec) return capabilityFromSpec(spec, { promptCache: true });
      if (/^claude-(opus|sonnet|haiku|fable|mythos)/.test(modelId)) {
        return {
          tools: true,
          parallelTools: true,
          vision: true,
          thinking: /opus|sonnet/.test(modelId) || isAdaptiveThinkingClaude(modelId),
          ...(isAdaptiveThinkingClaude(modelId) ? { reasoning: true } : {}),
          promptCache: true,
          longContext: 200_000,
        };
      }
      return { tools: true, longContext: 200_000 };
    case 'openai':
      if (modelId.startsWith('text-embedding-')) {
        return { embedding: true };
      }
      if (spec) return capabilityFromSpec(spec, { responseJsonSchema: true });
      if (modelId.startsWith('gpt-4') || modelId.startsWith('gpt-5') || modelId.startsWith('gpt-6') || /^o\d/.test(modelId)) {
        return {
          tools: true,
          parallelTools: true,
          vision: modelId.startsWith('gpt-4o') || modelId.startsWith('gpt-5') || modelId.startsWith('gpt-6'),
          responseJsonSchema: true,
          ...(isOpenAIReasoningModel(modelId) ? { reasoning: true } : {}),
          longContext: 200_000,
        };
      }
      return { tools: true, longContext: 200_000 };
    case 'bedrock':
      if (modelId.includes('embed') || modelId.startsWith('amazon.titan-embed') || modelId.startsWith('cohere.embed')) {
        return { embedding: true };
      }
      if (spec) return capabilityFromSpec(spec);
      if (modelId.includes('claude')) {
        return { tools: true, parallelTools: true, vision: true, longContext: 200_000 };
      }
      return { tools: true, longContext: 200_000 };
    case 'ollama':
      if (modelId.startsWith('qwen3')) return { tools: true, longContext: 200_000 };
      // Llama 3.1 and later support tool calling; Llama 3.0 does not.
      if (/^llama3\.[1-9]/.test(modelId)) return { tools: true, longContext: 200_000 };
      if (modelId.startsWith('llama3')) return { tools: false, longContext: 200_000 };
      if (modelId.startsWith('nomic-embed') || modelId.startsWith('mxbai-embed')) {
        return { embedding: true };
      }
      return {};
  }
}
