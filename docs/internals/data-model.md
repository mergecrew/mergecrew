# Data model

Mergecrew keeps its state in PostgreSQL, accessed through Prisma. This page covers the main entities and how they connect, how tenants are kept apart with row-level security (RLS), and the event log. For every field, read the schema itself: [`packages/db/prisma/schema.prisma`](../../packages/db/prisma/schema.prisma).

For what these things mean to a user (run, changeset, lifecycle, digest), see [concepts](../concepts.md). For how the services use them, see [architecture](./architecture.md).

## Core entities

```mermaid
erDiagram
    User ||--o{ Membership : has
    Organization ||--o{ Membership : has
    Organization ||--o| RunnerProfile : "runs steps via"
    Organization ||--o{ RunnerAgent : enrolls
    Organization ||--o{ LlmProvider : configures
    Organization ||--o{ ApiKey : issues
    Organization ||--o{ Project : owns
    Project ||--o| ConnectedRepo : "bound to"
    Project ||--o{ DeployTarget : "deploys to"
    Project ||--o{ Lifecycle : "versions of"
    Project ||--o| Schedule : "runs on"
    Project ||--o{ IntentInboxItem : "task queue"
    Lifecycle ||--o{ DailyRun : "used by"
    DailyRun ||--o{ WorkflowRun : contains
    WorkflowRun ||--o{ AgentStep : contains
    AgentStep ||--o{ ToolCall : makes
    AgentStep ||--o{ ModelTurn : makes
    DailyRun ||--o{ Changeset : produces
    Changeset ||--o{ Deploy : "deployed by"
    Changeset ||--o{ Decision : "decided by"
    Project ||--o{ ApprovalRequest : "waits on"
    Project ||--o{ TimelineEvent : logs
```

**Tenancy and identity.**

- `Organization` is the tenant. Almost every other row carries its `organization_id`.
- `User` is a person and is global: one user can belong to many orgs through `Membership`, which holds the role (`owner`, `admin`, `operator`, `viewer`).
- `ApiKey` lets scripts call the API as an org with a fixed role. `AuditLogEntry` records admin actions per org.

**Project setup.**

- A `Project` is bound to one repository (`ConnectedRepo`) and has `DeployTarget`s (`dev`, `staging`, `prod`), an optional `Schedule`, a `PromotionStrategy`, and tracker and error-source targets.
- `Lifecycle` holds the project's `mergecrew.yaml`, both as source text and parsed. Each change adds a new row with the next `version`.
- `ProjectSecret` holds encrypted per-project secrets.

**Runs.**

- A `DailyRun` is one execution of the lifecycle. It points at the `Lifecycle` row it started with, so editing the lifecycle never changes a run in flight. Its status is one of `pending`, `running`, `paused_rate_limit`, `paused_gate`, `done`, `failed`, `cancelled`.
- A `WorkflowRun` is one lifecycle node inside the run.
- An `AgentStep` is one agent's turn on that node. It holds the step's input and output, token and cost totals, its heartbeat, and its `credential_generation`, which the runner's writes are checked against (see [architecture](./architecture.md#workflow-engine)).
- `ToolCall` and `ModelTurn` record every skill call and every model call of a step.
- `RunPause` records rate-limit and gate pauses.
- `IntentInboxItem` is the project's task queue: tasks typed by users or taken from GitHub issues, which runs claim.

**Changesets and promotion.**

- A `Changeset` is one coherent change: a branch, a PR, a dev deploy and a risk score. Its id is a short text id, not a UUID. Its status is one of `proposed`, `building`, `testing`, `tests_failed`, `pr_open`, `dev_deployed`, `promoted`, `rolled_back`, `deferred`, `blocked`.
- `Deploy` records each deploy, with the `correlationId` that makes retries safe.
- `Decision` records each promote, defer or rollback, and who made it. Decisions are never edited; a correction is a new decision.
- `PromoteRun` records each promotion: which changesets were cherry-picked, and any conflict.
- `ApprovalRequest` is a human gate waiting for someone with the required role.

**LLM and cost.**

