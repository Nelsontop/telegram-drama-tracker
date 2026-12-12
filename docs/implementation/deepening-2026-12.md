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
  - **2026-12-12 订正（媒体库存盘点切片）**：判据扩为 `verify_state NOT IN ('missing','conflict')`
    —— `conflict` 是库体检发现「文件在但不是这一集」（大小截断/哈希不符）。I1 的「只出现在
    `units.ts`」不变；`drama-progress`、`qq/workflow` 里两份自写副本已改为插值 `usableMediaSql()`。
    本文其余小节提到的 `<> 'missing'` 请按此订正理解。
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

## 5. 契约订正与后续切片

### 订正
1. `public/**` 冻结仅针对**未改前端**的切片；S8 / S6 / S7 明确修改 `web/src/**` 时，
   必须运行 `npm run build:web` 并把 `public/` 产物一并提交（AGENTS.md §3.1）。
2. S1 白名单漏列 `server/src/services/scan-run.ts`：§2 的 I4 必然要改那里，已按契约订正接受。
3. S9a 的 caveat c3 接受：flusher 武装抛错时 `modules.workflow` 由「谎报 true」变为 `false`，
   属订正；该错误路径无用例，记入 S9c。

### 后续切片（本轮目标内）
- **S1b · S1 接缝的测试固化**（S，测试 only）：① 把验收期那份 28 探针快照等价矩阵固化成
  `test/85` 的一条用例（含那条不可达的 `merged_at` 脏状态，断言行为并注明不可达）；
  ② 补「seg1 无活任务 + seg2 有活任务」的 fallback 停用语义用例（`test/40`）；
  ③ 把 `queueing.requestUnitInto` / `missingUnits` 的 snapshot 复用补齐（若牵动源码则升为 S2b）。
- **S9c · test/14:1082 预存在红**（S）：`workflow.ts:1595` catch 里 `recordEvent` 在 DB 关闭后抛错
  → 未处理 rejection。修法是 catch 内不再依赖已关闭的 DB（或 `recordEvent` 自带守卫），
  并把用例名「容忍缺失模块」改为真实语义。需要 `workflow.ts`，排在 S4 之后或之前独立做。
- **S2b · 剩余订阅 fixture 迁移**（S，测试 only）：S2 只迁移 §7.2 受影响集合，
  剩余 30+ 个测试文件的 `INSERT INTO subscriptions` 在 S2 落地后统一换构造器。

### S8（状态词表）实现期决策 — 接受

1. `awaiting_manual` **不进** `attention`：保持 HEAD 语义（`/api/home/summary.needsAttention` 6 值不变），
   taxonomy 用 `TASK_TAB_OFF_ATTENTION` 显式登记「在失败/待人工标签里但不算 attention」的两个值及理由。
   若产品口径要变，只改 taxonomy 一处。
2. 中文文案随值表移入 `shared/taxonomy.ts`：接受。理由是穷举类型保护（缺一条 tsc 报错）+
   token 在 web 侧彻底消失（V1 只剩 `candidates.verdict` 这个值集合，属另一词表）。
3. `candidates.verdict`（`matched | needs_review | excluded`）作为第四组词表进 taxonomy，
   排入 S8b（与下述副本收口同片）。
4. 写域外的 5 处同词表副本（`watchdog/rules.ts:154`、`dev/jobs.ts:424`（实际生效的 delete 闸门）、
   `watchdog/tick.ts:134-139`、`dev/notify.ts:23`、`archive.ts:44-46`）收口排入 S8b，`dev/jobs.ts` 优先。
5. `WireQqCommand.state` 收窄到 `QqCommandState` 排入 S6（需要 `routes/qq.ts` 进写域 + 历史值兜底）。
6. `scripts/dev-finalizer.mjs` 的 `TERMINAL_STATUSES` 由 `test/86` 三方对拍兜住，暂不收口。

### S9b（服务层 pass-through）实现期决策 — 接受

1. `coverage.ts` 删掉 4 个纯转发（`queryUnitSegmentMaps` / `queryUnitSegmentState` /
   `isUnitArchived` / `queryDownloadableEpisodes`）与私有转发 `queryArchivedEpisodes` / `isUnitComplete`；
   保留 `queryMultiSegmentUnits`、`queryArchivedEpisodeNumbers`（各 1 个生产调用方，且后者有排序逻辑）。
2. `catalog.ts` 的私有 row 形状改 import 正典；`SourceRow` 因正典必填列不匹配改名 `SourceLookupRow`；
   `DramaRow` / `EpisodeRow` 用 `&` 补 delta（正典缺 `aired_episodes`/`variety_format`/`media_file_id`）。
   `SubscriptionRow` 未动（正典在 `scheduler.ts`，归编排层）。
