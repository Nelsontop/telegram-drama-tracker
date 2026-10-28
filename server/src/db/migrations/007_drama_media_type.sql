-- task-35: distinguish TV series from movies.
--
-- `media_type` is a first-class drama attribute used by both the metadata
-- classifier and the subscription scanner (task-36: movie mode does not track
-- episodes). `unknown` is the default for existing rows and for dramas whose
-- metadata providers cannot classify them; no CHECK constraint so future kinds
-- (e.g. variety/anime) can be added without a table rebuild.

ALTER TABLE dramas ADD COLUMN media_type TEXT NOT NULL DEFAULT 'unknown';
