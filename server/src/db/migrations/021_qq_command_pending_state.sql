-- Business JSON → relational tables (batch 3 of
-- docs/implementation/json-to-tables-plan.md, §6.2).
--
-- `qq_commands.args_json` mixed three kinds of content:
--   * pending drama/source choice   `{kind:'drama'|'source', candidates:[…]}`
--   * pending size-floor acceptance `{kind:'size_accept', episodes, messages, …}`
--   * reply facts                   `{source, action, archivedCount, …}` (audit)
--
-- Only the *pending state* (business state) moves to columns/child tables. The
-- reply facts stay in `args_json`, which is retained as an audit column — there
-- is deliberately no drop-column migration after this one.
--
-- Every backfill is guarded with `json_valid(args_json)` +
-- `json_type(args_json) = 'object'`: malformed rows keep NULL pending state and
-- are not touched. Rows whose JSON was a pending question get `args_json = '{}'`
-- so the column only ever carries reply facts afterwards.

/* ------------------------------------------------------------------ */
/* qq_commands: pending question scalars                              */
/* ------------------------------------------------------------------ */

ALTER TABLE qq_commands ADD COLUMN pending_kind TEXT;
ALTER TABLE qq_commands ADD COLUMN pending_action TEXT;
ALTER TABLE qq_commands ADD COLUMN pending_title TEXT;
ALTER TABLE qq_commands ADD COLUMN pending_source_id INTEGER;
ALTER TABLE qq_commands ADD COLUMN pending_source_title TEXT;
ALTER TABLE qq_commands ADD COLUMN pending_size_floor_bytes INTEGER;
ALTER TABLE qq_commands ADD COLUMN pending_drama_id INTEGER;

/* ------------------------------------------------------------------ */
/* child tables (array order is preserved in sort_order)              */
/* ------------------------------------------------------------------ */

-- `matched_episodes` / `best_quality` / `quality_fallback` are nullable on
-- purpose: NULL means "the JSON key was absent", 0/false is kept explicit.
CREATE TABLE qq_command_choices (
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  kind TEXT NOT NULL,
  drama_id INTEGER,
  title TEXT,
  source_id INTEGER,
  matched_episodes INTEGER,
  best_quality TEXT,
  quality_fallback INTEGER,
  PRIMARY KEY (command_id, sort_order)
);

CREATE TABLE qq_command_size_episodes (
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  season INTEGER NOT NULL,
  episode INTEGER NOT NULL,
  quality TEXT,
  size_bytes INTEGER,
  file_name TEXT NOT NULL,
  PRIMARY KEY (command_id, sort_order)
);

-- Discovery messages stored for acceptance; replayed by `seedDiscoveredMessages`
-- after the user says 接受.
CREATE TABLE qq_command_size_messages (
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  message_key TEXT NOT NULL,
  link TEXT,
  text TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  PRIMARY KEY (command_id, sort_order)
);

CREATE TABLE qq_command_size_attachments (
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  message_order INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  attachment_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER,
  mime_type TEXT,
  PRIMARY KEY (command_id, message_order, sort_order)
);

/* ------------------------------------------------------------------ */
/* backfill 1: pending_kind                                           */
/* ------------------------------------------------------------------ */

UPDATE qq_commands
   SET pending_kind = json_extract(args_json, '$.kind')
 WHERE json_valid(args_json)
   AND json_type(args_json) = 'object'
   AND json_type(args_json, '$.kind') = 'text';

/* ------------------------------------------------------------------ */
/* backfill 2: size_accept scalars + accepted subscription id         */
/* ------------------------------------------------------------------ */

