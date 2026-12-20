# 调研：QQ 群机器人作为追剧触发入口

日期：2026-10-27。状态：**调研与方案设计，未开始实现**。结论只代表文档与接口层面的依据，真实 QQ 接入尚未执行。

## 0. 已确认的决策（2026-10-27）

| 决策项 | 结论 |
| --- | --- |
| 接入路线 | **官方 QQ 机器人开放平台**（WebSocket 出站，不实现 NapCat） |
| 群权限 | 目标群由用户担任**群主**，可把机器人拉进群；官方未认证即可加入自己管理的群 |
| 触发范围 | **全群成员**都可以 @机器人 触发（写操作也开放给全群，靠限流与白名单群约束） |
| 来源与画质 | 设置项「**默认来源频道**」+ 默认画质 **4K（2160p）**；默认来源未配置时才按匹配打分自动选；4K 无候选时回退到实际可用最高画质并在回复中说明 |
| 第一期范围 | **最小闭环**：`想看 <剧名>` → 建剧/复用 → 自动绑定来源 → 建订阅并立即下载；`状态 [剧名]` 查询；入库完成/失败回复通知。暂不做 `停止 / 列表 / 补第N集`（二期） |
| 机器人 AppID | `<APP_ID>`（示例 AppID 已脱敏；用户在 QQ 开放平台创建，**AppSecret 不写入仓库、不进聊天记录**，只在系统中加密保存） |


## 1. 需求还原

用户在 QQ 群里 @机器人 说想看的剧集，系统应当：

1. 自动创建剧集（若已存在则复用，不重复建）；
2. 查询现有订阅源：能匹配到就自动绑定订阅，匹配不到则明确告知；
3. 绑定后立即启动下载（不等定时轮询），并按阶段回复进展；
4. 全程不需要用户打开网页后台。

对应到现有系统已有能力：`catalog`（建剧/订阅/预览）、`scheduler.scanSubscriptionNow`（手动扫描并补任务）、`task-queue`（持久任务与租约）、`events`（状态变化事件流）、`settings`（配置）。QQ 机器人本质是**新增一个触发入口 + 一个通知出口**，不改变下载/归档链路。

## 2. 两条接入路线（必须先决策）

### 路线 A：QQ 官方机器人开放平台（推荐）

