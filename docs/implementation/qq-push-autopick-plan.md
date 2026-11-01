# QQ 即时推送 + 自动选源 + 体积下限询问（2026-11-01）

Lead 侧规划/契约。实现与验证由子 agent 在独立 worktree 执行，Lead 只审阅证据。

## 1. 现状证据（线上库 `data/app.db` 只读核对）

| 现象 | 事实 |
|---|---|
| 部分集数完全没推送 | 50 个 `completed` 任务里，《尚公主》ep9–ep20、《嫁金钗》ep20–ep24 全部没有主动消息；只有 19:00 日报汇总 |
| 原因 | `services/qq/progress.ts` 的 `groupsTrackingDrama(dramaId, since)` 只向 **最近 24 小时**内发过该剧指令（`state='done'`）的群推送；连续追更的剧 24h 后彻底静默 |
| 另一处丢消息 | 同 (群, 剧) 60 秒节流是「丢弃」而非「延后」，同分钟完成的多集只发一条，其余永久丢失且被标记已发 |
| 多来源命中要用户输入 | `workflow.ts` `replyWithSourceChoice()`：近似并列（差距 < 2 集）时不选源，回「回复：选 1」，用户还要再发一条指令 |
| 体积不足直接“没找到” | 主分支没有体积下限询问；已验收实现只存在于 worktree `agent-a4012cb609ff46280`（`6274481`+`8d8f858`+`204ab96`），未移植 |

用户确认的口径：

1. 每个追剧任务下载成功都要立刻发 QQ 消息，不再等日报汇总。
2. 多来源命中默认自动选源，口径 = **覆盖集数优先**（画质只做平局裁决）。
3. 只有当「所有命中都被最小体积下限挡掉」时才询问；接受后 **临时允许小文件**下载。

## 2. 切片 A：任务终态即时推送（worktree `qq-push`）

### 2.1 契约

- 推送目标群（按顺序取第一个非空集合）：
  1. `SELECT DISTINCT group_openid FROM qq_commands WHERE drama_id = ?`（不限时间、不限 state）——任何曾经为该剧下过指令的群；
  2. 若为空（剧在网页端创建）：最近 7 天内有任意指令的群（与 `alerts.ts` 的 `ALERT_TARGET_GROUP_WINDOW_MS` 一致）。
- 里程碑不变：`completed` / `failed` / `needs_review` 各推一条。
- **删除 60 秒丢弃逻辑**：同一群同一剧连续完成多集时每集都要有消息。`ProgressNotifierOptions.throttleMs` 保留（默认 0，测试兼容；`>0` 时按旧语义仅用于测试）。
- 去重保持：内存 `sentMilestones` + `qq_replies` 文本审计（重启不重复发）。
- 主动消息配额/权限失败（40034105/40034100）仍退避 30 分钟，不改；日报、P0/P1 告警、`DAILY_ACTIVE_LIMIT` 全部不改。
- 文案不改：继续用 `milestoneText()`（单集卡片 / 已追平 / 已全部完成 / 失败 / 待人工），纯文本，不带 URL、路径、SxxEyy、频道名。

### 2.2 文件范围（只允许改这些）

- `server/src/services/qq/progress.ts`
- `server/test/15-qq-workflow.test.ts`（只在需要时调整节流相关断言）
- `server/test/19-qq-permission.test.ts`（同上）
- 新增 `server/test/49-task-push-all-groups.test.ts`

### 2.3 必须覆盖的测试场景

1. 剧的指令是 24 小时前发的（直接 UPDATE `qq_commands.created_at` 回拨 48h）→ 任务完成后仍有主动消息。
2. 剧没有任何 `drama_id` 指令，但群最近有别的指令（网页端建的剧）→ 回退推送到该群。
3. 同一群同一剧 3 个任务连续完成（默认节流）→ 3 条主动消息，文本分别含对应集号；`qq_replies` 有 3 条 `kind='active'` 审计。
4. 同一 task+state 的重复事件 → 只发一次（既有行为不得回归）。
5. 失败/待核对里程碑仍按原样推送。

