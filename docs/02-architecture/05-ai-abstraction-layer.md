# AI abstraction layer

This is the layer that makes "swap any model behind any agent" a configuration change, not a code change. Lives in `@mergecrew/llm` (`packages/llm`).

## What `@mergecrew/llm` actually exports

```ts
// packages/llm/src/index.ts
export * from './types.js';            // Usage, LlmProfile
export * from './models.js';           // buildChatModel, capabilitiesFor, ProviderConfig, BuildModelOptions
export * from './registry.js';         // ProviderRegistry
export * from './router.js';           // CapabilityRouter, ResolveRequest, Resolved
export * from './circuit-breaker.js';  // CircuitBreaker
export * from './pricing.js';          // priceFor, estimateUsd
```

There is no Mergecrew-specific `LLMProvider`, `ChatRequest`, `ChatResponse`, `ChatChunk`, or `Message` type. The seam is LangChain's `BaseChatModel`. Every chat call goes through `model.invoke(messages)` (or `.stream()` if needed); LangChain handles tool-call translation, streaming, and provider drift.

## Provider configuration

Per-org provider rows are deserialized into `ProviderConfig`:

```ts
// packages/llm/src/models.ts
type ProviderKind = 'anthropic' | 'openai' | 'bedrock' | 'ollama';   // packages/domain/src/capability.ts:17

interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  apiKey?: string;             // BYOK; envelope-decrypted at config-load
  endpoint?: string;           // Ollama base URL
  awsRegion?: string;          // Bedrock region
  models: string[];            // allowed model ids for this provider
  capabilityOverrides?: Record<string, ModelCapability>;
}
```

### Default models

A provider added without an explicit model list gets the current default model and the cheap tier of its family. The list is copied into the provider row when it is created, so a later change to the defaults never changes what an existing provider runs (`defaultModelsForKind` in `apps/api/src/modules/llm/llm.service.ts`):

| Provider kind | Default models                                                            |
| ------------- | ------------------------------------------------------------------------- |
| `anthropic`   | `claude-sonnet-5-5`, `claude-haiku-5-5`                                   |
| `openai`      | `gpt-6.2-sol`, `gpt-6-luna`                                               |
| `bedrock`     | `global.anthropic.claude-sonnet-5-5`, `global.anthropic.claude-haiku-5-5` |
| `ollama`      | the models pulled on the server, discovered when the provider is saved    |

The one-token test call made when a provider is saved uses the cheap tier (`qwen3:4b` on Ollama).

In production the API decrypts the key. The runner receives it once per step, through the step's credential ([security § Step credentials](11-security.md#step-credentials)).

## Building a chat model

`buildChatModel(cfg, modelId, opts)` (`packages/llm/src/models.ts`) returns a fresh LangChain `BaseChatModel` per call. The request shape depends on the model family:

| Provider / family | Client | Sampling | Output limit | Thinking / reasoning |
|---|---|---|---|---|
| Anthropic Claude Opus 4.7+ and every 5.x (`isAdaptiveThinkingClaude`) | `ChatAnthropic` (Messages API) | none sent: these models 400 on `temperature` / `top_p` / `top_k` | `max_tokens`, at least 16,000 (thinking counts toward it) | `thinking: { type: 'adaptive' }` |
| Older Claude | `ChatAnthropic` | `temperature` (default 0.2) | `max_tokens` (default 4096) | `budget_tokens` only when asked |
| OpenAI reasoning models: GPT-5, GPT-6, o-series (`isOpenAIReasoningModel`) | `ChatOpenAI` on the **Responses API** (`useResponsesApi`): GPT-6 supports function calling only there | none sent | `max_output_tokens`, at least 16,000 (reasoning tokens count toward it) | model default effort |
| Older OpenAI chat models (`gpt-4o`, `gpt-4.1`) | `ChatOpenAI` on Chat Completions | `temperature` (default 0.2) | `max_tokens` (default 4096) | none |
| Bedrock | `ChatBedrockConverse` with the provider row's region and credentials | dropped for adaptive Claude, as on Anthropic | `maxTokens`, same floors | Converse sends no thinking config; adaptive Claude runs adaptive |
| Ollama | `ChatOllama` via the safe fetch | `temperature` | `numPredict` | none |

Every Responses API request sends `store: false`, so OpenAI keeps no copy of the response. Earlier turns are replayed statelessly, with `include: ["reasoning.encrypted_content"]` so a tool-calling turn keeps its reasoning without anything stored.

`packages/llm/test/claude-models.test.ts` and `openai-models.test.ts` assert these request bodies.

The runner constructs a `ProviderRegistry` per agent step, so BYOK API keys do not live in memory across requests (`packages/llm/src/registry.ts:9-13`).

## Capability declaration