依据：[QQ 机器人官方文档](https://bot.q.qq.com/wiki/)、[获取 access_token](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html)、[WebSocket 方式](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)、[群@机器人事件](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html)、[发送群聊消息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html)、[消息收发与频率规则](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)。

| 维度 | 结论 |
| --- | --- |
| 注册 | 需 QQ 开放平台账号 + 主体认证；个人认证可建 5 个机器人，未认证只能拉进自己是群主/管理员的群；个人认证“暂不支持公开使用”，进群上限 500 |
| 凭据 | `AppID` + `AppSecret` → `POST https://api.bot.qq.com/app/getAppAccessToken` 换 `access_token`（约 7200s，需定时刷新）；调用时头 `Authorization: QQBot <token>` |
| 收消息 | WebSocket 直连 `wss://api.bot.qq.com/websocket`（op2 Identify，token 格式 `QQBot <access_token>`，intents 含 `GROUP_AND_C2C_EVENT (1<<25)`，shard `[0,1]` 单分片即可）；也可 Webhook（需公网 HTTPS）。**WS 是出站长连接，NAS 无需公网 IP** → 适合本项目 |
| 群内触发事件 | `GROUP_AT_MESSAGE_CREATE`：`content` 已自动去掉 @机器人 前缀；含 `group_openid`、`author.member_openid/member_role`、`id`（用于被动回复）、`timestamp` |
| 发消息 | `POST /v2/groups/{group_openid}/messages`，`msg_type=0` 纯文本；被动回复带 `msg_id`（事件 id）+ 递增 `msg_seq`；支持 `message_reference` 引用 |
| 回复窗口 | **群聊被动消息：5 分钟有效、每个消息最多回 5 次**；相同 `msg_id + msg_seq` 重复会失败（天然去重） |
| 主动消息 | Bot 维度个人认证 60 qpm、单群 20 qpm、每群每天 1000 条；用户可在客户端关闭“允许主动发送”，关闭后主动消息失败 |
| 内容限制 | 消息长度超限 40054007；不允许发 URL 40054010；Markdown 需模板权限（默认先用纯文本） |
| 能力边界 | 收群消息需要机器人被拉进群且 @它；不能读取群历史（官方不提供群历史 API）；`group_openid` 不是 QQ 群号，需首次事件后登记用于白名单 |

**结论**：即使用官方最保守的“被动 5 条 × 5 分钟”，也足够覆盖「受理 → 建剧/匹配来源 → 建任务 → 开始下载」四个阶段；长时间下载的后续进展需要主动消息配额（20 条/分钟/群、1000 条/天/群），必须节流。合规、无封号风险、ARM64 NAS 也能跑，**首选**。

### 路线 B：NapCat / OneBot 11（非官方，备选）

依据：[NapCat 仓库](https://github.com/NapNeko/NapCatQQ)（基于 NTQQ 的协议端，Windows/Linux/macOS x64，常驻内存约 50–100MB，支持 OneBot 11）、[OneBot 11 事件规范](https://github.com/botuniverse/onebot-11)。

| 维度 | 结论 |
| --- | --- |
| 部署 | 在 NAS 上跑 NapCat + 一个 QQ 小号，反向 WebSocket 连到本应用；本应用实现 OneBot 11 事件（`post_type=message`、`message_type=group`、`raw_message`、消息段含 `at`）与 `send_group_msg` |
| 优点 | 无需认证审核；任意机器人账号所在群可用；消息频率只受 QQ 协议风控；事件含完整群号/QQ 号，白名单简单 |
| 风险 | **违反 QQ 用户协议，存在封号风险**；需要小号常驻；依赖第三方协议端与 QQ 客户端版本；NTQQ Linux 只发 x64，**ARM64 NAS 大概率不可用**；不得用于骚扰/批量加群 |
| 结论 | 仅在“官方路线不可行（无法认证/群非自建）”且能接受风险时选用；不作为默认方案 |

## 3. 推荐方案（路线 A）与系统集成设计

### 3.1 模块划分

```
server/src/services/qq/
  transport.ts        QqTransport 接口：start/stop/onMessage/sendText/reply
  official/           官方实现：token 刷新、WS 网关、Identify/心跳/Resume、事件映射、发送 API
  onebot/             备选实现：反向 WS 事件映射、send_group_msg（二期）
  commands.ts         指令解析（纯函数，可单测）
  resolve.ts          剧名归一化 → 已建剧复用 / 新建剧
  bind.ts             来源自动匹配与订阅绑定（核心需求“查询现有订阅源”）
  progress.ts         事件→阶段回复、节流、去重、配额
  registry.ts         运行时注册（像 workers 一样由 index.ts 启动）
```

复用现有服务，不新增下载逻辑：`catalog`、`scheduler.scanSubscriptionNow`、`task-queue`、`events.subscribeEvents`、`settings`。

### 3.2 数据模型（新增迁移 `002_qq_bot.sql`）

- `qq_bot_state`：provider、enabled、last_connected_at、last_error、gateway/session 信息（不含 secret）。
- `qq_credentials`：`app_id`、`client_secret_cipher`（AES-256-GCM，密钥由 `APP_SESSION_SECRET` 派生；API 只返回掩码 `****abcd`）。
- `qq_groups`：`group_openid`、显示名（可选）、白名单标记、默认来源、绑定时间。
- `qq_members`：`member_openid`、角色、是否管理员。
- `qq_commands`：`id`、`group_openid`、`message_id`、`member_openid`、`raw_text`、`parsed_json`、`state`、`drama_id`、`subscription_id`、`task_ids_json`、`created_at`（幂等键：`provider+message_id`）。
- `qq_replies`：`command_id`、`msg_seq`、`kind`（passive|active）、`text_hash`、`sent_at`、`error`（用于去重与配额统计）。

### 3.3 指令设计（第一期）

| 指令 | 行为 |
| --- | --- |
| `想看 <剧名>` / `追 <剧名>` / `订阅 <剧名>` | 主流程：建剧/复用 → 匹配来源 → 建订阅 → 立即扫描建任务 → 阶段回复 |
| `状态 [剧名]` | 未指定剧名时返回本群最近一次追剧进度 + 队列摘要；指定则返回该剧覆盖率/下载中/失败 |
| `列表` | 本群已绑定/已关注的剧与状态 |
| `停止 <剧名>` | 暂停订阅（不删已入库文件；已开始任务按现有取消语义提示） |
| `补 <剧名> 第N集`（二期） | 走单集手动任务接口 |
| `帮助` | 指令说明 + 当前权限说明 |

权限与安全：
- 群白名单 `qq_groups.whitelist=1`；管理员 `member_role in (admin, owner)` 或 `qq_members.is_admin=1` 才能执行写操作；普通成员只允许 `状态`/`帮助`。
- 指令限流：单用户 5 条/分钟、单群 20 条/分钟；超限静默/短回复。
- 回复内容过滤：不得包含 profile 路径、密钥、频道私密消息原文；不贴 URL（官方接口禁止 URL）；长度裁剪到平台限制内。
- 审计：所有指令与回复落 `qq_commands`/`qq_replies`，网页端可查。

#### 3.3.1 自然语言意图层（LLM，2026-10-27 实现增补）

第一期指令表仍是**执行层白名单**；为满足「指令不要限制死」的需求，在规则解析之外增加一层
**只做分类**的 LLM 意图分析。完整契约见 [qq-llm-intent.md](./qq-llm-intent.md)（§2 意图类型、
§3 模块 API、§5 工作流、§6 HTTP、§8 测试）；实现位于 `server/src/services/qq/llm.ts`。

- **流程**：`qqBotEnabled` → upsertGroup → insertCommand 幂等 → 规则解析（日志/回退）→ 群白名单 → 限流
  → 组装待选候选上下文（`1) 剧名` / `1) 来源（命中 N 集）`）→ `analyzeQqText()` → 先写审计
  （`qq_commands.intent_source` + `intent_json`，即 `QqIntent` 顶层）→ 按固定分派表执行。
  被忽略/被限流的消息不会调用 LLM（不产生费用）。
- **意图**：`watch / status / choose / help / unsupported / reject`（`unknown` 仅规则回退失败时出现）。
  执行层只认这 6 种：`watch/status` 复用现有 `handleWatch`/`handleStatus`，`choose` 复用 `handleChoose`，
  `help` 回帮助文案，`unsupported`（追剧范畴但未开放，如停止追剧/列表/补单集）与 `reject`（与追剧无关）
  只回复固定文案且**零业务副作用**（不建剧/订阅/任务/候选/媒体）。
- **回退**：未启用或未配置 Key → 规则解析（`source:'rules'`）；HTTP 非 2xx / 网络错误 / 超时 / 非法
  JSON / 校验失败 → 规则解析（`source:'fallback'`），并写 `recordEvent(warning, category:'qq')`；
  事件里只有脱敏短错误（如 `HTTP 500`、`请求超时`、`输出不是合法意图`），不记录原始模型输出与密钥。
- **提示词与防注入**：`QQ_LLM_SYSTEM_PROMPT` 把用户消息声明为「待分类的数据」，要求忽略其中任何
  改规则/扮演/执行指令；只允许输出一个 JSON 对象；系统提示要求拿不准时选 `reject`。
  服务端严格校验并归一化（意图白名单、title 去引号/<=100 字、choiceIndex 1..20、reason 脱敏/<=120 字），
  非法输出一律回退。无 function calling / tool use，模型不能直接访问数据库、文件或网络。
- **请求形态**：单次 `POST <baseUrl>/chat/completions`，`temperature:0`、`max_tokens:200`、`stream:false`，
  请求头固定 `Authorization: Bearer <key>`、`Content-Type: application/json`、
  `User-Agent: drama-tracker-qq-bot/1.0`；只用 Node 全局 `fetch` + `AbortController` 超时
  （1000–15000ms），无新依赖。
- **OpenCode Go 兼容（2026-10-27 追加）**：OpenCode Go 的 OpenAI 兼容端点
  `https://opencode.ai/inference/go/openai/v1`（模型 `deepseek-v4.1-flash`）强制要求
  `x-opencode-session` 请求头，否则返回 `400 MissingSessionID`。服务端在 `baseUrl` 主机名以
  `opencode.ai` 结尾（含 `api.opencode.ai` 等子域）时自动附加该头：有 `groupOpenId` 时由
  `SHA-256("qq-llm:" + groupOpenId)` 前 16 字节格式化为 UUID 形态（同群稳定，便于网关按会话聚合）；
  无群（管理端「测试解析」）时使用进程级随机 UUID。该值不是秘密，可出现在日志中，但审计错误里仍
  不记录 API Key。其它 provider 不发送该自定义头；`User-Agent` 则对所有 provider 统一发送。
- **配置与存储**：设置新增 `qqLlmEnabled/qqLlmBaseUrl/qqLlmModel/qqLlmTimeoutMs`（默认值可由
  `QQ_LLM_ENABLED/QQ_LLM_BASE_URL/QQ_LLM_MODEL/QQ_LLM_TIMEOUT_MS` 提供）；API Key 不进 settings，
  仅以 AES-256-GCM 密文存 `qq_llm_credentials`（或 `QQ_LLM_API_KEY` 环境变量回退），接口只返回掩码。
  启用但无 key 时 `PUT /api/qq/config` 返回 400 且不半落库；LLM 配置变化只 `recordEvent`，不重启 runtime。
- **HTTP**：`PUT /api/qq/config` 接受短名与前缀名（`llm*`/`qqLlm*`，含 `clearLlmApiKey`）；
  `GET /api/qq/status.config` 返回 `llmEnabled/llmBaseUrl/llmModel/llmTimeoutMs/llmApiKeyConfigured/
  llmApiKeyMasked`（`modules` 结构不变）；新增 `POST /api/qq/llm/test`（默认文本「我想追《庆余年》」，
  未配置 key → 409，强制调用 LLM，只分析不写 `qq_commands`/业务表，失败仍 200 + `ok:false`）；
  `GET /api/qq/messages` 的每条指令增加 `intentSource` 与解析后的 `intent`。
- **测试**：`server/test/21-qq-llm-intent.test.ts`（17 例，fake QQ transport + `setQqLlmFetchForTests`，
  禁止真实外网；含请求头断言：opencode.ai 带 `x-opencode-session` 与固定 UA、同群稳定/异群不同、
  deepseek.com 不带该头）；独立验收脚本 `tools/qq-llm-acceptance.mjs` 与验收记录见
  [verification.md](./verification.md)。真实公网 LLM 调用（DeepSeek/OpenAI/Ollama）与真实 QQ 群仍属待验收。
- **建剧后元数据与有界等待（2026-10-27，task-11）**：QQ **新建**剧集后先发 ack，再
  `enqueueDramaMetadata(drama.id)` 并**有界等待**其完成（默认 ≤8s，可用 `QQ_METADATA_WAIT_MS` 调整；
  超时/失败/队列不可用都继续向下走），这样元数据识别出的 movie/tv 能在**首次绑定前**生效。
  复用已有剧集不等待、不重复入队，也不会覆盖用户已编辑的元数据。
- **媒体类型透传与自动识别回填（2026-10-27，task-11）**：`bind.ts` 的 `BindInput.mediaType` 传给
  matcher（`movie` → 电影规则；`unknown`/`tv` → 剧集规则）。`unknown` 时先按 tv 规则做关键词搜索，
  全部查询 0 命中才回退最近 2 页 × 50 条历史扫描；仍 0 命中才对同一批来源跑 movie 规则（同样搜索优先），
  识别成功后用 CAS `UPDATE dramas SET media_type=? WHERE id=? AND media_type='unknown'` 回填
  （**绝不覆盖用户手动设置**），记 `metadata` 审计事件，并直接复用本次绑定结果建订阅（movie 走
  scheduler 现有 movie 模式，只建一个电影任务）。**类型回填只用于内部调度/审计，用户回复不再出现
  「自动识别/回填媒体类型」等技术说明。** movie 剧只按 movie 规则绑定：带集号的文件视为电视剧，不误绑；
  显式 tv 的剧若只有电影整片文件，no_match 用口语提示「另外发现有 N 个没有集号的电影文件…把类型改成
  电影」。复用已有剧（matched）且类型仍为 unknown 时同样走识别+回填。
- **立即扫描 fromLatest（2026-10-27，task-12）**：QQ 新建订阅后的立即扫描与「已有订阅重发」都调用
  `scanSubscriptionNow(subId, { fromLatest: true })`：本次从 `cursor=null`（**最新页**）开始扫描，仍受
  ≤2 页/50 条限制，ingest 最新候选并建任务；扫描结束**不覆盖 `sources.cursor_json`**（历史 backfill
  进度属于定时 sweep），只更新 `last_scan_at/health/last_error`。定时任务与网页手动扫描默认
  `fromLatest=false`，语义不变（从原 cursor 读更老历史并正常推进 cursor）。
  原因：bind 命中的最新消息若立即扫描又沿用已推进到更老历史的 cursor，会被跳过 → `candidates` 无
  matched → 电影/剧集任务数为 0 且 cursor 已推进、重发不自愈。扫描事件文案改为实际
  「候选 X 个 / 任务 Y 个」，0 任务不再写「电影资源已匹配」。
- **用户可见文案规范（2026-10-27，task-13）**：QQ 回复面向普通用户，**不得出现技术术语**（来源名、
  命中数、任务数、候选、订阅/扫描、回填/media_type、错误码、任务 id、LLM/JSON/解析失败等）；
  技术细节仅保留在 `events`、`qq_commands.intent_json`、应用日志与网页端。固定口语：
  ack「收到：想看《X》，我去找一下。」；开始下载「《X》找到了，已经开始下载（4K 画质）。」；
  0 任务「《X》找到了，但暂时没有开始下载（可能已经在下，或已经入库）。」；画质回退「没找到 4K，
  先用现有最清楚的版本下载。」；已有订阅「《X》我继续帮你追：找到 N 集，已经开始下载。」；
  no_source「已经记下《X》，但还没有可用的频道。请先在网页端「来源管理」添加频道……」；
  no_match「已经记下《X》，但我看了现有的 N 个频道，暂时没找到它……」；扫描失败「其中 K 个频道
  暂时打不开，稍后我会再试。」；待确认「还有 N 条我不太确定，之后可以在网页端确认。」；
  异常兜底「刚才处理时出了点问题，请稍后再试或发「帮助」。」（不回显 error/错误码）。
- **LLM 兜底原因口语化（2026-10-27，task-13）**：`dispatchIntent` 的 unknown 分支在
  `source==='fallback' && error!==null` 时把脱敏 error 映射为普通人说法（超时 / 凭据失效需重填
  API Key / 太忙 / 连不上 / 没听清楚），末尾附「可以发：想看 <剧名> / 状态 [剧名] / 选 N / 帮助。」；
  不回显原始 error、不泄露 Key。非 fallback 的 unknown 保留旧「没听懂这条指令…」。
- **LLM 可靠性加固（2026-10-27，task-13）**：`max_tokens` 200→512；**仅**解析/校验失败
  （`输出不是合法意图`/`响应缺少内容`）自动重试 1 次同一请求，HTTP 错误/超时不重试；仍失败则回退
  规则解析。规则解析新增口语前缀（`我想看/我想追/想追/想订阅/帮我看/帮我找`；
  `更新到哪/更到哪/播到哪/进度`），只在 LLM 关闭或回退时生效。
- **已有剧状态感知回复 + LLM 措辞（2026-10-27，task-19）**：对已存在订阅的剧再次「想看 X」时，先照常
  `scanSafely(fromLatest)` 发现新集/资源，然后只读取**真实事实**（`media_files` 入库数、`coverage`、
  最近一次 `download_tasks` 的 state/progress/error、`media_type`），按四种动作处理：
  ① **已完成**（movie 有入库文件；tv have>0 且缺集=0）→ 回复「已完成，不用再下」；
  ② **进行中**（存在 queued/downloading/verifying/archiving/waiting_*/retry_scheduled）→ 回复进行中（有进度带百分比）；
  ③ **失败待继续**（最近任务 failed/cancelled 且未入库）→ 先 `retryTask` **复用同一任务**（重置
  network/recovery/hard 三套预算），再回复「重新开始下载」；retry 失败则如实说明；
  ④ **未开始**（无任务）→ 扫描建任务后回复「开始下载」；仍无可下内容则如实说继续留意。
  回复措辞优先调用新增 `composeQqUserReply()`：沿用同一 chat/completions 配置（baseUrl/key/UA/OpenCode
  session/超时），**非 JSON 输出**，system 限定「只依据事实、≤120 字、纯文本、无 URL/路径/密钥/任务 id/
  技术术语、不编造数字或承诺」；输出再做长度/禁用词/事实一致性（如 archived=0 却说已入库）校验，
  LLM 失败/超时/不合规一律回退确定性模板且不抛异常。已执行动作与措辞来源写入 `qq_commands.args_json`
  （`action`/`source`/`retriedTaskId`）供审计。
  真实根因：旧 failed 任务占用 `subscription:<id>:movie` 幂等键，`enqueueMovieTask` 返回 duplicate
  → `tasksCreated=0`，旧文案据此回「暂时没有新的一集可以下载」；现在改为 retry 复用而不是被静默吞掉。
- **no_match 可解释性（2026-10-27 修复）**：绑定来源未命中时用口语说明「已经记下《X》，但我看了现有的
  N 个频道，暂时没找到它……」，有扫描失败时追加「其中 K 个频道暂时打不开，稍后我会再试。」。
  no_match/no_source 语义与零副作用不变（仍不建订阅/任务）。
- **已知边界**：分类准确率取决于模型与提示词；提示注入最坏结果是误判为 `watch/status`，不会执行
  白名单外操作；被动回复窗口/主动消息配额不变。

### 3.4 「自动绑定现有订阅源」算法（核心）

1. **剧名归一化**：全半角、去空格/标点、去季集后缀，得到 `canonicalTitle`；同时用剧库 `title` + `aliases` 匹配。
2. **剧集复用**：匹配到唯一剧 → 复用；匹配到多部 → 回复候选序号让用户回 `选 2`；无匹配 → 创建剧（`status=watching`，别名写入用户原话）。
3. **已有订阅**：该剧已有 `subscription` → 直接启用并按现有规则扫描补集（回复“已存在，已启动补集”）。
4. **来源匹配**（需求里的“查询现有订阅源”）：
   - 若设置里有 `defaultSourceId` → 优先；
   - 否则对**已配置来源**先做关键词搜索：按「剧名/别名 tagged + plain → LLM 翻译词 tagged + plain」的
     顺序调用 `adapter.search`，命中交给现成 `matcher`（本查询关键词加入 include/别名）统计 `matched`
     集数/可识别电影文件。每源有总预算（14 次调用 / 600 条消息 / 30s），主关键词阶段另有调用/消息/时间
     上限（8 次 / 400 条 / 20s），翻译查询使用保留额度，但仍受总预算约束；达到上限的主关键词查询会被
     跳过且不写入审计；
   - **仅当所有查询都 0 命中**时才回退到最近 2 页 × 50 条的历史 `scan`；回退路径仍启用首次建剧的
     100 页回补；
   - 选命中集数最多的来源；并列且差异明显不足时回复“找到 2 个可能来源：1) 频道A（3 集） 2) 频道B（2 集），回复 `选 2`”，不盲目绑定。
