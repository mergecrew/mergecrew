-- Land where the user left off (#955).
--
-- memberships.last_visited_at          when the member last opened a page in
--                                      this org.
-- memberships.last_visited_project_id  the last project page they opened in
--                                      this org. Plain uuid (no FK): projects
--                                      are soft-deleted, so the API re-checks
--                                      the project on read.
--
-- Keyed on the membership, so removing a member also drops where they'd
-- land. RLS: no policy changes. Idempotent.

alter table "memberships"
  add column if not exists "last_visited_at" timestamptz(6),
  add column if not exists "last_visited_project_id" uuid;
