-- Run order for queued tasks: lower is taken first, NULL after every
-- ranked task (oldest first). Issue tasks get a rank from the tracker's
-- priority order (milestones / labels, most important first).
ALTER TABLE "intent_inbox_items"
  ADD COLUMN IF NOT EXISTS "queue_rank" INTEGER;

CREATE INDEX IF NOT EXISTS "intent_inbox_items_project_id_status_queue_rank_created_at_idx"
  ON "intent_inbox_items" ("project_id", "status", "queue_rank", "created_at");