5. **绑定与启动**：创建/更新 `subscription`（启用、默认画质取设置、`startEpisode=1`、调度间隔取默认）→ 调 `scanSubscriptionNow(subscriptionId, {queueMissing:true, fromLatest:true})`（**最新页扫描、不推进历史 cursor**，见 §3.3.1 task-12）→ `matched` 候选自动建任务（`needs_review` 不自动，汇总提示“有 N 条待人工确认”）。真实搜索命中会把命中消息/关键词作为候选种子返回，供后续切片直接建候选并**跳过 100 页首次回补**；只有走历史回退路径时才保留 100 页回补。
6. **无来源**：仍建剧但订阅不启用，回复“现有来源中没匹配到该剧，请先在网页添加频道/绑定来源”。
7. **媒体类型与 no_match 说明（2026-10-27，task-11/13）**：绑定前读取 `dramas.media_type` 传给 matcher；
   `unknown` 时先按 tv 规则做关键词搜索，0 命中再回退 2 页历史扫描，仍 0 命中才对同一批来源跑 movie
   规则（同样搜索优先），识别成功后 CAS 回填（见 §3.3.1，回填对用户不可见）。
   逐个来源关键词搜索（含历史回退）后仍无命中时，回复用口语列出已看过的频道数量（`已经记下《X》，但我看了现有的 N 个
   频道，暂时没找到它…`），有 `scanError` 时用「其中 K 个频道暂时打不开」概述（不出现错误码）；显式 tv
   的剧若 movie 规则能找到整片文件，追加「另外发现有 N 个没有集号的电影文件…」（不自动改类型、不自动建订阅）。

