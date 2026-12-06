# GLOSSARY

> 只收本项目里有歧义风险的词。写测试名、ADR、接口前先读这一页；新增 module 名也记在这里。
> 架构词汇（module / interface / seam / depth / leverage / locality）沿用 codebase-design 的定义，不再重复。

## 领域

- **subscription（订阅）**：一个来源 + 一套匹配规则，绑定到一部剧（`subscriptions` 行）。同一部剧可以有多个订阅（fallback）。
- **unit（单元）**：一个可被独立归档的媒体单位。电视剧是「季 × 集」，综艺是「一期」（日期命名或集号命名），电影是整部。反例：不要把 unit 说成「文件」或「资源」。
- **segment（分段）**：一个 unit 被拆成多个文件时的第 N 段；单文件 unit 的 segment = 1。反例：不要说「分集」，segment 是期内分段。
- **candidate（候选）**：扫描到的一条可下载资源（`candidates` 行）。反例：candidate ≠ task，候选存在不代表会下载。
- **task（下载任务）**：某个 unit 的一次下载尝试（`download_tasks` 行），持有 lease 与独立重试预算。反例：不要把 task 说成 job；job 专指开发任务。
- **coverage（覆盖）**：期望 unit / 分段 与已归档媒体的差集判定。`verify_state = 'missing'` 的行不算覆盖。
- **pending question（待回答问题）**：QQ 指令抛给用户、等下一条消息回答的选择（选剧 / 选源 / 接受小体积）。落在 `qq_commands.pending_*` 列与子表。
- **watch plan（追剧计划）**：一次 `watch` 意图解析后的决策结果：订阅 / 追问体积 / 无匹配 / 无来源。
- **job（开发任务）**：`dev_jobs` 里的编码任务，与下载 task 无关。

## 架构（本轮引入的 module 名）

- **queueing**：决定「哪个 unit 可以变成 task、为什么不行」的 module。interface 是意图与 `blocked[].reason`，不是 SQL。
- **units**：由 (季, 集, 日期, part, segment) 推导身份与覆盖的 module；`identify` 是唯一身份入口（decision 与 candidate 行是两个 adapter）。
- **scan-plan**：订阅游标的唯一 owner：`planScan` / `recordScan` / `resetForSourceChange` / `cursorState`。
- **pending-question codec**：`savePendingQuestion` / `loadPendingQuestion` / `pendingQuestionWire`，独占 pending 表结构知识。
- **watch-plan**：`planWatch` 产出判别联合，`executeWatchPlan` 只负责写。
- **alreadyHave**：`units` 里回答「这个 unit 是否已有可用媒体」的唯一入口（ADR-0007：`missing` 不算可用）。批量负向短路在它内部，调用方不再自己扫 `archivedSegmentsByUnit` 判空。
- **archivedSnapshot**：`units` 提供的「一部剧的可用媒体按 unit 分组」快照；一次读供整个循环使用，取代调用方手写的预筛。
- **liveOwner**：`units` 里回答「这个 unit 现在被哪个 task 占着」的唯一入口。返回占用状态与那一行 task；分段维度在 module 内部处理，调用方不选 segment。取代已删除的 `queueing.findLiveTask` / `hasLiveTask`。
- **usableMediaSql**：`units` 导出的可用性谓词片段（过渡态）。字面规则只在 `units` 里出现一次，但调用方仍在拼 SQL —— 后续切片应把它换成行级查询函数。
- **final-reply**：QQ 指令「最终回复恰好一次」状态机的唯一 owner（ADR-0002）。
- **active-message**：QQ 主动消息的配额、冷却与 `msg_seq` 分配，位于 transport seam 之上；告警只消费 `deferred`，不丢队列（ADR-0005）。
- **download-intent**：`requestDownload(intent)` 是「操作员点一次下载」的唯一入口。三个 surface（`episode` / `candidate` / `movie`）
  共用一个判别联合出口；`blocked[].reason` 的 9 个值 → 中文文案 → 状态码 → details 的映射表只在这里。
  调用方（路由）只做参数解析、成功 DTO 组装与 `throw refusalError(failure)`；新增第四个下载入口时不得再抄一份阶梯。

## 反例（避免的说法）

- 不用 component / service / API / boundary 指代上述边界，用 module / interface / seam。
- 不说「任务」指开发任务（那是 job），也不说「资源」指 candidate。
- **subscriptions**：`subscriptions` 行与其三张子表（include/exclude/fallback_episodes）的唯一 owner。
  写入口是意图（主订阅/fallback/bot/扫描结果/换源账本），读入口是投影；调用方不再拼列名。
- **candidate verdict**：`CANDIDATE_VERDICTS = matched | needs_review | excluded`，与 `review_state`
  是两个词表；`rejected` 属 `review_state`，不是 verdict（`?verdict=rejected` 返回 400）。
- **rawState**：QQ 指令 wire 上的历史状态原文。`state` 只发词表内合法值（未知兜底 `received`），
  原文留给日志显示「未识别状态」。
