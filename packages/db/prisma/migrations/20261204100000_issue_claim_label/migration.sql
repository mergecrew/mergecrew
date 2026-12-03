-- The in-progress label mergecrew puts on a GitHub issue while a run
-- works on the task that came from it. The state says what the run did
-- with the label (checked, added, kept, removed, skipped) and the run id
-- names the run that did it, so a replayed event changes nothing and a
-- task handed back to the queue still gets its label removed.
alter table "intent_inbox_items"
  add column if not exists "issue_label_state" text,
  add column if not exists "issue_label_run_id" uuid;
