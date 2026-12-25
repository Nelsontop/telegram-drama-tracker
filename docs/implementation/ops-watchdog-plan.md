# 自动值守闭环（Watchdog）实施契约

> 状态：已完成（Slice 1–4 + 扫描失败告警，2026-12-05）。Lead 规划/契约；实现、测试、构建、证据由子 agent 执行，Lead 只审阅证据与验收。
> 目标：常驻检测网络/下载/重试/业务异常 → 自动创建 `dev_jobs` 修复 → 复用现有 dev 流水线验收 → settle 窗口确认异常消失。

## 1. 固定决策

- 常驻宿主：现有 `workers/registry.ts` tick（实例锁持有进程），不引入 systemd timer / DSH cron。
- 检测默认关闭（`opsWatchdogEnabled=false`），自动修复默认关闭（`opsWatchdogAutoFixEnabled=false`）。
- 自动修复还要求 `qqDevEnabled=true`（dev-worker 的实际执行闸门）；否则只检测、只告警。
- 不新增 `dev_jobs` 列：值守任务用 `group_openid='watchdog'`、`requester_role='system'`、
  `source_message_id='watchdog:<incidentId>:<attempt>'`；`commandId=null` 时现有通知不会发 QQ。
- 自动修复只针对规则声明 `autoFixable=true` 的异常；网络/代理/存储/授权类基础设施故障只告警 + 人工按钮。
- 默认 `qqDevAutoMergeEnabled=false` 时，自动修复终态是 `branch_ready`，值守必须升级人工，不能宣称修复完成。
- 检测规则、worker、路由加入 dev-agent 保护路径（只能出分支），防止 agent 通过关闭检测来“修复”。

## 2. 数据模型（迁移 031，additive only）

```sql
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
```

`evidence_json` 只存计数、状态、错误码、样本 id、阈值、窗口；不存路径/消息正文。超过 8192 字符存
`{"truncated":true}`。

## 3. 设置

| 键 | 默认 | 校验 |
|---|---|---|
| `opsWatchdogEnabled` | false | boolean |
| `opsWatchdogAutoFixEnabled` | false | boolean |
| `opsWatchdogIntervalSeconds` | 120 | 60–3600 |
| `opsWatchdogSettleMinutes` | 30 | 10–240 |
| `opsWatchdogDailyJobLimit` | 2 | ≥1（安全整数上限） |
| `opsWatchdogProbeUrl` | '' | 空=关闭；仅 http/https；无凭据；≤2048 |

其余阈值是 `services/watchdog/rules.ts` 导出常量，测试可覆盖。

## 4. 检测规则（首批）

| kind | 触发 | 默认阈值 | 级别 | autoFixable |
|---|---|---|---|---|
| `network.proxy_unreachable` | 代理 TCP 探测 | 连续 2 次失败 | P0 | 否 |
| `network.egress_unreachable` | `opsWatchdogProbeUrl` HTTP 探测 | 连续 2 次失败 | P0 | 否 |
| `network.adapter_failures` | 带错误码的 `events.category='adapter'`（severity≠info）或 breaker 暂停 | 15 分钟 ≥1 条带码事件 / 暂停中 | P1 | 仅 `web_changed` |
| `network.telegram_error` | `telegram_profile.state='error'` | 超 10 分钟 | P1 | 否 |
| `download.stalled` | 活跃态 `updated_at` 超时 | 15 分钟，≥1 | P1 | 租约已过期 |
| `download.failure_spike` | 30 分钟 attempts 失败数/占比 | ≥5 且 ≥50% | P1 | 真实代码类错误码；无 code 的 `unknown` 兜底不可自动修复 |
| `download.retry_storm` | 单任务累计重试/重建次数（最近 30 分钟内有更新） | 20 / 10 / 3 | P1 | 代码类或 scheduler_rebuilds≥3 |
| `queue.retry_overdue` | `retry_scheduled` 逾期 | ≥10 分钟，≥1 | P0 | 是 |
| `task.automation_gave_up` | 30 分钟转 `awaiting_manual` | ≥3 | P1 | 是 |
| `business.reconcile_failed` | 最新 reconcile | failed 24h 内 / running 超 2h | P0 | 是 |
| `business.alert_backlog` | P0 pending 或 P1 退避逾期 | P0 ≥10 / 逾期 30 分钟 | P0 | 是 |
| `business.qq_final_reply_stuck` | `final_reply_state='pending'` 逾期 | ≥3，超 30 分钟 | P1 | 是 |
| `storage.unhealthy` | 存储探测 | 不可用或 free <2 GiB | P0 | 否 |

