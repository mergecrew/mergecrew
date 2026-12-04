-- Steps on a bring-your-own runner: the supervisor registers the sha256
-- of a per-step dispatch token here when it starts the step, and must
-- present the token to dispatch sandbox ops for it.
alter table "agent_steps"
  add column if not exists "dispatch_token_hash" text,
  add column if not exists "dispatch_token_expires_at" timestamptz(6);
