-- Per-step runner-agent tokens (GitHub Actions, Fargate BYO) expire, are
-- scoped to one step, and are handed to the launched agent as a one-time
-- code it exchanges for the token. Admin-enrolled agents keep these null.
alter table "runner_agents"
  add column if not exists "expires_at" timestamptz(6),
  add column if not exists "bound_step_id" uuid,
  add column if not exists "exchange_code_hash" text,
  add column if not exists "exchange_code_expires_at" timestamptz(6);

create unique index if not exists "runner_agents_exchange_code_hash_key"
  on "runner_agents" ("exchange_code_hash");
