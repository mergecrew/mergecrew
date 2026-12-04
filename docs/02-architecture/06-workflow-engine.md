# Workflow engine

The orchestrator coordinates DailyRuns, WorkflowRuns, and AgentSteps. It is the durable spine that survives crashes and rate-limit pauses.

## Requirements

- **Durable.** Persist every state transition; resume cleanly after process restart.
- **Long-lived.** A single DailyRun can span 12+ hours.
- **Pausable.** Rate-limit waits (minutes) and human gates (hours/days) are first-class.
- **Idempotent dispatch.** Re-dispatching a step due to retry must not double-execute side effects.
- **Multi-tenant fair.** Tenant A's slow run does not delay tenant B's fast run.
- **Observable.** Every transition emits a TimelineEvent.

## Implementation: custom durable engine on Postgres + BullMQ

Mergecrew runs a custom durable engine on Postgres + BullMQ — not Temporal. Reasoning:

- Temporal adds an operational footprint (a cluster, a UI, separate auth, another thing to monitor).
- Mergecrew's workflow set is small and stable enough that a hand-rolled state machine on Postgres is straightforward and well-bounded.
- Switching to Temporal later is feasible because the public surface (`OrchestratorClient`) is the same. See "Migration path to Temporal" below.

## State stores

- **`daily_runs.status`** — canonical run state via the `daily_run_status` enum (`pending` | `running` | `paused_rate_limit` | `paused_gate` | `done` | `failed` | `cancelled`).
- **`workflow_runs`** and **`agent_steps`** — per-workflow and per-step status, attempt counters, started/finished timestamps.
- **BullMQ queues (Redis)** — work distribution: `run.due`, `orchestrator.dispatch`, `orchestrator.rate-limit.resume`, `orchestrator.gate.resume`, `orchestrator.org-cap-wait`, `orchestrator.step-reply`, `runner.step.instance` (built-in runner), `webhook.inbound`. Steps for bring-your-own runners also go on a per-org agent queue, `runner-agent:queue:<orgId>` ([ADR-0005](../adrs/0005-per-profile-queues.md)).
- **`run_pauses`** — one row per pause, distinguished by `kind` (`rate_limit` | `gate`). Rate-limit rows carry `wake_at`; gate rows carry `approval_request_id`.
- **`timeline_events`** — append-only log; the source of truth for "what happened."

## State machine semantics

A `DailyRun` is a graph of `WorkflowRun`s, themselves graphs of `AgentStep`s. The orchestrator reasons in terms of:

- A run has a set of **active fronts** — the leaves it's currently advancing.
- Each front is one of:
  - `step_in_flight(step_id)` — dispatched to a runner, awaiting outcome.
  - `step_pending(step_id)` — ready to dispatch, waiting on a runner slot.
  - `gate_pending(approval_request_id)` — awaiting a human decision.
  - `rate_limit_pending(step_id, wake_at)` — paused on a `run_pauses(kind='rate_limit')` row.
- Step outcomes are received via the `orchestrator.step-reply` queue.

## Dispatch loop

The orchestrator at `apps/orchestrator/src/orchestrator.ts` is event-driven, not a polling loop:

