-- Step credentials are bound to one dispatch of a step. The orchestrator
-- bumps this counter on every dispatch and signs the new value into the
-- step's credential; the API accepts only the current value, so a
-- re-dispatch revokes the credential of the previous one.
alter table "agent_steps"
  add column if not exists "credential_generation" integer not null default 0;