```ts
// packages/domain/src/capability.ts
export const ModelCapability = z.object({
  reasoning: z.boolean().optional(),
  tools: z.boolean().optional(),
  parallelTools: z.boolean().optional(),
  vision: z.boolean().optional(),
  longContext: z.union([z.literal(200_000), z.literal(1_000_000)]).optional(),
  embedding: z.boolean().optional(),
  thinking: z.boolean().optional(),
  promptCache: z.boolean().optional(),
  responseJsonSchema: z.boolean().optional(),
  lowLatency: z.boolean().optional(),
});
```

`capabilitiesFor(cfg, modelId)` (`packages/llm/src/models.ts`) returns a `ModelCapability` from `cfg.capabilityOverrides` (per-org override stored in the DB), else from the model catalog, else from prefix rules.

**Model catalog** (`packages/llm/src/model-catalog.ts`, reviewed date in `MODEL_CATALOG_REVIEWED`; a test fails once it is 180 days old). Each listed model has its context window, max output tokens, thinking mode (`adaptive-only`, `adaptive`, `budget`, `none`), whether thinking can be turned off, whether it accepts sampling params, vision, and the minimum cacheable prompt length. Claude IDs resolve through aliases, dated IDs and Bedrock / Vertex forms (`claudeFamilyId`).

| Models | Context | Max output | Thinking | Min cacheable prompt |
|---|---|---|---|---|
| Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5, Fable 5 / 5.1 | 1M | 128K | adaptive only | 512 tokens |
| Claude Fable 5.2 | 1M | 128K | adaptive only | not published |
| Claude Opus 4.8 / Sonnet 5 | 1M | 128K | adaptive only | 1024 |
| Claude Opus 4.7 | 1M | 128K | adaptive only | 2048 |
| Claude Opus 4.6 / Sonnet 4.6 | 1M | 128K | adaptive (budget deprecated) | 4096 / 1024 |
| Claude Opus 4.5 / Sonnet 4.5 / Haiku 4.5 | 200K | 64K | budget | 4096 / 1024 / 4096 |
| GPT-6.2 Astra / Sol, GPT-6.1 Terra, GPT-6 Luna | 1.05M | 128K | reasoning (effort) | not tracked |

Catalogued models get `tools, parallelTools, vision, thinking`, `reasoning` when they think adaptively, `longContext: 1_000_000` for 1M-context models (else `200_000`), plus `promptCache` on Anthropic and `responseJsonSchema` on OpenAI.

Prefix rules for models the catalog doesn't list:

- `anthropic` `claude-{opus,sonnet,haiku,fable,mythos}` → `tools, parallelTools, vision, promptCache, longContext: 200_000`; `thinking` for opus/sonnet and adaptive-thinking models.
- `openai` `gpt-4` / `gpt-5` / `gpt-6` / `o<digit>` → `tools, parallelTools, responseJsonSchema, longContext: 200_000`; `vision` for `gpt-4o*`, `gpt-5*` and `gpt-6*`; `reasoning` for reasoning models.
- `bedrock` claude models → `tools, parallelTools, vision, longContext: 200_000`.
- `ollama` `qwen3*` and `llama3.1+` → `tools, longContext: 200_000`. `llama3` (3.0) → `tools: false`. `nomic-embed*` → `embedding`.

## Capability routing

`CapabilityRouter.resolve()` (`packages/llm/src/router.ts:28-56`) walks `[override?, ...profile.preferenceOrder]` and returns the first candidate that:

1. is a registered provider id,
2. exposes the requested model id,
3. has capabilities that `satisfies()` the request,
4. has a closed circuit breaker on `${providerId}/${modelId}`.

```ts
satisfies(have: ModelCapability, need: ModelCapability): boolean {
  if (need.reasoning && !have.reasoning) return false;
  if (need.tools && !have.tools) return false;
  // … parallelTools, vision, embedding, thinking, promptCache,
  //   responseJsonSchema, lowLatency
  if (need.longContext) {
    const haveCtx = have.longContext ?? 0;
    if (haveCtx < need.longContext) return false;
  }
  return true;
}
```

`profile.preferenceOrder` is what the org configured — e.g., `["anthro-1/claude-sonnet-5-5", "bedrock-1/global.anthropic.claude-sonnet-5-5", "openai-1/gpt-6.2-sol"]`. The format is `${providerId}/${modelId}`, not `${providerKind}/${modelId}`.

## Circuit breaker

```ts
// packages/llm/src/circuit-breaker.ts
const WINDOW_MS       = 60_000;
const FAIL_THRESHOLD  = 0.25;     // 25% failure ratio over the window
const MIN_SAMPLES     = 10;
const OPEN_DURATION_MS = 60_000;
```

After every `model.invoke()`, the runtime calls `router.recordOutcome(providerId, modelId, ok)`. Once a key crosses the threshold, `isOpen()` returns true for one minute and the router skips that pair. Capability gating still applies on the next attempt — we never silently fall back to a model that can't satisfy the request.

