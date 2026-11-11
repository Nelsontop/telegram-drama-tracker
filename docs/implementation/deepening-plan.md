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
| S2 | unit 状态唯一答案 | M | S1 | `services/units.ts`、`queueing.ts`、`scheduler.ts`、`size-blocked.ts`、`task-queue.ts`、`qq/progress.ts`、`qq/watch-plan.ts`、`qq/workflow.ts`、`routes/home.ts`、`test/92-unit-status.test.ts`(新) |
| S3 | `scan-run` interface | M/L | S1,S2 | `services/scan-run.ts`(新)、`scheduler.ts`、`test/93-scan-run.test.ts`(新) |
| S4 | `WatchPlan` 到出口仍是联合 | M | S7 | `services/qq/watch-plan.ts`、`services/qq/workflow.ts`、`test/84-watch-plan.test.ts` |
| S5 | `final-reply` 全权 | M | S7 | `services/qq/final-reply.ts`、`services/qq/workflow.ts`、`scripts/dev-finalizer.mjs`、`test/88-final-reply.test.ts` |
| S6 | `coverage` 自己算输入 | M | S1,S2 | `services/coverage.ts`、`services/catalog.ts`、`services/archive.ts`、`services/scan-run.ts`、`test/94-coverage-entry.test.ts`(新) |

S1 与 S7 写域互斥，可并行起跑；其余串行。
后续修正（执行期实际写域，契约以此为准）：S3 把 scheduler 的 coverage 装配搬进了
`scan-run.ts`，因此 S6 实际改的是 `scan-run.ts` 而非 `scheduler.ts`（后者零改动）；
S4 最终没有改 `test/15`。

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

**不新增 `unitStatus`**：`units.unitState()` 已经回答「这个 unit 有多少段、归档了几段、缺几段」。
把「有没有人在处理它」并进同一个 interface，才是「一个答案」：

```ts
export type UnitOwner = 'live' | 'retryable' | 'none';

export interface UnitSegmentState {
  expected: number[];
  archived: number[];
  missing: number[];
  owner: UnitOwner;            // 新增
}

export function unitState(input: UnitStateInput): UnitSegmentState;      // 既有，加 owner
export function unitOwners(dramaId: number): Map<string, UnitOwner>;     // 新增，一次查询
export function maxLiveEpisode(dramaId: number, season?: number | null): number; // 新增
```

实现语义（已按现有代码核对）：

- `owner` 按 unit 汇总**所有分段**：任一分段有 `state !== 'cancelled' && !isScanRetryableTask(row)`
  的任务即 `'live'`；否则有 `isRevivableTask` 的行则 `'retryable'`；否则 `'none'`。
  规则本体只引用 `task-queue.ts` 的 `isScanRetryableTask` / `isRevivableTask`，不重写状态字符串。
- `archived` 沿用现有 `missing.length === 0` / `alreadyHave` 的判定（ADR-0007：`missing` 不算）。
- 电影单元：`archived` = 存在可用 `media_files` 行；`owner` 汇总该剧全部任务
  （现 `size-blocked.hasLiveMovieTask` 的规则）。
- **`unitState` 会被逐 unit 调用**（`coverage.ts:425`、`scheduler.ts:2738`）：单条 `owner` 必须走一次
  带索引的查询；批量场景（整部剧遍历）必须用 `unitOwners(dramaId)` 的一次查询版本，
  禁止在循环里逐集调用 `unitState`。验收会检查循环调用点。
- `scheduler.maxActiveTaskEpisode` 换成 `maxLiveEpisode`：最高 `owner === 'live'` 的集号
  （`retryable` 不算覆盖，否则「media_invalid 不再算覆盖」这条修复自我否定），
  与覆盖率同一答案；`needs_review(media_invalid)` 不再被算作覆盖
  （**允许的行为变化**，见 §0；`test/54` 若因此需要改断言，必须在回报里逐条列出）。
