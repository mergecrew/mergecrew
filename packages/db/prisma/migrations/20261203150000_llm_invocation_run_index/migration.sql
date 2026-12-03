-- Per-run usage lookups: the runs list cost and cache columns, the run
-- page cost panel and the efficiency summary group llm_invocations by
-- run_id. The existing indexes lead with organization_id / project_id
-- and occurred_at, so these lookups scanned every row of the org. A pure
-- addition (see 20260515000000_hot_path_indexes for the CONCURRENTLY note
-- on large tables).
create index if not exists
  "llm_invocations_run_id_idx"
  on "llm_invocations" ("run_id");
