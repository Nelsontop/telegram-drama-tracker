# 架构收深 2026-12（契约）

来源：2026-12-06 `improve-codebase-architecture` 评审，8 个 deepening 候选 + pass-through 清理。
上一轮契约 `docs/implementation/deepening-plan.md`（2026-11-11，S1–S7）已交付，本文件不重复其内容。
本文件是**契约**：每片的 interface、写域白名单、必须覆盖的行为、验收命令与证据路径。
实现与验证一律由子 agent 执行，Lead 只判定与提交。

## 0. 全局约束

- **行为保持**：除各片「允许的行为变化」明确列出的条目外，对外行为不变；路由渲染的中文文案不得改变（e2e 有 108 条含中文断言）。
- **冻结**：DB schema / 迁移、`web/src/**`（除 S6/S7/S8 明确列出的文件）、`public/**`。
- 不新增依赖；Node 24 strip-only TS；相对导入带 `.ts`。
- **禁改区（另一会话未提交改动，禁止编辑、禁止 `git add`）**：
  `docs/adr/0008-watch-bot-fallback.md`、`server/src/services/qq/bot-fallback.ts`、
  `server/src/services/qq/bot-fallback-queue.ts`、`server/src/services/qq/watch-plan.ts`、
  `server/test/112-qq-bot-fallback.test.ts`、`server/test/113-bot-fallback-queue.test.ts`。
  需要碰这些内容的切片（S4、S5 的 watch-plan 部分）排到它们落地之后。
- 共享文档（`GLOSSARY.md`、本文件、`verification.md`）只由 Lead 写。
- 每片：实现者与验收者不同人；验收 PASS 后按 AGENTS.md §3.1 提交（只 `git add` 本片路径，
  禁止 `git add -A`；发现本片文件混有他人改动先停下）。
- 切片回报模板：`影响面 → 级别(S/M/L) → 命令与实际 pass/fail → 未覆盖风险`。
- 测试选择按 AGENTS.md §7；实现者只跑本片定向集合，**权威集合由独立验收 agent 串行执行**（避免两个实现者并发写入时互相污染）。
- 证据落盘：`artifacts/e2e/<切片>/<runId>/`（实现者）、`artifacts/lead-acceptance/<runId>/`（验收 agent）。

## 1. 切片顺序与写域

| # | 切片 | 级别 | 写域白名单 | 依赖 |
| --- | --- | --- | --- | --- |
| S1 | unit availability 单一入口 | L | `services/units.ts`、`queueing.ts`、`size-blocked.ts`、`scheduler.ts`、`coverage.ts`、`media-merge.ts`、`reconcile.ts`、`daily-report.ts`、`test/90,92,81,64,85` | — |
| S9a | pass-through 清理（QQ 侧 + 小壳） | S | `services/qq/runtime.ts`、`services/qq/active-message.ts`、`services/qq/pending.ts`、`routes/bot.ts`、`test/82,88,89` | — |
| S2 | subscription 行 owner | M | `services/subscriptions.ts`(新)、`scheduler.ts`、`catalog.ts`、`scan-run.ts`、`scan-plan.ts`、`bot-query.ts`、`routes/tasks.ts` | S1 |
| S3 | scan 次序成为值 | L | `services/scan-run.ts`、`test/93` | S2 |
| S5 | adapter 错误多一维 | M | `adapters/types.ts`、`adapters/playwright.ts`、`adapters/mock.ts`、`services/bot-query.ts`、`services/qq/bot-fallback.ts`(待解禁) | S9a |
| S4 | QQ plan/execute seam | L | `services/qq/watch-plan.ts`(待解禁)、`services/qq/workflow.ts`、`test/84` | S5 |
| S8 | 状态词表 owner | L | `services/task-queue.ts`、`shared/wire.ts`、`web/src/taskStatus.ts`、`web/src/devStatus.ts`、`web/src/pages/settings/QqCommandLog.tsx`、`test/91,86` | S3 |
| S6 | wire 契约单向 owner | L | `shared/wire.ts`、`web/src/types.ts`、`web/src/api.ts`、`web/src/dto.ts`、`routes/library.ts`、`routes/tasks.ts`、`routes/dramas.ts`、`routes/home.ts`、`services/catalog.ts`、`test/93-wire-contract` | S8 |
| S7 | HTTP transport seam | M | `web/src/api.ts`、`server/src/testing/harness.ts`、`scripts/e2e-controlled.mjs` | S6 |
| S9b | pass-through 清理（服务层剩余） | S | `services/coverage.ts`、`scheduler.ts`、`catalog.ts` | S3 |

S1 与 S9a 写域互斥，可并行起跑；其余串行（S2/S3 串行，S8→S6→S7 串行）。

## 2. 各片契约

### S1 · unit availability 单一入口（候选 02）

**目标 interface 上限**（`units.ts` 导出，函数 ≤ 5 个）：

```ts
alreadyHave(input): boolean                 // 已有则 true（现有签名保留）
liveOwner(input): 'none' | 'live' | 'revivable'   // 取代 queueing.findLiveTask/hasLiveTask 的结论层
archivedSnapshot(dramaId): ArchivedSnapshot // 批量事实，内部做预筛，取代调用方手写短路
```

不变量（验收逐条 grep）：

- I1 **可用性规则**（`verify_state <> 'missing'`）在 `services/**` 只出现在 `units.ts`。
  允许保留的例外：`migrations/`、`reconcile.ts` 把文件标 missing 的**写**（`SET verify_state`）、
  `daily-report.ts` 的只读统计（若无法收窄需在回报里说明理由并计入 caveat）。
