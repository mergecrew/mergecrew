-- Eval runs are org-level: their model calls belong to no project. They
-- are recorded in llm_invocations with a null project_id so their spend
-- counts toward the org's daily and monthly spend limits like any other
-- model call. Project-scoped sums filter on project_id and skip them.
-- Dropping NOT NULL only changes table metadata.
alter table "llm_invocations" alter column "project_id" drop not null;
