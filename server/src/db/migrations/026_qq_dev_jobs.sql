-- QQ 群主自动开发（Dev Agent）Slice 1：任务、事件、澄清问题与双键白名单。
-- Contract: docs/implementation/qq-dev-agent-plan.md §2.
--
-- Additive only: no existing table/column is changed. Status values are not
-- CHECK-constrained on purpose (same style as migration 007), so later slices
-- can add execution states without rebuilding the table.

CREATE TABLE dev_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_openid TEXT NOT NULL,
  requester_openid TEXT NOT NULL,
  requester_role TEXT NOT NULL,
  -- Gateway redelivery guard: one job per inbound QQ message.
  source_message_id TEXT NOT NULL UNIQUE,
  command_id INTEGER REFERENCES qq_commands(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  request_text TEXT NOT NULL,
  brief_json TEXT,
  risk TEXT,
  status TEXT NOT NULL,
  clarify_round INTEGER NOT NULL DEFAULT 0,
  clarify_expires_at TEXT,
  branch TEXT,
  worktree_path TEXT,
  base_sha TEXT,
  head_sha TEXT,
  prev_main_sha TEXT,
  merge_sha TEXT,
  opencode_session_id TEXT,
  opencode_pid INTEGER,
  attempt INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  deadline_at TEXT,
  verify_level TEXT,
  log_path TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_dev_jobs_status_updated ON dev_jobs(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_dev_jobs_group_created ON dev_jobs(group_openid, created_at);

-- Append-only audit trail. `data_json` is an intentional audit/cache blob.
CREATE TABLE dev_job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES dev_jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dev_job_events_job_id ON dev_job_events(job_id, id);

-- Clarification questions. `sort_order` is monotonic per job so earlier rounds
-- keep their answers as history (Slice 1 asks at most 3 per round / 2 rounds).
CREATE TABLE dev_job_questions (
  job_id INTEGER NOT NULL REFERENCES dev_jobs(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  answered_at TEXT,
  PRIMARY KEY (job_id, sort_order)
);

-- Dev allowlists. Empty table = deny everyone (the opposite of
-- qq_group_allowlist, where empty means "no restriction configured yet").
CREATE TABLE qq_dev_group_allowlist (
  group_openid TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE qq_dev_owner_allowlist (
  member_openid TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0
);