- I2 **`archivedSegmentsByUnit` 的调用方不再自己判 `size === 0` 短路**（`scheduler.ts:291-306`、
  `size-blocked.ts:305-320` 两处必须消失，改由 `alreadyHave` 内部完成）。
- I3 **分段维度**：`queueing.findLiveTask/hasLiveTask` 不再独立拼 SQL；`liveOwner` 与
  `unitOwners` 对「仅 segN 有活任务」给出同一答案（新增用例钉住）。
- I4 `queueing.requestMovie` 的 `create: false` 语义修正为遵守 `options.create`（这是本片
  **允许的行为变化**，需要用例；`scan-run.ts:1207-1217` 的手写短路随之删除）。
- I5 不改变 `queueing.blocked[].reason` 的取值集合与顺序语义（路由文案映射依赖它）。
- I6 不改 DTO / 路由输出 / 事件名。

**必须覆盖**：已归档 / missing 行 / 分段折叠 1..N / 仅 segN 有活任务 / 可复活任务不算占用 /
movie 单元 / 日期单元（variety part）/ 空 drama。

**验收命令**（验收 agent）：

```
npx tsc -p tsconfig.json --noEmit
node --test server/test/{54-auto-switch-source,44-search-seed,40-*,38-*,36-*,05-schedule,39-task-retirement,32-missing-episode-governance,17-coverage-feedback,20-*,28-*,37-coverage-downloadable,45-*,53-*,90-candidates-gate,92-unit-status,81-queueing-seam,64-*,85-units-projection,04-download,07-*}.test.ts
```

（实现者可用同一集合的收窄子集快速迭代；`npm test` 全量只在验收 agent 串行执行且本片判定为 L 时跑。）

### S9a · pass-through 清理（QQ 侧）

四个互相独立的删除，逐个通过 deletion test：

1. `services/qq/runtime.ts` 的 `importOptional` / `isModuleMissing` / `WorkflowModule` 影子类型
   → 改静态 import；`enqueueIncomingMessage` 的返回值恢复为真实类型并被使用（或显式 `void` 并注释理由）。
2. `services/qq/active-message.ts:118-131` 的 `activeDeferHorizonMs('cooldown')` 落默认分支
   → 让函数穷举四种 reason，`cooldown` 由 active-message 自己算真实剩余（`workflow.ts:699` 的特判随之删除。
   注意：`workflow.ts` 不在本片写域，若必须改则跳过该条并回报）。
3. `services/qq/pending.ts` 的 `pending: null` 清理分支：**保留代码**，但必须给出生产调用方或
   在回报里标记「无调用方，建议随下一片删除」。
4. `routes/bot.ts:22` 的 token 正则并入 `services/bot-query.ts` 的校验（单一 owner）。

**验收命令**：`npx tsc -p tsconfig.json --noEmit` + `node --test server/test/{82-pending-codec,88-final-reply,89-active-message,15-qq-workflow}.test.ts`。

## 3. 提交与证据

- 实现者产出：`artifacts/e2e/<切片>/<runId>/`（命令、pass/fail 计数、需要时的 DB 只读断言）。
- 验收 agent 产出：`artifacts/lead-acceptance/<runId>/report.md`（影响面、级别、命令与真实输出、未覆盖风险）。
- Lead 判定 PASS 后，仅 `git add` 本片白名单路径；`git status` 里他人的改动一律不碰。
- 若某片白名单文件在提交时仍混有他人改动 → 停下，记录为提交阻塞，不 push。

## 4. Lead 判定记录

### S1（unit availability）实现期决策 — 接受

1. `liveOwner` 返回 `{ owner, task }` 而非契约草图的字符串枚举：调用方需要占着该格的那一行
   （`reconcile.recordGap.taskId`、`UnitOutcome.existingTaskId`、`live_task` DTO）。**接受**，契约订正。
2. `revivable` 落地为既有成员 `retryable`（`unitState().owner` 已对外暴露该词）。**接受**。
3. 第三个导出 `usableMediaSql(alias)` 是 SQL 谓词片段，与 2026-11-11 S1 契约「不得向调用方暴露
   SQL 片段」的精神相悖，但它把字面规则收敛到一处（15 处 → 1 处）。**接受为过渡态**：
   记为待办，后续切片把它换成行级查询函数（`archivedRows(dramaId)` 之类），届时删除该导出。
4. 行为变化第二项（除 I4 外）：`scheduler` 的 fallback 判定从 `hasLiveTask(segment=1)` 升为
   unit 级 `liveOwner`，即「seg1 退休、seg2 仍有活任务」时不再开备用源。这是 I3「两个入口同答」
   的直接后果，**接受**；该组合无用例，列为未覆盖风险。
5. `GLOSSARY.md` 补 `liveOwner` / `archivedSnapshot` / `usableMediaSql` 三条（Lead 写）。

### S9a（pass-through 清理）实现期决策 — 接受

1. `runtime.ts` 的 `importOptional` 全删，改静态 import；`modules.workflow` 语义变为
   「静态存在且已武装 flusher」（disabled/stopped 时仍为 `false`）。**接受**（`test/14`、`test/19` 断言不变）。
2. 条目 2（`activeDeferHorizonMs` 的 `cooldown`）**跳过**：需要改 `workflow.ts:699` 的三元，
   该文件在禁改区。转到 S4 重开。
3. `pending: null` 清理分支确认生产零调用方，仅 `test/82` 覆盖；**代码保留**，注释标注，
   删除动作并入后续切片。
4. `test/14:1082` 的失败为预存在（pristine HEAD 复现，`workflow.ts:1594` catch 内 `recordEvent`
   在 DB 关闭后抛错）。不计入本片回归；另开修复切片（S9c）。