- 词表收敛：
  - `task-queue.ts` 增加 `isTaskInFlight(state)`（= 非 `TERMINAL_TASK_STATES`，并核对与现有
    `ACTIVE_TASK_STATES` 的差别）；
  - `workflow.LIVE_QUEUE_STATES`、`watch-plan.ACTIVE_DOWNLOAD_STATES`、`progress.LIVE_TASK_STATES`、
    `scheduler.CANCELLABLE_UPCOMING_TASK_STATES`、`routes/home.HOME_ACTIVE_STATES` /
    `HOME_ATTENTION_STATES` 改为引用 `task-queue.ts` 的唯一导出，**逐条核对映射前后语义一致**；
  - `size-blocked.liveTaskEpisodeKeys` / `hasLiveMovieTask` 改为 `unitOwners` / 同一 owner 查询，
    删除本地复制的 liveness 查询。

必须覆盖：live / retryable / cancelled / failed / `needs_review(media_invalid)` 五态；
`segment` 维度；多季；电影；**同 tick 两个读方一致**的回归用例（同一 fixture 下
`unitState().owner` 与覆盖率/自动换源的「是否覆盖」必须给出同一答案）。
验收命令：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{05-schedule,13-manual-tasks,17-coverage-feedback,39-task-retirement,54-auto-switch-source,59-size-blocked-prompt,32-missing-episode-governance,85-units-projection,04-download,92-unit-status}.test.ts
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
| S1 | 完成（`s1-candidates-20261111-163145`） | **PASS WITH CAVEATS**（134/134，tsc 0） | `artifacts/lead-acceptance/verify-20261111-164808/` | 已提交 **`aa29daf`**，已推送 |
| S7 | 完成（`s7-qq-seam-20261111-163954`） | **PASS WITH CAVEATS**（193/193，tsc 0） | 同上 | 已提交 **`1a4c889`**，已推送 |
| S2 | 完成（`s2-unit-status-20261111-175233`） | **PASS WITH CAVEATS**（99/99 + QQ 90/90，tsc 0） | `artifacts/lead-acceptance/verify-s2-180542/` | 已提交 **`94cbe4b`** |
| S3 | 完成（`s3-scan-run-20261111-184313`） | **PASS WITH CAVEATS**（117/117 + 追加 126/126，tsc 0） | `artifacts/lead-acceptance/verify-s3s5-184803/`、`verify-head-217bfaf/` | 已提交 **`217bfaf`**，已推送 |
| S5 | 完成（`s5-final-reply-20261111-182657`） | **PASS**（117/118，1 条既有冷却 flaky，单跑 10/10） | 同上 | 已提交 **`f42d7e7`** |
| S4 | 完成（`s4-watch-outcome-20261111-191852`） | **PASS WITH CAVEATS**（159/159，tsc 0） | `artifacts/lead-acceptance/verify-s4s6-193255/` | 已提交 **`e705d19`**，已推送 |
| S6 | 完成（`s6-coverage-20261111-191634`） | **PASS WITH CAVEATS**（111/111；全量 1076 pass / 0 fail / 1 skipped） | 同上 | 已提交 **`b8d1be7`**，已推送 |

提交后的独立复跑（在各自 worktree 上）：S1 133/133、S7 192/192，tsc 0。比验收时的
134/193 各少 1 个用例，原因是另一会话当时未提交的两个新用例（`85: unitComplete…`、
`64: 日期对账…`）按「不夹带」被剔出提交；该会话随后自行提交为 `47504d7`，现已在
`47504d7` 上补齐。两个 commit 的 `media-merge.ts` / `size-blocked.ts` 改动经
`git show` 复核，只含本切片的 `usableCandidates` / `isUsable`，无外来 hunk。
提交证据：`artifacts/lead-acceptance/commit-20261111-173239/`。

S2 验收时接受的 caveat（记录在案）：

1. `task-queue.ts:594` 的 `state NOT IN ('failed','cancelled')` 是**另一个问题**（同一 `target_path`
   的跨幂等键防重，`96b19cf` 引入），不按 `isRevivableTask` 是有意的，保留。
2. owner 查询在 `download_tasks` 上仍是 `SCAN t`（该表无 `episode_id` 索引）；与切片前同形，
   无回归。补索引需要迁移，本轮 §0 冻结，列为后续项。
3. `scheduler` 的自动换源调用点目前只有单测守护（`test/92` 的一致性用例走的是
   `maxLiveEpisode` + `findLiveTask` 同一 fixture），没有 `checkAndSwitchLaggingSource` 端到端用例。
