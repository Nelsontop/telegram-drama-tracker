# 架构收深计划（2026-11-11）

来源：`improve-codebase-architecture` 评审（7 个候选）。本文是**契约**：每片的 interface、
写域白名单、必须覆盖的行为、验收命令与证据路径。实现与验证一律由子 agent 执行，
Lead 只判定与提交。

## 0. 全局约束

- 行为保持：除 §2 明确列出的三处缺陷外，对外行为不变。
- 冻结：`docs/implementation/api-contract.md` 的 DTO 字段、DB schema/迁移、`settings`、
  `web/src/**`、`public/**`。路由渲染的中文文案不得改变。
- 不新增依赖；Node 24 strip-only TS；相对导入带 `.ts`。
- 共享文档（`GLOSSARY.md`、本文件、`docs/implementation/verification.md`）只由 Lead 写。
- 每片：实现者与验收者不同人；验收 PASS 后按 AGENTS.md §3.1 立即 commit + push 到 `main`，
  一片一个可回滚 commit。
- 切片级回报模板：`影响面 → 级别(S/M/L) → 命令与实际 pass/fail → 未覆盖风险`。
- 测试选择按 AGENTS.md §7；每片跑本节列出的集合 + `npx tsc -p tsconfig.json --noEmit`。

## 1. 切片顺序

| # | 切片 | 级别 | 依赖 | 写域（白名单） |
| --- | --- | --- | --- | --- |
| S1 | `candidates` owner | M | — | `services/candidates.ts`(新)、`coverage.ts`、`queueing.ts`、`media-merge.ts`、`scheduler.ts`、`units.ts`、`size-blocked.ts`、`test/90-candidates-gate.test.ts`(新) |
| S7 | 测生产那道门 | M | — | `services/qq/workflow.ts`、`test/{15,21,32-qq-reliability,35,50,51,52}.*` |
| S2 | unit 状态唯一答案 | M | S1 | `services/units.ts`、`queueing.ts`、`scheduler.ts`、`size-blocked.ts`、`task-queue.ts`、`qq/progress.ts`、`qq/watch-plan.ts`、`qq/workflow.ts`、`routes/home.ts`、`test/91-unit-status.test.ts`(新) |
| S3 | `scan-run` interface | M/L | S1,S2 | `services/scan-run.ts`(新)、`scheduler.ts`、`test/92-scan-run.test.ts`(新) |
| S4 | `WatchPlan` 到出口仍是联合 | M | S7 | `services/qq/watch-plan.ts`、`services/qq/workflow.ts`、`test/84-watch-plan.test.ts`、`test/15-qq-workflow.test.ts` |
| S5 | `final-reply` 全权 | M | S7 | `services/qq/final-reply.ts`、`services/qq/workflow.ts`、`scripts/dev-finalizer.mjs`、`test/88-final-reply.test.ts` |
| S6 | `coverage` 自己算输入 | M | S1,S2 | `services/coverage.ts`、`services/catalog.ts`、`services/scheduler.ts`、`services/archive.ts` |

S1 与 S7 写域互斥，可并行起跑；其余串行。

## 2. 各片契约

### S1 · `candidates` owner

**新增** `server/src/services/candidates.ts`，成为「这条 candidate 能不能下」的唯一 owner。

interface 上限 5 个导出，至少包含：

```ts
export function isUsable(row: { verdict: string; review_state: string }): boolean;
export function usableEpisodeRefs(dramaId: number, opts?: {
  subscriptionId?: number; season?: number | null;
}): { season: number | null; episode: number | null; part: string | null; candidateId: number }[];
export function maxUsableEpisode(dramaId: number, opts?: { season?: number | null }): number;
export function usableCandidates(dramaId: number, opts?: { subscriptionId?: number }): CandidateRow[];
```

不变量（验收逐条 grep）：

