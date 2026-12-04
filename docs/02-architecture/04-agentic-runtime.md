# Agentic runtime

The runtime turns an `AgentDefinition` into work performed against the connected systems. It lives in `@mergecrew/agent-runtime` and is built on **LangGraph.js StateGraph** with a LangChain `BaseChatModel` (resolved per step) at the agent node.

## Goals

- One agent loop, many providers (Anthropic, OpenAI, Bedrock, Ollama).
- Policy-gated tool calls: every tool call goes through a vetted Skill, never raw shell.
- Bounded blast radius: per-step iteration and tool-call ceilings, plus token / USD budgets.
- Rate-limit aware: 429 returns up to the orchestrator (which schedules a wake-up); the runner does not sleep.
- Inspectable: every model turn and tool call is persisted (`ModelTurn`, `ToolCall` rows) plus a transcript blob.

## Anatomy of an Agent

```ts
// packages/domain/src — shape used by the runner
type AgentDefinition = {
  kind: AgentKind;                // e.g., "BackendEngineer"
  systemPrompt?: string;          // role-shaped, optional; falls back to defaultSystemPrompt(kind)
  model?: string;                 // either "capability:..." or a concrete ProviderRef ("anthropic/claude-sonnet-5-5")
  skills: (string | { name: string })[];   // skill names; resolved via SkillExecutor
  doNotTouch?: string[];          // glob patterns checked by PolicyEngine
  maxStepsPerRun?: number;        // model turns per step, default 16
  maxToolCallsPerStep?: number;   // tool calls per step, default 40
  budget?: { tokens?: number; usd?: number };
  runBudget?: { tokens?: number; usd?: number };   // this agent's total across one run
  runWhen?: { changedPaths: string[] };            // run only when the change touches these globs
};
```

The runner parses the final message of some kinds: a `VERDICT:` block for Reviewer, QA, DesignReviewer, Observation and DocWriter, and a JSON report for BugTriage. The instruction for each format is defined once (`packages/domain/src/agent-output-formats.ts`) and used by the built-in prompts and the default lifecycle. A custom `systemPrompt` on one of these kinds that doesn't ask for its format (the marker plus every verdict value) gets the instruction appended at run time, and the runner logs `runner.output_format_appended`. A prompt that already prescribes the format is sent as written.

