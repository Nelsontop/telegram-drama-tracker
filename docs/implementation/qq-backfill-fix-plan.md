# QQ 建剧回补缺口修复计划（2026-10-29）

Lead 侧规划/契约文档。实现与验证全部由子 agent 执行；Lead 只审阅证据与验收。

## 1. 问题与证据（只读 DB 诊断结论）

- 剧 7《恋爱博士》：`total_episodes=12`，12:38:38 由 QQ「我要看恋爱博士」创建。
- 订阅 6（source 3 `luolimeimei`，间隔 3600s）建剧时只做了 **最新 1 页 / 50 条** 扫描
  （事件 807：`fromLatest: true`，`pages: 1`，`downloadable: [S01E07, S01E08]`）。
- 候选只有 S01E07（msg `4294987004`）和 S01E08（msg `4294987037`）；1–6 集零候选。
- 订阅 6 `backfill_pages=0`、`backfill_scanned_at=null`：历史回补从未跑过；
  `next_run_at` 被推到建剧后 60 分钟。
- 回补起点 `backfill_cursor=4294986964` 继承自共享 `sources.cursor_json`，
  而最新页最老消息是 `4294987002`。回补从 6964 往更老翻，永久跳过
  `[4294986964, 4294987002)`；推算第 6 集约在 `4294986971`，正好落在盲区。
- 覆盖口径：`missing` 按 `observedMax=8` 计算 = 1–8；建任务要求该集有
  matched/confirmed 候选。UI/QQ 只展示「缺 8 集」，没有区分「可补 / 未定位」。

## 2. 修复项（按优先级）

### Task A — P0 回补起点 + 建剧立即回补 + P1 QQ 有界回补

写入范围（互斥）：

- `server/src/services/scheduler.ts`
- `server/src/services/qq/workflow.ts`
- `server/test/05-schedule.test.ts`
- `server/test/15-qq-workflow.test.ts`
- 可新增 `server/test/36-initial-backfill.test.ts`

契约：

1. **P0 游标起点**：新订阅 `subscription_cursors.backfill_cursor` 初始化为 `NULL`，
   不再继承 `sources.cursor_json`（迁移 010 已为存量订阅建行；新行均为迁移后创建）。
   首次回补（`backfill_pages=0`）一律从 `latestPage.nextCursor` 起步，忽略可能存在的
   陈旧种子值（可自愈订阅 6 这类已存在的坏游标）。若改动使 `readSourceCursor`
   成为孤儿函数，一并删除。
2. **P0 建剧后立即回补**：QQ 建剧/复看完成 `saveSubscription` 与首次扫描后，把
   `next_run_at` 设为当前时间，让调度器下一 tick 继续回补，而不是等 3600s。
   建议在 scheduler 导出 `requestImmediateScan(subscriptionId)`，workflow 调用。
3. **P1 QQ 有界回补**：`scanSubscriptionNow` / `runSubscription` 增加
   `backfillPages?: number`。`fromLatest` 仍表示「先扫最新页」，但允许在同一次
   调用内继续向老翻 N 页（默认 scheduled/手动 = 1；fromLatest 默认 0，保持旧行为）。
   QQ `scanSafely` 在订阅 `backfill_pages=0` 时传默认 5 页（env
   `QQ_WATCH_BACKFILL_PAGES` 可覆盖，夹在 0..20），否则传 1 页。
   每页落一次 `persistBackfillCursor`；`backfill_done` 后停止。

必须覆盖的测试：

- 新订阅 cursor 行 `backfill_cursor IS NULL`。
- 「最新页 50 条 + 老游标更老 + 中间有消息」场景：首次回补从最新页末尾连续向老翻，
  中间消息不再被跳过（回归真实 ep6 盲区）。
- QQ 新建剧、多页资源：`想看 X` 一次调用即可为预算内更早的集建任务。
- 建剧后 `next_run_at <= now`（或调度器下一 tick 会立即执行）。
- 更新既有断言：`05-schedule.test.ts` 中「回补位从 legacy cursor 起步」
  （约 528、586 行）改为新契约。

验收命令（子 agent 执行，证据落盘）：

```bash
node --test --test-concurrency=1 server/test/05-schedule.test.ts server/test/15-qq-workflow.test.ts
npm test
npx tsc -p tsconfig.json --noEmit
```

证据目录：`artifacts/e2e/qq-backfill-cursor/<runId>/`。

### Task B — P2 区分「缺集 / 可补 / 未定位」

写入范围（Task A 完成后串行执行，避免 workflow.ts 冲突）：

