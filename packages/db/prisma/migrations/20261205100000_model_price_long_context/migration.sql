-- Prompt-length price tiers (#885). Some models charge more per token
-- once a request's prompt passes a threshold (for example 100K tokens).
-- All columns are nullable: rows without a tier keep a single rate.
ALTER TABLE "model_price_table"
  ADD COLUMN "long_context_threshold_tokens" INTEGER,
  ADD COLUMN "long_context_input_per_million_usd" DECIMAL(10,6),
  ADD COLUMN "long_context_output_per_million_usd" DECIMAL(10,6),
  ADD COLUMN "long_context_cache_read_per_million_usd" DECIMAL(10,6),
  ADD COLUMN "long_context_cache_write_per_million_usd" DECIMAL(10,6);
