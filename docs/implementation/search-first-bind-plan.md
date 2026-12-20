# 搜索优先发现 × 首建回补衔接（Slice 4，2026-10-29）

补充 `docs/implementation/initial-catchup-plan.md`。Slice 1–3 已实现搜索优先的来源发现
（`bind.ts` 返回 `matchedMessages` / `matchedKeywords` / `search` / `usedFallbackScan`），
本切片把搜索结果接进订阅与调度器，让**老剧不再等 100 页回补**。

> **2026-12-20 修订（seed-gap-fix）**：§2/§3 中“用 `seedSubscriptionBackfill` 把回补位锚定在
> 最老命中”的设计已删除。搜索种子不再移动 `backfill_cursor`；seeded 首扫仍立即建任务，并在
> `message_id` 方言下用 `estimateSeedGapPages` 为“最新页末尾 → 最老命中”的缺口设置有界
> 回补预算（`initial_catchup_remaining`），由后续调度 tick 批量扫完，之后按原小时回补继续。
> 详见 `verification.md` 2026-12-20 节。

## 1. 语义

| 绑定结果 | 订阅首扫 | 首建回补（100 页） | 用户文案 |
|---|---|---|---|
| 搜索命中（`usedFallbackScan=false`） | 搜索结果作为 seed 与最新页一起去重后入候选，**同轮建任务** | **跳过**（`initial_catchup_remaining=0`） | `已经开始下载（画质）。` |
| 搜索未命中（走 2 页历史兜底 `usedFallbackScan=true`） | 只确认最新页 | **保留**（默认 100 页，先扫后建） | `正在回补更早的集数，扫完会一次性开始下载。` |

“搜索未命中”包含两类：所有查询 0 命中后由 `bind.ts` 的 2 页历史兜底找到的消息，以及绑定
本身失败/报错。两者都不 seed，避免把“只看了 2 页”的局部结果当成完整历史。

## 2. 调度器（server/src/services/scheduler.ts）

> **历史设计（2026-12-20 已取代）**：下述 `seedSubscriptionBackfill` 与最老命中锚定已删除；现行实现见 `scan-run.estimateSeedGapPages` 与顶部修订说明。

`RunSubscriptionOptions` 新增：

- `seedMessages?: WebMessage[]`：搜索命中的消息（调用方负责只传搜索结果）。
- `seedSearchPages?: number`：可选，仅写事件审计。

`runSubscription`：

- `seedProvided = seedMessages.length > 0` 时强制 `catchUpStart=0`、`catchUpActive=false`、
  `catchUpFinished=true`、`catchUpRemainingAfter=0`，并持久化
  `initial_catchup_remaining=0`（游标行已由 `ensureSubscriptionCursor` 建好）。
- 不读 100 页回补批次；本轮照常读最新页，并把 seed 与最新页/回补页按 `messageKey` 去重合并，
  用合并结果做候选入库、`scanned` 与事件计数。
- 因为回补不再抑制建任务，`enqueueMissingTasks` 在同一轮执行（`queueMissing !== false`）。
- 事件：消息前缀 `搜索命中 N 条，跳过首建回补；`；`data_json` 追加
  `discovery:'search'`、`seedMessages:N`、`skippedCatchup:true`（可选 `seedSearchPages`），
  原有字段不变。
- 未传 seed 时行为与之前完全一致（36 / 38 的断言不变）。

`scanSubscriptionNow` 透传 `seedMessages`，`ManualScanResult` 新增 `seedMessages: number`、
`skippedCatchup: boolean`（原有字段不变）。

新增导出 `seedSubscriptionBackfill(subscriptionId, cursor)`：

- 只接受纯数字 mid；`null`/空/非数字（mock/fixture key）直接返回，不建行。
- 建/更新 `subscription_cursors`：`initial_catchup_remaining=0`、`backfill_cursor=<最老命中>`、
  `backfill_pages=1`、`backfill_done=0`。
- 目的：之后的小时级回补从**比最老命中更老**的位置继续，而不是从频道头部重新扫。
  `backfill_pages=1` 同时避免 `runSubscription` 的“首次回补从最新页末尾起步”重置逻辑。

