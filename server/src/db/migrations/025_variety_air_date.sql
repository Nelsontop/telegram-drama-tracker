-- 综艺「日期命名」支持（docs/implementation/variety-date-mode-plan.md §2.1）。
--
-- Variety shows are often published by air date (`2026.10.24-期`) instead of a
-- 期号. Date-named episodes use a synthetic episode key:
--   season_number = 1
--   episode_number = YYYYMMDD * 10 + (part ?? 0)   -- 整期 0 / 上 1 / 下 2
--   air_date = 'YYYY-MM-DD', part = 1 | 2 | NULL
-- so the existing task/dedupe paths keep working while the display layer uses
-- `air_date`; `20261105 上` and `20261105 下` are two distinct units.
--
-- `variety_format` records which naming the drama actually uses:
--   'episode' | 'date' | NULL (non-variety / not yet observed)
-- No CHECK constraints, matching migration 007's "future kinds need no rebuild"
-- style. Existing rows stay NULL; no backfill (there is no stored date data).

ALTER TABLE dramas ADD COLUMN variety_format TEXT;
ALTER TABLE candidates ADD COLUMN air_date TEXT;
ALTER TABLE episodes ADD COLUMN air_date TEXT;
ALTER TABLE candidates ADD COLUMN part INTEGER;
ALTER TABLE episodes ADD COLUMN part INTEGER;

CREATE INDEX IF NOT EXISTS idx_candidates_air_date ON candidates(drama_id, air_date);
CREATE INDEX IF NOT EXISTS idx_episodes_air_date ON episodes(drama_id, air_date);
