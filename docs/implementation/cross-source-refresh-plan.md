# 跨来源补集与探测节奏改进（Lead 契约）

> **状态说明（2026-12-20）**：本切片契约已落地；当前实现见 `api-contract.md` 的 coverage 字段、`queryCrossSourceEpisodeEvidence()` 与 `server/test/58-cross-source-ingest.test.ts`。以下保留原计划。

日期：2026-11-02
背景：`尚公主` 在 source 1（4K影视剧场）已发 E22，但订阅 #1 绑定的 source 3 头部停在 E21；
自动换源上一次探测 17:47 早于 E22 发布 18:47，6h 冷却导致 23:47 前不会再探测。
缺集重算只读库，`airedBoundary` 来自 observed max（E21），E22 因此被归为「未播出」。

本契约覆盖三项改进（用户要求 1/2/3 全做），互不重叠写入范围。

---

## 切片 A：自动换源探测节奏（owner：实现 A）

### 目标
- 冷却不再一律 6h：按探测模式与上次结果区分。
- 有明确「已播目标领先」（`target_ahead`）时 30 分钟即可再探测。
- 无目标、来源停滞（`stalled`）时 1 小时即可再探测。
- 上次探测无更优来源（`no_better_source`）/被限流（`flood_wait`）时才用 6h 长冷却。
- 成功换源记录 outcome，便于审计。

### 契约
- 迁移 `server/src/db/migrations/024_auto_switch_probe_outcome.sql`：
  `ALTER TABLE subscriptions ADD COLUMN auto_switch_probe_outcome TEXT;`
  取值：`NULL | 'no_better_source' | 'flood_wait' | 'switched'`。
- 新环境变量（读取时用现有 `clampEnvInt` 模式）：
  - `AUTO_SWITCH_TARGET_COOLDOWN_SECONDS` 默认 `1800`，范围 `300..86400`
  - `AUTO_SWITCH_STALLED_COOLDOWN_SECONDS` 默认 `3600`，范围 `300..86400`
  - `AUTO_SWITCH_COOLDOWN_SECONDS` 保留语义 = **无结果/限流后的长冷却**，默认 `21600`。
- 生效冷却：
  - `mode === 'target_ahead'` → target 冷却；
  - `mode === 'stalled'` 且 outcome ∈ {`no_better_source`,`flood_wait`} → 长冷却；
  - 其余 → stalled 冷却。
- 写 outcome：无更优来源→`no_better_source`；flood→`flood_wait`；换源成功→`switched`。
- 手动换源重置（订阅 `source_id` 变化）必须同时把 `auto_switch_probe_outcome` 置 `NULL`
  （与现有 `auto_switch_probe_at`/`auto_switch_seen_max` 的重置点保持一致）。
- 文档：更新 `docs/implementation/auto-switch-source-plan.md` 的规则表、环境变量表与已知限制。

### 写入白名单
`server/src/db/migrations/024_*.sql`、`server/src/services/scheduler.ts`、
`server/src/services/catalog.ts`（仅手动换源重置那一处）、
`server/test/54-auto-switch-source.test.ts`、`server/test/56-source-change-reset-cursor.test.ts`、
`docs/implementation/auto-switch-source-plan.md`。

### 必跑
`node --test server/test/54-auto-switch-source.test.ts server/test/56-source-change-reset-cursor.test.ts server/test/36-initial-backfill.test.ts server/test/38-initial-catchup.test.ts server/test/00-smoke.test.ts server/test/01-access.test.ts server/test/47-json-tables-phase2.test.ts`
加 `npx tsc -p tsconfig.json --noEmit`。

---

## 切片 B：边界证据来源 + UI「未观察到」区分（owner：实现 B）

### 目标
- 边界可以来自**其它来源**的 matched/confirmed 候选；DTO 标明 `cross_observed`。
- UI 不再把「本频道没看到」断言成「尚未播出」。
- 不改任何后端已有中文提示的「尚未播出」措辞（避免破坏既有断言），只做加法字段与前端文案/标注。