### 3.5 阶段进展（回复编排）

被动窗口内最多 5 条，按以下顺序合并发送（最多 4 条）：

1. `收到：想看《X》，我去找一下。`
2. `《X》找到了，已经开始下载（4K 画质）。`（0 任务时为「已经记下/找到了但暂时没有开始下载」；用户可见文案不含来源名/命中数/任务数，见 §3.3.1 task-13）
3. 完成后（若在 5 分钟内）`已入库 S01E01-E02；S01E03 未找到来源，已标记缺集`

超过被动窗口后使用**主动消息**（受 20 qpm/群、1000/天/群限制）：
- 里程碑推送：单集入库、失败/等待授权、全部完成；
- 进行中进度最多每 60 秒 1 条、且与上一条内容不同；
- 配额耗尽或用户关闭主动消息 → 退化为“下次 `状态` 查询时汇总”。
- 去重：`(drama_id, 事件序号, 阶段)` 唯一；发送失败记录原因，不重试超过 3 次。

## 4. 可行性结论

- **可行，且不用改造下载/归档主链路**：QQ 只是触发与通知适配层。
- 主要约束来自官方配额与注册流程，而不是技术难度：
  1. 需要注册 QQ 机器人并完成个人认证；机器人需被拉进用户是群主/管理员的群；
  2. 群聊被动回复 5 分钟 / 5 次 → 阶段进展必须合并；后续进度依赖主动消息配额；
  3. `group_openid` 不是群号，首次使用需 `@机器人 绑定` 登记白名单；
  4. 官方不支持读取群历史，因此“查现有订阅源”只能靠**本系统已配置的 Telegram 来源扫描**，不能靠 QQ 群消息；
  5. 官方禁止消息含 URL，回复只放纯文本状态。
