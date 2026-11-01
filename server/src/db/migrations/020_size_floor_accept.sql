-- Temporary per-subscription bypass of the global minimum download size floor
-- (QQ watch size-floor acceptance, docs/implementation/qq-push-autopick-plan.md §4).
--
-- The QQ flow only asks when *every* discovery hit is below `minDownloadSizeMb`.
-- On acceptance the subscription is saved with `allow_small_files = 1`, the
-- discovered posts are ingested/queued, and the scheduler restores the global
-- floor as soon as the initial catch-up has queued its batch. Existing rows keep
-- the floor (default 0) and are never retroactively affected.
ALTER TABLE subscriptions ADD COLUMN allow_small_files INTEGER NOT NULL DEFAULT 0;
