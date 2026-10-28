-- Drama metadata enrichment (task-24): audit columns + provider response cache.
--
-- `metadata_*` columns record where the auto-filled values came from. They are
-- audit-only: the actual values stay in `total_episodes` / `poster_url` so the
-- rest of the app keeps a single source of truth. Manual edits set
-- `metadata_provider='manual'` and are never overwritten by enrichment.
--
-- `metadata_cache` stores raw provider payloads (success 30d, failure 1d) keyed by
-- provider + normalized query so a Chromium-backed 百度百科 hit is reused instead
-- of being re-crawled. The payload is JSON; raw HTML is never stored.

ALTER TABLE dramas ADD COLUMN metadata_provider TEXT;
ALTER TABLE dramas ADD COLUMN metadata_confidence REAL;
ALTER TABLE dramas ADD COLUMN metadata_fetched_at TEXT;
ALTER TABLE dramas ADD COLUMN metadata_note TEXT;

CREATE TABLE IF NOT EXISTS metadata_cache (
  provider TEXT NOT NULL,
  query_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (provider, query_key)
);

CREATE INDEX IF NOT EXISTS idx_metadata_cache_expires ON metadata_cache (expires_at);