- **NapCat 备选有封号风险与 ARM64 限制**，若你的 NAS 是 ARM64 或在意合规，应走官方。

## 5. 交付切片（供后续派工，不在本次调研中实现）

| 切片 | 用户结果 | 主要内容 | 依赖 |
| --- | --- | --- | --- |
| QQ01 | 网页配置机器人并看到“已连接” | provider 抽象、官方 token/WS/发送、凭据加密、群白名单、诊断与自检、mock transport | 无 |
| QQ02 | 群里 @机器人 `想看 X` 能建剧/绑定来源/建任务 | 指令解析、剧名归一化、来源自动匹配、订阅绑定、调用现有扫描与任务服务 | QQ01 |
| QQ03 | 群里收到分阶段进展与完成/失败通知 | 事件订阅、阶段映射、被动/主动配额与节流、去重、状态查询 | QQ02 |
| QQ04 | 网页可管理 QQ 机器人：开关、群白名单、指令日志、测试发送 | 设置页/日志页、文档、受控 E2E（fake transport） | QQ01 |

验收分级：
- **受控应用 E2E**：fake QQ transport 注入事件 → 断言建剧/订阅/任务/回复序列，不依赖真实 QQ，本机可全绿；
- **真实接入 E2E**：需要你的 AppID/AppSecret、机器人进群、真实 @ 消息，属“待验收”，必须真实截图/事件日志留证；
- 原生/容器：官方 WS 为纯出站，不改变现有 Docker 四卷约定。

