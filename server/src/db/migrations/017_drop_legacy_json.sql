-- Business JSON → relational tables (phase 3 of docs/implementation/json-to-tables-plan.md).
--
-- All code now reads/writes the tables created by `016_business_json_tables.sql`,
-- so the legacy business JSON columns and the old `settings` table are dropped.
-- The runner wraps each migration file in its own BEGIN/COMMIT: 016 and 017 are
-- separate transactions. This file is atomic on its own; 016 alone leaves the
-- legacy columns in place and is compatible with the new code (deploying 016 and
-- 017 together in one runner pass is the intended sequence).
--
-- Intentionally RETAINED JSON (audit/cache/backup, not business state):
--   subscription_revisions.rules_json  -- rule history snapshot (audit)
--   candidates.parsed_json             -- parser snapshot (audit)
--   events.data_json                   -- append-only event payload
--   import_batches.summary_json        -- import report (audit)
--   backups.manifest_json              -- self-describing backup format
--   qq_commands.args_json              -- transient command state
--   qq_commands.intent_json            -- LLM intent audit
--   metadata_cache.result_json         -- provider response cache
--
-- No index/trigger/view references the dropped columns (checked against all
-- earlier migrations), so no dependent object has to be removed first.

ALTER TABLE dramas DROP COLUMN aliases_json;
ALTER TABLE dramas DROP COLUMN cast_json;
ALTER TABLE dramas DROP COLUMN directors_json;
ALTER TABLE dramas DROP COLUMN genres_json;

ALTER TABLE subscriptions DROP COLUMN include_json;
ALTER TABLE subscriptions DROP COLUMN exclude_json;
ALTER TABLE subscriptions DROP COLUMN missing_json;
ALTER TABLE subscriptions DROP COLUMN fallback_episodes_json;

ALTER TABLE qq_commands DROP COLUMN task_ids_json;

-- `subscription_cursors` is authoritative; the shared legacy column is retired.
ALTER TABLE sources DROP COLUMN cursor_json;

-- Old JSON blob table: replaced by `app_settings`, `qq_group_allowlist` and
-- `maintenance_state`.
DROP TABLE settings;
