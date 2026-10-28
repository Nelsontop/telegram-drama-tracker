-- QQ bot integration (QQ01/QQ02). Secrets never live in this file: only the
-- AES-256-GCM ciphertext of the app secret is persisted (key derived from
-- APP_SESSION_SECRET, see server/src/services/qq/credentials.ts).

-- Single-row runtime state so the status endpoint survives restarts.
CREATE TABLE IF NOT EXISTS qq_bot_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT NOT NULL DEFAULT 'official',
  enabled INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'disabled',
  last_error TEXT,
  connected_at TEXT,
  last_event_at TEXT,
  updated_at TEXT NOT NULL
);

-- Single-row credentials. `app_id` is not secret, the client secret is.
CREATE TABLE IF NOT EXISTS qq_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_id TEXT NOT NULL,
  client_secret_cipher TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Groups discovered from GROUP_AT_MESSAGE_CREATE events. `group_openid` is not
-- the QQ group number; it can only be learned from a real event.
CREATE TABLE IF NOT EXISTS qq_groups (
  group_openid TEXT PRIMARY KEY,
  title TEXT,
  allowed INTEGER NOT NULL DEFAULT 1,
  default_source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- Command audit log. Idempotency key is (provider, message_id): the QQ gateway
-- may redeliver an event after a reconnect.
CREATE TABLE IF NOT EXISTS qq_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL DEFAULT 'official',
  group_openid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  member_openid TEXT,
  member_role TEXT,
  raw_text TEXT NOT NULL,
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'received',
  drama_id INTEGER REFERENCES dramas(id) ON DELETE SET NULL,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  task_ids_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  reply_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, message_id)
);

-- One row per outgoing message so passive quota usage (5 per msg_id) and the
-- monotonically increasing msg_seq stay auditable.
CREATE TABLE IF NOT EXISTS qq_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id INTEGER NOT NULL REFERENCES qq_commands(id) ON DELETE CASCADE,
  msg_seq INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'passive',
  text TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  sent_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_qq_commands_group ON qq_commands (group_openid, created_at);
CREATE INDEX IF NOT EXISTS idx_qq_commands_created ON qq_commands (created_at);
CREATE INDEX IF NOT EXISTS idx_qq_commands_state ON qq_commands (state);
CREATE INDEX IF NOT EXISTS idx_qq_replies_command ON qq_replies (command_id, msg_seq);
CREATE INDEX IF NOT EXISTS idx_qq_groups_allowed ON qq_groups (allowed);
