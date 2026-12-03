-- The comment mergecrew posts on a GitHub issue when a run picks up the
-- task that came from it: one comment per run, edited when the run
-- fails or is cancelled instead of posting another. The id is GitHub's
-- comment id; the state is what the comment last said (started, failed,
-- cancelled), so a replayed event changes nothing.
alter table "intent_inbox_items"
  add column if not exists "issue_comment_id" text,
  add column if not exists "issue_comment_state" text;