- I1 **读闸门**（「这条候选能否下载」）只出现在 `services/candidates.ts`。允许保留的三类
  **不同问题**，不计入违规（已逐个核对语义）：
  - `catalog.ts` 写入人工确认（`SET review_state = 'confirmed'`）——写侧，不是闸门；
  - `qq/watch-plan.ts` 的「命中集数」统计（`verdict='matched' AND episode_number IS NOT NULL`，
    不含 `review_state='confirmed'`）——语义不同，合并会改变 QQ 回复口径；
  - `reconcile.ts` 的「不要把人确认的行降级」（`existing?.review_state === 'confirmed'`）——状态保护，不是闸门。
  验收做法：白名单 6 个文件内 `grep -rn "review_state = 'confirmed'"` 与 `grep -rn "verdict = 'matched'"`
  必须 0 命中，且上面三处必须逐条引用进证据说明为什么不是闸门。
- I2 不得向调用方暴露 SQL 片段或表别名。
- I3 `candidates.ts` 不得 import `queueing` / `coverage` / `scheduler` / `task-queue`（无环）。
- I4 返回结构与现有调用点所需一致；不改 DTO、不改路由行为。
- I5 `matcher.ts` 的写入侧（产生 `matched` / `excluded` 的位置）不动。
- I6 现有 `listCandidates(verdict/reviewState)` 过滤语义不变（`test/57` 保过）。

