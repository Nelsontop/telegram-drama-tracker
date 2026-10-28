-- Package 3 (QQ trigger reliability): track whether the one final reply for a
-- command has been delivered. The passive reply window (5 minutes / 5 replies)
-- is far shorter than a watch command's background work, so the final answer is
-- always pushed as an active message after the ack. The state is persisted so a
-- restart or a redelivered platform event can never send it twice, while a
-- failed active push stays observable and retryable (bounded attempts).

ALTER TABLE qq_commands ADD COLUMN final_reply_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qq_commands ADD COLUMN final_reply_text TEXT;
ALTER TABLE qq_commands ADD COLUMN final_reply_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE qq_commands ADD COLUMN final_reply_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qq_commands ADD COLUMN final_reply_error TEXT;
ALTER TABLE qq_commands ADD COLUMN final_reply_at TEXT;
ALTER TABLE qq_commands ADD COLUMN final_reply_next_at TEXT;

CREATE INDEX IF NOT EXISTS idx_qq_commands_final_reply
  ON qq_commands (final_reply_sent, final_reply_state, final_reply_next_at);