## 3. 切片 B：多来源命中自动选源（worktree `qq-autopick-sizefloor`）

### 3.1 契约

- `workflow.ts` 中 `startWatchForNewTitle()` 与 `continueWatch()` 的 `bind.status === 'ambiguous'` 分支不再调用 `replyWithSourceChoice()`，改为：
  - 取 `bind.candidates[0]`（`bind.ts resultFromCandidates` 现有排序：命中集数 desc → 画质 desc → sourceId asc；与用户选择的「覆盖集数优先」一致）；
  - 用该候选组装 `status='bound'` 的 `BindResult`（`sourceId/sourceTitle/matchedEpisodes/matched/bestQuality/qualityFallback/matchedMessages/matchedKeywords/search/usedFallbackScan` 全部取自该候选，`candidates` 保留原数组）；
  - 继续走 `startSubscriptionForSource()`，回复文案沿用现有模板（不出现频道名、命中数、任务数等技术词）。
- `args_json` 增加 `autoPickedSource: true` 与 `consideredSources: <候选数>`，便于审计。
- `awaiting_source_choice` 状态解析与「选 N」处理**保留**：历史上挂起的指令仍可用；但新流程不再产生选源询问。
- `bind.status === 'no_match'` 时若存在 `sizeBlocked`（切片 C），走 C 的问询；否则维持现有「没找到」文案。

### 3.2 文件范围

与切片 C 共享 worktree，见 §4.2；两切片在同一 worktree 顺序实现，避免 `workflow.ts` 冲突。

## 4. 切片 C：体积下限询问 + 临时豁免（同一 worktree）

参考实现（已验收、但基于旧主线，**必须适配当前关系化 schema，不得整段复制**）：

- worktree：`/vol3/1000/workspace/telegram-drama-tracker/.claude/worktrees/agent-a4012cb609ff46280`
- 提交：`6274481`（询问+豁免）、`8d8f858`（深历史 seed）、`204ab96`（拒绝优先）
- 参考用例：该 worktree 的 `server/test/41-size-floor-accept.test.ts`

### 4.1 契约

- 迁移 `server/src/db/migrations/020_size_floor_accept.sql`：
  `ALTER TABLE subscriptions ADD COLUMN allow_small_files INTEGER NOT NULL DEFAULT 0;`
  （当前主线最新是 019，编号顺延为 020。）
- `catalog.ts`：`SubscriptionRow`/`SubscriptionDTO`/`SubscriptionInput` 增加 `allow_small_files` / `allowSmallFiles`（update 省略时保留原值；新建默认 false）。
- `matcher.ts`：`MatchDecision` 增加 `blockedBy?: 'size'`；体积下限分支返回 `blockedBy: 'size'`。**不移植**裸数字集号解析（`46.mp4` / `《#剧名 46》`）。
- `qq/bind.ts`：`SizeBlockedMatch`、`BindCandidate.sizeBlocked`/`sizeBlockedMessages`、`BindResult.sizeBlocked`/`sizeBlockedMessages`，`collectMatches` 收集被体积挡掉的命中（季集、画质、体积、文件名 + 原消息），`discoverSource`/`buildCandidate`/`emptyResult`/`boundFrom`/`resultFromCandidates` 汇总（参考实现同名逻辑）。
- `scheduler.ts`：
  - `buildMatchContext`：`minFileSizeBytes = subscription.allow_small_files === 1 ? 0 : minDownloadSizeBytes()`；
  - `pickBestCandidate` / `pickMovieCandidate`：该订阅 flag=1 时体积下限视为 0；
  - 新增 `seedDiscoveredMessages()`（参考实现）：把发现阶段的消息按新订阅规则重新入库并立刻建任务，不依赖 100 页回补窗口。