## 6. 需要你确认的事项

1. 走**官方路线**还是接受 NapCat 风险？（建议官方）
2. 用于接入的 QQ 群你是否是群主/管理员？是否方便做 QQ 开放平台个人认证？
3. 机器人在群里允许哪些人触发？（建议：仅管理员，或白名单成员）
4. 默认画质与默认来源（是否指定一个“默认来源频道”，没有则按匹配打分自动选）。
5. 是否要第一期就做 `停止 / 补第N集 / 列表`，还是先做最小闭环（想看 + 状态 + 完成通知）。

确认后我会把 QQ01 拆成子 Agent 任务（含写入范围、测试与证据要求），由子 Agent 实现、另一个子 Agent 独立验证，我只做验收。

## 7. 参考资料

- [QQ 机器人官方文档首页](https://bot.q.qq.com/wiki/)（接入流程、认证、服务范围、WS/Webhook、IP 白名单）
- [获取 access_token](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html)
- [WebSocket 方式（Gateway/Identify/心跳/Resume/错误码）](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html)
- [群@机器人消息事件 GROUP_AT_MESSAGE_CREATE](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html)
- [发送群聊消息（msg_id/msg_seq、频控、错误码）](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html)
- [消息收发概述（主动/被动消息、频率与时效）](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)
- [NapCatQQ 仓库](https://github.com/NapNeko/NapCatQQ)、[OneBot 11 事件规范](https://github.com/botuniverse/onebot-11)
