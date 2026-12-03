-- Repo files / folders picked as context for a queued task (the "New
-- task" form on the project's Tasks page). Paths are relative to the repo
-- root; the Planner reads them before planning.
alter table "intent_inbox_items"
  add column if not exists "context_paths" text[] not null default '{}';
