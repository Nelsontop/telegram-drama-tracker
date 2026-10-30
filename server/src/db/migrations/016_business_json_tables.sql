-- Business JSON → relational tables (phase 1 of docs/implementation/json-to-tables-plan.md).
--
-- Creates the new tables and backfills them from the legacy JSON columns. The
-- legacy columns are left in place on purpose: code switches over in phases 2/3
-- and `017` drops them afterwards.

/* ------------------------------------------------------------------ */
/* New tables                                                          */
/* ------------------------------------------------------------------ */

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE qq_group_allowlist (
  group_openid TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE maintenance_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  started_at TEXT,
  updated_at TEXT
);

CREATE TABLE poster_assets (
  drama_id INTEGER PRIMARY KEY REFERENCES dramas(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  local_path TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE drama_aliases (
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (drama_id, alias)
);

CREATE TABLE drama_cast (
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (drama_id, name)
);

CREATE TABLE drama_directors (
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (drama_id, name)
);

CREATE TABLE drama_genres (
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  genre TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (drama_id, genre)
);

CREATE TABLE subscription_include (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, keyword)
);

CREATE TABLE subscription_exclude (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, keyword)
);

CREATE TABLE subscription_missing (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, season, episode)
);

CREATE TABLE subscription_fallback_episodes (
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, season, episode)
);

CREATE TABLE qq_command_tasks (
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (command_id, task_id)
);

CREATE INDEX idx_qq_command_tasks_task ON qq_command_tasks(task_id);

