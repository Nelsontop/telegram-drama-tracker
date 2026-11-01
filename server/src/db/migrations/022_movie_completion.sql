-- task-37: movies are single resources — an archived file means "已完结".
--
-- "Archived" uses the system-wide rule `verify_state <> 'missing'` (coverage,
-- QQ `countArchivedMedia`, reconcile). Rows flagged `missing` lost their file
-- and must NOT complete the movie.
--
-- Backfill only. This migration is intentionally silent: it rewrites the status
-- without touching `updated_at` and without writing an audit event. Going
-- forward `syncAiredCompletion()` (called by the archive path / recompute) owns
-- the audit event, so the historical rows stay event-free instead of producing
-- a fake timeline entry at migration time.
--
-- Idempotent by construction: the WHERE clause stops matching once the row is
-- `completed`. The runner also wraps every migration in a single transaction.
UPDATE dramas SET status = 'completed'
 WHERE media_type = 'movie' AND status = 'watching'
   AND EXISTS (
     SELECT 1 FROM media_files m
      WHERE m.drama_id = dramas.id AND m.verify_state <> 'missing'
   );