- `server/src/services/coverage.ts`
- `server/src/services/catalog.ts`
- `server/src/services/qq/workflow.ts`
- `server/src/services/qq/llm.ts`
- `web/src/types.ts`
- `web/src/pages/DramaDetail.tsx`
- `server/test/`（新增或扩展 coverage/QQ 测试）
- `docs/implementation/api-contract.md`

契约：

- `CoverageDTO` 新增：
  - `downloadableMissing: { season, episode }[]`（`missing` 中已有
    matched/confirmed 候选的子集）
  - `downloadableMissingCount: number`
  - `unlocatedMissingCount: number`（`missingTotal - downloadableMissingCount`）
- `computeCoverage(input)` 增加可选 `downloadableEpisodes`；未传时为空数组。
- 新增 `queryDownloadableEpisodes(dramaId, season?)`：从
  `candidates JOIN subscriptions` 取 unique season/episode，
  条件 `verdict='matched' OR review_state='confirmed'`。
- `computeDramaCoverage` / `getDramaDetail` / `recomputeCoverage` 传入该集合。
- QQ：`QqReplyFacts.qr` 增加 `downloadableMissing`；`QqStatusFacts` 增加
  `downloadableMissing` 并纳入 `allowedNumbers`；状态文案改为
  「缺集：X 集（可补 Y 集）」。不得引入技术术语。
- Web DramaDetail：
  - 顶部统计/卡头区分 `缺 X 集（可补 Y）`；
  - 集数格：有候选的缺集保持橙色「可补」，无候选的已播缺集改为灰色「未定位」
    （仍可点击尝试刷新来源），图例同步；
  - 文案保持精简，遵守 AGENTS.md §6（不堆说明文字）。
- `GET /api/dramas` 列表的「缺 N 集」保持原语义（事实仍成立），本次不改；
  如实现成本低可另议，但不作为验收项。

必须覆盖的测试：

- coverage 计算：missing=1–8、只有 7/8 有候选 → `downloadableMissingCount=2`、
  `unlocatedMissingCount=6`。
- 无候选 / 无订阅 / movie 模式的边界（0，不发明数字）。
- QQ 状态回复包含「可补」数字，且 LLM allowedNumbers 覆盖它。

验收命令：

```bash
node --test --test-concurrency=1 server/test/**/*.test.ts
npx tsc -p tsconfig.json --noEmit
npm run build:web
```

证据目录：`artifacts/e2e/coverage-downloadable/<runId>/`。

## 3. 独立验收

Task A/B 完成后，由独立 verifier 子 agent 执行：

```bash
npm test
npx tsc -p tsconfig.json --noEmit
npm run build:web
```

并复核本计划第 2 节的关键断言与真实 DB 只读一致性（不写库、不重启生产）。
证据：`artifacts/lead-acceptance/<runId>/`。

## 4. 状态

| 项 | 状态 | 负责 |
|---|---|---|
| Task A（P0/P1） | 已验收 | impl-backfill |
| Task B（P2） | 已验收 | impl-coverage |
| 独立验收 | 已验收（ACCEPT WITH CAVEATS） | verifier |
| 线上订阅 6 数据修复 | 无需手工写库：新代码在首次回补时自动忽略陈旧种子；部署后重发「想看 恋爱博士」或点「立即扫描补集」即可自愈 | — |

验收记录：`artifacts/lead-acceptance/20261029T051537Z/report.md`
（定向 64/64；`tsc` exit 0；`build:web` exit 0；全量 393/336/57，零新增失败）。

Task A 证据（只读复核）：

- 改动：`scheduler.ts`（`backfill_cursor=NULL`、首次回补强制从 `latestPage.nextCursor`
  起步、`backfillPages`、`requestImmediateScan`）、`qq/workflow.ts`（首轮 5 页预算、
  建剧后立即续扫）、`05`/`15` 测试、新增 `36-initial-backfill.test.ts`。
- 定向测试：`05 + 15 + 36` = 60/60 通过。
- `tsc --noEmit`：通过（无输出）。
- 全量 `npm test`：389 tests / 332 pass / 57 fail；基线为 372 / 282 / 90，
  57 个失败与基线逐文件一致，**零新增失败**；05/15 的 33 个基线失败因测试场景
  设置 `minDownloadSizeMb=0` 转绿（断言未削弱）。
- 证据目录：`artifacts/e2e/qq-backfill-cursor/20261029T045748Z/`。

## 5. 已知边界

- 本次不改每日对账逻辑；它是回补失败后的兜底。
- 本次不重启生产、不写生产 DB；代码合入后需用户确认部署/重启，再触发一次
  `POST /api/dramas/7/scan`（或点「立即扫描补集」）让订阅 6 自愈。