代码/数据不变量类错误码（可自动修复）：`web_changed`、`staging_corrupted`、`download_failed`、
`candidate_missing`、`source_missing`、`media_invalid`、`media_too_small`、`episode_missing`、`archive_conflict`、
`publish_unsupported`、`published_file_missing`、`archive_target_missing`、`archive_copy_mismatch`、`stale_history`、
`invalid_cursor`、`invalid_request`、`unknown`。
基础设施/环境类（不可自动修复，只告警）：`network`、`unauthorized`、`not_connected`、`flood_wait`、`storage`、
`storage_full`、`storage_unavailable`、`message_deleted`、`attachment_unavailable`、`truncated`、
`staging_missing`、`staging_unreadable`、`staging_unavailable`、`archive_copy_failed`、`archive_temp_missing`、
`browser_launch_failed`、`unsupported`、`bot_chat_busy`。

实现补充（Slice 2 验收确定）：

- 错误码先归一化（小写、`[a-z0-9_.-]`、≤40 字符）再进 fingerprint/evidence，避免大小写与特殊字符分裂。
- `queue.retry_overdue` 还并入「`waiting_network` 超过 30 分钟且 ≥3 条」。
- `business.alert_backlog` 的 P1 退避逾期阈值为 3 条。
- `business.qq_final_reply_stuck` 仅在 `qqBotEnabled=true` 时评估。
- `business.reconcile_failed`：`error_message` 含「尚未授权 / adapter_offline / 浏览器会话已关闭」时只由 `network.telegram_error` 处理，不建代码任务；对账在 adapter 非 ready 时写 `deferred` 并 30 分钟后重试，不消耗当日额度（`RECONCILE_DEFERRED_RETRY_MS`）。
- `download.retry_storm` 窗口是「任务最近 30 分钟内有更新」，不是重试次数的窗口增量；文案必须写“累计”。
- `download.retry_storm` 只统计仍在自动重试循环中的任务：终态/停止重试的任务（`completed`、`cancelled`、`awaiting_manual`，以及非 `media_invalid` 的 `needs_review`）不计；仅 `scheduler_rebuilds` 达标且任务不在活跃执行态（例如重建达上限后等待 6h 退避的 `retry_scheduled`）也不计。阈值保持不变，高网络重试/累计尝试仍照常告警。
- 无真实 error_code 的 `download.failure_spike:unknown` 只是聚合兜底，不可自动修复。
- `network.adapter_failures` 的快照只收失败证据：`events.category='adapter'` 的 info 级是审计轨迹（附件下载开始、机器人会话开启/聚焦/发送回执、目标消息不在页面缓存），采集查询用 `severity <> 'info'` 过滤，不进健康快照。
- `network.adapter_failures` 不再产出 `:unknown`：无 `data.code` 的事件不是失败证据（2026-12-05T16:10Z 的 P1 误报就是把 3 条机器人会话 info 审计事件当成适配失败并建了 `network.adapter_failures:unknown` incident）；带码事件按码分 fingerprint，breaker 暂停仍单独产出 `network.adapter_failures:paused`。

每条规则输出 `WatchdogFinding`：

```ts
{
  fingerprint, dedupeGroup, kind, severity, title, detail,
  evidence, autoFixable, expected
}
```

`detail`/`evidence` 必须脱敏；fingerprint 只含 kind、错误码、任务 id 等稳定字段。

## 5. 自动创建开发任务

全部满足才建：

1. `opsWatchdogEnabled && opsWatchdogAutoFixEnabled && qqDevEnabled`。
2. finding `autoFixable=true`，且 incident `consecutive_seen >= 2`。
3. 无 `findAnyActiveJob()`、无 `findBlockingDevJob()`。
4. 不在 `muted_until`；`fix_attempts < 1`。
5. 距上一条 watchdog 任务 ≥180 分钟。
6. 当日 watchdog 任务数 < `opsWatchdogDailyJobLimit`（本地日界）。
7. 每次扫描最多建 1 条。

任务：

```ts
createJob({
  groupOpenId: 'watchdog',
  requesterOpenid: 'watchdog',
  requesterRole: 'system',
  sourceMessageId: `watchdog:${incident.id}:${incident.fixAttempts + 1}`,
  title: `[值守] ${incident.title}`,
  requestText: brief 文本,
  brief: { goal, current, expected, acceptance, outOfScope, risk },
  status: 'queued',
});
```

brief 的 `outOfScope` 必须包含：不关闭/放宽检测阈值、不删除告警、不删任务/数据、不改依赖、不 force push。
`acceptance` 必须包含：回归测试 + `tsc` + 不修改值守阈值/开关 + 上线后观察窗口无复发。

## 6. 验收状态机

```text
open ──建任务──> fix_queued ──任务活跃──> fixing ──succeeded──> observing ──settle 无复发──> resolved
  │                                  ├─ branch_ready / push_failed / failed / blocked / timed_out
  │                                  │  / cancelled / superseded / deploy_failed / rollback_failed
  │                                  │  └──────────────> escalated
  │                                  └─ job 删除 ──────> escalated(job_missing)
  ├─ 连续 3 次未见 + 15 分钟 ────────> resolved(self_cleared)
  └─ muted_until 未到 ───────────────> 保持状态，抑制自动修复与重复检测告警

observing ──同 fingerprint 复发──> escalated(fix_regressed)
resolved  ──同 fingerprint 复发──> open（reopen_count+1）
escalated ──人工重试──> fix_queued
```

