-- Extra drama metadata (task-32): synopsis, cast/directors, air date, genres,
-- region/language and per-episode runtime. All nullable so older rows and
-- providers without the field stay valid; the values are plain app state (the
-- provider/confidence audit columns stay in 005).
--
-- Array-like fields are stored as JSON text arrays (same convention as
-- `dramas.aliases_json`). `first_air_date` is normalized to YYYY-MM-DD when the
-- provider value can be parsed; `episode_runtime` keeps the provider wording
-- (e.g. 「45分钟」).

ALTER TABLE dramas ADD COLUMN synopsis TEXT;
ALTER TABLE dramas ADD COLUMN cast_json TEXT;
ALTER TABLE dramas ADD COLUMN directors_json TEXT;
ALTER TABLE dramas ADD COLUMN first_air_date TEXT;
ALTER TABLE dramas ADD COLUMN genres_json TEXT;
ALTER TABLE dramas ADD COLUMN region TEXT;
ALTER TABLE dramas ADD COLUMN language TEXT;
ALTER TABLE dramas ADD COLUMN episode_runtime TEXT;
