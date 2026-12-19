# GLOSSARY

> 只收本项目里有歧义风险的词。写测试名、ADR、接口前先读这一页；新增 module 名也记在这里。
> 架构词汇（module / interface / seam / depth / leverage / locality）沿用 codebase-design 的定义，不再重复。

## 领域

- **subscription（订阅）**：一个来源 + 一套匹配规则，绑定到一部剧（`subscriptions` 行）。同一部剧可以有多个订阅（fallback）。
- **unit（单元）**：一个可被独立归档的媒体单位。电视剧是「季 × 集」，综艺是「一期」（日期命名或集号命名），电影是整部。反例：不要把 unit 说成「文件」或「资源」。
- **segment（分段）**：一个 unit 被拆成多个文件时的第 N 段；单文件 unit 的 segment = 1。反例：不要说「分集」，segment 是期内分段。
- **candidate（候选）**：扫描到的一条可下载资源（`candidates` 行）。反例：candidate ≠ task，候选存在不代表会下载。
- **task（下载任务）**：某个 unit 的一次下载尝试（`download_tasks` 行），持有 lease 与独立重试预算。反例：不要把 task 说成 job；job 专指开发任务。
- **coverage（覆盖）**：期望 unit / 分段 与已归档媒体的差集判定。`verify_state IN ('missing', 'conflict')` 的行不算覆盖——`missing` 是文件不在，`conflict` 是盘点发现大小/哈希不符（文件在但不是这一集）。
- **pending question（待回答问题）**：QQ 指令抛给用户、等下一条消息回答的选择（选剧 / 选源 / 接受小体积）。落在 `qq_commands.pending_*` 列与子表。
- **watch plan（追剧计划）**：一次 `watch` 意图解析后的决策结果：订阅 / 追问体积 / 无匹配 / 无来源。
- **job（开发任务）**：`dev_jobs` 里的编码任务，与下载 task 无关。

## 架构（本轮引入的 module 名）

- **queueing**：决定「哪个 unit 可以变成 task、为什么不行」的 module。interface 是意图与 `blocked[].reason`，不是 SQL。
- **units**：由 (季, 集, 日期, part, segment) 推导身份与覆盖的 module；`identify` 是唯一身份入口（decision 与 candidate 行是两个 adapter）。
- **scan-plan**：订阅游标的唯一 owner：`planScan` / `recordScan` / `resetForSourceChange` / `cursorState`。
- **pending-question codec**：`savePendingQuestion` / `loadPendingQuestion` / `pendingQuestionWire`，独占 pending 表结构知识。
- **watch-plan**：`planWatch` 产出判别联合，`executeWatchPlan` 只负责写。
- **alreadyHave**：`units` 里回答「这个 unit 是否已有可用媒体」的唯一入口（ADR-0007：`missing` 与 `conflict` 都不算可用；`conflict` = 盘点发现文件大小或内容与记录不符）。批量负向短路在它内部，调用方不再自己扫 `archivedSegmentsByUnit` 判空。
- **archivedSnapshot**：`units` 提供的「一部剧的可用媒体按 unit 分组」快照；一次读供整个循环使用，取代调用方手写的预筛。
- **liveOwner**：`units` 里回答「这个 unit 现在被哪个 task 占着」的唯一入口。返回占用状态与那一行 task；分段维度在 module 内部处理，调用方不选 segment。取代已删除的 `queueing.findLiveTask` / `hasLiveTask`。
- **usableMediaSql**：`units` 导出的可用性谓词片段（过渡态）。字面规则只在 `units` 里出现一次，但调用方仍在拼 SQL —— 后续切片应把它换成行级查询函数。
- **final-reply**：QQ 指令「最终回复恰好一次」状态机的唯一 owner（ADR-0002）。
- **active-message**：QQ 主动消息的配额、冷却与 `msg_seq` 分配，位于 transport seam 之上；告警只消费 `deferred`，不丢队列（ADR-0005）。
- **download-intent**：`requestDownload(intent)` 是「操作员点一次下载」的唯一入口。三个 surface（`episode` / `candidate` / `movie`）
  共用一个判别联合出口；`blocked[].reason` 的 9 个值 → 中文文案 → 状态码 → details 的映射表只在这里。
  调用方（路由）只做参数解析、成功 DTO 组装与 `throw refusalError(failure)`；新增第四个下载入口时不得再抄一份阶梯。
- **command-lifecycle**：QQ 指令生命周期的唯一 owner。`beginCommand` / `answer(target, outcome)` / `commandState`；
  `outcome` 是判别联合（received / processing / awaiting / terminal / unchanged），转移表与终止集在 module 内。
  `updateCommand` 的 11 字段 patch 已不存在，`state` 不再以裸字符串穿过 seam。
- **QqFailure**：QQ 平台失败的**值**（`kind` / `code?` / `actionable?` / `retryActiveAfterMs?`）。
  唯一构造点是 `official.classifiedSendFailure`，`QQ_PLATFORM_ERRORS` 是唯一码表；调用方 switch 它，
  不从 `errorCode` 字符串里反解析。表外平台码只带 `code`（没有 kind 之外的语义）。
- **classifyFailure**：adapter 失败语义的唯一出口（`adapters/playwright/failure.ts`）。`(error, {phase, surface}) → AdapterError`；
  page code ↔ adapter code 映射、flood/auth/channel/network token 表、超时按阶段归码都在它内部。