## Fallover

Two triggers:

1. **At resolve time.** Primary provider's breaker is open or the model is no longer registered → next candidate.
2. **At call time.** A non-rate-limit error after `model.invoke()` opens the breaker for that key (eventually); the next agent-loop iteration re-resolves and may pick a different candidate.

**429 / rate-limit is not a fallover trigger.** The runtime returns `{ kind: 'rate_limited' }` to the orchestrator, which schedules a wake-up. See `docs/02-architecture/04-agentic-runtime.md`.

## Streaming

LangChain's `BaseChatModel` supports `.stream()`. The current loop uses `.invoke()` and reads `usage_metadata` off the returned `AIMessage`; we will switch to `.stream()` when the timeline UI consumes intermediate text deltas. There is no Mergecrew-defined chunk taxonomy — LangChain's `AIMessageChunk` is the streaming type.

## Usage and cost

`Usage` is the only Mergecrew-defined type at this layer:

```ts
// packages/llm/src/types.ts
interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
  totalTokens: number;
}
```

`extractUsage()` (`packages/llm/src/chat.ts`, used by both `chat()` and the agent loop) builds it from LangChain's `usage_metadata`. LangChain reports `input_tokens` as the whole prompt (it adds Anthropic's cache reads and writes back in; OpenAI's `prompt_tokens` already includes cached tokens), so `extractUsage` subtracts them: `inputTokens` is the uncached remainder, and `inputTokens + cacheReadTokens + cacheWriteTokens` is the prompt size (`promptTokens(usage)`).

`priceFor(orgId, providerKind, modelId, occurredAt)` (`packages/llm/src/pricing.ts`) returns a price and where it came from. It tries the model ID as given, then without a date or version suffix (`claude-haiku-4-5-20251001` and `claude-haiku-4-5` price the same), and on Bedrock the global inference profile of a geo, regional or bare ID with the 10% regional premium on top. For each of those IDs it reads the `model_price_table` row in effect at `occurredAt` (versioned by `effectiveAt`), then falls back to the built-in price list (`packages/db/src/model-prices.ts`). Table reads, misses included, are cached for five minutes, so a row added at runtime is used within that window.

A model that matches nothing is **unpriced**. Its turns are never recorded as $0: they are charged at a conservative stand-in rate, the highest input, output and cache-write rates of any model the provider lists (cache reads at full input price). USD budgets, the per-run USD cap and the org monthly cap therefore trip early rather than never, and the step's timeline gets one `MODEL_PRICE_MISSING` event per unpriced model. Ollama models are self-hosted and priced at $0 by design. To price a model, add a `model_price_table` row or a built-in list entry.

`estimateUsd(price, usage)` prices each input bucket once: uncached input at the input rate, cache reads at `cache_read_per_million_usd` and cache writes at `cache_write_per_million_usd` (1.25x input, 5-minute TTL). A row without a cache rate charges those tokens at the input rate. A row can have a prompt-length tier (`long_context_*` columns): when the whole prompt is over its threshold (100K tokens on Claude Haiku 5.5, 272K on GPT-6 models), every bucket of that call uses the long-context rates. Historical cost is computed against the price effective at the time of invocation.

The seed writes the built-in list to `model_price_table`. Re-seeding never rewrites a row: a changed price is inserted as a new row with its own `effectiveAt`, so earlier turns keep the rate they ran at. `PRICES_LAST_VERIFIED` records when the list was last checked against the provider price pages; a test fails once it is 180 days old as a reminder to re-check.

`model_turns` / `llm_invocations` store the three input buckets in `input_tokens`, `cache_read_tokens` and `cache_write_tokens`. `agent_steps.total_input_tokens` counts the whole prompt.

