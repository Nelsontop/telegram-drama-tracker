-- Package 2: unattended observability.
-- Alert credentials are AES-256-GCM ciphertext only; the plaintext token never
-- leaves server/src/services/alerts.ts. Alert rows double as the retry queue and
-- the 1-hour dedupe ledger. The instance lock lives in the database (not a PID
-- file) so a second process cannot run workers against the same data directory,
-- even on a different port or inside another container.

CREATE TABLE IF NOT EXISTS alert_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_cipher TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  event_type TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_alert_messages_state
  ON alert_messages (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_alert_messages_dedupe
  ON alert_messages (dedupe_key, created_at);

CREATE TABLE IF NOT EXISTS instance_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  hostname TEXT NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

-- Retention cleanup deletes task_attempts by started_at.
CREATE INDEX IF NOT EXISTS idx_task_attempts_started ON task_attempts (started_at);