UPDATE qq_commands
   SET pending_title = CASE
         WHEN json_type(args_json, '$.title') = 'text'
           THEN json_extract(args_json, '$.title')
       END,
       pending_source_id = CASE
         WHEN json_type(args_json, '$.sourceId') = 'integer'
           THEN json_extract(args_json, '$.sourceId')
       END,
       pending_source_title = CASE
         WHEN json_type(args_json, '$.sourceTitle') = 'text'
           THEN json_extract(args_json, '$.sourceTitle')
       END,
       pending_size_floor_bytes = CASE
         WHEN json_type(args_json, '$.sizeFloorBytes') IN ('integer', 'real')
           THEN CAST(json_extract(args_json, '$.sizeFloorBytes') AS INTEGER)
       END,
       pending_drama_id = CASE
         WHEN json_type(args_json, '$.dramaId') = 'integer'
           THEN json_extract(args_json, '$.dramaId')
       END,
       pending_action = CASE
         WHEN json_type(args_json, '$.action') = 'text'
           THEN json_extract(args_json, '$.action')
       END
 WHERE json_valid(args_json)
   AND json_type(args_json) = 'object'
   AND json_extract(args_json, '$.kind') = 'size_accept';

-- An accepted question recorded the subscription it created. `subscription_id`
-- is authoritative; only rows that never got one inherit it from the JSON. The
-- EXISTS guard keeps a stale id (subscription deleted → FK SET NULL) from
-- aborting the migration with a foreign-key violation.
UPDATE qq_commands
   SET subscription_id = json_extract(args_json, '$.subscriptionId')
 WHERE json_valid(args_json)
   AND json_type(args_json) = 'object'
   AND json_extract(args_json, '$.kind') = 'size_accept'
   AND json_extract(args_json, '$.action') = 'accept'
   AND subscription_id IS NULL
   AND json_type(args_json, '$.subscriptionId') = 'integer'
   AND EXISTS (
     SELECT 1 FROM subscriptions s
      WHERE s.id = json_extract(qq_commands.args_json, '$.subscriptionId')
   );

/* ------------------------------------------------------------------ */
/* backfill 3: pending candidates → qq_command_choices                */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO qq_command_choices
  (command_id, sort_order, kind, drama_id, title, source_id, matched_episodes,
   best_quality, quality_fallback)
SELECT c.id,
       CAST(j.key AS INTEGER),
       COALESCE(
         CASE
           WHEN json_type(j.value, '$.kind') = 'text'
             THEN json_extract(j.value, '$.kind')
         END,
         c.pending_kind
       ),
       CASE
         WHEN json_type(j.value, '$.dramaId') = 'integer'
           THEN json_extract(j.value, '$.dramaId')
       END,
       CASE
         WHEN json_type(j.value, '$.title') = 'text'
           THEN json_extract(j.value, '$.title')
       END,
       CASE
         WHEN json_type(j.value, '$.sourceId') = 'integer'
           THEN json_extract(j.value, '$.sourceId')
       END,
       CASE
         WHEN json_type(j.value, '$.matchedEpisodes') IN ('integer', 'real')
           THEN CAST(json_extract(j.value, '$.matchedEpisodes') AS INTEGER)
       END,
       CASE
         WHEN json_type(j.value, '$.bestQuality') = 'text'
           THEN json_extract(j.value, '$.bestQuality')
       END,
       CASE
         WHEN json_type(j.value, '$.qualityFallback') IN ('true', 'false')
           THEN json_extract(j.value, '$.qualityFallback')
       END
  FROM qq_commands c, json_each(c.args_json, '$.candidates') j
 WHERE json_valid(c.args_json)
   AND json_type(c.args_json) = 'object'
   AND c.pending_kind IN ('drama', 'source')
   AND json_type(c.args_json, '$.candidates') = 'array'
   AND j.type = 'object';

/* ------------------------------------------------------------------ */
/* backfill 4a: size_accept episodes                                  */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO qq_command_size_episodes
  (command_id, sort_order, season, episode, quality, size_bytes, file_name)