- `LlmProvider` holds a provider's kind, model list and encrypted credential. `LlmProfile` is an ordered preference list of `providerId/modelId`.
- `LlmInvocation` is the spend ledger: one row per model call, with input, cache-read, cache-write and output tokens and the USD estimate. Spend limits, budgets and cost pages all sum this table. Eval calls are recorded here too, with no project or run.
- `ModelPriceTable` holds prices, versioned by `effectiveAt`. It is global, not per org.

**Runners.**

- `RunnerProfile` (one per org) says where the org's steps run: `none` by default, `instance_builtin`, `agent`, `fargate_byo` or `github_actions`.
- `RunnerAgent` rows are enrolled bring-your-own runners, plus short-lived per-step agents. Only a hash of each token is stored. See [runners](../runners.md).

## Multi-tenancy with RLS

All orgs share one database. Isolation is enforced by Postgres itself, so a query that forgets to filter by org returns nothing instead of another tenant's rows.

### Three database roles

| Role                 | URL                    | Can do                                                                                                            | Used for                                                                                                                                                          |
| -------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mergecrew_app`      | `DATABASE_URL`         | Read and write rows. Subject to RLS.                                                                              | All tenant-scoped queries, through `withTenant()`.                                                                                                                |
| `mergecrew_system`   | `DATABASE_SYSTEM_URL`  | Read and write rows across tenants (bypasses RLS). Owns no tables, so it can't change the schema or the policies. | Queries that are cross-tenant by nature, through `withSystem()`: resolving an org from its slug, checking a membership, scanning schedules, sweeping stale steps. |
| `mergecrew_migrator` | `DATABASE_MIGRATE_URL` | Owns the schema.                                                                                                  | `prisma migrate deploy` only. No running service gets this URL.                                                                                                   |

With `NODE_ENV=production`, `withSystem()` refuses to start without `DATABASE_SYSTEM_URL` and never falls back to the migrator. The role setup scripts are in [`infra/sql/`](../../infra/sql/) (`init/00-roles.sql` for the dev containers, `native-bootstrap.sql` for a host-installed Postgres).

### How the org context is set

[`packages/db/src/client.ts`](../../packages/db/src/client.ts) exposes two helpers:

```ts
await withTenant(organizationId, (tx) => tx.project.findMany()); // app role, RLS applies
await withSystem((tx) => tx.organization.findFirst({ where: { slug } })); // system role
```

`withTenant` opens a transaction and runs `select set_config('app.org_id', $1, true)` before your callback. The `true` makes the setting local to that transaction, so it can't leak to the next user of a pooled connection.

Every tenant table has RLS enabled and forced, with one policy:

```sql
create policy tenant_isolation on <table> for all
  using      (organization_id = current_setting('app.org_id', true)::uuid)
  with check (organization_id = current_setting('app.org_id', true)::uuid);
```

On `organizations` the policy compares `id`. Child tables without their own `organization_id` (`eval_cases`, `webhook_deliveries`) use a policy that checks their parent row exists, which RLS on the parent already limits to the current org.

What this gives you:

- Reads inside `withTenant(A)` see only org A's rows. Writes of rows for another org fail the `with check`.
- An app-role query with no `app.org_id` set fails closed: it errors or returns nothing, never every org's rows.
- The only global tables are those with no tenant data: `users`, the Auth.js tables, MFA recovery codes (tied to a user) and `model_price_table`.

### Above the database

RLS is the floor. The API adds its own checks:

- An auth middleware in [`apps/api/src/main.ts`](../../apps/api/src/main.ts) resolves `/v1/orgs/:slug/...` to an org and the caller's membership. An unknown org and an org you don't belong to both answer `404`, so org slugs can't be probed.
- `RoleGuard` with `@RequireRole('operator')` (and so on) checks the membership role. A test ([`apps/api/test/role-guard-coverage.spec.ts`](../../apps/api/test/role-guard-coverage.spec.ts)) fails if a controller uses `@RequireRole` without the guard.
- Services read the tenant from the request and pass its id to `withTenant`.
- Raw SQL (`$queryRaw`, `$executeRaw` and their unsafe forms) is only allowed in `packages/db`. See [Raw SQL allowlist](#raw-sql-allowlist).
- Redis pubsub channels have no RLS, so the SSE endpoints check that the run or project belongs to the caller's org before subscribing.

[`packages/db/test/rls.test.ts`](../../packages/db/test/rls.test.ts) runs against a real Postgres and checks cross-tenant reads and writes with the app role, and the limits of the system role.

### Raw SQL allowlist

A raw query with user input could step around the org boundary, so `$queryRaw`, `$executeRaw` and their unsafe forms are only allowed in `packages/db`, where the `withTenant` helpers set the org first. `pnpm lint:no-raw-sql` ([`scripts/check-no-raw-sql.mjs`](../../scripts/check-no-raw-sql.mjs)) enforces this in CI. The exceptions outside `packages/db`:

| Location                                           | Why it's safe                                   |
| -------------------------------------------------- | ----------------------------------------------- |
| `apps/api/src/modules/health/health.controller.ts` | `select 1` healthcheck, no input.               |
| `apps/api/src/modules/admin/admin.service.ts`      | `select 1` admin healthcheck, no input.         |
| `apps/api/src/modules/cost/cost.controller.ts`     | Parameterized aggregations inside `withTenant`. |

To add one: keep the SQL parameterized, run it inside `withTenant` or `withSystem`, put `// eslint-disable-next-line no-restricted-syntax` with a one-line reason above it, and add a row here.

