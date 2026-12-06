-- Full-text search over a project's run history (the history.search
-- skill). Timeline events, stored tool calls and changeset comments get a
-- generated tsvector column with a GIN index.
--
-- history_search_text() is the text that gets indexed (and that search
-- snippets are cut from): JSON escapes for newlines and tabs become
-- spaces, and text longer than 64,000 characters keeps its first and last
-- 32,000 (a test log's summary is usually at the end). The cap keeps
-- every tsvector far below Postgres's 1 MB limit, so an insert can never
-- fail because its output was too large to index.
CREATE OR REPLACE FUNCTION history_search_text(doc text)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
AS $$
  SELECT regexp_replace(
    CASE
      WHEN length(doc) <= 64000 THEN doc
      ELSE left(doc, 32000) || ' ' || right(doc, 32000)
    END,
    '\\[nrt]', ' ', 'g')
$$;

ALTER TABLE "timeline_events"
  ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english'::regconfig, history_search_text("type" || ' ' || "payload"::text))
  ) STORED;

CREATE INDEX IF NOT EXISTS "timeline_events_search_tsv_idx"
  ON "timeline_events" USING GIN ("search_tsv");

ALTER TABLE "tool_calls"
  ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector(
      'english'::regconfig,
      history_search_text(
        "skill_name" || ' ' || "input"::text || ' ' || coalesce("output"::text, '')
      )
    )
  ) STORED;

CREATE INDEX IF NOT EXISTS "tool_calls_search_tsv_idx"
  ON "tool_calls" USING GIN ("search_tsv");

ALTER TABLE "changeset_comments"
  ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english'::regconfig, history_search_text("file_path" || ' ' || "body"))
  ) STORED;

CREATE INDEX IF NOT EXISTS "changeset_comments_search_tsv_idx"
  ON "changeset_comments" USING GIN ("search_tsv");