- `qq/workflow.ts`：
  - 无 matched 但有 `sizeBlocked` → 选 `sizeBlocked` 集数最多的来源，`state='awaiting_size_accept'`，`args_json` 存
    `{kind:'size_accept', title, sourceId, sourceTitle, sizeFloorBytes, episodes, messages}`，回复问询文案（集数范围 + 体积范围 MB + 当前下限 MB + 「回复「接受」或「取消」」），**不建剧/订阅**；
  - 消息入口在正常解析/LLM 之前拦截待接受指令（`awaiting_size_accept` 30 分钟有效）：
    拒绝词（取消/不要/不下载/算了/不了/拒绝/放弃…）优先，其次整句肯定（接受/同意/可以/行/好/要/下载/开始 + 语气词），其余文本继续正常流程；
  - 接受：建剧（`createDramaForTitle`）→ 有界等元数据 → `saveSubscription`（`allowSmallFiles: true`、`qualityPref: null`）→ `seedDiscoveredMessages` → `requestImmediateScan` → 回复「好的，已接受小文件，正在为你回补/下载《X》…」；
  - 取消：无副作用，state=`done`/`declined`，回复「好的，不下载了」；
  - 回补完成（`initialCatchupRemaining` 归零 / `backfill_done` / 100 页上限）一次性建完任务后 `allow_small_files` 复位为 0（参考实现见其 scheduler diff）。
- 与切片 B 的互斥：**有 matched 候选时永不询问来源**，直接自动选源；只有「全部被体积挡掉」才问。

### 4.2 文件范围（切片 B+C 共享，只允许改这些）

- `server/src/services/qq/workflow.ts`
- `server/src/services/qq/bind.ts`
- `server/src/services/matcher.ts`
- `server/src/services/scheduler.ts`
- `server/src/services/catalog.ts`
- `server/src/db/migrations/020_size_floor_accept.sql`
- `server/test/15-qq-workflow.test.ts`、`server/test/43-search-bind.test.ts`（必要的断言调整）
- 新增 `server/test/50-qq-autopick-source.test.ts`、`server/test/51-size-floor-accept.test.ts`

### 4.3 必须覆盖的测试场景

1. 3 集 vs 2 集并列 → 直接 `state='done'`，订阅落在 3 集的频道，回复里没有「选 1」，DB 里没有 `awaiting_source_choice`。
2. 同覆盖集数、一个 2160p 一个 1080p → 选 2160p 频道。
3. 历史挂起的 `awaiting_source_choice` 指令仍能通过「选 N」完成（兼容性）。
4. 全部命中都小于 `minDownloadSizeMb`（用测试设置调小/调大）→ 回问询文案、不建剧/订阅；接受 → 建剧 + 订阅 `allowSmallFiles=true`、`qualityPref=null`，发现消息被播种并建任务；回补结束后 flag 回到 0；取消 → 无剧/订阅/任务。
5. 既有 matched 又存在被体积挡掉的命中 → 不询问，直接自动选源订阅（走 B）。
6. 拒绝优先：「好的，不下载了」是拒绝；「好可惜」不算接受。

## 5. 非目标

- 不改日报的频率/格式/去向（日报继续作为汇总）。
- 不改网页端 UI（DTO 增加字段只为类型完整）。
- 不移植裸数字集号解析。
- 不改动告警（P0/P1）投递与配额策略。

## 6. 执行与验收

| 项 | 说明 |
|---|---|
| 分支 | `qq-push`（切片 A）、`qq-autopick-sizefloor`（切片 B+C），均基于 `main@53ae3d3` |
| 依赖 | worktree 内 `node_modules` 用软链指向主工作区（不要提交） |
| 单测命令 | `npm test`（Node 24，`--test-concurrency=1`） |
| 类型/构建 | `npx tsc -p tsconfig.json --noEmit`、`npm run build:web` |
| 受控 E2E | `node scripts/e2e-controlled.mjs`（证据级别：受控应用 E2E，不含 QQ 链路） |
| 证据 | `artifacts/e2e/<切片>/<runId>/`；独立验收报告 `artifacts/lead-acceptance/<runId>/report.md` |
| 验收 agent | 独立子 agent 合并两分支到集成 worktree 后跑全量命令，Lead 只读其输出 |

## 7. 状态

