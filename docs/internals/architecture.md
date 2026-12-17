# Architecture

How Mergecrew is put together: the services, the packages they share, and what happens between "a run is due" and "a human promotes the result". This page is for contributors. If you want to run Mergecrew, start with [getting started](../getting-started.md); for the vocabulary (run, changeset, lifecycle, digest), see [concepts](../concepts.md).

Mergecrew is a TypeScript monorepo (pnpm workspaces). The backend is NestJS plus a few plain Node workers, the frontend is Next.js, state lives in Postgres, and Redis carries the queues and live updates.

## Services

Each service is an app under [`apps/`](../../apps/). In production they run as containers from [`docker-compose.prod.yml`](../../docker-compose.prod.yml).

| Service           | What it does                                                                                                                                                                                                                    | Code                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **web**           | The only thing a browser talks to. A Next.js app that is also the BFF: it holds the session, renders pages on the server, and proxies `/api/v1/*` to the API. It has no database or Redis access.                               | [`apps/web`](../../apps/web/)                                        |
| **api**           | NestJS HTTP API and SSE streams. Tenant-aware CRUD, auth, approvals, cost reports, inbound webhooks, the runner-agent endpoints, and the step-credential exchange that hands the runner its per-step secrets.                   | [`apps/api`](../../apps/api/)                                        |
| **orchestrator**  | The durable run engine. BullMQ workers that start runs, dispatch agent steps, react to step results, pause and resume runs, and send digests. No inbound HTTP apart from health and metrics.                                    | [`apps/orchestrator`](../../apps/orchestrator/)                      |
| **runner**        | Runs one agent step per slot: calls the model, applies tool policy, and runs build and shell commands in a sandbox container. Opens PRs and triggers dev deploys.                                                               | [`apps/runner`](../../apps/runner/)                                  |
| **worker-cron**   | A timer loop. Finds due schedules, checks readiness, queues runs, and runs the periodic jobs: digests, the stuck-run watchdog, nightly evals, audit-log retention, metrics rollups, SLO checks and the issue-backlog reconcile. | [`apps/worker-cron`](../../apps/worker-cron/)                        |
| **docker-policy** | The runner's only Docker endpoint. Checks every sandbox container create and image pull against the sandbox policy, then forwards it.                                                                                           | [`apps/docker-policy-proxy`](../../apps/docker-policy-proxy/)        |
| **docker-proxy**  | An off-the-shelf socket proxy, the only container that mounts the Docker socket. Allows only the API calls the sandbox driver needs.                                                                                            | config in [`docker-compose.prod.yml`](../../docker-compose.prod.yml) |
| **runner-agent**  | Runs on an org's own machine (or in its cloud account) for bring-your-own runners. Pulls work from the API over HTTPS; nothing connects to it.                                                                                  | [`apps/runner-agent`](../../apps/runner-agent/)                      |

Sandbox networking: [`apps/runner-egress-proxy`](../../apps/runner-egress-proxy/), a forward proxy and the only way out of the internal sandbox network; it checks each command's signed host list ([Runners](../runners.md#network-egress)). [`apps/runner-dns`](../../apps/runner-dns/), a DNS resolver that only answers allowlisted names, is for the deprecated host-managed egress network. Test harnesses live next to them: [`apps/e2e-loop`](../../apps/e2e-loop/) (full loop against a stub agent), [`apps/dogfood-smoke`](../../apps/dogfood-smoke/) (VCS and deploy adapters against a real repo) and [`apps/eval-runner`](../../apps/eval-runner/) (see [evals](../evals.md)).

## Component map

The production layout on one host. Edge labels name the Docker network a connection uses. `redis`, `docker-api` and `docker-upstream` are internal-only networks. Sandbox containers join none of the stack's networks.

