-- Opt-in: mergecrew merges its own pull requests (with its GitHub App)
-- once the reviewer approved, checks pass and the risk score is at or
-- under the threshold. Off by default.
ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "auto_merge_pull_requests" BOOLEAN NOT NULL DEFAULT FALSE;