必须覆盖：`matched`/`confirmed`/两者皆非/`needs_review`+`confirmed`/`excluded`；
variety 的日期单元（`part`）；分段折叠取 refs 的场景；无候选返回空数组而非 0/抛错。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{57-candidate-verdict-filter,17-coverage-feedback,37-coverage-downloadable,59-size-blocked-prompt,60-variety-mode,05-schedule,04-download,39-task-retirement,44-search-seed,51-size-floor-accept,54-auto-switch-source,58-cross-source-ingest,85-units-projection,90-candidates-gate}.test.ts
```

### S7 · 测生产那道门

删除 `workflow.handleIncomingMessage`（生产不调用）与随之重复的 4 段 gate 逻辑；
把现有断言平移到 `enqueueIncomingMessage` 路径。

不变量：

- I1 `handleIncomingMessage` 在 `server/src` 中不再存在，也没有导出别名。
- I2 生产路径需要一个确定的「队列排空」测试入口（`drainQqQueueForTests()` 或等价物），
  不得让测试 sleep。
- I3 断言按行为逐条平移，总数不下降；被动回复上限 → 主动消息回退至少 1 条新断言。
- I4 不改 QQ 对外行为、不改 `/api/qq/*` DTO。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{15-qq-workflow,21-qq-llm-intent,32-qq-reliability,35-qq-chat-reply,50-qq-autopick-source,51-size-floor-accept,52}.test.ts
```

（`52` 的实际文件名以目录为准。）

### S2 · unit 状态唯一答案

`units.ts` 增加唯一读模型：

```ts
export function unitStatus(dramaId: number, season: number, episode: number,
  segment?: number): { archived: boolean; owner: 'live' | 'retryable' | 'none' };
```

实现语义（已按现有代码核对，避免实现期再发明）：

- `archived` = `alreadyHave({dramaId, season, episode, segment})` 的同一判定（ADR-0007：
  `verify_state='missing'` 不算；合并产物与分段折叠照旧）。
- `owner` 按 unit 汇总所有分段：任一分段有 `state !== 'cancelled' && !isScanRetryableTask(row)`
  的任务即 `'live'`；否则若有 `isRevivableTask` 的行则 `'retryable'`；否则 `'none'`。
  规则本体只引用 `task-queue.ts` 的 `isScanRetryableTask` / `isRevivableTask`，不再重写状态字符串。
- 电影单元（`media_type='movie'`）：`archived` = 存在可用 `media_files` 行；
  `owner` 汇总该剧全部任务（现 `size-blocked.hasLiveMovieTask` 的规则）。
- `scheduler.maxActiveTaskEpisode` 改为「最高 `owner !== 'none'` 的集号」，与覆盖率同一答案；
  `needs_review(media_invalid)` 不再被算作覆盖（这是一处**允许的行为变化**，见 §0）。
- 六份 in-flight 词表：`workflow.LIVE_QUEUE_STATES`、`watch-plan.ACTIVE_DOWNLOAD_STATES`、
  `progress.LIVE_TASK_STATES`、`scheduler.CANCELLABLE_UPCOMING_TASK_STATES`、
  `routes/home.HOME_ACTIVE_STATES/HOME_ATTENTION_STATES` 改为引用 `task-queue.ts` 的唯一导出
  （`ACTIVE_TASK_STATES` / `RETRYABLE_TASK_STATES` / `isTaskActive` 等）；
  `size-blocked.liveTaskEpisodeKeys` / `hasLiveMovieTask` 改调 `unitStatus`/同一 owner 查询，
  删除本地复制的 liveness 查询。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{05-schedule,13-manual-tasks,17-coverage-feedback,39-task-retirement,54-auto-switch-source,59-size-blocked-prompt,32-missing-episode-governance,85-units-projection,04-download,91-unit-status}.test.ts
```

### S3 · `scan-run` interface

新增 `server/src/services/scan-run.ts`：一次订阅扫描的完整入口，含 cursor 物化/推进/
settle、ingest、cross-ingest、coverage、missingUnits → requestUnits、movie 分支。

```ts
export type ScanOutcome =
  | { status: 'scanned'; matched: number; ingested: number; queued: number; coverage: CoverageDTO }
  | { status: 'skipped'; reason: 'no_source' | 'no_drama' | 'adapter_offline' | 'not_due' }
  | { status: 'failed'; reason: string; error: string };
export function runScan(intent: ScanIntent): Promise<ScanOutcome>;
```

不变量：

- I1 `subscription_cursors` 的写入只发生在 `scan-plan.ts` 与 `scan-run.ts`。
- I2 `tickScheduler` / `scanSubscriptionNow` 只消费 `ScanOutcome`，不再 `errors += 1` 吞原因。
- I3 三类失败（来源不存在 / 剧集不存在 / adapter 未就绪）各返回不同 `reason`。
- I4 删除 `computeMissingEpisodes` 兼容层与 7 个纯转发 shim；`scheduler.ts` 不再 re-export
  `pickBestCandidate` / `pickMovieCandidate` / `unitTaskIdempotencyKey` / `MissingEpisode`。
- I5 tick 的调度语义（`next_run_at`、120s 退避、手动扫描跳过 cooldown）不变。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{05-schedule,16-scan-history,36-initial-backfill,37-coverage-downloadable,38-initial-catchup,40-episode-fallback,44-search-seed,54-auto-switch-source,56-source-change-reset-cursor,58-cross-source-ingest,32-missing-episode-governance,83-scan-plan,92-scan-run}.test.ts
```

### S4 · `WatchPlan` 到出口仍是判别联合

`WatchExecution` 改为按 plan 分支携带数据的 `WatchOutcome`：

```ts
type WatchOutcome =
  | { kind: 'subscribed'; dramaId: number; subscriptionId: number; reply: string[] }
  | { kind: 'asked_size'; commandId: number; title: string; candidateId: number; reply: string[] }
  | { kind: 'no_match'; reason: 'bind' | 'rebind'; dramaId: number | null; reply: string[] }
  | { kind: 'no_source'; reply: string[] }
  | { kind: 'resumed'; action: QqReplyActionTaken; reply: string[] };
```

不变量：

- I1 不再有 `dramaId: number | null` 这种跨分支共用字段；`no_match` 只有一个契约。
- I2 `kind` 只能由执行结果决定，不能被调用方重写；`subscribe` 计划结束时确实是 `no_match`
  必须走 `{kind:'no_match', reason:'rebind'}`。
- I3 删除恒为空的 `reply: []` 字段语义与 `AcceptedSizeIntent.rescan4k: false` 字面量技巧。
- I4 `inferMediaType:false` 的调用点约定消失：媒体类型推断属于 plan 数据，不再靠调用点记忆。
- I5 ADR-0004（零命中不落库）与 ADR-0006/0007 语义不变。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{84-watch-plan,15-qq-workflow,21-qq-llm-intent,35-qq-chat-reply,50-qq-autopick-source,51-size-floor-accept}.test.ts
```

### S5 · `final-reply` 全权负责「恰好一次」

```ts
export function settleFinalReply(commandId: number, outcome: FinalReplyOutcome): FinalReplySettlement;
```

不变量：

- I1 11 条状态写入全部带 `FINAL_REPLY_ELIGIBLE` 守卫（或等价的单点 CAS），
  `sent=1` 的行不可能被改写回 `pending`。
- I2 重试间隔、尝试上限、配额退避后的 `next_at` 全部由 `final-reply.ts` 计算；
  `workflow.ts` 只报告 transport 结果。
- I3 `scripts/dev-finalizer.mjs` 不再逐字复制 eligibility 谓词，改由文档化常量/导出消费。
- I4 删除「读 module 源码文本做字符串比对」的测试（`test/88`），改为行为断言。
- I5 ADR-0002 的「每条指令都能从数据回答最终回复发没发」保持成立。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{88-final-reply,74-dev-finalizer,32-qq-reliability,15-qq-workflow,50-qq-autopick-source,51-size-floor-accept}.test.ts
```

### S6 · `coverage` 自己算输入

```ts
export function coverageFor(dramaId: number, season?: number | null): CoverageDTO;
```

不变量：

- I1 调用方只需 `dramaId`（+ 可选 season）；`archivedEpisodes` / `downloadableEpisodes` /
  `airedBoundary` 等不再由调用方预计算传入。
- I2 现有 12 字段 `CoverageInput` 降级为 module 内部纯函数 seam（可保留导出给自有测试，
  但不得出现在 `catalog` / `scheduler` / `archive` 的调用点）。
- I3 「missing」只有一种算法；ADR-0006/0007 判定不变。
- I4 `recomputeCoverage` / `GET /api/dramas/:id/coverage` 行为与文案不变。

验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{17-coverage-feedback,20-aired-boundary,28-movie-mode,37-coverage-downloadable,45-completion-card,53-movie-completion,60-variety-mode,03-catalog}.test.ts
```

## 3. 证据

每片：`artifacts/lead-acceptance/<runId>/`（实现者命令输出 + 验收者命令输出 + grep 断言
输出 + `tsc` 输出）。验收记录追加到 `docs/implementation/verification.md`，格式沿用现有章节。

## 4. 已知未验证项

- 评审阶段「墓碑/排除判定另有 5 处重复（`rejected_at` / `excluded_at`）」的说法**未在 schema 中
  得到证实**（`candidates` 表无这两列）。S1 只收 `verdict = 'matched' OR review_state = 'confirmed'`
  这一条已证实的判定，不臆造第二套语义。

## 5. 验收与提交状态

| 切片 | 实现 | 独立验收 | 证据 | 提交 |
| --- | --- | --- | --- | --- |
| S1 | 完成（`s1-candidates-20261111-163145`） | **PASS WITH CAVEATS**（134/134，tsc 0） | `artifacts/lead-acceptance/verify-20261111-164808/` | **阻塞**：`media-merge.ts`、`size-blocked.ts` 混有另一会话未提交的 units 投影 hunk |
| S7 | 完成（`s7-qq-seam-20261111-163954`） | **PASS WITH CAVEATS**（193/193，tsc 0） | 同上 | **阻塞**：`test/64` 混有另一会话的日期对账用例 |

Lead 判定（记录在案，避免重复讨论）：

- S1 的导出为 4 函数 + 2 类型，`≤5` 指函数，**接受**。
- `UsableEpisodeRef.part` 为 `number | null`（列为 INTEGER），**接受**，契约订正。
- `usableEpisodeRefs` 不产出「只有日期、无集号」的 ref（日期键 owner 是 `units.dateEpisodeKey`，
  引入会成环），**接受**，该场景的覆盖留在 `units` 内部投影。
- S7 的 `sendPassiveReplyForTests()` 是进生产模块的测试缝；`PASSIVE_REPLY_LIMIT` 分支在生产异步
  入口不会自然触发，保留该分支与其新断言，**接受**。

### 提交阻塞（2026-11-11 16:56）

同一工作目录内有另一会话的未提交改动（`catalog.ts`、`reconcile.ts`、`qq/bind.ts` 采用
`units.identify/unitKey`，`test/85` 投影用例，`test/64` 日期对账用例，以及 `media-merge.ts` /
`size-blocked.ts` 内的投影 hunk）。按 AGENTS.md §3.1「同一文件混有他人未验收改动时先停下」，
S1/S7 **不得整文件提交**；等该会话落地后再 rebase 提交。
