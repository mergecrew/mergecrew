-- GitHub issues as the backlog. A trusted issue on the project's
-- connected repo becomes a queued task keyed by
-- `github:issue:<owner>/<repo>#<n>`; the issue's URL and number are kept
-- for display, and a cancelled task says why it was cancelled so the
-- issue sync only requeues what it cancelled itself.
alter table "intent_inbox_items"
  add column if not exists "issue_url" text,
  add column if not exists "issue_number" integer,
  add column if not exists "cancel_reason" text;

-- At most one queued task per issue: the webhook and the reconcile pass
-- can race on the same issue, and the second insert must fail rather
-- than queue a duplicate.
create unique index if not exists "intent_inbox_items_queued_issue_key"
  on "intent_inbox_items" ("project_id", "source_key")
  where "status" = 'queued' and "source_key" like 'github:issue:%';