- **page-runtime**：Playwright 页面侧的 runtime 预置（`installPageRuntime()`，挂在 `window.__dramaPageRuntime`）。
  20 个页面入口只声明要用哪个能力组（auth / history / media / peer），prelude 与页面内状态不再各写一份。
- **decode / shape 表**：`web/src/decode.ts` 的 `readObject` / `readList` / `readPage` 是 wire 载荷的唯一解码入口；
  键猜测与变体容忍在 shape 表里，`api.ts` 只剩端点表。
- **live**：web 的「读的实时生命周期」——`nextLiveAction` 转移表决定何时重读、旧响应怎么办、失败怎么退避、
  重读要不要保留旧值；重读类转移一律不清数据（不闪骨架）。
- **drama-grid**：`dramaGrid(input) → Grid` 是「一集显示成什么」的唯一判定点（6 种状态 + 日期/集号两种命名法 +
  是否拥有）；页面只渲染 `Grid`。ADR-0007 的可用性口径尚未接线，见 ADR-0010。
- **drama-progress**：`progressOf` / `refreshProgress` / `primarySubscriptionOf` 拥有「这部剧到哪儿了」。
  读入口批量、写入口唯一；口径用 `availability: 'usable' | 'all'` 显式表达（列表卡片走 `all`，默认 `usable`）。

## 架构（2026-12-19 收深新增 module）

- **media-files**：`server/src/services/media-files.ts`，`media_files` 行形状、`verify_state` 词表（verified /
  missing / conflict）与不可用集合的唯一 owner；`classifyMediaFile` 是「row × 磁盘 → ok / missing /
  size_mismatch / hash_mismatch」的唯一分类 ladder，`auditMediaFile` / `classifyFlaggedMediaFile` /
  `markMediaFileMissing(ByPath)` 是具名迁移/读取入口。可用性判定仍由 `units.alreadyHave` / `usableMediaSql` 回答。
- **publication**：`server/src/services/publication.ts`，独占 `archive_operations` 行形状/状态词表与发布判定
  （`publishArchivedTarget` / `adoptPublishedTarget` / `resolveArchiveIntent` /
  `finalizePublishedOperation`、`applyArchiveOutcome`），正常归档与启动对账共用。
- **secret-envelope / webhook-config**：`secret-envelope.ts` 独占版本化 AES-256-GCM 信封
  （`v1:iv:tag:ciphertext`，QQ 与 webhook 两个独立 key scope）；`webhook-config.ts` 独占 webhook URL/事件词表/
  密文前缀归一化。
- **maintenance**：`server/src/services/maintenance.ts`，maintenance marker 读写与 `isMaintenanceActive` 的唯一 owner；
  `task-queue.ts` 的 `CLAIMABLE_WHERE` 是唯一 claim 条件（`claimNextTask` / `hasClaimableTask` /
  `parkTasksBlockedByAuth` 共用）。
- **media-file-read**：`server/src/services/media-file-read.ts`，独占 `media_files` 列投影、`WireMediaFile` 序列化、
  库分组与任务媒体读取；路由不再互引。
- **候选池（candidates）**：`server/src/services/candidates.ts` 独占 `CandidateRow`、可用性 gate
  （`verdict='matched' OR review_state='confirmed'`）、订阅 size floor 与候选写入/人工决定 CAS 意图。
- **task transitions（具名迁移）**：`task-queue.ts` 的具名迁移（`completeTask` / `waitTaskForStorage` /
  `waitTaskForAuth` / `markTaskNeedsReview` 等）独占目标状态字段、`AttemptResult` attempt 收尾与 archive
  进度清理；调用方不再拼 `TaskPatch`。
- **candidate-review**（web）：`web/src/candidate-review.ts` 是候选审核会话 owner（分页窗口/三态计数同快照/
  过期响应保护/确认排除后失效重读）；`candidate-paging.ts` 的 `nextCandidateWindow` 仍是唯一窗口规则。
- **task-list**（web）：`web/src/task-list.ts` 拥有任务列表加载窗口（首载/加载更多/实时重读合并、generation
  竞态守卫、筛选/分组/优先级/进度/tab 计数投影）。
- **size-blocked**（web）：`web/src/size-blocked.ts` 拥有小体积阻断流程（扫描结果与 409 details 归一化、
  顺序强制下载、部分失败与 prompt/notice 生命周期）。
- **inventory-protocol**（web）：`web/src/inventory-protocol.ts` 拥有库体检读协议（问题页分页/代次、
  扫描循环与聚合、扫描成功失效）。
- **settings wire**：`shared/wire.ts` 的 `WireSettingsResponse` 是 `/api/settings` 唯一公开形状与 key 守卫；
  服务端 `publicSettingsResponse` 唯一投影，web 类型与 decode 从它派生。

## 反例（避免的说法）

- 不用 component / service / API / boundary 指代上述边界，用 module / interface / seam。
- 不说「任务」指开发任务（那是 job），也不说「资源」指 candidate。
- **subscriptions**：`subscriptions` 行与其三张子表（include/exclude/fallback_episodes）的唯一 owner。
  写入口是意图（主订阅/fallback/bot/扫描结果/换源账本），读入口是投影；调用方不再拼列名。
- **candidate verdict**：`CANDIDATE_VERDICTS = matched | needs_review | excluded`，与 `review_state`
  是两个词表；`rejected` 属 `review_state`，不是 verdict（`?verdict=rejected` 返回 400）。
- **rawState**：QQ 指令 wire 上的历史状态原文。`state` 只发词表内合法值（未知兜底 `received`），
  原文留给日志显示「未识别状态」。
