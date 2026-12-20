# 主源落后自动换源计划（定时扫描补集增强，2026-11-01）

Lead 侧规划/契约。实现与验证由子 agent 执行。

> **状态说明（2026-12-20）**：本计划已实现并验收，现行说明以 `api-contract.md` 与 `verification.md` 为准；以下保留原计划正文。

## 1. 用户需求与语义

> 定时扫描补集时，当前绑定的来源若没有最新集数，则到其他已配置来源中搜索；
> 找到更靠前的来源后**切换并固定**下来；以后这个来源再落后，继续自动切换。

- 换源 = 改写 `subscriptions.source_id`（该订阅的“固定”来源），不是临时补一集。
- 只作用于电视剧主订阅（`kind='primary'`、`dramas.media_type='tv'`、`enabled=1`、`status='watching'`）。
  电影、暂停/弃剧、备用订阅（`kind='fallback'`）不参与。
- 手动扫描（`scanSubscriptionNow`）不触发自动换源；只有定时 tick 触发（本轮范围）。
- 换源后立即用搜索命中做一次 seed 扫描（复用 `runSubscription` 的 `seedMessages`），
  同轮建任务；旧来源候选**保留**（活动任务仍可下载），只重置游标。

## 2. 触发判定

在每次定时扫描成功后（`tickScheduler` 里 `runSubscription` 返回后）计算：

```
currentMax  = 当前 source_id 上该订阅 matched/confirmed 候选的最大集号
mediaMax    = 已归档文件的最大集号（任意来源）
taskMax     = 非 failed/cancelled 任务的最大集号
coveredMax  = max(mediaMax, taskMax, currentMax)
target      = dramas.aired_episodes > 0
                ? aired_episodes
                : (status='completed' && total_episodes ? total_episodes : null)
```

两种触发模式：

| 模式 | 条件 | 说明 |
|---|---|---|
| `target_ahead` | `target !== null && target > coveredMax` | 已知已播到第 N 集，但当前来源拿不到（含手工填 `aired_episodes`、已完结但缺集） |
| `stalled` | `target === null && total_episodes 未知或 currentMax < total`，且本轮扫描 `currentMax` 相比上次记录（`auto_switch_seen_max`）没有增长，且距上次探测 ≥ 冷却时间 | 未知总集数时无法直接判定“最新集”，用“来源停滞 + 冷却”探测其他来源是否更靠前 |

公共前置条件（任一不满足则跳过，不探测）：

1. `AUTO_SWITCH_SOURCE` 未关闭（默认开启）。
2. 订阅是 `primary` + `enabled=1` + 剧是 tv + `status='watching'`。
3. `coveredMax > 0`（至少有一集入库/候选/任务，避免新订阅首扫就全渠道探测）。
4. 距 `auto_switch_probe_at` 已超过**生效冷却**（见下表），默认值与范围见 §6。
5. 存在至少一个可用候选来源（见 §3）。

生效冷却按触发模式与上次探测结果区分（迁移 024 的 `auto_switch_probe_outcome`），判定顺序固定为：

1. 上次结果 `flood_wait` → **一律长冷却**（任何模式）；
2. 否则 `target_ahead` → target 冷却；
3. 否则上次结果 `no_better_source` → 长冷却；
4. 否则 → stalled 冷却。

| 触发模式 | 上次探测结果 `auto_switch_probe_outcome` | 生效冷却 |
|---|---|---|
| 任意（含 `target_ahead`、`stalled`） | `flood_wait` | `AUTO_SWITCH_COOLDOWN_SECONDS`（长冷却，默认 21600 = 6h） |
| `target_ahead` | `NULL` / `switched` / `no_better_source` | `AUTO_SWITCH_TARGET_COOLDOWN_SECONDS`（默认 1800 = 30min） |
| `stalled` | `no_better_source` | `AUTO_SWITCH_COOLDOWN_SECONDS`（长冷却，默认 21600 = 6h） |
| `stalled` | `NULL` / `switched` / 其它值 | `AUTO_SWITCH_STALLED_COOLDOWN_SECONDS`（默认 3600 = 1h） |

两条优先级含义：

- **`flood_wait` 永远长冷却**：被限流时继续探测只会延长封锁，哪怕已播目标仍然领先也先退避 6 小时。
- **`no_better_source` 只在 `stalled` 下长冷却**；`target_ahead` 下仍按 30 分钟重探
  （否则 E22 这类「探测之后才发布」的新集会被 6h 冷却挡住）。

动机：已知「已播目标领先」是最强的内容信号，新集随时可能出现，30 分钟即可重试；
来源只是停滞时用 1 小时；只有「整轮搜完确实没有更优来源」或「被 Telegram 限流」才值得退避 6 小时。

每次扫描后都把 `auto_switch_seen_max = MAX(auto_switch_seen_max, currentMax)` 落库，用于 `stalled` 判定。