## 3. QQ 流程（server/src/services/qq/workflow.ts）

- 订阅关键词：`uniqueKeywords([title, ...aliases, ...bind.matchedKeywords]).slice(0, 12)`。
- **译名别名持久化**：`persistSearchAliases(drama, bind)` 把“真正产生命中的翻译关键词”
  （`bind.translation.keywords` ∩ `bind.matchedKeywords`，按 `normalizeDramaTitle` 归一化）
  去重后写入 `dramas.aliases_json`（上限 20 条），并记录 `qq` 事件
  `已补充剧集搜索别名`。原因：调度器重跑匹配器时标题门禁只看 `dramas.title + aliases`，
  不看订阅 `include`；不写别名则 `Old Drama 第1集` 这类只有译名的消息在 seed 入库和
  后续每次扫描都会被排除。只有真实搜索命中（`!usedFallbackScan`）才写别名。
- 新建订阅：先 `persistSearchAliases`，再取 `seed = bind.matchedMessages`（仅在
  `!usedFallbackScan` 时），随后 `seedSubscriptionBackfill(sub.id, oldestNumericMid(seed))`，
  再 `scanSafely(sub.id, { backfillPages: 0, seedMessages: seed })`。
- 4K 质量回退重扫同样带 `seedMessages`（否则删候选后老命中会丢）。
- 已有订阅且 `initialCatchupRemaining > 0`：先对**该订阅自己的来源**做一次
  `bindToSource(bindInputForDrama(...), sub.sourceId)`；命中且来源一致时同样
  `persistSearchAliases`，把 `bind.matchedKeywords` 合并进现有订阅
  `include`（`uniqueKeywords([...include, ...matchedKeywords]).slice(0, 12)`），再 seed +
  锚定回补位；未命中/报错保持原有回补扫描（不写别名、不改 include）。
- 文案不变：不改 `composeQqUserReply` 与 LLM 提示词；seed 命中且建了任务时走既有
  `已经开始下载` 分支（`initialCatchupRemaining=0`），不会说“正在回补”。

## 4. 测试

- `server/test/44-search-seed.test.ts`：深历史老剧（只能靠搜索发现）直接建齐任务并跳过回补；
  `seedSubscriptionBackfill` 只接受数字 mid；调度器直连 seed 的返回值与事件字段；
  **译名端到端**（`想看 中文剧名`，频道只有 `Old Drama 第1集`）：别名/包含词写入、
  候选 matched、任务创建、回复“已经开始下载”，以及已有订阅回补中重绑的同一路径。
- `server/test/15-qq-workflow.test.ts`：搜索命中多页剧 → 立即建齐、`remaining=0`、回复“已经
  开始下载”；搜索未命中（标题只在文件名里）→ 仍走首建回补、扫完一次性建齐。
- `36` / `38` / `05` 未改动，仍全绿。

## 5. 风险与已知边界

1. **部分命中**：搜索只找到一部分集时，跳过 100 页回补意味着更老的历史只按小时级（1 页/tick）
   继续推进，而不是一次性 100 页。这是“搜索命中即下载”的取舍。
2. **非数字 mid**：mock/fixture 或异常适配器的 `messageKey` 不是数字时，`seedSubscriptionBackfill`
   不写锚点；seed 本身仍照常入候选、建任务，只是小时回补从最新页末尾起步（旧行为）。
3. **兜底扫描不 seed**：`usedFallbackScan=true` 时即使 `matchedMessages` 非空也不 seed，保持
   “搜索未命中 → 100 页回补”的用户选择；代价是这类剧仍要等回补完成。
4. **搜索失败/限流**：`bind` 侧已按 flood/错误返回候选审计；此类绑定不会 seed，行为回到旧路径。
5. **别名写入是长期副作用**：命中的译名会永久进入 `dramas.aliases_json`（最多 20 条、归一化去重、
   仅真实搜索命中时写入），之后该剧的匹配与同名检测都会看到它；兜底扫描与搜索失败不会写入。
