-- Safe-by-default spend (#888). `monthly_spend_cap_usd` NULL now means the
-- default monthly limit ($100), not unlimited. Turning the limit off is a
-- deliberate setting recorded here: non-null = no monthly limit.
-- No backfill: every existing org without a limit gets the default.
ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "monthly_spend_cap_disabled_at" TIMESTAMPTZ(6);