SELECT c.id,
       CAST(j.key AS INTEGER),
       CAST(json_extract(j.value, '$.season') AS INTEGER),
       CAST(json_extract(j.value, '$.episode') AS INTEGER),
       CASE
         WHEN json_type(j.value, '$.quality') = 'text'
           THEN json_extract(j.value, '$.quality')
       END,
       CASE
         WHEN json_type(j.value, '$.sizeBytes') IN ('integer', 'real')
           THEN CAST(json_extract(j.value, '$.sizeBytes') AS INTEGER)
       END,
       COALESCE(
         CASE
           WHEN json_type(j.value, '$.fileName') = 'text'
             THEN json_extract(j.value, '$.fileName')
         END,
         ''
       )
  FROM qq_commands c, json_each(c.args_json, '$.episodes') j
 WHERE json_valid(c.args_json)
   AND json_type(c.args_json) = 'object'
   AND c.pending_kind = 'size_accept'
   AND json_type(c.args_json, '$.episodes') = 'array'
   AND j.type = 'object'
   AND json_type(j.value, '$.season') IN ('integer', 'real')
   AND json_type(j.value, '$.episode') IN ('integer', 'real');

/* ------------------------------------------------------------------ */
/* backfill 4b: size_accept messages                                  */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO qq_command_size_messages
  (command_id, sort_order, message_key, link, text, posted_at)
SELECT c.id,
       CAST(j.key AS INTEGER),
       json_extract(j.value, '$.messageKey'),
       CASE
         WHEN json_type(j.value, '$.link') = 'text'
           THEN json_extract(j.value, '$.link')
       END,
       COALESCE(
         CASE
           WHEN json_type(j.value, '$.text') = 'text'
             THEN json_extract(j.value, '$.text')
         END,
         ''
       ),
       COALESCE(
         CASE
           WHEN json_type(j.value, '$.postedAt') = 'text'
             THEN json_extract(j.value, '$.postedAt')
         END,
         ''
       )
  FROM qq_commands c, json_each(c.args_json, '$.messages') j
 WHERE json_valid(c.args_json)
   AND json_type(c.args_json) = 'object'
   AND c.pending_kind = 'size_accept'
   AND json_type(c.args_json, '$.messages') = 'array'
   AND j.type = 'object'
   AND json_type(j.value, '$.messageKey') = 'text'
   AND json_extract(j.value, '$.messageKey') <> '';

/* ------------------------------------------------------------------ */
/* backfill 4c: size_accept attachments                               */
/* ------------------------------------------------------------------ */

INSERT OR IGNORE INTO qq_command_size_attachments
  (command_id, message_order, sort_order, attachment_key, file_name, size_bytes, mime_type)
SELECT c.id,
       CAST(j.key AS INTEGER),
       CAST(k.key AS INTEGER),
       COALESCE(
         CASE
           WHEN json_type(k.value, '$.attachmentKey') = 'text'
             THEN json_extract(k.value, '$.attachmentKey')
         END,
         ''
       ),
       COALESCE(
         CASE
           WHEN json_type(k.value, '$.fileName') = 'text'
             THEN json_extract(k.value, '$.fileName')
         END,
         ''
       ),
       CASE
         WHEN json_type(k.value, '$.sizeBytes') IN ('integer', 'real')
           THEN CAST(json_extract(k.value, '$.sizeBytes') AS INTEGER)
       END,
       CASE
         WHEN json_type(k.value, '$.mimeType') = 'text'
           THEN json_extract(k.value, '$.mimeType')
       END
  FROM qq_commands c,
       json_each(c.args_json, '$.messages') j,
       json_each(j.value, '$.attachments') k
 WHERE json_valid(c.args_json)
   AND json_type(c.args_json) = 'object'
   AND c.pending_kind = 'size_accept'
   AND json_type(c.args_json, '$.messages') = 'array'
   AND j.type = 'object'
   AND json_type(j.value, '$.messageKey') = 'text'
   AND json_extract(j.value, '$.messageKey') <> ''
   AND json_type(j.value, '$.attachments') = 'array'
   AND k.type = 'object';

/* ------------------------------------------------------------------ */
/* pending payloads leave `args_json`; reply facts stay               */
/* ------------------------------------------------------------------ */

UPDATE qq_commands
   SET args_json = '{}'
 WHERE json_valid(args_json)
   AND json_type(args_json) = 'object'
   AND json_extract(args_json, '$.kind') IN ('drama', 'source', 'size_accept');
