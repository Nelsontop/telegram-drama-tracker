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

## 反例（避免的说法）

- 不用 component / service / API / boundary 指代上述边界，用 module / interface / seam。
- 不说「任务」指开发任务（那是 job），也不说「资源」指 candidate。
