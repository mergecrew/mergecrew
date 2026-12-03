-- The task a run works on, saved on the run itself: its title (first
-- line of the task) and goal (the rest of the task text), plus the task
-- row it came from. Before this, the runs list could only find a run's
-- task through the task row that a Planner / PM step had claimed, so
-- runs that stopped before that step, or whose task was never linked,
-- showed as untitled.
alter table "daily_runs"
  add column if not exists "task_title" text,
  add column if not exists "task_goal" text,
  add column if not exists "task_intent_id" uuid;

-- Backfill from the task each existing run picked up (the oldest one,
-- when a run picked up several). Same rules as runTaskFromIntentBody in
-- packages/domain/src/task-intent.ts: leading [budget-profile] tags and
-- a leading markdown heading marker are dropped, the first line is the
-- title (max 200 characters), the rest is the goal (max 2000). Runs
-- with no picked-up task stay untitled: nothing else says reliably what
-- they were for.
with picked as (
  select distinct on (i.picked_up_run_id)
         i.picked_up_run_id as run_id,
         i.id as intent_id,
         regexp_replace(i.body, '^\s*(\[[A-Za-z0-9][A-Za-z0-9_-]*\]\s*)*', '') as body
    from "intent_inbox_items" i
   where i.picked_up_run_id is not null
   order by i.picked_up_run_id, i.created_at asc, i.id asc
), split as (
  select run_id,
         intent_id,
         case when strpos(body, E'\n') = 0 then body
              else left(body, strpos(body, E'\n') - 1) end as first_line,
         case when strpos(body, E'\n') = 0 then ''
              else substr(body, strpos(body, E'\n') + 1) end as rest
    from picked
)
update "daily_runs" r
   set task_intent_id = s.intent_id,
       task_title = nullif(left(btrim(regexp_replace(s.first_line, '^#{1,6}\s+', ''), E' \t\r\n'), 200), ''),
       task_goal = nullif(left(btrim(s.rest, E' \t\r\n'), 2000), '')
  from split s
 where r.id = s.run_id
   and r.task_title is null
   and r.task_intent_id is null;
