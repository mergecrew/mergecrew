# Operator runbook

What to do when something looks wrong in a self-hosted Mergecrew. Each entry is a symptom-to-recovery row plus the source file you can read in 30 seconds to verify the diagnosis. Health and queue metrics referenced below are exposed at `/healthz` and `/metrics` on the API and orchestrator — see [04-observability.md](04-observability.md).

## Failure modes

### Run now refused, or scheduled runs skipped (`RUN_NOT_READY`)

<a id="run-not-ready"></a>

**Symptom.** **Run now** is disabled or answers `409 RUN_NOT_READY`. A project's schedule fires but no run appears, and worker-cron logs a skip with one or more blocker codes. The project's Status tile says "Runs can't start yet".

**Likely cause.** The [run readiness check](../02-architecture/06-workflow-engine.md#run-readiness) found a blocker. The same check feeds the status, Run now and the scheduler, so the code in the 409 body (`details`), the worker-cron log and the Status tile agree. The most common codes:

| Code                                                                             | Fix                                                                                                                                         |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner_profile_missing`, `runner_not_trusted`                                   | Pick a runner profile, or trust the org for the built-in runner ([self-host runbook § Trust an org](16-self-host-runbook.md#trusted-orgs)). |
| `runner_not_checked_in`                                                          | Start the org's runner agent and wait for `agent online` ([runner agent](34-runner-agent.md#troubleshooting)).                              |
| `llm_provider_missing`, `llm_provider_unusable`, `llm_no_routable_model`         | Add or fix an LLM provider, and make sure the LLM profile's preference order names one of its models.                                       |
| `spend_limit_reached`                                                            | Raise or turn off the monthly limit, or wait for the 1st (UTC) ([monthly spend limit](08-monthly-spend-cap.md)).                            |
| `repo_not_connected`, `repo_disabled`, `dev_target_missing`, `lifecycle_missing` | Finish the project's setup checklist.                                                                                                       |
| `runs_paused_org`, `runs_paused_project`                                         | Resume runs ([pause / resume](33-pause-resume.md)).                                                                                         |

**Recovery.** Fix what the first blocker names, then retry. Changes take effect on the next check; nothing needs a restart. `GET /v1/orgs/:slug/readiness` returns the full list.

**Source.** `packages/domain/src/run-readiness.ts` (codes and order), `packages/db/src/run-readiness.ts` (facts), `apps/worker-cron/src/schedule-readiness.ts` (scheduler).

### Step stuck running for >10 min
<a id="step-stuck-running"></a>

**Symptom.** The run-detail page shows a step in `running` for longer than the agent's `maxStepsPerRun × maxToolCallsPerStep` budget could plausibly account for. `mergecrew_orchestrator_tick_age_seconds` may also be normal — the *orchestrator* is healthy; it's the *runner* that's stopped writing heartbeats.

**Likely cause.** The runner that picked up this step is dead (OOM-killed, drained mid-task, partitioned from the DB) so `agent_steps.heartbeat_at` is stale. The heartbeat sweeper in the orchestrator detects this and re-dispatches with per-attempt exponential backoff — by default 90s for attempt 2, 180s for attempt 3, capped at one hour.

**Recovery.**
1. Check `agent_steps.heartbeat_at` for the stuck step — anything older than `ORCHESTRATOR_HEARTBEAT_STALE_AFTER_MS` (default 90s) is past the threshold.
2. Look in orchestrator logs for `sweeper: re-dispatched stale step` / `sweeper: still in per-attempt backoff window, skipping re-dispatch` to see where the sweeper is in its backoff schedule. If the earlier runner was only slow, not dead, it stops on its own: the runner logs `step dispatched again; this runner stops writing to it`, and any reply it still sends is logged by the orchestrator as `step reply ignored: the step was dispatched again since`. Neither changes the step the new dispatch is running.
3. If the step has already been re-dispatched 3 times (the `maxAttempts` default), the orchestrator marks it `failed` with reason `runner_dead`. Operator intervention is then to: cancel the run from the UI, find why the runner died (often `RUNNER_MEM_LIMIT` set too tight, see `docker-compose.prod.yml`), bump the limit, and let the next scheduled run retry.

**Source.** `apps/orchestrator/src/heartbeat-sweeper.ts`. The thresholds are `ORCHESTRATOR_HEARTBEAT_SWEEPER_INTERVAL_MS`, `ORCHESTRATOR_HEARTBEAT_STALE_AFTER_MS`, `ORCHESTRATOR_HEARTBEAT_MAX_ATTEMPTS`.

### Run terminated as `budget_exhausted`
<a id="budget-exhausted"></a>

**Symptom.** A run stops on a spend limit. The eventlog shows `AGENT_STEP_FAILED` with one of: `org_spend_limit_reached` (the run fails, `failureReason = org_spend_limit_reached`), `run_budget_exhausted` (the run's own cap), `org_daily_budget_exhausted`, or a per-step `BudgetTracker` exhaustion. A run that came due after the monthly limit was reached is cancelled with `cancelReason = org_spend_limit_reached`.

**Likely cause.** One of these gates fired:

- The org-wide **monthly spend limit** (#282, #888): on by default at $100/month; month-to-date spend met or exceeded it. Checked when a run is triggered (readiness), when a step starts and before every model call.
- The **per-run cap** (`run_budget_exhausted`): new projects' default lifecycle caps each run at $10 (`budgetProfiles.default.run.usd`), and the Run now dialog can lower it.
- The org-wide **daily budget** (`organizations.dailyBudgetUsd`) — same idea, scoped to today.
- The **per-step budget** on the agent definition (`agents.<ref>.budget`) — the step exhausted its own tokens/usd allowance mid-iteration.

The daily budget is checked at *step entry*. The monthly limit is also checked before every model call, so a run stops within one model call of reaching it. The per-step budget is checked per iteration inside `agent-runtime`.

**Recovery.**
1. Read the eventlog payload to identify which gate fired.
2. To raise the monthly limit: org settings → "Monthly spend limit" → set a new value (or turn it off, which needs a confirmation), or `PATCH /v1/orgs/:slug/spend-cap` with `{"monthlySpendCapUsd": <value>}` as an org admin. See [08-monthly-spend-cap.md](08-monthly-spend-cap.md).
3. To bump the daily budget: org settings page → "Daily LLM budget" or `update organizations set daily_budget_usd = <new value> where id = '<org-id>'`.
4. To bump the per-step cap: edit `agents.<ref>.budget.{tokens,usd}` in `mergecrew.yaml` and save (creates a new lifecycle version). To raise the per-run cap, edit `budgetProfiles.<name>.run.usd` the same way.
5. To wait it out: the daily budget resets at UTC midnight, the monthly cap on the 1st of the next month (UTC). There's no override.

**Source.** Monthly limit: `packages/db/src/org-spend-limit.ts` (`orgSpendLimitStatus`), used by `apps/runner/src/step.ts`, the orchestrator, worker-cron and the API. Daily budget: `apps/runner/src/step.ts` (`checkDailyBudget`). Per-step cap: `packages/agent-runtime/src/budget.ts`.

### Deploy adapter timeout
<a id="deploy-timeout"></a>

**Symptom.** Smoke test or run-time deploy returns `{deployStatus: 'timeout'}`. The adapter actually completed the deploy correctly — Mergecrew just stopped polling.

**Likely cause.** The default polling envelope is 5 minutes (`SMOKE_TEST_TIMEOUT_MS`, `apps/api/src/modules/project/smoke-test.service.ts:143`). Larger Next.js / Docker / ECS deploys routinely exceed that.

**Recovery.**
1. For the onboarding smoke: set `SMOKE_TEST_TIMEOUT_MS` on the API container.
2. For runtime deploys: each adapter has its own polling backoff (see `awaitCompletion` in `packages/adapters-deploy/src/<adapter>.ts`). The orchestrator's per-adapter envelope is implicit — bump the surrounding step's `timeoutMs` on its agent definition if you need more.
3. **Don't** raise the timeout to mask a stuck deploy. Check `deploy.fetchLogs(handle)` first — a 30-minute "deploy" is usually a crash-looping container, not a slow build.

**Source.** `apps/api/src/modules/project/smoke-test.service.ts`. Per-adapter `awaitCompletion`: `packages/adapters-deploy/src/{github-actions,vercel,netlify,render,railway,fly,aws-direct}.ts`.

### Agent blocked on a sensitive path (`gated_reject`)
<a id="gated-reject"></a>

**Symptom.** Step ends with `outcome.kind: 'gated_reject'` and a reason field of `sensitive_path` (or similar). The agent never wrote any code; the run-detail page shows a policy decision against a tool call.

**Likely cause.** The agent tried to edit a file matched by the agent's own `do_not_touch` patterns, the project-wide `human_gates.sensitive_path_patterns` list (empty by default), or a [built-in path rule](10-blast-radius.md#built-in-path-rules): env files, keys and credentials are never writable; CI, containers, IaC, migrations, auth and billing code need a human approval.

**Recovery.** Two paths depending on intent:

1. **The change really is sensitive and a human should review it.** Open a tracker issue describing what the agent wanted to do, do the change manually, and merge. Mergecrew's policy is "automate the easy 80%, escalate the rest."
2. **The pattern is too aggressive for this project.** Edit `lifecycle.human_gates.sensitive_path_patterns` in `mergecrew.yaml` (or the per-agent `do_not_touch` list) and save. The next run picks up the relaxed policy. Built-in rules can't be relaxed per project.

**Source.** `apps/runner/src/step.ts` (look for `projectSensitivePatterns`). Policy engine: `packages/agent-runtime/src/policy.ts`. Built-in rules: `PATH_RULES` in `packages/domain/src/path-rules.ts`. Paths are normalised before matching, so `docs/../.env` is checked as `.env`.

### GitHub App can't clone the repo
<a id="vcs-clone-failed"></a>

**Symptom.** Smoke test or run fails on the very first VCS call (`cloneIntoWorkspace`) with one of: `404 Not Found`, `401 Bad credentials`, `403 Resource not accessible by integration`, or a git-side `Repository not found`.

**Likely cause.** Usually one of:
- The Mergecrew GitHub App installation was suspended or uninstalled from the repo's organization.
- The installation lost access to the specific repo (someone removed it from the App's repo selection).
- The repo was renamed or made private without re-granting App access.
- The repo exceeded GitHub's installation token size limit (~2 GB clone).

**Recovery.**
1. Confirm the App is still installed at `https://github.com/organizations/<org>/settings/installations/<installation-id>`.
2. Check the App has Read/Write on the specific repo, not just "All public repositories".
3. If the repo was renamed, update `connected_repos.repo_full_name` to match (or reconnect via the project settings page so the row updates correctly).
4. For repos >2 GB, the underlying limitation is GitHub's — split the repo, use a sparse checkout (Mergecrew uses `--depth 50 --filter=blob:none` already, see `packages/adapters-vcs/src/github.ts:85`), or migrate to Git LFS.

**Source.** `packages/adapters-vcs/src/github.ts` (`cloneIntoWorkspace`). Installation row: `connected_repos` table.

### PR opens but reviewer verdict never reaches GitHub
<a id="reviewer-verdict-missing"></a>

**Symptom.** The changeset has an LLM reviewer verdict on the Mergecrew run-detail page but the PR on GitHub still shows zero reviews; or the PR stays in draft state even after an `approve` verdict.

**Likely cause.** `openPullRequest` opens the PR as a draft. After the reviewer agent runs, the runner calls `postReview(...)` to publish the verdict and — only on `approve` — `markReadyForReview(...)` to flip out of draft. Both calls are **best-effort**; the runner logs and continues on failure rather than blocking the changeset. Common reasons either call fails:

- GitHub App permissions are too narrow. `postReview` needs **Pull requests: read & write**; without it GitHub returns `403 Resource not accessible by integration`.
- Adapter is not GitHub. `gitea` and `gitlab` providers today implement these methods as warning-and-resolve no-ops, so the reviewer verdict simply doesn't surface in the host's UI.
- PR was closed or merged between the reviewer call and the runner posting — GitHub returns `422`.

**Recovery.**
1. Search the runner logs for `postReview` or `markReadyForReview`. A failure logs the underlying error inline with the changeset's run id.
2. If it's a permission issue, update the GitHub App permissions (Pull requests → read & write) and re-authorize the installation. The next run will succeed.
3. The Mergecrew UI is always the source of truth — the GitHub-side surfacing is an enrichment, not the primary record. A missed `postReview` doesn't lose data.

**Source.** Call sites in `apps/runner/src/step.ts` (search for `postReview`). Adapter implementations in `packages/adapters-vcs/src/{github,gitlab,gitea}.ts`. Method contracts in `packages/adapters-vcs/src/types.ts` (`PostReviewOpts`, `InlineReviewComment`).

### Prisma migrate fails on startup
<a id="prisma-migrate-failed"></a>

**Symptom.** API or migrate container exits non-zero with `P1010` (User denied access), `P3009` (failed migration in history), or `P1012` (schema validation). The compose stack never gets past the `migrate` service.

**Likely cause.**
- `P1010`: the role in `DATABASE_MIGRATE_URL` doesn't have BYPASSRLS. Migrations apply schema-level changes that RLS would refuse for non-bypass roles.
- `P3009`: a previous migration was applied partially. Prisma refuses to continue until the failed entry is resolved.
- `P1012`: schema.prisma was edited without re-running `prisma generate` — the binary targets in the schema don't match the engines in node_modules.

**Recovery.**
1. **P1010:** verify `mergecrew_migrator` exists with BYPASSRLS and that migrations actually connect as it (`prisma.config.ts` uses `DATABASE_MIGRATE_URL`, falling back to `DATABASE_URL` only when it is unset). Re-create missing roles as a superuser. Use `infra/sql/init/00-roles.sql` for the dev/compose database (dev passwords) and `infra/sql/native-bootstrap.sql` for a host-installed production Postgres:
   ```sh
   sudo -u postgres psql -f infra/sql/native-bootstrap.sql
   ```
2. **P3009:** inspect `_prisma_migrations` — find the row with `finished_at IS NULL`, fix the underlying problem (often a schema constraint violation), then `prisma migrate resolve --applied <migration-name>` from a container with the migrator URL.
3. **P1012:** rebuild with `prisma generate` baked in (the production Dockerfiles already do this in the build stage).

**Source.** `packages/db/prisma/schema.prisma` (binary targets). Role bootstrap: `infra/sql/init/00-roles.sql` (dev), `infra/sql/native-bootstrap.sql` (host Postgres). Migration history: `packages/db/prisma/migrations/`.

### BullMQ queue depth keeps growing
<a id="queue-depth-growing"></a>

**Symptom.** `mergecrew_queue_depth{queue="runner.step", state="waiting"}` (or any queue) climbs and doesn't fall back to zero. Run-detail pages stall on `queued`.

**Likely cause.** One of:
- The orchestrator stopped consuming. Check `mergecrew_orchestrator_tick_age_seconds` — anything above the configured staleness threshold means the sweeper is wedged.
- Redis ran out of memory. With the shipped `noeviction` policy new enqueues fail with `OOM command not allowed` in the service logs; with an evicting policy BullMQ jobs get silently dropped. Check `redis-cli info memory` and `redis-cli config get maxmemory-policy`.
- The runner pool is too small for the offered load. Each runner takes up to `RUNNER_CONCURRENCY` `runner.step.instance` jobs at once; the orchestrator dispatches up to each org's concurrency cap.
- A specific job keeps poisoning the worker (BullMQ retries it forever by default). Check the queue's `failed` state and look at the failed jobs' `failedReason`.

**Recovery.**
1. **Wedged orchestrator:** restart it. The heartbeat sweeper resumes from where it left off (the DB rows are the source of truth, not the queue). Look at the orchestrator logs in the minute before the restart to find the trigger.
2. **Redis OOM:** raise `REDIS_MAXMEMORY` (and `REDIS_MEM_LIMIT`, which must stay above it) in `.env` and recreate the redis container. Keep `maxmemory-policy noeviction`: BullMQ requires it, and any evicting policy (`allkeys-lru`, `allkeys-lfu`, ...) drops job and lock keys, losing in-flight runs (see [03-credit-and-rate-handling.md](03-credit-and-rate-handling.md) for the cost-tracking risk).
3. **Runner pool too small:** raise `RUNNER_CONCURRENCY` (mind the sandbox ceilings: the host needs `RUNNER_CONCURRENCY` × `RUNNER_SANDBOX_MAX_MEMORY` of memory) or add runner replicas. Each org's concurrency cap is the per-org bound; for orgs the deployment doesn't trust it is at most `ORG_CONCURRENCY_CAP_MAX`.
4. **Poison job:** purge it from BullMQ's `failed` state. Filter to a specific job with `redis-cli ZRANGE bull:runner.step.instance:failed 0 -1` (Redis needs the password from `.env`: set `REDISCLI_AUTH`) and use BullMQ's job-removal pattern; in extreme cases, `redis-cli DEL bull:runner.step.instance:failed` drops them all.

**Source.** Orchestrator queue wiring: `apps/orchestrator/src/main.ts`. Per-job retry behavior: each `Worker(...)` instance there. Concurrency cap: `apps/orchestrator/src/orchestrator.ts` (look for `OrgCapacityGate`).

## Where the signals live

Quick reference for "I don't know which symptom this is yet":

| Signal | Where |
| --- | --- |
| Per-service health | `GET /healthz` on API (`:4000`) and orchestrator (`:9090`) |
| Per-service metrics | `GET /metrics` (Prometheus) on both |
| Run-level state machine | `daily_runs.status`, `workflow_runs.status`, `agent_steps.status` in Postgres |
| Per-event timeline | `event_log` table; the timeline UI replays from there |
| Cost spend per org | `cost` page in the web UI; raw data in `llm_invocations` |
| Configuration drift | `lifecycles` table; each YAML save creates a new versioned row |
| Adapter calls / failures | Look at the `tool_calls` table for a step; `output` and `isError` are the contract |

## What this runbook deliberately doesn't cover

- **Auto-remediation.** That's [V3 #38](https://github.com/mergecrew/mergecrew/issues/38) (deferred — needs design). The runbook stays as docs until then.
- **Capacity planning.** Sizing the runner pool and Postgres is a separate concern in [01-overview.md](01-overview.md).
- **Per-cloud deploy guides.** The Dockerfiles and `docker-compose.prod.yml` are the contract; how you operate them on AWS / GCP / Hetzner is operator-specific.
