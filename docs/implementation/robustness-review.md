# 健壮性评审：流程链路与机器人触发（2026-10-27）

范围：下载/归档/调度/对账全链路，以及 QQ 机器人从网关收消息到回复送达。
证据等级：静态代码审阅 + `docs/implementation/verification.md` 中已记录的真实事故；**不含**新的运行证据。

## 0. 已对齐的判定口径

| 维度 | 结论 |
| --- | --- |
| 产出 | 风险清单 + 三个可独立验收的修复包（本文），不写代码 |
| 失败姿态 | 宁可重复，不可漏集 |
| 值守模式 | 无人值守，要求自愈；自愈失败必须能通知到人 |
| 通知渠道 | 应用内直连 NAS MagicPush（wechat-push 同一协议） |
| 触发验收基准 | 受控 E2E（注入式），真实 QQ 平台/真实扫码仍记为待验收 |
| 漏集定义 | 来源里已出现、可下载，但系统既没建任务也没入库的集 |
| 对账基准 | 来源中真实出现的集，不是元数据 `totalEpisodes` |
| 重试姿态 | 任务层退避重试直到 hard cap → `awaiting_manual`；对账兜「压根没建任务」 |

## 1. 风险清单

### P0 — 正在或必然导致漏集/数据损坏

| # | 风险 | 证据 | 后果 |
| --- | --- | --- | --- |
| 1 | `sources.cursor_json` 每来源一个，多部剧共用一个频道时，后扫描的订阅从别的订阅推进过的位置开始 | `db/migrations/001_init.sql:47`；`services/scheduler.ts:192-207,332-342`；`services/sources.ts:245-262` | 结构性漏集，且不会自愈（游标只会往前走） |
| 2 | 失败任务永久阻止自动重建 | `services/scheduler.ts:474-479`（同 key 有行就跳过） | hard_failures 耗尽的集，调度器再也不会碰 |
| 3 | 无进程级单实例保护（只有 Chromium profile 锁） | `adapters/playwright/browser.ts:341-389` | 两个进程同时跑 → 同集双下载、双归档、QQ 重复回复 |
| 4 | 归档拷贝无超时 | `services/archive.ts:411-427,530-545` | SMB 挂起会无限期占住 worker 与 tick |
| 5 | QQ watch 可跑满 24 次扫描 × 45 s，被动回复窗口（5 分钟/5 条）早已过期；只在「已用满 5 条」时才降级主动消息，msg_id 过期不降级 | `services/qq/bind.ts:24-28`；`services/qq/workflow.ts:433-469` | 用户发完指令，最终结果永远收不到 |
| 6 | 没有任何外部告警出口 | 全仓无邮件/企微/webhook 发送实现；`notifyWebhookUrl` 存而不用 | 进程死掉或业务卡死，无人知晓 |

### P1 — 显著放大故障概率或排障难度

| # | 风险 | 证据 |
| --- | --- | --- |
| 7 | 下载与调度串行在同一 tick，GB 级下载期间调度停摆 | `workers/registry.ts:37-49`；`workers/download-worker.ts:23-38` |
| 8 | 定时扫描的候选 upsert 只更新 `updated_at`，消息编辑/重发后判定陈旧 | `services/scheduler.ts:219-245` |
| 9 | 同目标任务创建是非原子读后写 | `services/task-queue.ts:314-320` |
| 10 | `DatabaseSync` 同步阻塞事件循环；启动时 `syncMediaFileStates` 全量 stat+hash | `db/index.ts:86-116`；`services/reconcile.ts:433-458` |
| 11 | QQ WebSocket 建连无超时、无 heartbeat ACK（op 11）校验 | `services/qq/official.ts:701-741` |
| 12 | 并发 QQ 指令未串行化，共享同一个 Playwright 页 | `services/qq/runtime.ts:146-174` |
| 13 | LLM 误判 watch 会真实建剧 + 建订阅 | `services/qq/workflow.ts`（先建后扫）；FINDING-QQ-01 |
| 14 | 微信会话不到 24h 过期，重试治不了，需调用方落盘补发 | wechat-push `SKILL.md` |
| 15 | `/api/health/ready` 用的是 `runtime.config.mediaDir`，不是设置里的有效媒体目录 | `routes/health.ts:26` |
| 16 | 请求路径里做网络存储探测，SMB 卡顿拖垮 UI | `routes/home.ts:39`；`routes/settings.ts:74-78` |
| 17 | 备份/导入在 HTTP 请求内同步完成，无任务队列 | `routes/backup.ts:25-30`；`routes/import.ts:36-63` |
| 18 | 内存无界增长：`adapter.messageMeta`、`sentMilestones`、登录失败计数 | `adapters/playwright.ts:211,639-647`；`qq/progress.ts:61`；`routes/auth.ts:25` |
| 19 | 业务库无保留策略（events/qq_commands/qq_replies/task_attempts） | 无清理任务 |
| 20 | `withTimeout` 不取消底层的 `page.evaluate` | `adapters/playwright.ts:1265-1277` |

### P2 — 卫生问题

- `notifyEnabled` / `notifyWebhookUrl` 是死设置，没有任何读取方（`services/settings.ts:27-28`）。
- 归档链路对同一大文件最多做 4 次全量哈希。
- `allowLanAccess` 未生效，默认监听 `0.0.0.0`。
- 默认 `TELEGRAM_ADAPTER=mock`，且 mock 下测试注入路由默认开启。
- 仓库根有误创建的空文件 `=`。
- README 的历史章节描述已删除的 Windows 脚本。

## 2. 三个修复包

按主题切分，每个包可独立验收；顺序：包一 → 包二 → 包三。

