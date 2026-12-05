-- 机器人查询（feat-12-05-bot-query，design §2）。
--
-- 1) `sources.kind` 区分「频道来源」与「机器人来源」。机器人（@Youxiu_bot）是
--    可查询的资源索引，不是可扫描频道：`listSources()` 不返回它，扫描它返回
--    409 `bot_source_not_scannable`，调度也不会把它当频道扫（订阅 `enabled=0`
--    且扫描选择只看 `kind='channel'`）。
-- 2) `bot_queries` 是查询页缓存：bot 每次查询要真实发一条消息并等回复（实测
--    10s 内），同一 (bot, query, page) 在 TTL 内直接复用，避免重复打扰 bot 与
--    触发 Telegram 限流。`results_json` 只存解析后的结构化片单，不存原始消息。
--
-- No CHECK constraints, matching 007/025/027/028's "future kinds need no rebuild".

ALTER TABLE sources ADD COLUMN kind TEXT NOT NULL DEFAULT 'channel'; -- channel | bot

CREATE TABLE IF NOT EXISTS bot_queries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_username TEXT NOT NULL,
  query TEXT NOT NULL,
  page INTEGER NOT NULL,
  total_pages INTEGER,
  total_count INTEGER,
  results_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_queries_key ON bot_queries(bot_username, query, page);
CREATE INDEX IF NOT EXISTS idx_bot_queries_expiry ON bot_queries(expires_at);
