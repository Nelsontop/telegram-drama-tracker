-- 兜底排队（feat-12-05-bot-fallback-queue，design §2）。
--
-- 「想看 X」触发机器人兜底但适配器忙（另一个 bot 动作在跑 / 页面暂不可用）时，
-- 不再直接回「稍后再试」，而是把这条件入队；下载 worker 的空闲 tick 逐条执行，
-- 结果用主动消息发回原群。
--
-- 1) `state`：pending | running | done | failed | expired。running 只存在于一次
--    processBotFallbackQueue 调用内（先条件更新抢行，再调适配器）；进程崩溃留下
--    的 running 由 TTL 清理兜底，不会永远占位。
-- 2) 部分唯一索引：同群同归一化片名在「未结束」（pending/running）时只有一条，
--    重复触发返回 duplicate，不重复问 bot；done/failed/expired 之后可以再次入队。
-- 3) `expires_at` 固定 30 分钟 TTL（服务层常量，不做设置项）：排队超过 TTL 的
--    请求标记 expired，避免会话恢复后把陈年请求一次性打给 bot。
-- 4) 当轮不引入 CHECK 约束，与 007/025/027/028/029 的「future kinds 不需要重建
--    表」保持一致。

CREATE TABLE IF NOT EXISTS bot_fallback_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_open_id TEXT NOT NULL,
  command_id INTEGER,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  state TEXT NOT NULL,                 -- pending | running | done | failed | expired
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  expires_at TEXT NOT NULL,
  last_error TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_fallback_pending
  ON bot_fallback_requests(group_open_id, normalized_title)
  WHERE state IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_bot_fallback_due
  ON bot_fallback_requests(state, next_attempt_at);