### 契约
- `coverage.ts`
  - `AiredBoundarySource` 增加 `'cross_observed'`。
  - `AiredBoundaryInput` 增加 `crossObservedMaxEpisode?: number | null`。
  - `computeAiredBoundary` 第 4 条：`observed = max(observedMaxEpisode, crossObservedMaxEpisode)`
    （前 3 条规则不变；auto_completed 仍优先）。
  - 新增导出 `queryCrossSourceEpisodeEvidence(dramaId)`：一次查询返回该剧 primary 来源与其它来源
    的可用候选最高集号 `{ ownSourceMaxEpisode, crossSourceMaxEpisode }`（无 primary/无候选 → 0）。
    判定时 `cross > ownSource` 才将来源标 `cross_observed`；原计划中的单值辅助导出已移除。
  - `CoverageDTO` 追加（加法字段）：
    - `observedMaxEpisode: number`（本剧全来源 observed max，= 现有 `queryObservedMaxEpisode`）
    - `crossObservedMaxEpisode: number`
  - `syncAiredCompletion` / `deriveAiredBoundary` / `computeCoverage` 均透传上述证据；
    电影分支两者恒为 0。
- `catalog.ts`
  - `buildCoverageHint` 的 `boundaryFields` 增加 `crossObservedMaxEpisode`。
  - 仅当 `airedBoundarySource === 'cross_observed'` 时，允许在 hint 文案末尾追加
    `（其它来源已到第 N 集）`；其余文案不变。
- `web/src/types.ts` + `web/src/dto.ts`
  - CoverageDTO 类型补两个字段。
  - `airedBoundary()` 返回值增加 `sourceDetail: 'manual' | 'auto' | 'cross'`（旧后端缺字段时回落 `auto`）。
- `web/src/pages/DramaDetail.tsx`（遵守 AGENTS §6：不新增解释性长文案）
  - 边界副标题：人工 → `人工设置`；`cross_observed` → `其它来源`；其余 `自动推断`。
  - `未播出 N 集` → `待更新 N 集`；upcoming 提示标题 `尚未播出` → `暂未观察到更新`；
    upcoming 格子 tooltip `尚未播出…` → `暂未观察到更新…`；图例同步改为「暂未观察到的更新」。
  - 其余布局与交互不变。
- `docs/implementation/api-contract.md`：追加 coverage 新字段与 `cross_observed` 语义。

### 写入白名单
`server/src/services/coverage.ts`、`server/src/services/catalog.ts`（仅 hint 段）、
`server/test/20-aired-boundary.test.ts`（可加新用例）、
`web/src/types.ts`、`web/src/dto.ts`、`web/src/pages/DramaDetail.tsx`、
`docs/implementation/api-contract.md`。
**不要**改 `scheduler.ts`、`routes/**`、`server/test/17*`、`server/test/45*`（除非确认文案断言失败，
此时只允许把断言改成新语义并在回报中说明）。

### 必跑
`node --test server/test/20-aired-boundary.test.ts server/test/17-coverage-feedback.test.ts server/test/37-coverage-downloadable.test.ts server/test/45-completion-card.test.ts server/test/53-movie-completion.test.ts server/test/28-movie-mode.test.ts`
加 `npx tsc -p tsconfig.json --noEmit` 与 `npm run build:web`；如可行再跑 `node scripts/e2e-controlled.mjs` 相关段。

---

## 切片 C：跨订阅/跨来源消息复用（owner：实现 C）

### 目标
别的订阅扫描时已经入库的消息（哪怕对它是 excluded）如果按本剧规则能命中，
就直接复用为**本订阅的新候选**，无需等 6h 冷却、无需重新搜频道。
任务下载时按 `candidate.source_id` 解析来源（现有 `download.ts` 已支持）。

### 契约
- `scheduler.ts` 新增导出：
  `refreshCrossSourceCandidates(dramaId: number, now?: Date): { ingested: number; scrutinized: number }`
