-- Whether an org's monthly spend limit is its own or the default (#888).
-- A new org stores the default ($100) in `monthly_spend_cap_usd` when it
-- is created, so the stored value alone can't tell the two apart. Non-null
-- here = an admin set the limit.
ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "monthly_spend_cap_set_at" TIMESTAMPTZ(6);

-- Existing orgs: a stored limit other than the default was set by an
-- admin. A stored 100 is the creation default (or equal to it), so it
-- stays reported as the default.
UPDATE "organizations"
  SET "monthly_spend_cap_set_at" = "updated_at"
  WHERE "monthly_spend_cap_usd" IS NOT NULL
    AND "monthly_spend_cap_usd" <> 100
    AND "monthly_spend_cap_set_at" IS NULL;