- `succeeded` 设 `settle_until = now + settleMinutes`。
- `branch_ready` / `push_failed` 不进入 observing，直接 escalated。
- `fix_queued` 且任务仍 `queued` 时，异常连续 3 次消失 → 取消任务并 resolved(self_cleared)。
- 任务运行中不自动取消。
- `escalated` 连续 3 次未见 + 60 分钟 → resolved(self_cleared)。

## 7. API / 健康检查 / 网页

- `GET /api/watchdog/summary`
- `GET /api/watchdog/incidents?status=&kind=&limit=&offset=`
- `GET /api/watchdog/incidents/:id`
- `POST /api/watchdog/scan`
- `POST /api/watchdog/incidents/:id/mute` `{minutes}`
- `POST /api/watchdog/incidents/:id/retry-fix`

全部走现有 admin 会话 + `x-dsh-client` mutation 校验。

`/api/health` 增加内存态 `watchdog: { lastScanAt, lastScanOk, lastError, findings, enabled, open, fixQueued, fixing, observing, escalated }`。

网页 `/watchdog`：状态、最近扫描、设置（6 项）、立即扫描、摘要、incident 列表、详情（证据 + 事件）、
静音/重试修复。文案遵守 AGENTS §6。

## 8. 安全与失败模式

- 采集层每条查询独立 try/catch；`evaluateRules` 入口先归一化畸形快照。整体扫描连续失败 3 次记 `watchdog.scan_failed` 并 P1 告警（同一失败 streak 只告警一次，成功清零）。
- 维护窗口 `isMaintenanceActive()` 时跳过扫描。
- 探针有界：TCP 2s、HTTP 出网 10s（`DEFAULT_EGRESS_TIMEOUT_MS`，覆盖代理/TLS 慢响应）、存储探测 15 分钟节流。
- 告警 dedupe key `watchdog:<fingerprint>:<status>`；P0 实时、P1 每日汇总。
- 证据复用脱敏规则；测试断言无绝对路径、token、消息正文。
- 扫描异步启动，不阻塞下载/调度 worker。

## 9. 实施切片

1. Slice 1：迁移 031 + 设置 + `services/watchdog/{types,store}.ts` + 测试 101。
2. Slice 2：`probe.ts` + `rules.ts` + 测试 100。
3. Slice 3：`autofix.ts` + `tick.ts` + `workers/watchdog-worker.ts` + 保护路径/验证映射 + 健康检查 + 测试 102。
4. Slice 4：`routes/watchdog.ts` + wire + 网页 + 测试 103（`103-watchdog-route.test.ts`）+ 构建。
5. Slice 5：文档/ADR/e2e/独立验收/提交。

实现补充（Slice 3 验收确定）：

- 升级/复发告警沿用 `incident.severity`（P0 实时，不降级为 P1 汇总）；`fix_deployed` 仍为 P1。
- `queueFixJob` 在事务内重读异常单，只允许 `open`/`escalated`；双击/并发第二次直接 409，不留下孤儿任务。
- `server/src/workers/registry.ts` 也加入 dev-agent 保护路径，防止通过摘掉 tick 关闭检测。
- Slice 3 暂不把 `103` 写进 `verify.ts` 映射；Slice 4 落地 `103-watchdog-route.test.ts` 后补回。
- API/网页的 wire 形状见 `shared/wire.ts`；`GET /api/watchdog/summary` 同时返回开关、计数、当日预算与探针状态。

每片独立验收后按 AGENTS §3.1 提交；不得跑全量 `npm test`，除非改动被判定为 L。

## 10. 提交与证据（2026-12-05）

| 切片 | commit | 范围 |
|---|---|---|
| Slice 1 | `bd47824` | 迁移 031、watchdog types/store、6 项设置、测试 101 |
| Slice 2 | `74b4334` | probe/rules 与 13 条规则、测试 100 |
| Slice 3 | `4eaf806` | autofix/tick/watchdog-worker、保护路径/验证映射、健康检查、测试 102 |
| Slice 4 | `9965ead` | routes/watchdog、shared wire、网页「自动值守」、public 构建产物、测试 103 |
| 收尾 | `e5deb92` | 扫描连续失败 3 次 P1 告警 + 测试 102 补例 |

实现证据：`artifacts/implementation/ops-watchdog/slice1..4/`；独立验收证据：
`artifacts/lead-acceptance/slice1-20261205/`、`slice2-20261205/`、`slice3-20261205/`、`slice4-20261205/`。
最终跨切片验收：`artifacts/lead-acceptance/final-20261205/`；详细记录见 `docs/implementation/verification.md`
「2026-12-05 自动值守闭环」。
