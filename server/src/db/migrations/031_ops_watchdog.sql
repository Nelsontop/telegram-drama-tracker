-- 常驻值守（ops watchdog）Slice 1：审计/状态表。
--
-- 值守规则每次扫到异常时按 `fingerprint` 去重写入 `ops_incidents`：
--   * 同一 `fingerprint` 只有一行，重复发现只累加 occurrences/consecutive_seen；
--   * `dedupe_group` 归并同一类异常，供规则层与前端分组展示；
--   * `dev_job_id` 指向自动创建的 dev_jobs 修复任务，删除任务时置 NULL；
--   * `ops_incident_events` 是 append-only 审计轨迹（detected/reopened 等）。
--
-- Additive only：不修改任何现有表/列，状态值刻意不加 CHECK 约束
-- （与 007/025/027/028/029/030 保持一致），后续切片新增状态不需要重建表。

CREATE TABLE IF NOT EXISTS ops_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL UNIQUE,
  dedupe_group TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  auto_fixable INTEGER NOT NULL DEFAULT 0,
  occurrences INTEGER NOT NULL DEFAULT 0,
  consecutive_seen INTEGER NOT NULL DEFAULT 0,
  absent_scans INTEGER NOT NULL DEFAULT 0,
  reopen_count INTEGER NOT NULL DEFAULT 0,
  dev_job_id INTEGER REFERENCES dev_jobs(id) ON DELETE SET NULL,
  fix_attempts INTEGER NOT NULL DEFAULT 0,
  last_fix_at TEXT,
  settle_until TEXT,
  muted_until TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_incidents_status ON ops_incidents(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_ops_incidents_job ON ops_incidents(dev_job_id);

CREATE TABLE IF NOT EXISTS ops_incident_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES ops_incidents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ops_incident_events ON ops_incident_events(incident_id, id);
