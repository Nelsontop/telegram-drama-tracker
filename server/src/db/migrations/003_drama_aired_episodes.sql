-- Aired boundary (task-21): manually known "how many episodes have aired".
--
-- NULL  = not set manually (boundary derives from auto-completion / observedMax)
-- 0     = nothing has aired yet (no episode may be scheduled)
-- N > 0 = only episodes <= N are considered aired/missing; > N are "upcoming".
--
-- SQLite has no "ADD COLUMN IF NOT EXISTS"; the migration runner applies each
-- file exactly once inside a transaction (see server/src/db/index.ts), which makes
-- this statement idempotent at the migration level.
ALTER TABLE dramas ADD COLUMN aired_episodes INTEGER;
