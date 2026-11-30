-- Move stored model IDs off the retired / retiring Claude defaults (#884).
-- Providers created without an explicit model list were seeded with these
-- IDs, and profiles reference them as "<providerId>/<modelId>". Lifecycle
-- YAML is user-authored and left alone.

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('claude-sonnet-4-5', 'claude-sonnet-5-5'),
    ('claude-haiku-4-5', 'claude-haiku-5-5'),
    ('claude-sonnet-4-5-20250929', 'claude-sonnet-5-5'),
    ('claude-haiku-4-5-20251001', 'claude-haiku-5-5'),
    ('anthropic.claude-3-5-sonnet-20241022-v2:0', 'global.anthropic.claude-sonnet-5-5'),
    ('anthropic.claude-3-5-haiku-20241022-v1:0', 'global.anthropic.claude-haiku-5-5')
  ) AS m(old_id, new_id) LOOP
    UPDATE "llm_providers"
       SET "capability_overrides" = replace("capability_overrides"::text,
             '"' || r.old_id || '"', '"' || r.new_id || '"')::jsonb
     WHERE "capability_overrides"::text LIKE '%"' || r.old_id || '"%';

    UPDATE "llm_profiles"
       SET "preference_order" = replace(replace("preference_order"::text,
             '"' || r.old_id || '"', '"' || r.new_id || '"'),
             '/' || r.old_id || '"', '/' || r.new_id || '"')::jsonb,
           "capability_routing" = replace(replace("capability_routing"::text,
             '"' || r.old_id || '"', '"' || r.new_id || '"'),
             '/' || r.old_id || '"', '/' || r.new_id || '"')::jsonb
     WHERE "preference_order"::text LIKE '%' || r.old_id || '"%'
        OR "capability_routing"::text LIKE '%' || r.old_id || '"%';
  END LOOP;
END $$;

-- A provider that already listed the new ID now has it twice; keep the
-- first occurrence and the original order.
UPDATE "llm_providers" p
   SET "capability_overrides" = jsonb_set(p."capability_overrides", '{models}', (
         SELECT jsonb_agg(d.v ORDER BY d.o)
           FROM (SELECT DISTINCT ON (e.v) e.v, e.o
                   FROM jsonb_array_elements(p."capability_overrides"->'models') WITH ORDINALITY AS e(v, o)
                  ORDER BY e.v, e.o) d))
 WHERE jsonb_typeof(p."capability_overrides"->'models') = 'array'
   AND jsonb_array_length(p."capability_overrides"->'models') > 0;