- `handleRunDue` — a `run.due` job fires (from cron or manual trigger, both of which passed the [run readiness](#run-readiness) check); the orchestrator finds the project's latest lifecycle, creates a `daily_runs` row in `running`, emits `RUN_STARTED`, and starts the first workflow.
- `startWorkflow` → `dispatchAgentStep` — for each agent in the workflow, the orchestrator inserts a pending `agent_steps` row and enqueues a `runner.step.instance` job. The job carries a step credential the orchestrator signs for that step, which the runner trades with the API for the step's secrets ([security § Step credentials](11-security.md#step-credentials)).
- `onStepReply` — runners push outcomes onto `orchestrator.step-reply`. Outcomes are typed: `completed`, `failed`, `rate_limited`, `gated_reject`, `cancelled`, `budget_exhausted`. Each outcome updates the step row, emits a `TimelineEvent`, and (for terminal outcomes) calls `maybeAdvanceWorkflow` to either fan out to the next workflow or complete the run. Two exceptions: a `budget_exhausted` outcome whose reason starts with `run_budget_exhausted` (a [budget profile](../03-infrastructure/18-multi-agent.md#budget-profiles-per-task-budgets) whole-run cap) fails the run instead of advancing it, and in graph profiles an approving reviewer first hands off to the workflow's [specialist reviewers](../03-infrastructure/18-multi-agent.md#specialist-reviewers-conditional-agents).
- **How a run ends.** When a workflow's steps are all terminal, the workflow run ends `failed` if a required step failed, `cancelled` if one was cancelled, and `done` otherwise. Every step is required except one on a `lenient` fan-in node where another agent on that node finished. When the last workflow ends, the run gets the same rule: `failed` if any workflow failed (the first failed step's reason goes into `metadata.failureReason` and `metadata.failedStepId`), `cancelled` if one was cancelled, `done` only when everything succeeded. The orchestrator emits `RUN_COMPLETED`, `RUN_FAILED` or `RUN_CANCELLED` to match. If another path already ended the run (someone cancelled it, the whole-run budget ran out, or the stuck-run watchdog stepped in), the run keeps that status and no second event is emitted. A cancelled run doesn't start its downstream workflows. A failed workflow still starts them, but the run still ends `failed`.
- `resumeRateLimit` / `resumeGate` — wake-up jobs flip the run's status back to `running`, mark the matching `run_pauses` row as resumed, and re-enqueue the same step.

There is no separate "scan the rate-limit table" tick: rate-limit pauses self-schedule a delayed BullMQ job at `now + retryAfterMs + jitter` directly from `onStepReply`.

## Idempotency

- Every step has a stable `step_id`.
- Every tool call records a `tool_call_id` derived from `(step_id, sequence)`.
- VCS adapter operations are idempotent by content: writing a file with the same hash twice is a no-op; opening a PR with the same branch+title returns the existing PR.
- Deploy adapter triggers carry a `correlation_id` so re-trigger after a crash returns the existing in-flight workflow run instead of starting a duplicate.

## Crash & restart

- Runner crash mid-step: the runner stops writing `agent_steps.heartbeat_at`. The orchestrator's heartbeat sweeper (`apps/orchestrator/src/heartbeat-sweeper.ts`) re-dispatches a built-in step whose heartbeat is stale, with a fresh step credential and per-attempt backoff, and fails it as `runner_dead` after the last attempt. A stale step on a bring-your-own runner is failed instead. See the [operator runbook](../03-infrastructure/05-operator-runbook.md#step-stuck-running).
- A runner that is still alive after its step was re-dispatched can't change that step. Each dispatch (the first one, a heartbeat re-dispatch, a resume) bumps `agent_steps.credential_generation`, and the runner job and its reply carry the generation they were dispatched with. Every write about the step from a runner path is conditional on that generation still being current: the runner's status, output, token and cost totals, transcript, tool-call log, gate pauses and bring-your-own dispatch token (`apps/runner/src/step-writer.ts`), and the orchestrator's handling of the step reply (`onStepReply`). Once the generation has moved on, those writes change nothing; the earlier runner aborts its agent loop at its next write and ends the job without a reply. When the sweeper fails a step as `runner_dead`, it bumps the generation too, so a runner that was only slow can't change the step afterwards. The org's spend ledger (`llm_invocations`) still records every model call an earlier runner made. Helpers: `packages/db/src/step-dispatch.ts`.
- Orchestrator crash: state is in Postgres and the BullMQ queues. On restart, the orchestrator process re-attaches to the queues and resumes from where the queues left off. The orchestrator runs as a single process — there is no leader election.

## Rate-limit pause/resume

When a runner returns `rate_limited` (see `onStepReply` in `orchestrator.ts`):

1. Orchestrator inserts a `run_pauses` row with `kind='rate_limit'`, `step_id`, and `wake_at = now + retryAfterMs + jitter(0..30s)`.
2. The `daily_runs.status` flips to `paused_rate_limit` and a `RUN_PAUSED_RATE_LIMIT` event is emitted.
3. A delayed BullMQ job is added to `orchestrator.rate-limit.resume` at the same `wake_at`.
4. At wake time, `resumeRateLimit` flips the run back to `running`, marks the `run_pauses` row resumed, and re-enqueues the step on `runner.step`.

Backoff: `baseBackoff(attempts) = min(60s * 2^attempts, 30m)`. With `Retry-After`, we use the larger of the two.

## Gate pause/resume

When a transition with `require-approval` is reached:

1. Orchestrator creates an `approval_requests` row.
2. Inserts a `run_pauses` row with `kind='gate'`, `approval_request_id` set.
3. Notifies the configured human channel (inbox; Slack DM and email are Planned).
4. The run's other fronts continue.
5. When a user decides, the API enqueues `orchestrator.gate.resume`.
6. `resumeGate` marks the matching `run_pauses` row resumed and flips the run back to `running` so dispatch can continue.

## Cancellation

A user can cancel a DailyRun:

- API writes `RUN_CANCELLED` event and signals the orchestrator.
- Orchestrator marks the run cancelled, broadcasts an `AbortSignal` to every active runner with a step in this run.
- Runners abort current work, return `cancelled` outcomes.
- Cleanups: workspaces deleted, in-flight PRs left alone (the user can decide to keep or close them via the UI).

## Schedules

- One row per project in `schedules`: cron expression, timezone, enabled flag.
- A small `worker-cron` process scans schedules every minute and emits `RunDueEvent`s for projects whose next-fire-time has passed.
- The orchestrator consumes `RunDueEvent`s and creates a fresh `DailyRun` if no run is in-flight for that project.
- "Run now" is the same path with an immediate `RunDueEvent`. With options (several tasks, an instruction, a budget profile, a hard USD cap, plan-only) it pre-creates one pending run per task and queues the first; each run that ends queues the next. See [multi-agent: Run now with options](../03-infrastructure/18-multi-agent.md#run-now-with-options).

## Run readiness

Before any run starts, one check decides whether it can: `evaluateRunReadiness` in `packages/domain/src/run-readiness.ts`, with its facts loaded by `packages/db/src/run-readiness.ts`. Every caller uses the same check, so the reason a user sees matches the reason a run was refused:

- **Status.** `GET /v1/orgs/:slug/readiness` and the project detail's `readiness` field. The web app turns it into the project's Status tile, the setup checklist and the Run now button's disabled reason (`apps/web/src/lib/run-readiness.ts`, `project-checklist.ts`).
- **Run now.** `apps/api/src/modules/run/run.service.ts` answers `409 RUN_NOT_READY` with the first blocker as the message and all of them in `details`.
- **Scheduler.** `worker-cron` skips a due schedule, sets its `lastSkippedAt` and logs every blocker code (`apps/worker-cron/src/schedule-readiness.ts`).

The check returns `{ runnable, status, blockers[] }`. `status` is `demo`, `paused`, `setup_incomplete` (any blocker) or `active`. Each blocker has a code, an area, a scope (`org` or `project`) and a message:

| Code                         | Area         | Meaning                                                                                   |
| ---------------------------- | ------------ | ----------------------------------------------------------------------------------------- |
| `demo_project`               | `demo`       | A read-only demo project, with demo mode off.                                             |
| `runs_paused_org`            | `pause`      | The org's runs are paused.                                                                |
| `runs_paused_project`        | `pause`      | The project's runs are paused.                                                            |
| `runner_profile_missing`     | `runner`     | The org's runner profile is `none`.                                                       |
| `runner_not_trusted`         | `runner`     | The org picked the built-in runner but the deployment doesn't trust it.                   |
| `runner_profile_unsupported` | `runner`     | The profile kind isn't one this deployment runs.                                          |
| `runner_not_checked_in`      | `runner`     | Bring-your-own runner, but no unrevoked runner has checked in yet.                        |
| `llm_provider_missing`       | `llm`        | No LLM provider.                                                                          |
| `llm_provider_unusable`      | `llm`        | A provider without a credential (or, for Ollama, without an endpoint).                    |
| `llm_no_routable_model`      | `llm`        | No model in the LLM profile's preference order belongs to a usable provider.              |
| `spend_limit_reached`        | `spend`      | The org's [monthly spend limit](../03-infrastructure/08-monthly-spend-cap.md) is reached. |
| `repo_not_connected`         | `repo`       | The project has no connected repository.                                                  |
| `repo_disabled`              | `repo`       | The connected repository is disabled.                                                     |
| `dev_target_missing`         | `dev_target` | No dev deploy target.                                                                     |
| `lifecycle_missing`          | `lifecycle`  | No lifecycle saved.                                                                       |

Blockers are evaluated in the table's order. At most one runner blocker and one LLM blocker are reported. The LLM checks are skipped in demo mode and with the stub agent.

### From trigger to model call

Spend is checked again after a run starts, because other runs spend against the same limit at the same time.

```mermaid
flowchart TD
    trigger["Run triggered<br/>Run now or schedule tick"] --> ready{"Run readiness check"}
    ready -- "blocker" --> refused["Not started<br/>Run now: 409 RUN_NOT_READY<br/>schedule: skipped, codes logged"]
    ready -- "runnable" --> run["Run starts<br/>run cap = lifecycle budget profile,<br/>lowered by the Run now cap"]
    queued["Queued run comes due<br/>(next run of a batch)"] --> qlimit{"Monthly limit<br/>reached?"}
    qlimit -- "yes" --> cancelled["Run and rest of batch cancelled<br/>org_spend_limit_reached"]
    qlimit -- "no" --> run
    run --> step["Step starts<br/>monthly limit and daily budget checked"]
    step --> before{"Before each model call:<br/>monthly limit reached?"}
    before -- "yes" --> failSpend["Run fails<br/>org_spend_limit_reached"]
    before -- "no" --> modelCall["Model call<br/>cost recorded in llm_invocations"]
    modelCall --> after{"Run cap or agent<br/>budget reached?"}
    after -- "run cap" --> failCap["Run fails<br/>run_budget_exhausted"]
    after -- "agent budget" --> stepEnd["Step ends<br/>budget_exhausted"]
    after -- "no" --> before
```

When a run fails on a spend limit, the pull requests it opened are commented on and closed, its changesets are marked blocked, and its branch stays for reference. The overshoot is at most one model call per running step. An unpriced model is charged at the provider's highest listed rates, never $0, so these limits still trip ([AI abstraction layer § Usage and cost](05-ai-abstraction-layer.md#usage-and-cost)).

The default limits:

- **Monthly spend limit:** $100 per org per calendar month (UTC), stored on the org when it is created. Admins can raise it, lower it or turn it off explicitly.
- **Per-run cap:** new projects' default lifecycle caps each run at $10 (`budgetProfiles.default.run.usd`). The Run now dialog's hard cap can lower it, never raise it.
- **Loop limits:** per agent, model turns per step (`maxStepsPerRun`, default 16) and tool calls per step (`maxToolCallsPerStep`, default 40); the default lifecycle sets both for each agent.

## Per-changeset sub-runs

Each Changeset is a sub-graph anchored at a PM-produced spec. Implementation-wise, the orchestrator models a Changeset as a child workflow:

- Spawn one child WorkflowRun per intent at the PM step.
- Children run in parallel up to a per-run concurrency cap (default 4).
- Each child's failure is isolated; the parent run continues.

## Bounded parallelism

- Worker concurrency is set per BullMQ worker in `apps/orchestrator/src/main.ts`; each runner takes up to `RUNNER_CONCURRENCY` steps at once (default 4).
- **Per-org concurrency cap.** Before dispatching a step, the orchestrator counts the org's pending and running steps. At the org's cap, the dispatch waits on `orchestrator.org-cap-wait` and retries a few seconds later. An org the deployment doesn't trust always has a cap, at most `ORG_CONCURRENCY_CAP_MAX` (4), even if it stored 0 ("unlimited").
- **Per-org runner slots.** Each runner limits how many bring-your-own steps one org may hold (`RUNNER_MAX_SLOTS_PER_ORG`, default half of `RUNNER_CONCURRENCY`) and keeps at least one slot for built-in steps (`RUNNER_MAX_BYO_SLOTS`). A step over its limit goes back to the queue and other orgs' steps run meanwhile.
- **Tenant limits.** Each user can create at most 5 orgs, at most 3 per hour, and Run now is rate-limited per org and per user (`packages/domain/src/org-limits.ts`).

## Why not just BullMQ alone

BullMQ is a queue; it doesn't model workflow state (the graph, the gates, the partial recovery). The orchestrator's job is the graph; BullMQ is its work-distribution mechanism. Postgres holds canonical state; BullMQ's queue is regenerated from Postgres on startup if needed.

## Migration path to Temporal (forward-looking — not implemented)

If a future iteration chooses Temporal:

- `DailyRun` becomes a Temporal Workflow.
- `WorkflowRun` and `Changeset` become child workflows.
- `AgentStep` becomes an activity.
- A gate pause becomes `await Workflow.signal('HumanDecision')`.
- A rate-limit pause becomes `Workflow.sleep(retryAfter)`.

The current internal abstractions (OrchestratorClient API, AgentStep contract, Runner protocol) are designed to make this swap feasible without API churn for the rest of the system. This is a forward-looking note, not a planned migration.