Budgets count the same calls. A USD budget (per step, per run, the org's daily budget and monthly spend limit) is the sum of each call's `usd_estimate`. A token budget counts only the tokens new in each call, `budgetTokens(usage)` = uncached input + cache writes + output (`packages/domain/src/budget-profiles.ts`): cache reads are the tools, system prompt and conversation re-sent every turn and read back from the cache, so counting them would charge the same history again on every turn. Thinking tokens are part of output.

## Prompt caching

`buildChatModel(cfg, modelId, { promptCaching: true })` returns a `PromptCachingChatAnthropic` for `anthropic` providers. It rewrites the final Messages API request (`applyPromptCaching`, `packages/llm/src/prompt-cache.ts`) with two `cache_control: {type: "ephemeral"}` breakpoints:

- the last system block, which caches tools + system together and gives other steps of the same agent a read point;
- the last cacheable block of the newest message (walking back past `thinking` blocks), which moves forward every turn so the next turn reads the whole conversation so far.

Caller-placed markers are kept and the total never exceeds the API's four. Earlier blocks, including thinking blocks and their signatures, go out exactly as the API returned them, so the prefix is byte-identical between turns. The agent loop turns this on; one-shot `chat()` calls leave it off, since a cache write nobody reads costs 1.25x. Prompts under the model's minimum (512 tokens on the Claude 5.5 models) are not cached and do not error. Bedrock (`cachePoint`) is not wired yet.

## Run cost and cache metrics

The runs list (cost column and its tooltip), the run page's **Cost and cache** panel (Story tab), and the efficiency tiles (project Runs page: last 20 runs; org Costs page: last 50 runs, all projects) are all computed from `llm_invocations`. That is the same table every other spend figure and the spend caps sum, so a run's total here matches its cost on the runs list. The formulas are in `apps/api/src/modules/run/run-cost.ts`:

| Metric | Formula |
|---|---|
| Total cost | Σ `usd_estimate`: tokens at the model's `model_price_table` rates (uncached input, cache read, cache write and output, each at its own rate), plus server-side web search fees, which the agent loop adds to the call that made the searches |
| LLM calls | number of `llm_invocations` rows |
| Input, split | uncached = Σ `input_tokens`; cache write = Σ `cache_write_tokens`; cache read = Σ `cache_read_tokens`; total input = their sum |
| Cache hit share | cache read ÷ total input (shown as "—" when there was no input) |
| Web searches | `tool_calls` named `web.search` in the run's steps; their cost = searches × $0.01, already part of the total |
| Cost per step / agent | the same sums grouped by `agent_step_id`; agents are the step's `agentRef`. The per-agent costs add up to the run total |
| Cost per merged PR | run cost ÷ the run's merged PRs (GitHub's PR state when it can be read, else a changeset that shipped or was rolled back) |
| Efficiency (last N ended runs) | average cost per run = Σ cost ÷ runs; cost per merged PR = Σ cost ÷ Σ merged PRs (failed and PR-less runs count in the cost); cache hit share = Σ cache read ÷ Σ input. These are ratios of sums, not averages of per-run ratios |

`GET …/projects/:projectSlug/runs/:runId/cost-metrics` returns one run's numbers with `steps` and `agents`. `GET …/projects/:projectSlug/runs/efficiency?last=N` and `GET /v1/orgs/:slug/runs/efficiency?last=N` return the summary (N defaults to 20, at most 100). `llm_invocations(run_id)` is indexed for these lookups.

## Embeddings

Embeddings are wired through this layer the same way chat models are: the registry exposes `buildEmbeddings(providerId, modelId)` that returns a LangChain `Embeddings` instance for embedding-capable providers (`packages/llm/src/registry.ts`). The factory in `models.ts` (`buildEmbeddingsModel`) maps provider kinds to LangChain's `OpenAIEmbeddings`, `BedrockEmbeddings`, or `OllamaEmbeddings`; Anthropic does not ship an embeddings model and throws if requested. The catalog declares `embedding: true` for `text-embedding-*` (OpenAI), `amazon.titan-embed-*` / `cohere.embed-*` (Bedrock), and `nomic-embed-*` / `mxbai-embed-*` (Ollama).

The Memory skills currently insert documents into `memory_documents` without populating the `embedding` column; vector similarity search is not yet exposed as a skill. The factory above is the seam where similarity-search skills will compute embeddings when added.

## Provider list

| Provider kind | Chat | Tools | Vision | Streaming | LangChain integration |
|---|---|---|---|---|---|
| `anthropic` | yes | yes | yes | yes | `@langchain/anthropic` `ChatAnthropic` |
| `openai`    | yes | yes | model-dep. | yes | `@langchain/openai` `ChatOpenAI` |
| `bedrock`   | yes | model-dep. | model-dep. | yes | `@langchain/aws` `ChatBedrockConverse` |
| `ollama`    | yes | model-dep. | no | yes | `@langchain/ollama` `ChatOllama` |

## Local-models lane (Ollama)

- Mergecrew supports Ollama as a real provider. The default endpoint is `http://localhost:11434` (override per provider via `cfg.endpoint`).
- Each Ollama provider entry binds to one base URL and an allowlist of model ids. Capabilities default conservatively (`qwen3*` → tools; `llama3*` → no tools); orgs can override via `capabilityOverrides`.
- Local models are most useful for cheap classification, code review, embeddings, and "draft" passes. They are not recommended as the primary model for tool-using agents unless the operator has validated the local model handles tool use reliably.

## What we deliberately do not abstract

- **Per-provider safety/system features** (Anthropic prompt caching markers, OpenAI strict function-call mode) when they materially help. We expose them per provider (see Prompt caching above), not via a lowest-common-denominator wrapper.
- **Token counting**. Each provider's tokenizer is its own; we trust the `usage_metadata` returned with the response and don't pre-count.
- **Fine-tuning / batch APIs**. Out of scope.
