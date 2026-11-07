-- 综艺「多段视频」支持（docs/implementation/variety-multiseg-plan.md §4）。
--
-- A real 期 may be uploaded as several independent video messages:
--   《后会友期》20261105期下 ... + 后2026_11_05_第4期（下）_4K_..._seg1.mp4
--   (empty text)                 + ..._seg2.mp4
--   (empty text)                 + ..._seg3.mp4
-- Only seg1 carries the show title, so the other segments are stored as
-- `excluded` by the title gate. These columns let ingest remember which segment
-- a candidate is and which 期 unit (segment_base) it belongs to, so the
-- scheduler layer can associate continuations and download every segment.
--
-- `episodes` gains no rows/columns: one 期 unit stays one episode row and each
-- segment becomes its own candidate/task/media file. Readers treat old rows as
-- segment 1 via `COALESCE(segment_index, 1)`.
--
-- No CHECK constraints, matching migration 007/025's "future kinds need no
-- rebuild" style. Only variety persists these fields; tv/movie stay NULL.
-- Existing rows stay NULL; the next scan backfills them via the normal upsert,
-- and historical excluded continuations are repaired by the ingest relink step.

ALTER TABLE candidates   ADD COLUMN segment_index INTEGER; -- 1..N；NULL = 未标注
ALTER TABLE candidates   ADD COLUMN segment_base TEXT;     -- 组键（去时间码/segN）
ALTER TABLE download_tasks ADD COLUMN segment_index INTEGER; -- NULL/1 = 单段或旧行
ALTER TABLE media_files  ADD COLUMN segment_index INTEGER;   -- NULL/1 = 单段或旧行

CREATE INDEX IF NOT EXISTS idx_candidates_segment ON candidates(drama_id, segment_base);
CREATE INDEX IF NOT EXISTS idx_media_episode_segment ON media_files(episode_id, segment_index);