3. `replaceSubscriptionFallbackEpisodes` 生产调用方为 0（3 个测试当 fixture），加注释标记待 S2b，不删。

### S3（scan 次序）实现期决策 — 接受

1. **契约订正**：`coverage` 与「可下 unit 列表」依赖本拍 ingest/cross/sync 落库，无法在写前读，
   因此成为 writer 的 order 步骤（`coverage`、`missing-units`），facts 只保留写前输入。
   三层结构实际是「写前事实 / 决定值 / 脚本化 writer」，接受；若要纯 observe/apply 两段，
   另开切片，不在本轮。
2. **失败路径行为变化**：游标写从「读一页写一次」改为「journal + writer 统一落库」；失败时本拍
   已读页不再推进，重试重读同样页（≤5 页），最终状态不变。接受（换取「写只有一处」）。
3. 运行期次序守卫（`scan 次序漂移`）保留：写错时 fail-loud + 120s 重试，不静默。
   实现期它真抓到过一次 `clear-allow-small-files` 的条件步骤漂移。
4. 事件 `data` 逐字段快照无用例 → 计入 S3b（与 S1b 合并为「接缝合约测试」片）。

### S4（QQ plan/execute）实现期决策 — 接受

1. `WatchExecuteDeps` 24 → 7（facts / bind / scan / writer / retryTask / botFallback / composeReply）；
   只读事实收进 `WatchScanFacts` 一次快照；`ResolvedExecuteDeps` 删除。
2. `decideWatchStep` 的 resume 八值梯子用「同一入口两次调用」表达（`retry:null` → `retry-task`，
   `retry:{ok}` → `retried/retry_failed`）：接受，retry 的成功是写事实不是决定。
3. `bot-fallback.ts` / `bot-fallback-queue.ts` 与 S5 的 error-mapping 改动混在同一文件：
   提交时按「S5 先、S4 后」两片，并在 S5 commit 说明中标注同时带入 S4 的 `ambiguousHint` 文案 owner。
4. subscribe 路径在 4K 判定前多一次 coverage 计算（纯读，单命令量级）：接受。

### S5（adapter retry 维度）实现期决策 — 接受

1. 新码：`bot_chat_busy`(after 15s) / `invalid_request`(never) / `invalid_cursor`(never)；
   `unsupported` 收窄为「本环境不支持」；`stale_history` 的等待对齐头部守卫冷却（300s）。
2. 唯一用户可见文案变化：来源扫描撞 bot 会话时 503 `unsupported` → `adapter_busy`（补丁 B 要求）。
3. `download_tasks.error_code` 可能落 `bot_chat_busy`（web 原样渲染 token，无文案表；disposition 不变）：接受。
4. 补丁 2（方言持久化）取代进程内 Map 作为唯一防线：新游标写 `mid:` / `off:` 前缀；
   旧游标打「可疑态」，`非空游标 + 首页空且 end` → 判方言不符、清游标、从头部重扫。
   进程内 `CursorDialectMismatchError` 降级为同进程换 adapter 的快路径。

### S6（wire 契约）实现期决策 — 接受

1. wire 扩到 15+ 形状与 11 条 key 列表（带 `XKeyGaps` 完整性守卫，漏字段 tsc 报错）；
   `catalog.candidateDto` 成为唯一候选序列化函数；`routes/**` 的 `Record<string, unknown>` 归零。
2. 详情响应去掉嵌套 `drama` 副本（契约未文档化该副本）；web `unwrapObject` 回退整包，无需改 api.ts。
3. QQ status/config 的 web 类型**本轮不别名化**（api.ts 属 S7 写域，别名化会直接 tsc 红）；S7 落地后另开。
4. `catalog.SubscriptionDTO` 保留唯一服务端收窄（`qualityPref: Quality|null`）：接受「key 单一、值域更窄」。
5. `EpisodeDTO` 与 `WireTaskDetailEpisode` 的双形状统一会改 JSON 字段名 → 另开切片，需单独授权。
6. 详情拍平导致 `test/20-aired-boundary` 3 条仍读 `body.drama` → 由 S6 补丁修断言（真回归，非跨片干扰）。

### S7（HTTP transport seam）实现期决策 — 接受

1. `shared/http-contract.ts` 是唯一事实源；三端 adapter（web fetch / inject / 进程外）共用 `callHttp`。
2. `hasNoContent` 只认 204（205/304 回到 HEAD 语义）；读体失败不折成 `network_error`；
   205/304 进 spec 表并有用例护网。
