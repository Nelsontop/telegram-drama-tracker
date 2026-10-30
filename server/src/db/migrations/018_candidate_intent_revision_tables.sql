-- Business JSON → relational tables (batch 2 of
-- docs/implementation/json-to-tables-plan.md).
--
-- Replaces the last three *business* JSON columns with typed scalar columns and
-- include/exclude child tables:
--   candidates.parsed_json               → parsed_* columns
--   qq_commands.intent_json              → intent_* columns
--   subscription_revisions.rules_json    → quality_pref / start_episode +
--                                          subscription_revision_include/exclude
--
-- The legacy JSON columns are kept for one release so this file is compatible
-- with the current code while it switches over; `019` drops them afterwards.
-- The runner wraps every migration file in its own BEGIN/COMMIT: 018 and 019 are
-- two independent transactions and must not be assumed to roll back together.

/* ------------------------------------------------------------------ */
/* candidates: parser snapshot → typed columns                         */
/* ------------------------------------------------------------------ */

ALTER TABLE candidates ADD COLUMN parsed_season INTEGER;
ALTER TABLE candidates ADD COLUMN parsed_episode INTEGER;
ALTER TABLE candidates ADD COLUMN parsed_range_from INTEGER;
ALTER TABLE candidates ADD COLUMN parsed_range_to INTEGER;
ALTER TABLE candidates ADD COLUMN parsed_quality TEXT;
ALTER TABLE candidates ADD COLUMN parsed_collection INTEGER NOT NULL DEFAULT 0;

-- Backfill only well-formed JSON; a malformed/legacy snapshot keeps every column
-- NULL (collection defaults to 0) instead of aborting the migration.
UPDATE candidates
   SET parsed_season = json_extract(parsed_json, '$.season'),
       parsed_episode = json_extract(parsed_json, '$.episode'),
       parsed_range_from = json_extract(parsed_json, '$.episodeRange.from'),
       parsed_range_to = json_extract(parsed_json, '$.episodeRange.to'),
       parsed_quality = json_extract(parsed_json, '$.quality'),
       parsed_collection = CASE
         WHEN json_extract(parsed_json, '$.collection') IN (1, 'true') THEN 1
         ELSE 0
       END
 WHERE json_valid(parsed_json);

/* ------------------------------------------------------------------ */
/* qq_commands: LLM intent audit → typed columns                       */
/* ------------------------------------------------------------------ */

ALTER TABLE qq_commands ADD COLUMN intent_kind TEXT;
ALTER TABLE qq_commands ADD COLUMN intent_title TEXT;
ALTER TABLE qq_commands ADD COLUMN intent_choice_index INTEGER;
ALTER TABLE qq_commands ADD COLUMN intent_reason TEXT;
ALTER TABLE qq_commands ADD COLUMN intent_model TEXT;
ALTER TABLE qq_commands ADD COLUMN intent_latency_ms INTEGER;
ALTER TABLE qq_commands ADD COLUMN intent_error TEXT;

UPDATE qq_commands
   SET intent_kind = json_extract(intent_json, '$.kind'),
       intent_title = json_extract(intent_json, '$.dramaTitle'),
       intent_choice_index = json_extract(intent_json, '$.choiceIndex'),
       intent_reason = json_extract(intent_json, '$.reason'),
       intent_model = json_extract(intent_json, '$.model'),
       intent_latency_ms = json_extract(intent_json, '$.latencyMs'),
       intent_error = json_extract(intent_json, '$.error')
 WHERE json_valid(intent_json);

-- `intent_source` already existed (migration 004) and stays authoritative; only
-- rows that never got one inherit it from the audited intent.
UPDATE qq_commands
   SET intent_source = COALESCE(intent_source, json_extract(intent_json, '$.source'))
 WHERE json_valid(intent_json);

/* ------------------------------------------------------------------ */
/* subscription_revisions: rule snapshot → scalars + child tables      */
/* ------------------------------------------------------------------ */

ALTER TABLE subscription_revisions ADD COLUMN quality_pref TEXT;
ALTER TABLE subscription_revisions ADD COLUMN start_episode INTEGER;

CREATE TABLE subscription_revision_include (
  revision_id INTEGER NOT NULL REFERENCES subscription_revisions(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (revision_id, keyword)
);

CREATE TABLE subscription_revision_exclude (
  revision_id INTEGER NOT NULL REFERENCES subscription_revisions(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (revision_id, keyword)
);

UPDATE subscription_revisions
   SET quality_pref = json_extract(rules_json, '$.qualityPref'),
       start_episode = json_extract(rules_json, '$.startEpisode')
 WHERE json_valid(rules_json);

-- Array element order is preserved as `sort_order`; malformed or non-array
-- values degrade to an empty list instead of failing the migration.
INSERT OR IGNORE INTO subscription_revision_include (revision_id, keyword, sort_order)
SELECT r.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM subscription_revisions r, json_each(
  CASE
    WHEN r.rules_json IS NOT NULL
     AND json_valid(r.rules_json)
     AND json_type(r.rules_json, '$.include') = 'array' THEN r.rules_json
    ELSE '[]'
  END,
  '$.include'
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

INSERT OR IGNORE INTO subscription_revision_exclude (revision_id, keyword, sort_order)
SELECT r.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM subscription_revisions r, json_each(
  CASE
    WHEN r.rules_json IS NOT NULL
     AND json_valid(r.rules_json)
     AND json_type(r.rules_json, '$.exclude') = 'array' THEN r.rules_json
    ELSE '[]'
  END,
  '$.exclude'
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';