```mermaid
flowchart LR
    browser([Browser]) -->|HTTPS| web
    agent["runner-agent<br/>(org's own machine)"] -->|HTTPS long-poll| api

    subgraph host["Host: docker-compose.prod.yml"]
        web["web<br/>Next.js BFF"]
        api["api<br/>NestJS"]
        orch[orchestrator]
        cron[worker-cron]
        runner["runner<br/>step supervisor"]
        redis[("Redis")]
        policy["docker-policy"]
        proxy["docker-proxy"]
        pg[("Postgres<br/>RLS")]
        daemon["Docker daemon"]
        sandbox["sandbox containers<br/>one per step"]
    end

    web -->|internal| api
    api -->|redis| redis
    orch -->|redis| redis
    cron -->|redis| redis
    runner -->|redis| redis
    api --> pg
    orch --> pg
    cron --> pg
    runner --> pg
    runner -->|internal: step credentials| api
    runner -->|docker-api| policy
    policy -->|docker-upstream| proxy
    proxy -->|socket| daemon
    daemon --> sandbox
    runner -->|HTTPS| ext["LLM providers, GitHub,<br/>deploy targets"]
    api -->|HTTPS| ext
```

Postgres usually runs on the host. A one-shot `migrate` container applies migrations during a deploy; see [self-hosting](../self-hosting.md).

## Packages

Shared code lives in [`packages/`](../../packages/). Apps depend on packages, never the other way round.

