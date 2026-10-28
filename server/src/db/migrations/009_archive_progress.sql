-- task-23: archive-stage progress for the task UI / QQ status replies.
--
-- The real incident: a 2.85GB file finished downloading, then spent 9m11s in
-- archiving (NAS copy 424s + remote verify/rename 127s). The task page showed
-- state=archiving with progress stuck at 100%, and the QQ status reply said
-- "正在下载，已经完成 100%", so the user thought it had hung.
--
-- `archive_phase` is one of 'copying' | 'verifying' | 'publishing' (NULL when
-- not archiving); byte progress is tracked separately from download progress.
-- Existing rows default to 0/NULL, keeping historical tasks readable.
ALTER TABLE download_tasks ADD COLUMN archive_phase TEXT;
ALTER TABLE download_tasks ADD COLUMN archive_progress_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE download_tasks ADD COLUMN archive_total_bytes INTEGER;