## 3. 探测（搜索其他来源）

- 候选来源：`sources` 表中除当前来源外的所有来源，排除：
  - 该剧已有任意订阅行的来源（避免 `UNIQUE(drama_id, source_id)` 冲突；备用订阅存在时同样跳过）；
  - `health='reauth_required'` 的来源。
  - 取 `id ASC` 前 `AUTO_SWITCH_MAX_SOURCES`（默认 3，范围 1–5）。
- 查询计划：`[dramas.title, ...dramaAliases]` 去重后取前 2 个；每个查询 `adapter.search` 1 页
  （limit 50），每个来源最多 2 次搜索。
- 匹配：完全复用 `buildMatchContext(subscription, drama)` + `matchMessage`（同一套关键词、
  画质、体积、季集规则），只收 `verdict='matched'` 且 `episodeNumber > baseline` 的命中，
  `baseline = max(coveredMax, currentMax)`。
- 评分选源：最高命中集号优先 → 新集数多者优先 → 画质高者优先（`qualityRank`）→ 来源 id 小者优先。
  必须 `winnerMax > baseline` 才会换源。
- 错误处理：单个来源搜索失败继续下一个；`flood_wait` 立刻中止本轮探测并记录 warning 事件，
  其余错误只记事件、不换源。

## 4. 换源与固化

换源事务（`transaction`）：

1. `UPDATE subscriptions SET source_id=?, auto_switch_at=?, auto_switch_probe_at=?,
   auto_switch_seen_max=?, auto_switch_count=auto_switch_count+1, updated_at=?
   WHERE id=? AND source_id=<探测时的 source_id>`（乐观锁，失败则放弃）。
2. 重置该订阅游标：`DELETE FROM subscription_cursors WHERE subscription_id=?`（新频道消息 id 与旧频道不可比）。
3. ~~`seedSubscriptionBackfill(subscriptionId, oldestNumericMid(winnerMessages))`：小时级回补从最老命中继续，
   不重扫新频道头部。~~（**2026-12-20 修订**：该锚定已删除；重置游标后直接重扫，`seedMessages`
   立即建任务，回补从新频道头部按 `estimateSeedGapPages` 的缺口预算接续。）
4. 记录事件（`category='scheduler'`，`refType='subscription'`）：
   `订阅 #X 来源「A」落后（最高 E8），已自动切换并固定到「B」（最高 E10，命中第 9–10 集）`；
   `data_json` 带 `fromSourceId/fromMax/toSourceId/toMax/episodes/mode/probe`（候选来源与命中数）。
5. 立即重扫：`runSubscription(更新后的订阅行, now, { seedMessages: winnerMessages })`，
   把返回的 `scanned/ingested/tasksCreated` 合并进本次 tick 统计。重扫不再触发自动换源
   （自动换源只在 tick 收敛路径调用一次）。
6. 重扫抛错不回滚换源：记录 warning 事件，下一 tick 用新来源正常扫描。

无更优来源时：只更新 `auto_switch_probe_at` 与 `auto_switch_probe_outcome='no_better_source'`（和 `auto_switch_seen_max`），
不换源、不写 info 事件（避免每次冷却到期都一条噪音）；只有探测报错（flood/网络）写 warning 事件。

探测结果写入 `subscriptions.auto_switch_probe_outcome`（迁移 024）：

| 结果 | 写入值 |
|---|---|
| 无更优来源 | `no_better_source` |
| 被限流中止（`flood_wait`） | `flood_wait` |
| 换源成功（与 `source_id` 更新同一事务） | `switched` |
| 手动换源重置 | `NULL` |

手动在详情页改来源时（`catalog.saveSubscription` 的 source 变化分支，含主/备换源）：
清空 `auto_switch_probe_at`、`auto_switch_seen_max=0`、`auto_switch_probe_outcome=NULL`
（保留 `auto_switch_at/count` 作为历史），让自动换源以新来源重新开始。

## 5. 数据模型

迁移 `server/src/db/migrations/023_auto_switch_source.sql`：

```sql
ALTER TABLE subscriptions ADD COLUMN auto_switch_probe_at TEXT;
ALTER TABLE subscriptions ADD COLUMN auto_switch_seen_max INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN auto_switch_at TEXT;
ALTER TABLE subscriptions ADD COLUMN auto_switch_count INTEGER NOT NULL DEFAULT 0;
```

`SubscriptionRow`（scheduler.ts、catalog.ts）补对应字段；`toSubscriptionDto` 暂不新增字段（前端不展示）。

迁移 `server/src/db/migrations/024_auto_switch_probe_outcome.sql`：

```sql
ALTER TABLE subscriptions ADD COLUMN auto_switch_probe_outcome TEXT;
```

取值 `NULL | 'no_better_source' | 'flood_wait' | 'switched'`（见 §2 的生效冷却表）。

