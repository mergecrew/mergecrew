# Architecture overview

## Component map

The production layout, as `docker-compose.prod.yml` runs it on one host. Edge labels name the Docker network a connection uses. `redis`, `docker-api` and `docker-upstream` are internal-only networks; sandbox containers join none of the stack's networks.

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
        redis[("Redis<br/>password required")]
        policy["docker-policy<br/>sandbox policy"]
        proxy["docker-proxy<br/>restricted Docker API"]
        pg[("Postgres 18<br/>RLS")]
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
```

- **web** is the only service a browser talks to. It is the BFF: NextAuth sessions, server-side rendering and a proxy to the API. It doesn't join the Redis network or hold database credentials.
- **api** owns tenant-aware CRUD, auth, gates, cost tracking, the runner-agent endpoints, and the step-credential exchange that hands the runner its per-step secrets.
- **orchestrator** runs the durable run engine on BullMQ and Postgres, routes each step by the org's runner profile, and signs a credential for every step it dispatches.
- **runner** runs the agent loop for one step at a time per slot. It calls the model, applies tool policy, and runs build and shell work in a sandbox container through the Docker API proxies. It never mounts the Docker socket.
- **docker-policy** is the runner's Docker API endpoint. It checks every sandbox container create and image pull against the sandbox policy, then forwards it ([ADR-0012](../adrs/0012-docker-policy-proxy.md)).
- **docker-proxy** is the only container with the Docker socket. It allows only the API calls the sandbox driver needs, and only from `docker-policy` ([ADR-0011](../adrs/0011-docker-api-proxy.md)).
- **worker-cron** finds due schedules, checks readiness, and runs nightly evals.
- **runner-agent** runs on an org's own machine for bring-your-own runners. It pulls work from the API over HTTPS; nothing connects to it.
- **Postgres** usually runs on the host (Postgres 18 with pgvector, RLS). **Redis** backs BullMQ, pubsub for live updates, and rate-limit counters.

A one-shot `prepare-volumes` service sets data-directory ownership before the others start, and a `migrate` service (its own image) applies migrations during a deploy. See [VM deploy](../03-infrastructure/19-vm-deploy.md).

## Layering

Mergecrew is a layered system. Each layer has a single responsibility and one well-defined interface to the layer below.

| Layer                 | Concern                                                               | Implementation                                                                       |
| --------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **UI**                | rendering, input, real-time view                                      | Next.js 16 (App Router) + Tailwind + lucide-react                                    |
| **BFF**               | session, per-org guarding, SSR data, SSE proxy                        | Next.js route handlers; trust-token exchange with API                                |
| **API**               | tenant-aware CRUD, business rules, gate evaluation, cost tracking     | NestJS modules (`apps/api`)                                                          |
| **Orchestration**     | durable run scheduling, retries, rate-limit pause/resume, idempotency | Custom engine on BullMQ + Postgres (`apps/orchestrator`)                             |
| **Runner**            | execute one agent step; build and shell work in a sandbox container   | BullMQ `runner.step.instance` consumer (`apps/runner`) + `@mergecrew/sandbox-driver` |
| **Agent runtime**     | LangGraph StateGraph: agent node ↔ tools node loop                    | `@mergecrew/agent-runtime` (`packages/agent-runtime/src/loop.ts`)                    |
| **LLM abstraction**   | LangChain `BaseChatModel` factory + capability router                 | `@mergecrew/llm` (`packages/llm`)                                                    |
| **Skill abstraction** | side-effecting capabilities the agent can invoke                      | `@mergecrew/skills` (`packages/skills`)                                              |
| **Adapter layer**     | VCS, deploy, tracker, comms                                           | One package per family under `packages/adapters-*`                                   |

Layers above can call layers below. Below cannot call above (events bubble up via the eventlog; not synchronous).

## Repository layout (monorepo)

```
mergecrew/
  apps/
    web/                  Next.js 16 (App Router)
    api/                  NestJS HTTP + SSE (port 4000)
    orchestrator/         BullMQ workers + custom durable engine
    runner/               BullMQ consumer of `runner.step.instance` (step supervisor)
    runner-agent/         Bring-your-own runner (runs on the org's machine)
    runner-dns/           Optional DNS allowlist resolver for sandbox egress
    worker-cron/          Schedule scanner (enqueues `run.due`)
  packages/
    domain/               Zod-shaped domain types & enums
    llm/                  LangChain BaseChatModel factory + CapabilityRouter
    skills/               Skill SDK + ~25 stock skills
    agent-runtime/        LangGraph StateGraph (agent + tools nodes)
    adapters-vcs/         GitHubProvider, GitLabProvider, GiteaProvider
    adapters-deploy/      github-actions, vercel, netlify, render, fly, railway, aws-direct
    adapters-tracker/     LinearProvider, GitHubIssuesProvider
    adapters-comms/       SlackProvider, EmailProvider (SMTP + Resend)
    db/                   Prisma schema, migrations, RLS, withTenant/withSystem
    sandbox-driver/       docker, kubernetes, fargate, http (runner agent) and process drivers
    eventlog/             Append-only timeline event types & repository
    config-yaml/          mergecrew.yaml parser/validator
  infra/
    aws/                  Terraform sketch (not yet wired up)
    docker/               Dockerfiles for api (+ migrate target), runner, orchestrator, web, worker-cron
    images/               Sandbox workspace images (runner-node, -python, -go, -java, -polyglot)
    sql/                  RLS bootstrap + init scripts
```

## Process model

Mergecrew runs as four backend services plus the web app, each independently scalable:

- `web` — Next.js, stateless, autoscales on request count. Port 3000.
- `api` — NestJS HTTP + SSE, stateless, autoscales on request count. Port 4000.
- `orchestrator` — BullMQ workers (`run.due`, `orchestrator.dispatch`, `orchestrator.gate.resume`, `orchestrator.rate-limit.resume`, `orchestrator.org-cap-wait`, `orchestrator.step-reply`, webhooks, digests) plus the heartbeat sweeper. State lives in Postgres; BullMQ guarantees per-job exclusivity. See `apps/orchestrator/src/main.ts`.
- `runner` — BullMQ consumer of `runner.step.instance` (default `RUNNER_CONCURRENCY=4`). The only process that holds an LLM client and a per-run git workspace. In production it holds no KMS key and no GitHub App key: it gets each step's secrets from the API. See `apps/runner/src/main.ts` and [runner isolation](13-runner-isolation.md).
- `worker-cron` — Polls `Schedule` rows on an interval (`WORKER_CRON_TICK_MS`, default 60s), runs the [run readiness](06-workflow-engine.md#run-readiness) check, and enqueues `run.due` jobs when a project's cron is due and the project can run. See `apps/worker-cron/src/main.ts`.

## Data flow: a run, end to end

```mermaid
sequenceDiagram
    autonumber
    participant Cron as worker-cron
    participant Orch as orchestrator
    participant Run as runner
    participant API as api
    participant LLM as LLM provider
    participant Sbx as sandbox
    participant Bus as Redis pubsub → SSE

    Cron->>Cron: readiness check passes
    Cron->>Orch: enqueue run.due
    Orch->>Orch: create run, sign step credential
    Orch->>Run: runner.step.instance
    Run->>API: exchange credential for step secrets
    API-->>Run: LLM keys, repo-scoped GitHub token
    loop until no tool calls, or a budget or loop limit
        Run->>LLM: model call
        LLM-->>Run: reply + usage
        Run->>Sbx: build and test commands
    end
    Run->>Orch: orchestrator.step-reply
    Orch->>Orch: persist state, pick next step
    Orch->>Bus: timeline events
    Note over Orch,Run: rate_limited → delayed resume<br/>gated_reject → wait for a human
```

1. `worker-cron` finds a due `Schedule`, checks that the project can run ([run readiness](06-workflow-engine.md#run-readiness)), and enqueues `run.due` with `{organizationId, projectId}`. **Run now** goes through the same check in the API.
2. The orchestrator's `run.due` worker creates a `DailyRun` + initial `WorkflowRun` and dispatches the first agent step. For the built-in runner that is a `runner.step.instance` job carrying a credential signed for that step; for a bring-your-own runner the step also goes on the org's agent queue.
3. `runner` picks up the job, trades the credential with the API for the step's secrets, sets up the git workspace, starts a sandbox and calls `runAgentStep()` from `@mergecrew/agent-runtime`. This builds a LangGraph `StateGraph` with two nodes:
   - **agent node**: resolves a `(provider, model)` via `CapabilityRouter`, builds a LangChain `BaseChatModel` (`ChatAnthropic` / `ChatOpenAI` / `ChatBedrockConverse` / `ChatOllama`), binds the agent's tools, and invokes it.
   - **tools node**: validates each tool call against `PolicyEngine`, executes the matching skill via `SkillExecutor` (build and shell commands run in the sandbox), appends a `ToolMessage` for the model.
4. On step completion, the runner removes the sandbox and enqueues a reply on `orchestrator.step-reply` with the outcome.
5. The orchestrator persists the new state, evaluates which step(s) come next, and dispatches them.
6. SSE clients receive timeline events through Redis pubsub (`@mergecrew/eventlog`).
7. On `rate_limited`, the agent runtime returns up to the orchestrator, which enqueues a delayed job on `orchestrator.rate-limit.resume`. Runners stay free to serve other tenants.
8. On `gated_reject`, the orchestrator persists a `gate_wait` row and stops dispatching this branch until a human approval (or rejection) arrives.
9. When all changesets reach the deploy stage, the day's digest is assembled.

## Why a custom durable engine

The orchestrator must be **durable** because runs span hours, processes restart, rate-limit pauses can be 30+ minutes, and human gates can be days. We picked a custom engine on BullMQ + Postgres because the workflow set is small and stable, and Temporal's operational footprint isn't justified yet. See `docs/02-architecture/06-workflow-engine.md`.

## Why NestJS

- Module boundaries map cleanly onto the layering above (one Nest module per concern).
- Built-in DI suits adapter-pattern code (LLM provider configs, VCS/deploy/tracker/comms adapters).
- The same TypeScript domain code is shared by all four backend apps via workspace packages.
- It's a familiar idiom for the TypeScript backend community, lowering contributor ramp-up.

## Why Next.js (App Router)

- Server Components fit data-heavy view surfaces (timeline, digest, run detail).
- Route handlers serve as a tidy BFF; the browser never talks to the NestJS API directly.
- SSE has a clean implementation in route handlers.
- The mobile-first read paths render reasonably on edge runtimes.

## Why LangGraph + LangChain

- LangChain's provider integrations (`@langchain/anthropic`, `@langchain/openai`, `@langchain/aws`, `@langchain/ollama`) absorb the per-provider API drift.
- LangGraph's `StateGraph` gives us a typed, restartable agent loop without writing one ourselves; the agent ↔ tools cycle is two nodes plus conditional edges (`packages/agent-runtime/src/loop.ts:261-267`).
- Standard `usage_metadata` on `AIMessage` makes per-call cost accounting uniform across providers.
- We do not use LangGraph for run-level durability; that's the orchestrator's job.

## Cross-cutting concerns

- **Tenancy**: every record carries `organization_id`. Postgres RLS enforces isolation. `withTenant(orgId, fn)` and `withSystem(fn)` in `@mergecrew/db` set the connection's `app.org_id` GUC. See `docs/02-architecture/03-multi-tenancy.md`.
- **Auth**: NextAuth on the BFF; the BFF exchanges an authenticated email for a JWT at the API using a shared `BFF_TRUST_TOKEN` header (`apps/api/src/modules/auth/auth.controller.ts:18`).
- **Secrets**: BYOK provider keys are stored per-tenant in Postgres, envelope-encrypted with `KMS_MASTER_KEY`. They are never logged and never returned in API responses. The API, orchestrator and worker-cron hold the KMS key; the runner gets only the current step's secrets, through a step credential ([security § Credential map](11-security.md#credential-map)).
- **Readiness and spend**: one [run readiness](06-workflow-engine.md#run-readiness) check decides whether a run may start; the org's monthly spend limit (on by default) and the per-run cap stop runs that would overspend.
- **Cost ledger**: every model call writes a `ModelTurn` row with input/output/cache tokens, latency, and `usdEstimate` from `priceFor()` (`packages/llm/src/pricing.ts`).
- **Eventlog**: append-only `timeline_events` table; the canonical source of "what happened." Streamed to SSE clients via Redis pubsub.