| Package                                                                                                                                                                                                          | What's in it                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`domain`](../../packages/domain/)                                                                                                                                                                               | Zod types and pure logic shared everywhere: lifecycle schema, run readiness, path rules, agent tool policy, budget profiles, timeline event types, roles.               |
| [`db`](../../packages/db/)                                                                                                                                                                                       | Prisma schema and migrations, `withTenant` / `withSystem`, step credentials and dispatch helpers, readiness and spend-limit queries. See [data model](./data-model.md). |
| [`eventlog`](../../packages/eventlog/)                                                                                                                                                                           | Writes timeline events and publishes them on Redis pubsub.                                                                                                              |
| [`agent-runtime`](../../packages/agent-runtime/)                                                                                                                                                                 | The agent loop (LangGraph), the policy engine and budget tracking.                                                                                                      |
| [`llm`](../../packages/llm/)                                                                                                                                                                                     | Builds LangChain chat models per provider, the capability router, circuit breaker, model catalog, pricing and prompt caching.                                           |
| [`skills`](../../packages/skills/)                                                                                                                                                                               | The Skill SDK, the stock skills, the skill executor, the egress check and the secret scanner.                                                                           |
| [`sandbox-driver`](../../packages/sandbox-driver/)                                                                                                                                                               | The `SandboxDriver` interface and its drivers: docker, kubernetes, fargate, http (for runner agents) and process (local development only).                              |
| [`adapters-vcs`](../../packages/adapters-vcs/), [`adapters-deploy`](../../packages/adapters-deploy/), [`adapters-tracker`](../../packages/adapters-tracker/), [`adapters-comms`](../../packages/adapters-comms/) | One package per family of external system. See [Adapters](#adapters).                                                                                                   |
| [`config-yaml`](../../packages/config-yaml/)                                                                                                                                                                     | Parses, merges and edits `mergecrew.yaml`.                                                                                                                              |
| [`net`](../../packages/net/)                                                                                                                                                                                     | Outbound fetch that refuses private, loopback and metadata addresses and pins the vetted IP.                                                                            |
| [`inception`](../../packages/inception/)                                                                                                                                                                         | Detects a repo's stack and drafts its first `mergecrew.yaml`.                                                                                                           |
| [`transcript-store`](../../packages/transcript-store/)                                                                                                                                                           | Saves step transcripts to a local directory or S3-compatible storage.                                                                                                   |
| [`telemetry`](../../packages/telemetry/)                                                                                                                                                                         | Anonymous install telemetry events.                                                                                                                                     |
| [`eval-fixtures`](../../packages/eval-fixtures/)                                                                                                                                                                 | Fixture loading and snapshot comparison for evals.                                                                                                                      |
| [`sdk-ts`](../../packages/sdk-ts/)                                                                                                                                                                               | The TypeScript API client.                                                                                                                                              |

## A run, end to end

```mermaid
sequenceDiagram
    autonumber
    participant T as worker-cron or Run now (api)
    participant O as orchestrator
    participant R as runner
    participant A as api
    participant L as LLM provider
    participant S as sandbox
    participant G as GitHub + deploy target

    T->>T: readiness check passes
    T->>O: run.due
    O->>O: create run, start first workflow
    O->>R: runner.step.instance (signed step credential)
    R->>A: trade credential for step secrets
    A-->>R: LLM keys, repo-scoped GitHub token
    loop agent loop
        R->>L: model call
        R->>S: build and test commands
    end
    R->>G: push branch, open PR, trigger dev deploy
    R->>O: orchestrator.step-reply
    O->>O: record outcome, dispatch next step
    Note over O,R: repeat for each agent in the lifecycle
    T->>O: digest.dispatch at end of working hours
    Note over A,G: a human promotes from the digest
```

1. **Trigger.** `worker-cron` checks enabled schedules every minute (`WORKER_CRON_TICK_MS`). **Run now** goes through the API instead. Both call the same readiness check ([`packages/domain/src/run-readiness.ts`](../../packages/domain/src/run-readiness.ts)): runs paused, no runner profile, no usable LLM provider, monthly spend limit reached, no repo, no dev target, no lifecycle. A project that isn't ready is skipped (schedule) or refused with `409 RUN_NOT_READY` (Run now). A schedule also waits while the project's previous run is still active. See [guardrails](../guardrails.md) for the spend checks.
2. **Run starts.** The orchestrator's `run.due` worker syncs the lifecycle from the repo's `mergecrew.yaml`, creates the `DailyRun` (or flips the one Run now pre-created to `running`), and starts the first workflow.
3. **Dispatch.** For each agent in the workflow, the orchestrator inserts an `agent_steps` row, checks the org's concurrency cap, and routes the step by the org's runner profile. It signs a short-lived step credential into the job. See [Workflow engine](#workflow-engine).
4. **Step.** The runner trades the credential with the API for the step's secrets, clones or updates the run's workspace (`/var/mergecrew/work/<run id>/`, shared by every step of the run), starts a sandbox, and runs the [agent loop](#agent-runtime).
5. **PR and dev deploy.** After a coding step the runner scans the PR body for secrets, pushes the `mergecrew/…` branch and opens a draft PR. A reviewer's verdict is posted as a real PR review, and an approval marks the PR ready. Then the project's dev deploy target is triggered, either straight after the coding step or after the lifecycle's SRE step if it has one. A diff that touches CI, container or infrastructure files waits for a human instead. Risk scoring and auto-promote rules run here too.
6. **Reply.** The runner removes the sandbox and replies on `orchestrator.step-reply`. The orchestrator records the outcome, emits timeline events, and dispatches the next step or workflow. When every workflow is done, the run ends `done`, `failed` or `cancelled`, and the workspace is deleted through `runner.workspace-cleanup`.
7. **Digest.** At the end of the project's working hours, `worker-cron` queues `digest.dispatch`; the orchestrator sends it to Slack and email when those are configured. The digest is also the project page in the web app.
8. **Approval.** A user with role `operator` or higher runs Build release. It cherry-picks the approved, merged changesets onto the release branch and then pushes, dispatches a workflow or pushes a tag, depending on the project's promotion strategy ([`apps/api/src/modules/project/promote.service.ts`](../../apps/api/src/modules/project/promote.service.ts)). When the run completes, each included changeset becomes `promoted` and gets a `CHANGESET_PROMOTED` event; nothing else sets that status except an auto-promote rule. An admin can roll back a `promoted` changeset, which opens a revert PR and marks it `rolled_back`. Promote and defer decisions from the Digests page or Slack are only recorded.

## Agent runtime

One agent step is one call to `runAgentStep()` in [`packages/agent-runtime/src/loop.ts`](../../packages/agent-runtime/src/loop.ts). It is a LangGraph `StateGraph` with two nodes. LangGraph is used only for the loop inside a step; run-level durability is the orchestrator's job.

```mermaid
stateDiagram-v2
    [*] --> agent
    agent --> tools: reply has tool calls
    agent --> agent: reply cut off, ask to continue
    tools --> agent: tool results appended
    agent --> [*]: no tool calls (done)
    agent --> [*]: turn limit, budget, rate limit, error
    tools --> [*]: tool-call limit, budget, gate
```

- **Agent node.** Picks a model with the capability router, builds a LangChain chat model with the agent's tools bound, calls it, records the turn's tokens and cost, and checks the budget. A reply cut off at the output limit is never run as-is: its tool calls get an error asking the model to resend, and text replies are continued.
- **Tools node.** Runs each tool call through the policy engine ([`policy.ts`](../../packages/agent-runtime/src/policy.ts)): paths are normalised and checked against the built-in path rules and the agent's `do_not_touch` globs. A hard block rejects the call. A soft block creates an approval request and ends the step; the orchestrator pauses the run and re-dispatches the step after a human decides. Allowed calls go to the `SkillExecutor`, and every call is stored as a `tool_calls` row and an `AGENT_TOOL_CALL` event.
- **Limits.** Turns per step (`maxStepsPerRun`) and tool calls per step (`maxToolCallsPerStep`) are set per agent in the lifecycle. Every step is warned at 85% of its tool calls and again with 10 left to stop exploring and answer (a step that can commit: commit what it has). When a turn's calls run past the budget, the calls not run are refused and the model gets one more turn, without tool use, for its final answer; a tool call or an empty reply in that turn fails the step with `tool_call_budget_exhausted` (event `AGENT_TOOL_CALL_LIMIT_REACHED`). A code-writing step that answers but left work uncommitted is saved as unfinished, as at the turn limit. Token and USD budgets per step, per agent across a run, and per run are tracked by [`budget.ts`](../../packages/agent-runtime/src/budget.ts). The org's monthly spend limit is checked before every model call.
- **Context trimming.** Old results of re-runnable read tools are cleared once the context passes the agent's `contextTrim.trigger`. Claude models with context editing (Anthropic API, Bedrock) get a `clear_tool_uses` edit in the request ([`context-editing.ts`](../../packages/llm/src/context-editing.ts)) with every other tool in `exclude_tools`, and the history is sent unchanged, so thinking blocks stay valid. Other models get the client-side version ([`context-trim.ts`](../../packages/agent-runtime/src/context-trim.ts)): old results are sent as short stubs, in rare, large clears so the prompt cache survives, and assistant turns after a cleared result go without their reasoning blocks. Transcripts and `tool_calls` rows keep the full output. Clears emit `AGENT_CONTEXT_TRIMMED`.
- **Rate limits return up.** A 429 or overload never sleeps in the runner. The step returns `rate_limited` with a retry time and the orchestrator schedules the resume.
- **Which tools an agent gets** depends on its kind, defined once in [`packages/domain/src/agent-tool-policy.ts`](../../packages/domain/src/agent-tool-policy.ts) and used by both the runtime and lifecycle validation.

**LLM router.** [`packages/llm`](../../packages/llm/) has no provider interface of its own: LangChain's `BaseChatModel` is the seam (`ChatAnthropic`, `ChatOpenAI`, `ChatBedrockConverse`, `ChatOllama`, built in [`models.ts`](../../packages/llm/src/models.ts)). `CapabilityRouter` ([`router.ts`](../../packages/llm/src/router.ts)) walks the agent's model override, then the org's LLM profile preference order, and takes the first model whose provider is registered, which is in the provider's model list, which has the capabilities the agent needs (tools, vision, context length…) and whose circuit breaker is closed. The breaker opens a provider/model pair for a minute after a 25% failure rate over at least ten calls in a minute. A fresh provider registry is built per step, so keys don't outlive the step. Every call is priced from the model price table and written to `llm_invocations`, the ledger every spend figure and limit reads. Provider setup is in [LLM providers](../llm-providers.md).

## Workflow engine

The orchestrator ([`apps/orchestrator/src/orchestrator.ts`](../../apps/orchestrator/src/orchestrator.ts)) is a small durable engine on Postgres and BullMQ. Rate-limit pauses last minutes, human gates can last days, and processes restart in between, so every state change is written to Postgres first. BullMQ only moves work around. A `DailyRun` contains `WorkflowRun`s (one per lifecycle node), which contain `AgentStep`s.

The engine is event-driven. There is no polling loop: each queue's worker handles one kind of event.

| Queue                                             | Producer → consumer                       | Purpose                                                                                                                   |
| ------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `run.due`                                         | worker-cron, api → orchestrator           | Start a run.                                                                                                              |
| `runner.step.instance`                            | orchestrator → runner                     | Run one agent step.                                                                                                       |
| `orchestrator.step-reply`                         | runner → orchestrator                     | A step's outcome: `completed`, `failed`, `rate_limited`, `gate_pending`, `gated_reject`, `cancelled`, `budget_exhausted`. |
| `orchestrator.rate-limit.resume`                  | orchestrator (delayed job) → orchestrator | Wake a run paused on a provider rate limit.                                                                               |
| `orchestrator.gate.resume`                        | api → orchestrator                        | A human resolved an approval.                                                                                             |
| `orchestrator.org-cap-wait`                       | orchestrator → orchestrator               | Retry a dispatch that hit the org's concurrency cap.                                                                      |
| `orchestrator.dispatch`                           | (none)                                    | Legacy. Nothing enqueues here any more; leftover jobs are logged and dropped.                                             |
| `runner.workspace-cleanup`                        | orchestrator, api → runner                | Delete a finished run's workspace.                                                                                        |
| `webhook.inbound`                                 | api → orchestrator                        | Verified GitHub, Linear, Sentry and Slack webhooks.                                                                       |
| `github.issues`                                   | worker-cron, orchestrator → orchestrator  | Issues-as-backlog reconcile and run comments.                                                                             |
| `digest.dispatch`, `digest.slack`, `digest.email` | worker-cron → orchestrator                | End-of-day digests.                                                                                                       |
| `webhook.fanout`, `webhook.outbound`              | every event → orchestrator                | Deliver timeline events to an org's outbound webhooks.                                                                    |

**Runner profiles and queues.** Each org picks where steps run ([runners](../runners.md)). For the built-in runner (`instance_builtin`, trusted orgs only) the step goes on `runner.step.instance`. For bring-your-own profiles (`agent`, `fargate_byo`, `github_actions`) it goes on the same queue with an executor marker, and a claim goes on the org's own Redis list, `runner-agent:queue:<orgId>`, which the API serves to that org's agents through a long poll. The supervisor keeps the agent loop and sends each sandbox operation to the agent. With profile `none` the step fails at dispatch. See [ADR-0005](../adrs/0005-per-profile-queues.md) and [ADR-0009](../adrs/0009-byo-agent-as-remote-sandbox-driver.md).

**Durability.**

- **Runner crash.** The runner writes `agent_steps.heartbeat_at` while a step runs. The heartbeat sweeper ([`heartbeat-sweeper.ts`](../../apps/orchestrator/src/heartbeat-sweeper.ts)) re-dispatches a built-in step whose heartbeat is stale, with backoff, and fails it as `runner_dead` after the last attempt.
- **Stale runners can't write.** Every dispatch bumps `agent_steps.credential_generation`, and every write a runner makes about the step is conditional on its generation still being current ([`packages/db/src/step-dispatch.ts`](../../packages/db/src/step-dispatch.ts)). A slow runner whose step was re-dispatched changes nothing and stops at its next write.
- **Orchestrator crash.** State is in Postgres and the queues. A restarted orchestrator re-attaches to the queues and carries on. It runs as a single process.
- **Stuck runs.** `worker-cron`'s stuck-run watchdog ([`stuck-run-watchdog.ts`](../../apps/worker-cron/src/stuck-run-watchdog.ts)) fails runs still `running` past a time limit (`STUCK_RUN_RUNNING_MS`) and rate-limit pauses whose wake-up was missed.

**Pauses.** A `rate_limited` reply writes a `run_pauses` row (`kind = rate_limit`), sets the run to `paused_rate_limit`, and adds a delayed job at `now + retry-after + jitter`. A gate writes an `approval_requests` row and a `run_pauses` row (`kind = gate`), and the step replies `gate_pending`, which sets the run to `paused_gate`. When a user decides, the API queues `orchestrator.gate.resume`. In both cases the resume flips the run back to `running` and re-dispatches the same step.

**Cancellation.** The API publishes on the `mergecrew:run-cancel` Redis channel. Runners abort in-flight steps of that run, and the orchestrator drops queued ones.

**Fairness.** Before dispatching, the orchestrator counts the org's pending and running steps and defers the dispatch at the org's cap. Each runner also limits how many bring-your-own steps one org may hold and keeps a slot for built-in steps.

## Adapters

External systems sit behind one interface per family. The runner and API pick an implementation by id.

| Family  | Interface                                                                                                                                                                                                        | Implementations                                                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| VCS     | `VcsProvider` in [`adapters-vcs/src/types.ts`](../../packages/adapters-vcs/src/types.ts): clone, branch, commit, push, PRs, reviews, merge, revert, installation tokens, workflow dispatch, webhook verification | GitHub (wired into the app). GitLab and Gitea implementations exist and pass the conformance tests but aren't selectable yet. |
| Deploy  | `DeployProvider` in [`adapters-deploy/src/types.ts`](../../packages/adapters-deploy/src/types.ts): `triggerDeploy`, `getStatus`, `awaitCompletion`, `resolveUrlForRef`, `fetchLogs`, `rollbackProduction`        | `github-actions`, `vercel`, `netlify`, `render`, `aws-direct`, `external-ci` (`fly` and `railway` exist but runs don't use them) |
| Tracker | `TrackerProvider` in [`adapters-tracker/src/types.ts`](../../packages/adapters-tracker/src/types.ts): list, create and comment on issues                                                                         | GitHub Issues. A Linear implementation exists but isn't selectable or used by runs yet.                                          |
| Comms   | `CommsProvider` in [`adapters-comms/src/types.ts`](../../packages/adapters-comms/src/types.ts): Slack posts and email                                                                                            | Slack (org alerts and digests), email (SMTP or Resend). Agents only get email.                                                   |

Deploys carry a `correlationId` so a retried trigger can find the run it already started. Mergecrew is a GitHub App, not an OAuth app: installation tokens are minted on demand, scoped to one repo, and never stored.

**Adding an adapter.** Implement the interface in a new file, add its id to the `id` union, and add a test that uses the family's conformance helpers (`test/conformance.ts` in the package). Copy an existing test: `github.test.ts` for VCS, `render.test.ts` for a deploy adapter that calls a REST API with `fetch`.

## Skill SDK

Skills are the only way an agent acts on the world. A skill is one object ([`packages/skills/src/types.ts`](../../packages/skills/src/types.ts)) with a dotted name, a description shown to the model, a JSON Schema for its input, a side-effect class (`read`, `write_workspace`, `write_external`, `irreversible`), a list of capabilities, a timeout and an `execute(input, ctx)` function. The context carries the tenant ids, the workspace path, an abort signal, a logger and the injected adapters. Skills don't import the database or queues.

There are two ways to add one:

- **HTTP skill in `mergecrew.yaml`.** Declare a name, schema, side-effect class and HTTPS endpoint. The runner POSTs `{ "input": … }` to it with `x-mergecrew-org-id`, `x-mergecrew-project-id` and `x-mergecrew-run-id` headers, after checking the host against the project's egress allowlist ([`http-skill.ts`](../../packages/skills/src/http-skill.ts)). Names can't reuse a built-in skill or the `repo.`, `build.`, `deploy.`, `tracker.` and `web.` prefixes. There's no auth yet: `authRef` still parses, but validation warns about it and a skill that sets it fails when called instead of sending the request without credentials.
- **Stock skill in code.** Add it to an area file under [`packages/skills/src/stock/`](../../packages/skills/src/stock/). The catalog ([`catalog.ts`](../../packages/skills/src/catalog.ts)) collects them, and [`test/conformance.test.ts`](../../packages/skills/test/conformance.test.ts) checks every stock skill's name, schema, side-effect class and capabilities on each CI run. A skill runs can't serve yet stays out of the catalog and is listed in `UNSUPPORTED_STOCK_SKILLS` ([`agent-tool-policy.ts`](../../packages/domain/src/agent-tool-policy.ts)), so a lifecycle that binds it gets a warning: today that's `slack.post`, since agents have no Slack connection.

## API surface

The API is REST over JSON under `/v1`. Almost everything is scoped to an org: `/v1/orgs/:slug/...`, with projects at `/v1/orgs/:slug/projects/:projectSlug/...`. Errors share one shape:

```json
{ "error": { "code": "RUN_NOT_READY", "message": "…", "details": {} } }
```

Callers authenticate with `Authorization: Bearer <token>`: a session JWT (the web app adds it from the session cookie) or an API key. The runner, runner agents and webhook senders use their own routes and credentials. See [security](./security.md#authentication).

The OpenAPI document is generated from the NestJS controllers, served at `/v1/openapi.json`, and committed at [`docs/openapi.json`](../openapi.json); CI fails if the committed copy is stale (`pnpm --filter @mergecrew/api openapi:export`). Two clients track it: [`packages/sdk-ts`](../../packages/sdk-ts/) (typed client generated from the snapshot, plus outbound-webhook signature verification) and [`sdks/python`](../../sdks/python/).

## Realtime timeline

Every meaningful change is a timeline event ([event types](../../packages/domain/src/events.ts)). `Eventlog.emit()` in [`packages/eventlog`](../../packages/eventlog/src/eventlog.ts) does three things in order:

1. inserts a row into `timeline_events` (inside `withTenant`), which is the durable record;
2. publishes the event on Redis pubsub, on `run:<runId>` and `project:<projectId>`;
3. hands it to the outbound-webhook fanout (best effort).

The API serves two SSE streams:

- `GET …/runs/:runId/timeline/stream` ([`timeline-sse.controller.ts`](../../apps/api/src/modules/run/timeline-sse.controller.ts)) first replays the run's stored events after `Last-Event-ID` (header or `?lastEventId=`), then forwards live events from `run:<runId>`. Each SSE `id` is the event's id, so a browser that reconnects resumes where it left off.
- `GET …/projects/:projectSlug/live/stream` ([`live.controller.ts`](../../apps/api/src/modules/run/live.controller.ts)) forwards a trimmed view of `project:<projectId>` for the Live page, which re-reads a snapshot on every connect instead of replaying.

Both send a heartbeat every 15 seconds and check that the run or project belongs to the caller's org before subscribing, because Redis channels have no RLS. The browser connects with `EventSource` through the web app's `/api/v1` proxy, which forwards `Last-Event-ID`. Replay and live views render the same events, so yesterday's run looks the same as today's.

## Further reading

- [Data model](./data-model.md): entities, tenancy and the event log.
- [Security](./security.md): threat model, credentials and runner isolation.
- [Development](../development.md): running the stack and tests locally.
- [ADRs](../adrs/): why the system has this shape.
