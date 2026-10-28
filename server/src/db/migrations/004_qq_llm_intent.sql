-- QQ natural-language intent analysis (LLM) audit + credentials
-- Contract: docs/implementation/qq-llm-intent.md §4.2.
--
-- intent_source / intent_json record HOW one command was interpreted (llm /
-- rules / fallback) and the normalized QqIntent JSON for audit. The user text
-- and raw model output are never stored here, and the JSON never goes back to
-- the group.
--
-- This migration is independent of 005_drama_metadata.sql: it only touches
-- qq_commands / qq_llm_credentials, so applying it to an existing database that
-- already ran 005 is safe (migrations run in filename order, 004 < 005).
ALTER TABLE qq_commands ADD COLUMN intent_source TEXT;   -- 'llm' | 'rules' | 'fallback'
ALTER TABLE qq_commands ADD COLUMN intent_json TEXT;     -- QqIntent audit JSON, never echoed to the group

-- Single-row LLM API key. Only the AES-256-GCM ciphertext is persisted; the key
-- is derived from APP_SESSION_SECRET via the same helper as qq_credentials.
CREATE TABLE IF NOT EXISTS qq_llm_credentials (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  api_key_cipher TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