4. `test/85` 的 3 行 `deepEqual` 补 `owner: 'none'` 是 `UnitSegmentState` 新增必填字段的被动更新。
5. 理论漂移：不在 `TASK_STATES` 内的历史状态字符串现在算「在跑」（schema 无 CHECK，
   应用自身不写这类值）；电影 liveness 现在排除 `episode_id IS NULL` 的任务行
   （生产电影任务一律锚定 `(1,1)`）。

S3 验收时接受的 caveat：

1. `ScanOutcome.scanned` 比契约多几个字段（`ManualScanResult` 需要，否则又造第二份私有结果）。
2. 白名单外被迫改动：`test/{40,51,68,70,81,85}` 直接 import 被删符号，只做 import/调用名等价替换；
   `queueing.ts` 仅两行注释提到旧名。
3. **口径变化**：`test/40/68/70` 里的 `computeMissingEpisodes`（= `missingUnits` 再按
   `requestUnits(create:false)` 过滤）换成 `missingUnits`（原始缺口）。断言值与数量未变、全绿；
   策略过滤仍由 `test/59/37/51` 守护。若以后要恢复「过滤后」口径，在这三个测试里本地组合
   `missingUnits` + `requestUnits(create:false)` 即可，不必恢复生产兼容层。
4. `scan-run.ts` 用注入的 `hooks` 承接补源副作用，避免与 `scheduler` 环形 import；
   补源判定本体（`f8c857e` 的 `fallbackTargetArchived`）仍在 `scheduler` 并被 `test/40` 守护。

S5 验收时接受的 caveat：

1. 代码里是 **10 条**逻辑写语句（不是 11 条），逐条核对全部带 `final_reply_sent = 0` 守卫，无裸写。
2. `attempts` 是「读-算-写」而非原子自增；双发送仍由 `claim` 的 CAS 拦住（与改前一致）。
3. `settle(deferred)` 释放 `sending` 时不校验 claim 归属（与改前 `deferFinalReply` 同形）。
4. 终态 `failed`（`sent=0`）仍可被显式 `deliverFinalReply` 重新 claim（flusher 只查 `pending`）。
5. 谓词文件被两个运行时消费，`final-reply.ts` 侧用一行 `@ts-expect-error TS7016` 说明
   「无 `allowJs`，刻意不编译」；若以后开 `allowJs`，改成 `.d.mts` 声明即可。
6. `test/89` 的 20ms 冷却用例是既有 wall-clock flaky，与本切片无关（单跑 10/10）。

S4 验收时接受的 caveat：

1. `asked_size` 载荷用 `sourceId` 而不是契约里的 `candidateId`：此刻还没有 `candidates` 行，
   唯一候选身份是 bind 的来源 id，叫 candidateId 会误导。
2. `WatchOutcome.state` 删除：唯一写入路径是 `WatchCommandPatch`，生产无消费者。
3. `no_match.reason='bind'` 即使命令已绑定剧集也报 `dramaId: null`——出口只描述本次执行，
   不描述命令已有绑定；`rebind` 才带真实 id。
4. legacy `awaiting_source_choice` 读路径（`选 N`）保留：生产已不再写入，但 `test/50`/`test/21`
   仍覆盖它，删除需要另开切片。

S6 验收时接受的 caveat：

1. fallback 订阅扫描的 `start_episode` 现在取**主订阅**（原来取被扫订阅）；仅当主订阅后来改过
   `start_episode` 时影响该次 fallback 扫描的事件计数，无用例。
2. 查询次数：`recomputeCoverage` +4、电影扫描 +7、日期综艺扫描 +6（每次同剧一次调用，非循环内）；
   换来 6 个调用点不再各自拼装。
3. `ScanOutcome.coverage` 的 `downloadableMissing*` 由空变真实：不进路由响应；电影扫描事件内嵌的
   coverage 值与改前逐字段相同，TV/期号事件不含这三个字段。
4. e2e 在 pristine HEAD 上同样是 3/9（VS03 `matchedEpisodes: []` + Node v25.8.2 与要求 v24 不符），
   本次 e2e 失败集与基线一致，非 S6 引入。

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
