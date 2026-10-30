-- Business JSON → relational tables (batch 2, cleanup of
-- docs/implementation/json-to-tables-plan.md).
--
-- All code now reads/writes the typed columns and child tables created by
-- `018_candidate_intent_revision_tables.sql`, so the last three business JSON
-- columns are dropped.
-- The runner wraps each migration file in its own BEGIN/COMMIT: 018 and 019 are
-- separate transactions. This file is atomic on its own; 018 alone leaves the
-- legacy columns in place and is compatible with the new code (deploying 018 and
-- 019 together in one runner pass is the intended sequence).
--
-- Intentionally RETAINED JSON (audit/cache/backup, not business state):
--   events.data_json                -- append-only event payload
--   import_batches.summary_json     -- import report (audit)
--   backups.manifest_json           -- self-describing backup format
--   qq_commands.args_json           -- transient command state
--   metadata_cache.result_json      -- provider response cache
--
-- No index/trigger/view references the dropped columns (checked against all
-- earlier migrations), so no dependent object has to be removed first.

ALTER TABLE candidates DROP COLUMN parsed_json;

ALTER TABLE qq_commands DROP COLUMN intent_json;

ALTER TABLE subscription_revisions DROP COLUMN rules_json;
