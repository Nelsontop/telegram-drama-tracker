# 首建自动回补（初始回补）计划（2026-10-29）

Lead 侧规划/契约。实现与验证由子 agent 执行；Lead 只审阅证据与验收。

## 1. 目标

新剧首次创建订阅后，系统自动从最新页向更老历史回补，**最多 100 页（约 5000 条消息）**，
期间**只发现候选、不建任务**；扫完（或到 100 页上限 / 频道到底）后**一次性为所有
匹配/确认的缺集建任务**，无需人工点「立即扫描补集」。下载仍按 `workerConcurrency=1`
顺序执行，但任务会同时出现在队列里。

用户已确认：默认 100 页；先扫完再一次性建任务。

## 2. 数据模型

新增迁移 `server/src/db/migrations/014_initial_catchup.sql`：

```sql
ALTER TABLE subscription_cursors
  ADD COLUMN initial_catchup_remaining INTEGER NOT NULL DEFAULT 0;
```

- 存量订阅：默认 `0`，不追溯，行为不变。
- 新建游标行（`ensureSubscriptionCursor`）：写入 `INITIAL_CATCHUP_PAGES`（env，
  默认 100，夹在 0..300）。

## 3. 调度器状态机（server/src/services/scheduler.ts）

新增 env（读取时取值，便于测试）：

- `INITIAL_CATCHUP_PAGES`：默认 100，0..300。
- `INITIAL_CATCHUP_BATCH_PAGES`：每 tick 扫描页数，默认 5，1..20。
- `INITIAL_CATCHUP_CONTINUE_MS`：回补中下一次 tick 的延迟，默认 2000，500..60000。

`runSubscription`：

- `catchUpRemaining = cursorRow.initial_catchup_remaining`
- `catchUpActive = !fromLatest && catchUpRemaining > 0 && backfill_done !== 1`
- `catchUpActive` 时：
  - 回补预算 = `min(INITIAL_CATCHUP_BATCH_PAGES, catchUpRemaining)`；
  - **本轮不建任务**（`queueMissing=false` 语义），仍写候选、`missing_json`、事件；
  - 扫完后 `remainingAfter = max(0, remaining - backfillPagesScanned)`；
  - 若 `remainingAfter === 0` 或 `backfill_done === 1` → **回补完成**：
    持久化 `initial_catchup_remaining=0`，**一次性**调用 `computeMissingEpisodes` +
    `enqueueMissingTasks`（创建全部已发现缺集的任务）；
  - 未完成 → 持久化 `remainingAfter`，`next_run_at = now + CONTINUE_MS`；
  - 完成 → 恢复常规 `next_run_at = now + schedule_interval_seconds`。
- 非 `catchUpActive`（存量订阅 / `fromLatest` 快扫）：保持现有行为（1 页/tick，边发现边建）。
- 事件文案：
  - 回补中：`初始回补中：本轮 X 页，累计 Y 页，剩余 Z 页，暂不建任务`
  - 完成：`初始回补完成：累计 N 页，匹配候选 M 个，一次性创建 K 个任务`（到 100 页上限时
    额外注明「更早历史按小时继续回补」）
  - `data_json` 增加 `initialCatchupRemaining`、`initialCatchupFinished`、`initialCatchupPages`。

导出 `getInitialCatchupRemaining(subscriptionId)` 供 QQ/详情页使用。

## 4. QQ 建剧/复看语义（server/src/services/qq/workflow.ts + llm.ts）

- 新订阅首扫：`scanSafely` 传 `queueMissing: false, backfillPages: 0`（只读最新页用于
  确认来源；历史交给调度器回补），并设置 `requestImmediateScan`。
- 已有订阅且 `initialCatchupRemaining > 0`：同样 discovery-only，回复「回补中」。
- 新增 `QqReplyActionTaken = 'catching_up'`，模板：
  `《X》找到了，正在回补更早的集数，扫完会一次性开始下载。`
- LLM 事实 `actionTaken='catching_up'`；提示词/校验禁止声称「已经开始下载」。
- 回补完成后由调度器批量建任务；QQ 进度通知按现有机制发送。

## 5. 详情页口径（server/src/services/catalog.ts + web）