3. `scripts/e2e-controlled.mjs` 可直接 `import` `.ts`（Node ≥24 strip-only），入口守卫用 `realpathSync`。
4. `server/src/auth/http.ts` 的 `SESSION_COOKIE` 仍是第二处字面量，由 `test/127` 钉住相等；
   若将来统一，另开切片。

### S8b（词表副本）实现期决策 — 接受

1. 5 处副本改派生；`archive` 的 outcome 语义在 taxonomy 显式命名 `TASK_ARCHIVE_OUTCOMES`（不硬套状态分组）。
2. 守门用例的 `literalItems()` 原实现对 union 空转，补丁改为 `[,\s|]` 并两次负控制验证；
   新增 `DEV_JOB_GROUPS` 成员合法性断言；删除死代码 `ESCALATE_DEV_STATUSES`。
3. 已知边界写进用例注释：判据是「集合相等」→ 派生集与 spread 拼装不在扫描范围。
4. 后续：`dev/types.ts` 的 `ABORTS` 作为第 6 份语义分组，排 S8c；`qq/progress.ts` 的 `Milestone` 随之。

### S2b（订阅 fixture 迁移）实现期决策 — 接受

1. 33 个文件 / 38 处 INSERT → `seedSubscription`；剩余 3 处为他人写域（113）与有意 oracle（121）。
2. 新增 `test/128` 6 条值级断言（rule_version 门控 / 互换 / bot 行 / recordScanResult 边界 /
   auto_switch 四态 / retire 清目标）。
3. `ensureBotSubscription` 改写不重置 `rule_version` 的现状被钉住（产品口径如需「恒 1」另开）。

## 6. 收尾片（第二轮）判定

| 片 | 内容 | 判定与备注 |
| --- | --- | --- |
| S1b3 | queueing 一批一次 `archivedSnapshot`；`missingUnits` 从同一快照读；`units.archivedSegmentsOf` | **接受**。查询实测 3×N → 恒 2；`create:false` 零读不变量由 test/129 钉住 |
| S2c | 三张订阅子表读写收进 `subscriptions.ts`（导出 +2）；catalog 三函数转发、`replaceSubscriptionFallbackEpisodes` 删除 | **接受**。`archive.ts` 并不读子表（原判断为误判）；重载式读/写入口（读/写同名）作为取舍接受 |
| S8c | `DEV_JOB_ABORT_STATES` / `TASK_MILESTONE_STATES` / `CANDIDATE_VERDICTS` 进 taxonomy；`matcher.Verdict` 派生；`?verdict=rejected` → 400；`WireQqCommand.state` 收窄 + `rawState` | **接受**。生产库只读核对 `candidates.verdict` 无越界值，无需历史清偿；未知 QQ state 兜底 `received` + 原文进 `rawState` 是口径选择（审计仍可区分） |
| S9d | `download.DramaRow` 补 `aired_episodes`/`variety_format`；`media_file_id` 用命名投影（非列）；reconcile / progress 直连 units；coverage 最后两个重导出删除 | **接受**。`media_file_id` 不进正典是事实（迁移里无此列），投影类型命名 `EpisodeWithMediaFile` |
| S5-wrap2 | unsupported 剩余 5 处三义拆完；删除零读者 `AdapterCapabilities`（`/api/telegram/status` 少一个字段）；token 规则两份实现 20 条对拍；`test/115` 退避上界 10.5s → 11s | **接受**。capabilities 删除是唯一 DTO 减少（无读者，web 类型本就 optional）；对外收紧项记录在案 |

**最终全量**：1549 tests / 1546 pass / 3 fail（`test/10` ×2 Chromium 环境、`test/69` adapter 码值，
均在 pristine HEAD 复现）；`tsc` 0；`build:web` 通过；`e2e` 9/9（与同机 pristine HEAD 基线一致）。

**尾片（第三轮）闭合**：S8.6（finalizer 改为 import `shared/taxonomy.ts`，test/86 增加结构守卫 +
顺序 deepEqual）、S9b.2（`SubscriptionRow` 迁到 `subscriptions.ts`，catalog 本地副本删除，
scheduler 保留 compat re-export）、S6.3（QQ status/config/group/payload 的 web 类型全部改为
`WireQq*` 别名，四个归一化函数补全到全键，test/93 双向对拍）、`verdict?: string` 收窄到
`CandidateVerdict`、`QqBotState` 删除（零引用）。