### 包一：漏集治理（对应风险 1、2）

**范围**
1. 游标改为「每订阅两套」：最新位 + 回补位。每次扫描先扫最新页（新集不漏），再按回补位向更早历史推进一页；`fromLatest` 扫描不推进回补位。
2. 失败任务不阻止重建：`failed` 任务按退避重新排队，直到 hard cap；超限转 `awaiting_manual`。
3. 每日全量对账：以来源中真实出现的集为基准做差集，**有界回溯**（默认 7 天，可调）；差集自动建任务。
4. 新增任务状态 `awaiting_manual`，任务页加状态筛选（不新建独立待办页）。

**验收**
- 故障注入：回补位落后、回补位超前、同源双订阅交替扫描、任务失败至 hard cap、资源晚于首次扫描出现。
- 断言：任一场景下「来源中出现的集」最终都有 `media_files` 或明确停在 `awaiting_manual`。

**不做**：下载与调度并行（已决策接受延迟，由对账兜底）。

### 包二：无人值守可观测（对应风险 3、6、14，顺手 15/19/P2）

**范围**
1. 告警投递改用 QQ 官方机器人的主动消息（ADR 0005，取代 ADR 0003）：目标取最近 7 天有指令交互的群（`qq_commands`），不新增配置项；微信推送与 token 存储全部移除。
2. 告警分级：P0 实时（进程无法启动、对账发现缺口、任务转人工、告警自身发送失败）；P1 每日 09:00 汇总。同类 1 小时内去重。
3. 发送失败落盘为 pending，下一次维护窗口补发；主动消息配额耗尽走退避；最近 7 天无任何交互群时标记为跳过，不无限重试。
4. 数据库单实例锁：启动写 PID + 主机 + 心跳，心跳过期才允许接管；锁被占则启动失败并告警。
5. 分级保留 + 每日清理：events 30 天、qq_commands/qq_replies 90 天、task_attempts 180 天。
6. 顺手：`/api/health/ready` 改读有效媒体目录；归档链路去重哈希；删除 `notifyEnabled`/`notifyWebhookUrl` 死设置；删除仓库根 `=`。

**验收**
- 本地桩服务顶掉 MagicPush，断言 P0/P1 分级、去重、失败补发、掩码不泄漏。
- 注入：双进程启动（锁冲突）、断网、磁盘写满、进程重启。

### 包三：QQ 触发可靠性（对应风险 5、11、12、13）

**范围**
1. 全异步回复：收到指令立即回 ack；bind/扫描/建任务转后台；完成或失败用主动消息补发，按 command 幂等（`qq_commands` 记录最终回复状态）。
2. WS 看门狗：建连超时、heartbeat ACK（op 11）校验、断开超过阈值推 P0。
3. 0 命中不建剧/订阅：先扫描后落库，找不到资源只回复「没找到」，不产生业务数据。
4. 并发串行化：同一群的指令串行排队，避免同一 Playwright 页并发扫描。
5. LLM 波动：保留规则回退，补齐指令前缀，未知时回复真实原因的脱敏文案。

**验收**
- fake transport 注入：网关断连、msg_id 过期、被动配额耗尽、LLM 500/非 JSON、同群并发三条指令。
- 断言：每条指令都有且只有一条最终回复；失败场景零业务副作用。

## 3. 仍未决 / 后续观察

- 真实 QQ 平台投递、真实扫码、Docker/NAS/双架构仍是「待验收」，本评审不改变这一定性。

已定：任务停在 `waiting_network` / `waiting_auth` 超过 **3 天**转 `awaiting_manual` 并告警。

## 4. 并行实现的共享契约（Lead 钉死，子 agent 不得改动）

三个包并行推进时，以下接缝由 Lead 定义，实现方只使用不修改。

**迁移编号**：包一 `010_*`，包二 `011_*`，包三 `012_*`。每个包只新建自己的迁移文件，不修改已有迁移。

**任务状态**：新增 `awaiting_manual`，单数字面量，写入 `download_tasks.state`。`needs_review` 保持原义（归档冲突），不得混用。

**事件类型**（字符串，不新增事件表结构）：

| 事件 | 产出方 | 消费方 |
| --- | --- | --- |
| `reconcile.gap_found` | 包一 | 包二（P0 告警） |
| `task.awaiting_manual` | 包一 | 包二（P0 告警） |
| `alert.sent` / `alert.failed` | 包二 | — |
| `instance.lock_conflict` | 包二 | 包二 |
| `qq.gateway_disconnected` / `qq.gateway_recovered` | 包三 | 包二（P0 告警） |

事件 `data` 只放聚合计数与 id，不放消息正文、路径、密钥。

**写入范围（互斥）**

| 包 | 允许写入 |
| --- | --- |
| 包一 | `db/migrations/010_*`、`services/scheduler.ts`、`services/task-queue.ts`、`services/reconcile.ts`、`routes/tasks.ts`、`web/src/pages/Tasks.tsx`、新增测试 |
| 包二 | `db/migrations/011_*`、新增 `services/alerts.ts`、`services/settings.ts`、`routes/settings.ts`、`routes/health.ts`、`services/archive.ts`、`services/download.ts`、`index.ts`、`db/index.ts`、`config.ts`、`web/src/pages/Settings.tsx`、新增测试 |
| 包三 | `db/migrations/012_*`、`services/qq/**`、`routes/qq.ts`、新增测试 |

三方都不得修改：`docs/implementation/robustness-review.md`、`CONTEXT.md`、`docs/adr/**`、`data/**`、`artifacts/**`，不得重启线上进程。

**设置键**：包二不新增设置键（告警目标自动取自最近 7 天有交互的群）。包一、包三不新增设置键。