- 触发点：
  1. `runSubscription()` 在自身 `ingestCandidateMessages(...)` 之后、`syncAiredCompletion(...)` 之前调用；
     `RunSubscriptionOutcome` 增加 `crossIngested: number`，扫描事件 `data.crossIngested` 与 API `scan.crossIngested` 为加法字段。
  2. `POST /api/dramas/:id/coverage/recompute` 在 `recomputeCoverage()` 之前调用，响应追加 `crossIngested`（加法字段）。
- 候选来源查询（只读，必须有界）：
  - 仅 `drama_id <> 目标剧`、`first_seen_at >= now - 回看窗口`、
    `raw_text` 命中剧名或任一别名（LIKE，需转义 `%`/`_`）；
  - 按 `(message_key, attachment_key)` 去重，窗口内取最新；
  - 上限 `CROSS_SOURCE_MAX_ROWS`（默认 500，10..2000）。
- 匹配：用本订阅的 `buildMatchContext(subscription, drama)`（含 include/exclude/画质/体积/起始集/总集数），
  只接受 `verdict === 'matched'`；其余丢弃（不写 needs_review，避免噪音）。
- 写入：`source_id` 用外来源消息原 source；复制 message_key/link/raw_text/attachment/size/parsed_*，
  season/episode/quality/verdict/reason 用本次决策；`review_state='auto'`；
  `INSERT ... ON CONFLICT DO NOTHING`（绝不覆盖已有行，不覆盖人工 review）。
- 跳过：`media_type === 'movie'`；无启用 primary 订阅；开关关闭。
- 环境变量：
  - `CROSS_SOURCE_INGEST` 默认开启，`0/false/off/no` 关闭
  - `CROSS_SOURCE_LOOKBACK_HOURS` 默认 `168`，范围 `1..720`
  - `CROSS_SOURCE_MAX_ROWS` 默认 `500`，范围 `10..2000`
- 事件：`ingested > 0` 时写 1 条：`订阅 #X 复用其它来源消息 N 条（最高第 M 集）`，
  data `{ ingested, maxEpisode, lookbackHours }`；`ingested = 0` 不写事件。
- 文档：`docs/implementation/api-contract.md` 追加 `scan.crossIngested` 与 recompute `crossIngested`。

### 写入白名单
`server/src/services/scheduler.ts`、`server/src/routes/dramas.ts`、
`server/test/58-cross-source-ingest.test.ts`（新建）、`docs/implementation/api-contract.md`（仅本次字段）。

### 必跑
`node --test server/test/58-cross-source-ingest.test.ts server/test/20-aired-boundary.test.ts server/test/17-coverage-feedback.test.ts server/test/05-schedule.test.ts server/test/40-episode-fallback.test.ts server/test/44-search-seed.test.ts server/test/54-auto-switch-source.test.ts server/test/32-missing-episode-governance.test.ts`
加 `npx tsc -p tsconfig.json --noEmit`。

---

## 证据与验收

- 三个切片各自把命令输出落到 `artifacts/e2e/<slice>/<runId>/`。
- 最终验收 agent：合并后跑全量 `npm test` + `npx tsc -p tsconfig.json --noEmit` + `npm run build:web` +
  `node scripts/e2e-controlled.mjs`，输出落 `artifacts/lead-acceptance/<runId>/`。
- 真实案例证明（只读副本）：复制 `data/app.db` 到 artifacts 下，`initDb(copy)` 后执行
  `refreshCrossSourceCandidates(1)` + `recomputeCoverage(1)`，断言：
  - 新增 `candidates` 行 episode=22、source_id=1；
  - `coverage.knownAiredEpisode === 22`、`downloadableMissing` 含 `{season:1,episode:22}`；
  - 原库不被修改。
- 硬约束：任何 agent 不得写 `data/app.db`；不得跑迁移到生产库；不得新增依赖；
  Node 24 strip-only TS，导入带 `.ts` 后缀。