**距目标的剩余项**：仅 **S6.5**（`EpisodeDTO` 与 `WireTaskDetailEpisode` 双形状统一）——
它会改 JSON 字段名，属对外行为变化，需要单独授权后另开切片。S3b（事件 data 其余分支快照：
date-mode / search-seeded / catch-up-progress）记录为后续增强，不影响本轮目标。

## 7. S6.5（用户授权后执行）：集数形状统一

授权：用户在 2026-12-06 明确授权改 JSON 字段名。

**契约**
- `shared/wire.ts`：新增 `WireEpisode = {id, season, episode, title}`；
  `WireTaskDetailEpisode = WireEpisode & {dramaId}`（旧 `seasonNumber/episodeNumber` 删除）。
- `server/src/routes/tasks.ts` 的任务详情序列化改发 `season`/`episode`。
- `web/src/types.ts` 的 `EpisodeDTO` 只保留 `season`/`episode`（删 `seasonNumber`/`episodeNumber` 可选字段），
  其余附加字段（`airDate`/`part`/`hasMedia`/`mediaFileId`/`mediaFiles`）不变。
- 清理 web 的兼容回退：`pages/Tasks.tsx:169`、`dto.ts:26/30/49`（实际清掉 5 处 `x ?? xNumber`）。
- `test/93-wire-contract` 增加：任务详情 episode 的 key 集 == `WIRE_TASK_DETAIL_EPISODE_KEYS`，
  且响应中不含 `seasonNumber`/`episodeNumber`。

**不动**：`WireCandidate` / `WireLibraryEpisode` 的 `seasonNumber`/`episodeNumber`（不同形状）；
错误 details 里的 `seasonNumber/episodeNumber`；`api-contract.md` 的其它条目。

**行为变化**：`GET /api/tasks/:id` 的 `episode` 字段改名——仓库内唯一消费者是 web（已同步），
e2e 不读该字段。属用户已授权的对外契约变更。

**S6.5 验收结果（20261206T1009-s65）**：PASS。全量 1550 tests / 1547 pass / 3 fail（预存在）；
tsc 0；定向 63/63；build:web 三次数一致且产物里 `seasonNumber` 出现次数 1 → 0；e2e 9/9（221 断言）。

**验收附带发现（已修）**：`shared/wire.ts` 的 `_xKeyGaps` 族常量原是装饰性的——`const _g: Gaps[] = []`
对任意 `Gaps` 均可赋值，缺字段 `tsc` 不报（2026-12-06 已实测：同一改动换回旧写法 tsc exit 0）。
现在改为 `type AssertNoGaps<G extends never> = G` + 24 条 `type _x = AssertNoGaps<XKeyGaps>`，
未登记字段会在 `shared/wire.ts` 自身报 TS2344（两次负控制：加字段 / 删 key 列表项）。
取舍：tsconfig 无 `noUnusedLocals` 时干净；若开启该选项，改写成 `void (0 as unknown as AssertNoGaps<X>)`。

## 8. 未使用符号清理（2026-12-06，用户授权）

目标：`tsconfig.json` 开启 `noUnusedLocals` + `noUnusedParameters`。存量 119 条（61 TS6133 +
57 TS6196 + 1 TS6192）按三片清零：

- **A** `shared/wire.ts` + `server/test/93-wire-contract.test.ts`：56 条类型级断言别名改为
  `void (0 as unknown as AssertNoGaps<X>);` 表达式语句——断言仍被 tsc 检查、运行时 no-op、
  不再触发未使用告警；断言数守恒（24/30），负控制证明约束力未减。
- **B** `server/src/**`：24 条真死代码删除（含 `playwright` 从不读取的私有 `config` 字段、
  `dev/agent` 的 `RoundInput`、`metadata/index` 的只写 `providerHit` 等）；6 处属于签名/回调的
  未用参数改 `_` 前缀，签名与调用点零改动。
- **C** 其余 `server/test/**` + `web/src`：39 条删除（未用 import、未调用测试助手、只写局部、
  回调参数 `_t`/`_target`）；未删任何 `test(...)` 用例。
- **D** `tsconfig.json` 落开关，`include` 不变、无 exclude、无压制注释。

**验收**：`npx tsc -p tsconfig.json --noEmit`（不传 flags）0 输出；两条负控制（未用局部 / 未用参数）
均 TS6133；全量 1547/1550（3 条预存在）；`build:web` 产物逐字节零变化；e2e 9/9。
证据 `artifacts/lead-acceptance/20261206T1124-unused/`。

**取舍与已知边界**：`_` 前缀参数永久免检；`noUnusedLocals` 不覆盖未使用的 **export**（导出的死函数
仍不会被发现）；`void (0 as unknown as …)` 会在 wire/test93 留下运行时 no-op 语句。