## 6. 环境变量

| 变量 | 默认 | 范围 | 作用 |
|---|---|---|---|
| `AUTO_SWITCH_SOURCE` | 开启 | `0/false/off/no` 关闭 | 总开关 |
| `AUTO_SWITCH_TARGET_COOLDOWN_SECONDS` | 1800 | 300–86400 | `target_ahead` 模式下两次探测的最小间隔 |
| `AUTO_SWITCH_STALLED_COOLDOWN_SECONDS` | 3600 | 300–86400 | `stalled` 模式下（上次无结论或刚换过源）的间隔 |
| `AUTO_SWITCH_COOLDOWN_SECONDS` | 21600 | 300–604800 | **无结果/限流后的长冷却**：`flood_wait`（任何模式）或 `stalled` + `no_better_source` |
| `AUTO_SWITCH_MAX_SOURCES` | 3 | 1–5 | 每次探测最多搜索的来源数 |

沿用 `clampEnvInt` 风格；不新增设置页控件。

## 7. 边界与风险（必须写进实现报告）

1. 季集语义沿用现状：换源判定只比较集号，不区分季（与 coverage 的已知限制一致）。
2. 未知目标（`stalled`）：未知总集数 + 周更剧时，来源停滞按 1h 探测一次；若上一轮探测
   已确认「无更优来源」或刚被限流，则退避到 6h（`AUTO_SWITCH_COOLDOWN_SECONDS`）。
   即「未知目标时 1h 探测一次，每次最多搜 `AUTO_SWITCH_MAX_SOURCES` 个来源」，
   仍有搜索成本，可用环境变量调大。
3. 换源保留旧来源候选：旧候选仍可参与选优/下载，不做人工 `needs_review` 决策的迁移。
4. 备用订阅已存在的来源不参与自动换源（换到该来源会与 `UNIQUE` 冲突），需走人工/后续切片。
5. 换源后 `subscription_missing` 由新来源重扫重算；旧来源的“可补”候选不会导致重复任务（幂等键不变）。
6. 不改变 QQ 绑定、手动扫描、电影流程、覆盖率口径。

## 8. 测试（新增 `server/test/54-auto-switch-source.test.ts`）

1. `target_ahead`：`aired_episodes=9`、来源 A 最高 E8、来源 B 有 E9 → tick 后
   `source_id=B`、`auto_switch_count=1`、`auto_switch_at/probe_at` 非空、候选来自 B、
   E9 任务创建、事件字段正确、游标已重置并 seed。
2. 无更优来源：B 最高也 ≤ E8 → 不换源、只写 `probe_at`、不产生新候选/任务。
3. `stalled`：`aired_episodes` 为空、总集数未知、`auto_switch_probe_at` 早于冷却、
   `auto_switch_seen_max=currentMax`、B 有 E9 → 换源；把 `probe_at` 设为 1 分钟前 → 冷却内不探测。
4. 再次落后：先 A→B（E9），随后 B 只有 E9、A 出现 E10（且 `aired_episodes=10`）→ 再切回 A，`count=2`；
   不得在同一个 tick 内连环换源。
5. 保护：电影/暂停/`kind='fallback'`/`enabled=0` 不触发；B 已有该剧订阅行时不作为候选。
6. 旧候选保留：换源不删除旧来源候选，旧任务 `candidate_id` 不变。
7. 事件与统计：换源事件 message/data 字段、tick 合并重扫计数。
8. 探测节奏（迁移 024）：`target_ahead` 29min 内不探测、31min 后重探；`stalled` 59min 内不探测、
   61min 后换源；`stalled` 且 `no_better_source` 时 1h/5h59m 仍不探测、6h 后重探；
   `flood_wait` 在任何模式下都按 6h 长冷却（`target_ahead` 30min/5h59m 内不探测、6h1m 后才重探）；
   换源成功 `auto_switch_probe_outcome='switched'`；手动换源把它清成 `NULL`。

## 9. 验收命令与证据

```bash
node --test --test-concurrency=1 server/test/54-auto-switch-source.test.ts
node --test --test-concurrency=1 server/test/05-schedule.test.ts server/test/36-initial-backfill.test.ts \
  server/test/38-initial-catchup.test.ts server/test/40-episode-fallback.test.ts server/test/44-search-seed.test.ts
npx tsc -p tsconfig.json --noEmit
npm test
```

证据：`artifacts/e2e/auto-switch-source/<runId>/`（commands.log、report.json、report.md）。
独立验收：`artifacts/lead-acceptance/<runId>/`。

## 10. 状态

| 项 | 状态 |
|---|---|
| 契约确认 | 已定稿（Lead） |
| 实现 | 已实现（2026-11-01，见 `verification.md` §20.1） |
| 独立验收 | 已验收（`server/test/54-auto-switch-source.test.ts` 14/14；见 `verification.md` §20.1） |
