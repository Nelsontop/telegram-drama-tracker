-- Package 1: missing-episode governance (robustness review §2 包一).
--
-- 1. Per-subscription cursors: one source can carry several subscriptions, so a
--    single `sources.cursor_json` let one subscription advance the scan position
--    of another and structurally skip episodes. Each subscription now owns two
--    independent positions:
--      - latest_cursor:   where the newest-page sweep reached (diagnostics);
--      - backfill_cursor: how far the older-history sweep has progressed.
--    `backfill_cursor` only ever moves towards older messages; `fromLatest`
--    scans never touch it.
--    Existing `sources.cursor_json` values are migrated to the backfill position
--    of every subscription already attached to that source. The column itself is
--    kept for backward-compatible reads (services/sources.ts) but the scheduler
--    no longer advances it.
--
-- 2. `scheduler_rebuilds` counts how many times the scheduler has re-queued a
--    failed task with backoff (10m -> 1h -> 6h). Once the budget is exhausted the
--    task leaves the automatic loop and becomes `awaiting_manual`.
--
-- 3. `reconcile_runs` records the daily source-vs-media reconciliation, both as
--    the once-per-day guard and as an audit trail. Times are stored as ISO
--    strings, matching every other table.

CREATE TABLE IF NOT EXISTS subscription_cursors (
  subscription_id INTEGER PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
  latest_cursor TEXT,
  latest_scanned_at TEXT,
  backfill_cursor TEXT,
  backfill_scanned_at TEXT,
  backfill_done INTEGER NOT NULL DEFAULT 0,
  backfill_pages INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Seed one cursor row per existing subscription. `cursor_json` historically
-- held either a JSON scalar string (`"12"`) or `{"cursor": "12"}`; both shapes
-- are normalised to a plain cursor string.
INSERT INTO subscription_cursors
  (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
   backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
SELECT
  s.id,
  NULL,
  NULL,
  CASE
    WHEN src.cursor_json IS NULL THEN NULL
    WHEN json_valid(src.cursor_json) AND json_type(src.cursor_json) = 'object'
      THEN CAST(json_extract(src.cursor_json, '$.cursor') AS TEXT)
    WHEN json_valid(src.cursor_json) AND json_type(src.cursor_json) IN ('text', 'integer', 'real')
      THEN CAST(json_extract(src.cursor_json, '$') AS TEXT)
    ELSE NULL
  END,
  NULL,
  0,
  0,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM subscriptions s
JOIN sources src ON src.id = s.source_id
ON CONFLICT(subscription_id) DO NOTHING;

ALTER TABLE download_tasks ADD COLUMN scheduler_rebuilds INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS reconcile_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  lookback_days INTEGER NOT NULL,
  sources_scanned INTEGER NOT NULL DEFAULT 0,
  messages_scanned INTEGER NOT NULL DEFAULT 0,
  gaps_found INTEGER NOT NULL DEFAULT 0,
  tasks_created INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_reconcile_runs_status ON reconcile_runs (status, finished_at);
CREATE INDEX IF NOT EXISTS idx_tasks_rebuilds ON download_tasks (state, scheduler_rebuilds);