`runWhen` makes the agent conditional (specialist reviewers); budget profiles in the lifecycle (`budgetProfiles:`) override `budget` / `runBudget` for one run and can cap the whole run. Both are described in [`18-multi-agent.md`](../03-infrastructure/18-multi-agent.md#specialist-reviewers-conditional-agents).

## Tool policy

Which skills an agent may call depends on its kind, and one module defines it for both the runtime and lifecycle validation: `packages/domain/src/agent-tool-policy.ts`.

- `STOCK_SKILL_SIDE_EFFECTS` maps every stock skill to its side-effect class (`read`, `write_workspace`, `write_external`, `irreversible`).
- Restricted kinds get read skills, `web.search` and the web probes, plus a short list of their own. Planner, Reviewer, Discovery and PM write nothing; QA may run `build.run_install`; DesignReviewer, Observation and BugTriage may file issues (`tracker.create_issue`). `web.fetch_url` reaches them only when the lifecycle binds it with a `maxUses` limit.
- DocWriter may only write documentation paths.
- Custom skills can't use the reserved prefixes of built-in skills (`repo.`, `build.`, `deploy.`, `tracker.`, `web.`).

A lifecycle that grants a kind more than this gets a warning when it is saved; the runtime applies the policy either way.

**Loop limits.** `maxStepsPerRun` (model turns in one step, default 16) and `maxToolCallsPerStep` (default 40) bound every step. The default lifecycle sets both explicitly for each agent; engineers get the most room (30 turns, 80 tool calls), observers the least.

## Anatomy of a Skill

```ts
// packages/skills/src/types.ts
interface SkillDefinition<I = unknown, O = unknown> {
  name: string;                   // e.g., "repo.write_file"
  description: string;            // shown to the model as the tool description
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  sideEffectClass: SideEffectClass;       // 'read' | 'write_workspace' | 'write_external' | 'irreversible'
  capabilities: SkillCapability[];        // e.g., ['fs.write', 'git.commit']
  timeoutMs?: number;             // default 60_000
  execute(input: I, ctx: SkillExecutionContext): Promise<SkillResult<O>>;
}
```

A `Skill` instance is registered with the `SkillExecutor` at runner startup. The executor enforces the timeout and wraps the call in a composed `AbortSignal`.

## The agent loop

The loop is a LangGraph `StateGraph` with two nodes (`agent`, `tools`) and conditional edges between them. Source: `packages/agent-runtime/src/loop.ts`.

```mermaid
stateDiagram-v2
    [*] --> agent
    agent --> tools: tool_calls > 0
    tools --> agent: ToolMessage appended<br/>(iteration++)
    agent --> [*]: tool_calls = 0<br/>(done)
    agent --> [*]: budget / iteration cap<br/>(outcome set)
    tools --> [*]: rate_limited, policy_block,<br/>budget_exceeded
```

**State** (`packages/agent-runtime/src/loop.ts:60-77`):

```ts
const StateAnnotation = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: (l, r) => l.concat(r), default: () => [] }),
  toolCallsMade: Annotation<number>({ reducer: (_l, r) => r, default: () => 0 }),
  iteration:     Annotation<number>({ reducer: (_l, r) => r, default: () => 0 }),
  outcome:       Annotation<StepOutcome | null>({ reducer: (_l, r) => r, default: () => null }),
});
```

**Agent node** (`packages/agent-runtime/src/loop.ts:107-171`):

1. Check `abortSignal` and the iteration ceiling (`maxStepsPerRun`).
2. Compute the required `ModelCapability` (`ctx.capabilityFromAgent()`).
3. Ask the `CapabilityRouter` to resolve a `(providerId, modelId)` — honors `agent.model` as an override unless it's a `capability:` requirement.
4. Build a `BaseChatModel` via `registry.buildModel(providerId, modelId, { temperature: 0.2, promptCaching: true })` and call `.bindTools()` with the agent's tool specs. `max_tokens` is the model's default from the catalog (`defaultMaxTokens`): its output limit, capped at 21,000, the largest reply a non-streaming request can wait for. Unknown models get 4096.
5. `await bound.invoke(state.messages, { signal: abortSignal })`.
6. Extract `usage_metadata` from the returned `AIMessage`; price it via `priceFor()` + `estimateUsd()`; record a `ModelTurn`; update the budget.
7. If the reply hit the output token limit (`isTruncatedReply`: Anthropic `stop_reason: max_tokens`, OpenAI `length` / incomplete `max_output_tokens`, Bedrock `max_tokens`, Ollama `length`), it is not treated as complete:
   - its tool calls are **not run**, because the last one's input may be cut off. Each gets an error result asking the model to send it again with smaller input;
   - a text-only reply is kept and the model is asked to continue. The pieces are joined into the step's output;
   - after two truncated replies in a row, the next one fails the step with a `max_tokens` reason.
8. On an error, classify it by its typed fields (`classifyProviderError`: HTTP status, API error type, AWS exception name, never the message text). A rate limit (429, `rate_limit_error`, `ThrottlingException`) or an overload (529 `overloaded_error`, 503, `ServiceUnavailableException`) returns `{ outcome: { kind: 'rate_limited', retryAfterMs, reason } }`. `retryAfterMs` comes from the `retry-after-ms` / `retry-after` header, or defaults to 60 s for a rate limit and 30 s for an overload. The step never sleeps.
9. On any other error, mark the breaker and return `{ outcome: { kind: 'failed', reason } }`.

**Tools node** (`packages/agent-runtime/src/loop.ts:173-248`):

1. Read `tool_calls` off the last `AIMessage`. If empty, return `{}` (the routing edge will go to END).
2. For each tool call:
   - Bump `toolCallsMade`; if it exceeds `maxToolCallsPerStep`, return `tool_call_budget_exhausted`.
   - Call `policy.check(skillName, input)`. If the decision is hard-blocked, return `gated_reject`. If it's soft-blocked, await `onGateRequired()`; on `'rejected'`, return `gated_reject`.
   - Execute the skill via `SkillExecutor.execute()`, wrapping any thrown error into `{ error: msg }`.
   - Persist a `ToolCall` row and emit an `AGENT_TOOL_CALL` timeline event.
   - Append a `ToolMessage(tool_call_id, content)` to the message list.
   - If the budget is now exhausted, return `budget_exhausted`.

**Routing**: after the agent node, go to `tools` if the last message had tool calls, else END. After the tools node, go back to `agent` unless an outcome is already set.

The graph is invoked with `recursionLimit: maxIters * 2 + 4` and the run-level abort signal. If the graph ends without an outcome, the last `AIMessage` text is returned as the completed output.

Key properties:
- **Single-process step.** A step runs to completion within one BullMQ job. If the runner crashes, the orchestrator re-dispatches with idempotent inputs.
- **Rate limits return up.** The runtime never sleeps on a 429; it returns to the orchestrator, which enqueues a delayed `orchestrator.rate-limit.resume`.
- **Capability-aware routing.** `CapabilityRouter.resolve()` skips models whose capabilities don't satisfy the agent's needs (tools, vision, longContext, thinking, etc.).
- **Circuit breaker.** Per `(providerId, modelId)` failure ratios open the breaker for 60s, causing the router to skip that pair on subsequent resolves (`packages/llm/src/circuit-breaker.ts`).
- **Policy intercepts tool calls.** Paths are normalised first (`..` resolved) and refused if they leave the workspace. Then the built-in `PATH_RULES` table (`packages/domain/src/path-rules.ts`) applies: `secret` paths (env files, keys, credentials) are hard-blocked; `review` paths (CI, containers, infrastructure, `mergecrew.yaml`, migrations, auth, billing) and the agent's do-not-touch globs escalate to a gate.
- **Skills are sandboxed.** `SkillExecutor` enforces a timeout and a composed abort signal (`packages/skills/src/executor.ts`). Build and shell skills run their commands in the step's sandbox container, not in the runner ([runner isolation](13-runner-isolation.md)).

## Provider integration (LangChain)

Each provider is a thin LangChain `BaseChatModel` constructor in `packages/llm/src/models.ts`:

```ts
switch (cfg.kind) {
  case 'anthropic':  return new ChatAnthropic({ apiKey, model, temperature, maxTokens, thinking? });
  case 'openai':     return new ChatOpenAI({ apiKey, model, temperature, maxTokens });
  case 'bedrock':    return new ChatBedrockConverse({ client: buildBedrockClient(cfg), model, temperature?, maxTokens });
  case 'ollama':     return new ChatOllama({ baseUrl, model, temperature, numPredict });
}
```

Tool specs are passed to LangChain in OpenAI-flavored shape (`{ type: 'function', function: { name, description, parameters } }`); LangChain translates to each provider's native tool format. There is no Mergecrew-specific provider interface — the LangChain `BaseChatModel` is the seam.

The runner builds a fresh `ProviderRegistry` per agent step, so BYOK keys are not retained across requests (`packages/llm/src/registry.ts`). In production the keys come from the API, once per step, through the step's credential ([security § Step credentials](11-security.md#step-credentials)).

A Bedrock provider authenticates with either a Bedrock API key (sent as a bearer token) or an AWS access key pair, always with its own region. `buildBedrockClient()` builds the AWS SDK client itself, with the auth scheme and both identities pinned, so neither LangChain nor the SDK can substitute credentials or tokens from the process environment.

## Capability requirements & routing

Agents declare capability or a concrete `ProviderRef`. If `agent.model` starts with `capability:`, the runtime computes `ModelCapability` from the agent kind; otherwise the value is treated as an override `ProviderRef` written as `<providerKind>/<modelId>` (e.g., `anthropic/claude-sonnet-5-5`, `bedrock/global.amazon.ergo-1.0`). That is how a project runs different agents on different models, such as the coder on Ergo and the reviewer on Sonnet.

`CapabilityRouter.resolve()` (`packages/llm/src/router.ts`) walks `[override, ...profile.preferenceOrder]`. Profile entries name a provider by id (`<providerId>/<modelId>`); an override names it by kind and resolves to the first provider of that kind that declares the model. If none qualifies, the agent falls back to the profile's order. It accepts the first candidate where:

- the provider is registered;
- the model id is in the provider's allowed list;
- the model's declared capabilities satisfy the request (`satisfies()` checks `tools`, `parallelTools`, `vision`, `embedding`, `thinking`, `promptCache`, `responseJsonSchema`, `lowLatency`, `longContext` ≥);
- the circuit breaker is not open for `${providerId}/${modelId}`.

`ModelCapability` is defined in `packages/domain/src/capability.ts`.

## Skill execution context

```ts
// packages/skills/src/types.ts
interface SkillExecutionContext {
  organizationId: string;
  projectId: string;
  runId?: string;
  changesetId?: string;
  agentStepId?: string;
  workspacePath?: string;
  abortSignal: AbortSignal;
  logger: { info; warn; error };
  emit?: (kind: string, payload: Record<string, unknown>) => Promise<void>;
  adapters: { vcs?; deploy?; tracker?; comms? };
  config?: Record<string, unknown>;
}
```

Skills must:
- Validate inputs against `inputSchema` before doing work.
- Return a `SkillResult<O>` with a `brief` summary used for timeline events.
- Respect `abortSignal` — `SkillExecutor` composes the run-level signal with a per-skill timeout.
- Emit at least one timeline event for any side effect.

## Budgets

Three layered budgets enforced by `BudgetTracker` (`packages/agent-runtime/src/budget.ts`):

- **Per-step.** `maxStepsPerRun` (model turns in one step, default 16) and `maxToolCallsPerStep` (tool calls across those turns, default 40). Enforced inside the loop: the step fails with `step_iteration_budget_exhausted` or `tool_call_budget_exhausted`. The default lifecycle sets both explicitly per agent; see [Loop limits](../03-infrastructure/18-multi-agent.md#loop-limits).
- **Per-changeset.** Optional `agent.budget.{tokens,usd}` cap. After every model turn (and every tool call for safety) the tracker is consulted; on exhaustion the loop returns `budget_exhausted`.
- **Per-run / per-org.** Hard ceilings tracked outside the runtime; the orchestrator pauses dispatch when they are reached. A lifecycle [budget profile](../03-infrastructure/18-multi-agent.md#budget-profiles-per-task-budgets) can add a whole-run USD/token cap: each step's tracker gets at most what is left of the run, and a run that reaches the cap stops as failed (`run_budget_exhausted`).

## Observability per step

Each agent step produces:

- **`ModelTurn` rows** — one per LLM call. `recordModelTurn()` receives `{providerId, modelId, usage, latencyMs, usdEstimate}`. `usage` comes from `extractUsage()` in `@mergecrew/llm`: uncached input, output, cache-read and cache-write tokens, kept apart so each is priced at its own rate. The loop builds its model with `promptCaching: true`, so on Anthropic each turn reads the previous turn's prefix from the prompt cache (see [AI abstraction layer § Prompt caching](05-ai-abstraction-layer.md#prompt-caching)).
- **`ToolCall` rows** — one per skill invocation: `{sequence, skillName, input, output, isError, sideEffectClass, startedAt, finishedAt}`.
- **`TimelineEvent`s** — `AGENT_TOOL_CALL` per tool call; agent-step lifecycle events emitted by the runner.
- **Transcript blob** — the message array is captured for replay (object storage).

## Graph profiles: `roster` (default) and `careful` (legacy)

A project's `graphProfile` column selects which orchestration graph the
orchestrator dispatches against:

- **`roster`** (default since #516) — the full 9-agent specialized
  graph: Discovery → PM → Implementation (BackendEngineer + FrontendEngineer)
  → QA → DeployDev (SRE) → Observation (DesignReviewer + Observation +
  BugTriage + DocWriter). QA's `tests_fail` verdict loops back to PM for
  spec revision; the reviewer's `request_changes` loops back to the
  appropriate engineer. New projects boot on this profile.

- **`careful`** (legacy) — the original 3-agent loop: Planner → Coder →
  Reviewer with `request_changes` loop-back to Coder. Kept for
  back-compat; existing projects that booted before #516 still run on
  this profile and continue to work unchanged.

- **`fast`** — single-agent legacy path. V1 behavior.

- **`custom`** — operator-supplied YAML graph in the project's
  `graphYaml` column. Validated against the Graph schema in
  `@mergecrew/domain` on every write.

Operators flip a project between profiles from the Lifecycle page; the
runtime picks the new profile on the next run.

### Migration policy (#528)

When the schema default flipped to `roster` in #516, existing
`careful`-profile projects were intentionally left in place — no
auto-upgrade migration ran. The trade-off (logged in the decision
ticket #528) was option 2: keep `careful` as a legacy profile
alongside `roster`. Pros: zero migration risk and the resolver doesn't
need an alias layer. Cons: doubled maintenance until a future
release decides to auto-upgrade. Operators wanting to move to roster
can flip the profile from Lifecycle settings.

## Replay

A persisted `AgentStep` carries enough context (system prompt + initial input + tool specs + recorded outputs) to re-run offline against a stub model that returns recorded responses, with read-only skills. This makes "what would model X have done?" tractable without re-incurring side effects.
