-- 综艺「分段自动合并成一集」（docs/implementation/variety-multiseg-plan.md §11.2）。
--
-- Once every observed segment of a 期 is archived, the merge worker concatenates
-- them losslessly (ffmpeg concat demuxer + stream copy) into the canonical
-- ` - segN`-free path and deletes the per-segment rows/files. The merged row keeps
-- `segment_index = NULL`, `merged_at` non-null and `merged_segment_count = N`.
--
-- `media_merge_jobs` is the durable job state (`pending → running → done`,
-- failures keep `attempts` + `next_retry_at`; a stale `running` row is reclaimed
-- by the worker, see plan §11.4). No CHECK constraints, matching 007/025/027.

ALTER TABLE media_files ADD COLUMN merged_at TEXT;            -- 合并产物标记
ALTER TABLE media_files ADD COLUMN merged_segment_count INTEGER; -- 已合并到的最大段号
-- 合并产物的实际时长（秒），用于崩溃后“canonical 已含新段”的认领判断。
ALTER TABLE media_files ADD COLUMN duration_seconds REAL;
CREATE INDEX IF NOT EXISTS idx_media_merged ON media_files(episode_id, merged_at);

CREATE TABLE IF NOT EXISTS media_merge_jobs (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id INTEGER NOT NULL,
  state TEXT NOT NULL,              -- pending | running | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_merge_due ON media_merge_jobs(state, next_retry_at);