/* ------------------------------------------------------------------ */
/* Backfill: dramas                                                    */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO drama_aliases (drama_id, alias, sort_order)
SELECT d.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM dramas d, json_each(
  CASE
    WHEN d.aliases_json IS NOT NULL
     AND json_valid(d.aliases_json)
     AND json_type(d.aliases_json) = 'array' THEN d.aliases_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

INSERT OR IGNORE INTO drama_cast (drama_id, name, sort_order)
SELECT d.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM dramas d, json_each(
  CASE
    WHEN d.cast_json IS NOT NULL
     AND json_valid(d.cast_json)
     AND json_type(d.cast_json) = 'array' THEN d.cast_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

INSERT OR IGNORE INTO drama_directors (drama_id, name, sort_order)
SELECT d.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM dramas d, json_each(
  CASE
    WHEN d.directors_json IS NOT NULL
     AND json_valid(d.directors_json)
     AND json_type(d.directors_json) = 'array' THEN d.directors_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

INSERT OR IGNORE INTO drama_genres (drama_id, genre, sort_order)
SELECT d.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM dramas d, json_each(
  CASE
    WHEN d.genres_json IS NOT NULL
     AND json_valid(d.genres_json)
     AND json_type(d.genres_json) = 'array' THEN d.genres_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

/* ------------------------------------------------------------------ */
/* Backfill: subscriptions                                             */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO subscription_include (subscription_id, keyword, sort_order)
SELECT s.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM subscriptions s, json_each(
  CASE
    WHEN s.include_json IS NOT NULL
     AND json_valid(s.include_json)
     AND json_type(s.include_json) = 'array' THEN s.include_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

INSERT OR IGNORE INTO subscription_exclude (subscription_id, keyword, sort_order)
SELECT s.id, trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM subscriptions s, json_each(
  CASE
    WHEN s.exclude_json IS NOT NULL
     AND json_valid(s.exclude_json)
     AND json_type(s.exclude_json) = 'array' THEN s.exclude_json
    ELSE '[]'
  END
) j
WHERE j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

-- `missing_json` holds `[{season, episode}]`. Malformed entries are skipped,
-- a missing season defaults to 1 and duplicate (season, episode) rows collapse.
INSERT OR IGNORE INTO subscription_missing (subscription_id, season, episode)
SELECT
  s.id,
  CAST(COALESCE(json_extract(j.value, '$.season'), 1) AS INTEGER),
  CAST(json_extract(j.value, '$.episode') AS INTEGER)
FROM subscriptions s, json_each(
  CASE
    WHEN s.missing_json IS NOT NULL
     AND json_valid(s.missing_json)
     AND json_type(s.missing_json) = 'array' THEN s.missing_json
    ELSE '[]'
  END
) j
WHERE j.type = 'object'
  AND json_type(j.value, '$.episode') IN ('integer', 'real')
  AND (
    json_type(j.value, '$.season') IS NULL
    OR json_type(j.value, '$.season') IN ('integer', 'real')
  );

INSERT OR IGNORE INTO subscription_fallback_episodes (subscription_id, season, episode)
SELECT
  s.id,
  CAST(COALESCE(json_extract(j.value, '$.season'), 1) AS INTEGER),
  CAST(json_extract(j.value, '$.episode') AS INTEGER)
FROM subscriptions s, json_each(
  CASE
    WHEN s.fallback_episodes_json IS NOT NULL
     AND json_valid(s.fallback_episodes_json)
     AND json_type(s.fallback_episodes_json) = 'array' THEN s.fallback_episodes_json
    ELSE '[]'
  END
) j
WHERE j.type = 'object'
  AND json_type(j.value, '$.episode') IN ('integer', 'real')
  AND (
    json_type(j.value, '$.season') IS NULL
    OR json_type(j.value, '$.season') IN ('integer', 'real')
  );

/* ------------------------------------------------------------------ */
/* Backfill: QQ command task ids                                       */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO qq_command_tasks (command_id, task_id, sort_order)
SELECT c.id, CAST(j.value AS INTEGER), CAST(j.key AS INTEGER)
FROM qq_commands c, json_each(
  CASE
    WHEN c.task_ids_json IS NOT NULL
     AND json_valid(c.task_ids_json)
     AND json_type(c.task_ids_json) = 'array' THEN c.task_ids_json
    ELSE '[]'
  END
) j
WHERE j.type IN ('integer', 'real');

/* ------------------------------------------------------------------ */
/* Backfill: settings `app` row                                        */
/* ------------------------------------------------------------------ */

-- Scalar keys → one `app_settings` row each. Booleans become '1'/'0' and null
-- becomes '' so the settings reader can round-trip every documented type.
INSERT OR IGNORE INTO app_settings (key, value, updated_at)
SELECT
  j.key,
  CASE j.type
    WHEN 'true' THEN '1'
    WHEN 'false' THEN '0'
    WHEN 'null' THEN ''
    ELSE CAST(j.value AS TEXT)
  END,
  s.updated_at
FROM settings s, json_each(s.value_json) j
WHERE s.key = 'app'
  AND json_valid(s.value_json)
  AND json_type(s.value_json) = 'object'
  AND j.key <> 'qqBotGroupAllowlist';

INSERT OR IGNORE INTO qq_group_allowlist (group_openid, sort_order)
SELECT trim(CAST(j.value AS TEXT)), CAST(j.key AS INTEGER)
FROM settings s, json_each(s.value_json, '$.qqBotGroupAllowlist') j
WHERE s.key = 'app'
  AND json_valid(s.value_json)
  AND json_type(s.value_json, '$.qqBotGroupAllowlist') = 'array'
  AND j.type = 'text'
  AND trim(CAST(j.value AS TEXT)) <> '';

/* ------------------------------------------------------------------ */
/* Backfill: settings `maintenance` row                                */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO maintenance_state (id, active, reason, started_at, updated_at)
SELECT
  1,
  CASE WHEN json_type(s.value_json, '$.active') = 'true' THEN 1 ELSE 0 END,
  json_extract(s.value_json, '$.reason'),
  json_extract(s.value_json, '$.startedAt'),
  s.updated_at
FROM settings s
WHERE s.key = 'maintenance'
  AND json_valid(s.value_json);

-- `poster_assets` stays empty here: `migrateLegacyPosterIndex()` imports the
-- legacy `data/posters/index.json` on startup and removes that file.
