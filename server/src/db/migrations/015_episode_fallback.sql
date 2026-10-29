-- Per-episode automatic source fallback (docs/implementation/episode-fallback-plan.md).
--
-- A subscription is either the drama's primary rule (`kind='primary'`, the one
-- the detail page edits) or a short-lived helper created by the scheduler when a
-- primary task exhausted its retries (`kind='fallback'`). A fallback only tracks
-- the episodes listed in `fallback_episodes_json`, is disabled as soon as those
-- episodes have media or a live task, and never publishes drama coverage.
ALTER TABLE subscriptions ADD COLUMN kind TEXT NOT NULL DEFAULT 'primary';
ALTER TABLE subscriptions ADD COLUMN fallback_episodes_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX IF NOT EXISTS idx_subscriptions_kind ON subscriptions (kind, drama_id);