- `SubscriptionDTO` 增加：`backfillDone: boolean`、`backfillPages: number`、
  `initialCatchupRemaining: number`（`toSubscriptionDto` 读 `subscription_cursors`）。
- Web `DramaDetail`：
  - `initialCatchupRemaining > 0` 时，没有候选的缺集标为「待回补」（灰色，仍可点击），
    而不是「未定位」；
  - 卡头显示一行紧凑状态：`正在回补历史（剩余 X 页）`；到 100 页上限且
    `backfillDone=false` 时显示 `更早历史会按小时继续回补`；
  - 回补完成后恢复「未定位」；橙色「可补」逻辑不变；
  - 遵守 AGENTS.md §6，不堆说明文字。

## 6. 测试与验收

必须覆盖：

- 迁移：存量行 `initial_catchup_remaining=0`；新游标行=100。
- 多页频道（如 12 页）：前几个 tick 只发现、0 任务；`next_run_at` 为 `now+2s`；
  最后一个 tick 一次性创建全部任务；`remaining=0`；事件文案正确。
- 100 页上限：设 `INITIAL_CATCHUP_PAGES=2`，10 页频道 → 2 页后完成、建已发现任务、
  `backfill_done=0`、remaining=0。
- 存量订阅（remaining=0）：行为不变（1 页/tick，边发现边建）。
- QQ 新剧：首回不建任务、回复「回补中」；批量完成后任务齐全。
- 详情 API 暴露 backfill 字段；Web `npm run build:web` 通过。
- 全量 `npm test`：与现有基线相比零新增失败（仓库基线仍有 57 个既有失败）。

验收命令：

```bash
node --test --test-concurrency=1 server/test/<new>.test.ts server/test/05-schedule.test.ts server/test/15-qq-workflow.test.ts server/test/36-initial-backfill.test.ts server/test/37-coverage-downloadable.test.ts
npx tsc -p tsconfig.json --noEmit
npm run build:web
npm test
```

证据：`artifacts/e2e/initial-catchup/<runId>/`；独立验收：`artifacts/lead-acceptance/<runId>/`。

## 7. 状态

| 项 | 状态 |
|---|---|
| 契约确认 | 已确认（100 页、先扫后建） |
| 实现 | 已验收 |
| 独立验收 | 已验收（ACCEPT WITH CAVEATS） |
| 线上部署 | 已于 2026-10-29 14:02:49 重启时上线（迁移 014 已应用，存量订阅 remaining=0，不追溯） |

验收记录：`artifacts/lead-acceptance/20261029T060220Z/report.md`
（定向 70/70；tsc exit 0；build:web exit 0；全量 401/344/57，零新增失败）。

## 8. 实现偏差（已由 Lead 初审，交独立验收确认）

1. **QQ 首扫仍传 `queueMissing:true`**（而非计划里的 false）。调度器在
   `initial_catchup_remaining > 0 && backfill_done !== 1` 时会强制 0 任务，
   所以多页频道仍是「先扫完再一次性建」；单页频道（最新页即频道结尾）视为
   回补已完成，立即建任务。这样避免了单页频道/电影被误伤，行为符合用户目标。
2. `getInitialCatchupRemaining` 在游标行不存在时返回 0；QQ 用扫描返回的
   `ManualScanResult.initialCatchupRemaining/Finished` 判断「回补中」。
3. `server/test/32` 增加一段纯 fixture：预插入 `initial_catchup_remaining=0`
   的游标行，模拟迁移前已有订阅；测试意图（存量订阅 1 页/tick、边发现边建）不变。
4. 电影 4K 回退重扫逻辑修正：电影不会再因为回退重扫而抑制已创建的电影任务。
5. 已知未改：回补进行中，网页「立即扫描补集」的中间 tick 仍可能提示
   「没有可补的缺集」；详情页集数格已显示「待回补」，本轮不改该提示文案。

## 9. 补记：搜索优先（slice 4，2026-10-29）

搜索命中时不再走 100 页首建回补：搜索结果作为 seed 直接入候选并在首扫建任务，
`backfill_cursor` 锚定最老命中，后续按小时从更老位置继续；只有搜索未命中
（含 2 页历史兜底）才保留本文档的 100 页回补。详见
`docs/implementation/search-first-bind-plan.md`。
