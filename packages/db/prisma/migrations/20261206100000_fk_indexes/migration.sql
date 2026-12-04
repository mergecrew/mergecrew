-- Indexes on hot foreign-key columns (#901). Without a leading index,
-- every lookup by these columns (a run's workflows and steps, a
-- changeset's approvals / deploys / decisions, a user's memberships, an
-- org's LLM providers) and every cascade or SET NULL from the parent row
-- scanned the whole child table.
--
-- CONCURRENTLY, so the tables stay writable while the indexes build.
-- `prisma migrate deploy` runs this file's statements outside a
-- transaction (Postgres refuses CREATE INDEX CONCURRENTLY inside one), so
-- this works with the normal migrate step; it was verified on a fresh
-- database and on one with every earlier migration applied.
--
-- If a build is interrupted, Postgres leaves an INVALID index that
-- `if not exists` would then skip. To recover: drop it
-- (`drop index concurrently "<name>";`), mark this migration rolled back
-- (`prisma migrate resolve --rolled-back 20261206100000_fk_indexes`) and
-- run migrate again.
--
-- Index names are Prisma's defaults for the matching @@index in
-- schema.prisma.

-- Run detail, step lookups, prior-step reads, cost rollups.
create index concurrently if not exists "agent_steps_workflow_run_id_idx"
  on "agent_steps" ("workflow_run_id");
create index concurrently if not exists "workflow_runs_daily_run_id_idx"
  on "workflow_runs" ("daily_run_id");
create index concurrently if not exists "workflow_runs_parent_workflow_run_id_idx"
  on "workflow_runs" ("parent_workflow_run_id");

-- A run's changesets, and the SET NULL when a workflow run is removed.
create index concurrently if not exists "changesets_daily_run_id_idx"
  on "changesets" ("daily_run_id");
create index concurrently if not exists "changesets_workflow_run_id_idx"
  on "changesets" ("workflow_run_id");

-- Pauses and egress events of a run / step.
create index concurrently if not exists "run_pauses_daily_run_id_idx"
  on "run_pauses" ("daily_run_id");
create index concurrently if not exists "run_pauses_step_id_idx"
  on "run_pauses" ("step_id");
create index concurrently if not exists "egress_events_agent_step_id_idx"
  on "egress_events" ("agent_step_id");

-- Everything hanging off a changeset.
create index concurrently if not exists "approval_requests_changeset_id_idx"
  on "approval_requests" ("changeset_id");
create index concurrently if not exists "deploys_changeset_id_idx"
  on "deploys" ("changeset_id");
create index concurrently if not exists "decisions_changeset_id_idx"
  on "decisions" ("changeset_id");

-- A user's organizations (the unique index leads with organization_id).
create index concurrently if not exists "memberships_user_id_idx"
  on "memberships" ("user_id");

-- The task a run picked up.
create index concurrently if not exists "intent_inbox_items_picked_up_run_id_idx"
  on "intent_inbox_items" ("picked_up_run_id");

-- An org's providers, read at the start of every agent step.
create index concurrently if not exists "llm_providers_organization_id_idx"
  on "llm_providers" ("organization_id");

-- Runs of a lifecycle version (checked when a lifecycle row is removed).
create index concurrently if not exists "daily_runs_lifecycle_id_idx"
  on "daily_runs" ("lifecycle_id");