**Adding a tenant table.** Give it a non-null `organization_id`, and in the same migration enable and force RLS and create the `tenant_isolation` policy. Table privileges for the app and system roles come from default privileges on the migrator, so you don't need extra grants. Add a case to `rls.test.ts`.

## Event log

`timeline_events` is the append-only record of what happened. Services write to it only through `Eventlog.emit()` ([`packages/eventlog`](../../packages/eventlog/src/eventlog.ts)), which also publishes each event on Redis for live views. See [architecture § Realtime timeline](./architecture.md#realtime-timeline).

Each row has:

- `id`, a `bigint` that only grows. It gives a stable order and is what replay pages after.
- `event_id`, a UUID. This is the id clients see and send back as `Last-Event-ID`.
- the org, project and, where they apply, run, workflow run, agent step and changeset ids;
- `type` (one of the names in [`packages/domain/src/events.ts`](../../packages/domain/src/events.ts), such as `RUN_STARTED`, `AGENT_TOOL_CALL`, `CHANGESET_OPENED`, `GATE_REACHED`);
- `actor` (`agent`, `user` or `system`, with an id), a JSON `payload`, and `occurred_at`.

The run page, the Live page, digests, outbound webhooks and the GitHub issue comments are all built from these events, so live and replayed views show the same thing.

**Search.** `timeline_events`, `tool_calls` and `changeset_comments` each have a `search_tsv` column that Postgres fills in itself (a generated full-text vector) with a GIN index. The `history.*` skills search these through [`packages/db/src/run-history.ts`](../../packages/db/src/run-history.ts), inside `withTenant` and filtered to the caller's project. Text longer than 64,000 characters, such as a long test log, is indexed by its first and last 32,000 characters, so an insert never fails for being too big to index. Search ranks the most recent 200 matches from each table.

`audit_log_entries` is a separate log of admin actions: API keys and runner agents created or revoked, runner profile and spend limit changes, invitations, runs paused or resumed, outbound webhooks, auto-promote rules, changeset rollbacks and drops. Unlike the timeline, it is pruned: `worker-cron` deletes entries older than the org's retention setting once a day.

## Schema and migrations

- Schema: [`packages/db/prisma/schema.prisma`](../../packages/db/prisma/schema.prisma). Tables use snake_case names via `@@map`; most ids are UUIDs.
- Migrations: [`packages/db/prisma/migrations/`](../../packages/db/prisma/migrations/). RLS policies are part of the migrations; the first one is `20260508000001_rls`.
- Commands (from the repo root): `pnpm db:migrate`, `pnpm db:generate`, `pnpm db:seed`, `pnpm db:reset`. Migrations run with `DATABASE_MIGRATE_URL` when it is set. See [development](../development.md).
- In production, migrations run in the one-shot `migrate` container during a deploy. See [self-hosting](../self-hosting.md).
