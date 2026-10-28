-- Initial schema for the NAS drama tracker.
-- All business state lives here; media bytes live on the media volume.
-- Identity rules come from docs/nas-drama-system-plan.md §7.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- Single administrator, created exactly once during setup (VS01).
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- Typed application settings, stored as JSON documents keyed by name.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Persistent browser profile reference + authorization state (VS02).
CREATE TABLE IF NOT EXISTS telegram_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  profile_dir TEXT NOT NULL,
  state TEXT NOT NULL,
  account_label TEXT,
  account_id TEXT,
  build_fingerprint TEXT,
  last_error TEXT,
  last_state_at TEXT NOT NULL,
  connected_at TEXT
);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  username TEXT,
  health TEXT NOT NULL DEFAULT 'unknown',
  cursor_json TEXT,
  last_scan_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dramas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  year INTEGER,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  total_episodes INTEGER,
  status TEXT NOT NULL DEFAULT 'watching',
  poster_url TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  UNIQUE (drama_id, number)
);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  episode_number INTEGER NOT NULL,
  title TEXT,
  UNIQUE (drama_id, season_number, episode_number)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  include_json TEXT NOT NULL DEFAULT '[]',
  exclude_json TEXT NOT NULL DEFAULT '[]',
  quality_pref TEXT,
  start_episode INTEGER,
  schedule_interval_seconds INTEGER NOT NULL DEFAULT 3600,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  enabled INTEGER NOT NULL DEFAULT 0,
  rule_version INTEGER NOT NULL DEFAULT 1,
  last_scan_at TEXT,
  next_run_at TEXT,
  missing_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (drama_id, source_id)
);

CREATE TABLE IF NOT EXISTS subscription_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  rule_version INTEGER NOT NULL,
  rules_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Parsed candidates from source messages (VS03). Never creates downloads by itself.
CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  message_key TEXT NOT NULL,
  message_link TEXT,
  raw_text TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  quality TEXT,
  size_bytes INTEGER,
  attachment_key TEXT NOT NULL,
  attachment_name TEXT,
  verdict TEXT NOT NULL,
  reason TEXT NOT NULL,
  review_state TEXT NOT NULL DEFAULT 'auto',
  season_number INTEGER,
  episode_number INTEGER,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subscription_id, message_key, attachment_key)
);

CREATE TABLE IF NOT EXISTS download_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'download',
  candidate_id INTEGER REFERENCES candidates(id) ON DELETE SET NULL,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
  drama_id INTEGER REFERENCES dramas(id) ON DELETE SET NULL,
  target_path TEXT NOT NULL,
  target_quality TEXT,
  state TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_owner TEXT,
  lease_expires_at TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  progress_bytes INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER,
  error_code TEXT,
  error_message TEXT,
  result_unknown INTEGER NOT NULL DEFAULT 0,
  automated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES download_tasks(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  state TEXT NOT NULL,
  staged_path TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER,
  sha256 TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS media_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drama_id INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES download_tasks(id) ON DELETE SET NULL,
  quality TEXT,
  path TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  verify_state TEXT NOT NULL DEFAULT 'verified',
  archived_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Publication intents: written before touching the media volume so crash recovery
-- can reconcile files whose database row never landed (plan §7.7).
CREATE TABLE IF NOT EXISTS archive_operations (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES download_tasks(id) ON DELETE CASCADE,
  episode_id INTEGER NOT NULL,
  target_path TEXT NOT NULL,
  temp_path TEXT NOT NULL,
  staged_path TEXT,
  expected_size INTEGER NOT NULL,
  expected_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  severity TEXT NOT NULL,
  category TEXT NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  message TEXT NOT NULL,
  data_json TEXT
);

CREATE TABLE IF NOT EXISTS import_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  source_dir TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 1,
  summary_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS import_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  legacy_key TEXT NOT NULL,
  new_id TEXT,
  decision TEXT NOT NULL,
  note TEXT,
  UNIQUE (batch_id, kind, legacy_key)
);

CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  state TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS storage_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  ok INTEGER NOT NULL,
  reason TEXT,
  identity_label TEXT,
  checked_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_episodes_drama ON episodes (drama_id, season_number, episode_number);
CREATE INDEX IF NOT EXISTS idx_candidates_subscription ON candidates (subscription_id, review_state);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON download_tasks (state, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_candidate ON download_tasks (candidate_id);
CREATE INDEX IF NOT EXISTS idx_media_episode ON media_files (drama_id, episode_id);
CREATE INDEX IF NOT EXISTS idx_events_created ON events (created_at);
CREATE INDEX IF NOT EXISTS idx_archive_ops_state ON archive_operations (state);