| 切片 | 状态 | 备注 |
|---|---|---|
| A 即时推送 | 已验收 | 分支 `qq-push`，commit `9320b65`；新增 `49-task-push-all-groups.test.ts`（5 例） |
| B 自动选源 | 已验收 | 分支 `qq-autopick-sizefloor`，commit `d3b0b0b`；新增 `50-qq-autopick-source.test.ts` |
| C 体积询问/豁免 | 已验收 | 同分支；迁移 `020_size_floor_accept.sql`；新增 `51-size-floor-accept.test.ts` |
| 独立验收 | 已验收（有条件通过） | 集成 `60ded30`：`npm test` **506/506**、`tsc --noEmit`、`build:web` 通过；受控 E2E 与 `main@53ae3d3` 基线逐切片一致（5 pass / 4 fail，均既有问题）；生产库副本迁移 020 实测幂等。报告 `artifacts/lead-acceptance/20261101T033120Z/report.md` |
| 线上部署 | 已部署（2026-11-01 11:44 CST / 03:44 UTC，runId `20261101T034310Z`；迁移 `020_size_floor_accept.sql` 已应用） | 主工作区 `main` 合并为 `aceafc8`（octopus：`qq-push` + `qq-autopick-sizefloor`），`drama-tracker.service` 已重启（PID 2880253），`/api/health` schemaVersion = `020_size_floor_accept.sql`；证据 `artifacts/deploy/20261101T034310Z/` |

实现阶段已知的白名单偏离（验收时需确认可接受）：

- `server/test/46-json-tables-migration.test.ts`、`server/test/48-json-batch2-migration.test.ts` 硬编码「最新迁移 = 019」，新增 020 后必须同步为 `020_size_floor_accept.sql`（仅常量/标题，断言口径未改）。
- 实现阶段受控 E2E 基线本身有 VS04/05/06/07 失败（fixtures 为 KB 级 vs 500MB 下限、VS06 断网未复位），判定标准是「与基线失败集合一致」，不是全绿。

## 8. 后续跟进（验收发现的非阻塞项）

| # | 严重度 | 项 | 说明 |
|---|---|---|---|
| 1 | P2（既有） | 受控 E2E VS04/05/06/07 在 `main@53ae3d3` 已红 | KB 级 mock 媒体 vs 默认 500MB 下限、VS07 断网断言；建议另开工单，修好后才能把 E2E 作为部署门槛 |
| 2 | P3 | 体积确认 30 分钟过期后回复「接受」只得到「没听懂」 | 过期 `awaiting_size_accept` 行未被清理；应提示「确认已过期，请重新发想看」并收尾 |
| 3 | P3 | 待确认期间再发「想看」会重复问询 | 无重复建剧/订阅副作用，但旧 pending 行残留 |
| 4 | P3 | 电影订阅的 `allow_small_files` 永不复位 | `runSubscription` 复位代码在 movie 分支之后；当前 QQ 路径不可达（电影命中无集号，不进 `sizeBlocked`） |
| 5 | P3 | 元数据类型重扫只剩小文件命中时直接回「没找到」 | `startWatchForNewTitle` 的重扫分支未调用 `pickSizeBlockedCandidate` |
| 6 | P3 | 低于下限的电影文件既不询问也不计入 `movieHints` | 体积检查在 movie 判定之前；属契约未覆盖的盲区 |
| 7 | P3 | 切片 A 去重存在极小并发竞态窗口 | `sentMilestones` 在 `await` 之后写入；单任务终态正常只触发一次 |
| 8 | 说明 | 目标群不过滤 `state`；网页端建的剧回退到最近 7 天所有活跃群 | 契约明文口径；多群部署时需注意推送范围 |

行为说明（部署后）：

- 日报继续存在，但现在每个任务终态都会单独推送，日报只作为当日汇总。
- 自动选源只看「命中集数优先，画质做平局裁决」，不会因为「4K剧场」这个名字特殊对待；若希望固定优先某频道，可在网页端设置 `qqDefaultSourceId`（该设置仍然最优先）。
