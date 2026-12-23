# 实施契约：API、数据与文件所有权

本文件是 VS01–VS09 并行开发的唯一接口依据。任何跨模块调用先对齐这里；改动需在本文更新。

- 运行时：Node 24（原生 TypeScript strip-only 模式）、Fastify 5、`node:sqlite`、React 19 + Vite。
- 数据库 schema：`server/src/db/migrations/001_init.sql`（已固定，新增字段用新迁移文件 `002_*.sql` 等）。
- 测试基座：`server/src/testing/harness.ts`（`createTestApp` / `TestClient` / `seedTelegramFixtures` / `listFileFacts`）。
- 认证：除下列公共接口外，所有 `/api/*` 均要求管理员会话 Cookie；**所有非 GET 请求必须带请求头 `x-dsh-client: web`**（同源校验，见 `server/src/auth/http.ts`）。
- 错误格式：`{ "error": { "code": string, "message": string, "details"?: unknown } }`，通过 `server/src/lib/errors.ts` 的 `errors.*` 抛出。
- 时间：ISO 8601 字符串（UTC）；时区设置只影响调度展示与计算。

## 0. 编码约束（Node strip-only）

- 不要使用 `enum`、`namespace`、构造函数参数属性（`constructor(private x)`）、装饰器、`import =`。
- 所有相对导入必须带 `.ts` 后缀。
- 不新增 npm 依赖；需要时先找 Lead。
- 每个后端域自带 `server/test/NN-<domain>.test.ts`，用 `node --test`；测试串行执行，每个测试 `createTestApp()` 后 `finally` 关闭。

## 1. 公共 / 基础设施接口（已实现，勿改语义）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 存活：`{status, version, schemaVersion, uptimeSeconds, adapter:{mode}, startedAt, build:{commit,startedAt}, worker:{lastTickAt}}`；`build.commit` 优先 `APP_BUILD_COMMIT`，否则 git HEAD，可为 `null` |
| GET | `/api/health/ready` | 就绪：`{status, schemaVersion, checks:{database, frontendBuilt, mediaVisible}}` |
| GET | `/api/events` | SSE，事件体为 `AppEvent`（`server/src/events.ts`） |
| GET | `/api/events/recent?limit=50` | `{events: AppEvent[]}` |
| * | `/api/_test/*` | 仅 mock 模式/测试用途；见 `routes/_test.ts` |

`recordEvent()` 用于写事件表并推送 SSE；所有任务状态变化都要记录。

---

## 2. VS01：部署、管理员、设置、存储诊断（owner: backend-access）

### 路由

- `GET /api/setup/status`（公共）→ `{ initialized: boolean, adminUsername?: string }`
- `POST /api/setup`（公共，仅一次）body `{username, password, timezone?, downloadsDir?, mediaDir?, establishMedia?}` → `201 {admin:{id,username}, settings, storage:{downloads, media}}`；已初始化返回 `409`;
  - 约束：用户名 3–32 字符，密码 ≥ 8；时区默认 `Asia/Shanghai`；目录默认取 config。
  - 初始化时：写 admin、settings；`establishMedia: true`（默认）时由 `server/src/routes/setup.ts` 内联调用 `readMediaIdentity(mediaDir)`，缺失则用 `newMediaIdentity(mediaDir)` 创建并写入媒体目录标识。目录不可写时返回 `422` 并附 `details.diagnosis`，且不写入任何设置（事务式）。
- `POST /api/auth/login`（公共）body `{username,password}` → `200 {admin}` + Set-Cookie `drama_session`；失败 `401`；连续失败 5 次/分钟 → `429`。
- `POST /api/auth/logout`（公共）→ `200 {ok:true}` 并清 Cookie。
- `GET /api/auth/me` → `{admin:{id,username,createdAt}}`；未登录 `401`。
- `GET /api/settings` → `AppSettings`（`server/src/services/settings.ts`，另外暴露 `storage:{downloads:StorageDiagnosis, media:StorageDiagnosis}`）。持久化在 `app_settings` / `qq_group_allowlist` / `maintenance_state`；旧 `settings.value_json` 表已由迁移 017 删除。
- `PUT /api/settings` body 部分字段（`timezone`, `downloadsDir`, `mediaDir`, `schedulerIntervalSeconds`(60–86400), `maxTaskAttempts`(1–10), `autoArchive`, `allowLanAccess`）→ 校验后 `updateSettings`，目录变更需重新诊断（`probeStorage`），不可写则 `422` 且不保存。
  - **`workerConcurrency` 已废弃（2026-12-12）**：该键不在 `GET /api/settings` / `POST /api/setup` 的响应里，`PUT` 携带它返回字段级 `400`（`DEPRECATED_SETTING_KEYS`）。原因见「运行期并发」：download 车道是单飞闸（merge 车道独立，可并行），调大并发数不会真的并行，只会让人以为生效。`app_settings` 里的历史行保留，等 `media-lane` 支持 download 多占位后再恢复。
  - **通知（Webhook，2026-12-12 加法字段）**：`GET` 返回 `webhookEnabled`(bool)、`webhookUrl`(string)、`webhookEvents`(`'alert'|'incident'|'daily'` 列表)、`webhookSecretSet`(bool)；**永不返回 `webhookSecret` 明文**（库里 AES-256-GCM 封装，`v1:` 前缀）。`PUT` 接受 `webhookEnabled` / `webhookUrl`（启用时必须是 `http`/`https`，否则字段级 `400`）/ `webhookEvents`（未知类别 `400`）/ `webhookSecret`（**缺省、`null`、空串一律表示"保持原密钥"**；非空值封装后写入；>256 字符 `400`）/ `clearWebhookSecret: true`（**唯一**的清除入口）。告警入队后异步投递：`POST {event,severity,title,detail,at,id}`，带 `X-Drama-Signature: sha256=<HMAC(secret, body)>`，超时 5s、失败退避 2 次（4xx 非 429 不重试），失败只记一条 warning（状态码/错误类别，不含 URL 与正文）。密钥解不开（跨机恢复且 `APP_SESSION_SECRET` 不同）时降级为无签名发送并记 `webhook.secret_unreadable`。
- `POST /api/settings/storage/check` body `{kind:'downloads'|'media', path?}` → `StorageDiagnosis`。
- `GET /api/diagnostics` → `{node, platform, arch, sqlite:schemaVersion, versions:{node, sqlite, playwright?}, adapter, storage, counts:{dramas,sources,tasks,mediaFiles}}`。

### 测试必须覆盖（`01-access.test.ts`）

空库初始化 → 状态 initialized；重复初始化 409；未登录受保护接口 401；登录 → me；错误密码 401；设置更新持久（重建 app 后一致）；媒体目录不可写 → 422 且不落设置；路径诊断清理探针文件（目录中不残留 `.probe-*`）。

---

## 3. VS02：Telegram 授权与来源（owner: backend-access）

适配器接口见 `server/src/adapters/types.ts`，通过 `getAdapter()` 获取。真实流程：`connect()` → `qr_pending` → 前端轮询 `GET /api/telegram/qr`，用户扫码后（真实环境由页面状态驱动；mock 环境由 `/api/_test/mock/qr-scanned` 驱动）→ 若需两步验证则 `password_pending` → `POST /api/telegram/password` → `ready`。

### 路由

- `GET /api/telegram/status` → `{status: TelegramStatus, profile:{dirLabel, persisted:true}, sources:{count, healthy}}`
- `POST /api/telegram/connect` → 启动授权，返回 `{status}`
- `GET /api/telegram/qr` → `{qr:{dataUrl, expiresAt}}`；无二维码 → `404`
- `POST /api/telegram/password` body `{password}` → `{status}`；错误密码 `401`（不泄露细节）
- `POST /api/telegram/disconnect` → 管理员显式注销，`{status}`（`sources.health='reauth_required'`，已有媒体保留）
- `POST /api/telegram/diagnostics` → `{adapter:{ok,reason}, channels:{accessible, inaccessible}, probe}`
- `GET /api/sources` → `{sources:[{id,channelKey,title,username,health,lastScanAt,lastError,cursor,createdAt}]}`；`cursor` 仅为旧客户端保留，恒为 `null`（shared source-level cursor 已废弃，扫描位置见 `subscription_cursors`）
- `POST /api/sources` body `{channel:'@name'|'key'|url}` → 通过 `adapter.resolveChannel` 校验可访问；成功 `201`；不可访问 `422` 不建来源；重复添加返回既有来源 `200 {source, duplicate:true}`
- `DELETE /api/sources/:id` → 204（订阅引用存在时 `409`）
- `POST /api/sources/:id/scan` → 立即扫描一次（读 adapter.scan，写 lastScanAt/health，不产生下载；返回的 `cursor` 只是本次分页位置，不持久化）→ `{scanned, messages, cursor, health}`

`services/telegram.ts` 需要：`refreshStatusFromAdapter()`（同步 `telegram_profile` 表）、`ensureReady()`、`markAuthRequired()`。授权状态写入 `telegram_profile`（单行）。

错误码映射（`toTelegramAppError`）：`not_connected`/`reauth_required`/`message_deleted`/`attachment_unavailable` → 409、`rate_limited` → 429、`storage` → 507、`network`/`web_changed`/`unsupported`/`browser_launch_failed` 与兜底 `adapter_error` → 503；其中 `browser_launch_failed → 503` 专指 launch 阶段 Chromium 进程根本没起来（二进制不可运行/启动参数/profile 被占用），与网络无关，且启动恢复流程不对它重试。

### 测试（`02-telegram.test.ts`）

未授权时状态 disconnected 且扫描 `409/401` 语义（此项目用 `409 conflict` + code `not_connected`）；connect → qr 存在 → mock 扫码 → ready；`requirePassword` 场景（用 env `MOCK_TELEGRAM_REQUIRE_PASSWORD=1` 构造独立 app）→ password_pending → 错误密码 401 → 正确密码 ready；添加可访问频道 201、重复 200 不重复、不可访问 422；删除来源；`/api/_test/mock/revoke` 后状态 disconnected 且来源 health=reauth_required；重建 app（同 dataDir）后 profile 状态保持 ready；日志/响应中不出现 profile 路径细节与密码。

---

## 4. VS03：剧集、规则与候选预览（owner: backend-catalog）

### 数据流

1. `POST /api/dramas` 建剧（title 必填，别名数组、年份、总集数、状态）。
2. `PUT /api/dramas/:id/subscription` 保存订阅规则草稿（sourceId 必填、include/exclude、qualityPref、startEpisode、scheduleIntervalSeconds、timezone、enabled 默认 false）。
3. `POST /api/dramas/:id/preview` → 用 `getAdapter().scan()` 读该来源（可用 body 覆盖 `{limit, cursor}` 做跨页），对每条消息的每个附件跑 `services/matcher.ts`，结果落 `candidates` 表（幂等 upsert），返回 `{candidates:[CandidateDTO], scanned:{pages,messages,cursor}, buildFingerprint}`。**不产生下载任务。**
4. `POST /api/candidates/:id/confirm` body `{season?:number, episode:number, reviewState?, quality?:string|null}` → 写 `candidates.season_number/episode_number/review_state='confirmed'` 并 `ensureEpisode(dramaId, season, episode)`（创建 episodes 行）。`quality` 三态：`absent` 保留原值、`null`/`''` 清空、规范值（含 `4K`→`2160p` 归一）覆盖；非法值 `400` 且不产生任何写入。`POST /api/candidates/:id/reject` body `{reason?}` → `review_state='rejected'`。

### 解析规则（`services/matcher.ts`，纯函数 + 测试）

- 中文集数：`第12集`、`第 12 集`、`第十二集`（1–99）、`EP12`、`E12`、`S02E03`、`02x03`。
- 季：`第2季`、`S02`、`Season 2`；缺省 season=1。
- 画质：`2160p/4K`→`2160p`、`1080p`、`720p`、`480p`。
- 包含词/排除词（大小写不敏感、全角转半角）；规则顺序：排除优先 → 包含（空数组视为通过）→ 集数可解析 → 画质偏好。画质偏好是**上限 + 降级顺序**：低于偏好的画质仍判定 `matched`（`reason` 注明「低于偏好 X，按降级顺序选用」，仅在无更高画质时选用）；高于偏好上限的画质 `excluded`；未标注画质且配置了偏好时 `needs_review`。
- 判定：`matched`（确定） / `needs_review`（歧义：同名多剧、季号未知、集合附件（episodeRange 或 size 明显多集）、标签与画质冲突） / `excluded`（原因字符串）。
- `verdict='needs_review'` 时不得自动建任务；`excluded` 保留原因。
- 每条候选 `reason` 必须可解释（中文短句，说明为何命中/排除），`messageLink` 指向原消息。

### 路由补充

- `GET /api/dramas?status=&q=` → `{dramas:[...]}`；列表项额外带 `progress:{have,total,latestArchivedAt,missing}`（`have` 为有媒体文件的不同集数，`total` 为 `totalEpisodes` 或电影的 `1`，`missing` 为启用主订阅 `subscription_missing` 的条目数之和，无媒体为 `{have:0,total,latestArchivedAt:null,missing:0}`）；`GET /api/dramas/:id` → 详情含 `seasons/episodes/subscription/coverage:{have,missing,total}`；`candidates` 字段**默认恒为 `[]`**（2026-12-08 性能切片：详情页从不渲染整份订阅历史，内嵌全量候选使单次响应达 11.8 MB / 234 ms），需要时显式 `?include=candidates`（别名 `?include=all`）才带回候选页，其它取值 `400`；候选列表的标准入口仍是 `GET /api/dramas/:id/candidates`。include 路径与列表端点**共用同一套上限**（`?candidateLimit=` 默认 1000 / 最大 5000、`?candidateOffset=` 默认 0，语义与上一条完全一致），并额外回 `candidatesTotal:number`、`candidatesTruncated:boolean`（不带 include 时分别为 `0` / `false`，字段始终存在）；两出口对同一窗口返回的 `candidates` 逐元素相同。`subscription` 另带 `backfillDone:boolean`、`backfillPages:number`、`initialCatchupRemaining:number`（读 `subscription_cursors`；旧客户端可忽略）；
- `PATCH /api/dramas/:id`、`DELETE /api/dramas/:id[?deleteFiles=1]` → `204`；剧集不存在 `404`。删除不再因媒体文件或下载任务冲突（旧的 `409` 已退场）：该剧所有 `download_tasks` 先按 `cancelTask` 契约取消可取消状态（`queued`/`downloading`/`verifying`），随后随剧集一起删除（`task_attempts`/`archive_operations` 外键级联，`<downloadsDir>/task-<id>` 暂存目录 best-effort 清理）；`media_files`/`episodes`/`candidates` 等按剧集级联清理。磁盘文件默认保留，`?deleteFiles=1` 时才删除 `media_files` 登记的文件（`resolvePathUnder` 限制在媒体目录内，ENOENT 不算失败），随后自底向上 `rmdir` 已空目录（非空目录失败即保留，媒体目录根永不删除，越界路径跳过）。事件仍为「已删除剧集」，`data:{mediaFiles,deletedTasks,deleteFiles,leftovers}`（`leftovers` 为前 5 条未能删除/越界的路径）。DB 变更先提交，文件操作在事务之后。
- `GET /api/dramas/:id/episodes` → `{episodes:[{season,episode,title,hasMedia,mediaFileId}]}`（`hasMedia` 用 `media_files` 关联）
- `GET /api/dramas/:id/candidates?reviewState=&verdict=&limit=&offset=` → `{candidates, total, limit, offset, truncated}`。`limit` 默认 **1000**、最大 **5000**（超范围截断并把生效值回显在 `limit` 里，非法值 `400`）；`offset` 默认 0、负值 `400`；`total` 是过滤后的真实总数（不受窗口影响）；`truncated = offset + candidates.length < total`。分页在 SQL 层（`LIMIT/OFFSET`），`total` 走同 WHERE 的 `COUNT(*)`（计划是索引-only，14 258 行 0.44 ms）。**作用域是 `drama_id`**（不是主订阅）。默认 1000 的含义：现有 UI 场景（≤25 条）行为完全不变；14 258 条的历史剧会被截到 1000（约 774 KB 而非 11.8 MB）并通过 `total`/`truncated` 如实告知。
- `POST /api/dramas/:id/coverage/recompute` → 写 `subscription_missing`（已入库集之外、`startEpisode` 之内、≤ totalEpisodes 的缺集）。响应 `{coverage, hint, crossIngested}`；`crossIngested` 为本次重算前从其它剧已入库消息复用为本订阅候选的条数（加法字段，旧客户端可忽略），重算发生在复用之后，因此新候选会立即抬高已播边界/可下载缺集。

### 剧集类型（迁移 007）与电影完结（迁移 022）

- `dramas.mediaType` 为 `tv | variety | movie | unknown`（`variety` = 综艺节目，2026-11-05 新增）；`unknown` 不猜类型，只在「全部」视图出现。
- `variety` 是分集类型：调度、缺集、覆盖率、归档、下载命名与 `tv` 同构；唯一差异是匹配规则额外接受「期」标记（`第12期` / `第十二期` / `第3期（上）` / `12期` / `第6-12期` / `全12期`）。`tv` 规则不认「期」。
- `unknown` 剧集绑定来源时按 **tv → variety → movie** 顺序试规则，首个有命中的规则集决定类型并 CAS 回填（`WHERE media_type='unknown'`），审计事件「根据来源资源自动识别媒体类型：电视剧/综艺节目/电影」。显式类型的剧集只跑对应规则集。
- 日期命名的综艺（`dramas.variety_format='date'`，迁移 025）：
  - `candidates`/`episodes` 增加 `air_date`（`YYYY-MM-DD`）与 `part`（1=上，2=下，null=整期）；
    内部 `episode_number = YYYYMMDD*10 + (part??0)`，仅作稳定键，不是展示集号。
  - 日期身份优先：资源带日期时即使同时有「第N期」也按日期+part 识别；无日期才按期号。
    同一日期的上/下是两个独立单元；任务幂等键 `subscription:{id}:date:{date}:{partKey}`。
  - 目标路径：`剧名 (年份)/Season 01/YYYY-MM-DD 上|下 - 2160p.ext`（整期不加后缀；文件名不再重复剧名，旧版带剧名文件仅作历史且不重命名）。
    以上为普通下载/分段命名；分段合并产物（首次生成的 canonical）不带清晰度：`YYYY-MM-DD 上|下.ext`、`S01E04.ext`（详见 `variety-multiseg-plan.md` §12.1）。
  - `CoverageDTO` 增加 `mode:'episode'|'date'`、`missingDates/downloadableMissingDates/observedDates/archivedDates: string[]`
    （标签 `YYYY-MM-DD` / `YYYY-MM-DD 上` / `YYYY-MM-DD 下`）；日期模式 `have/total/missingTotal` 按日期单元计数，
    `missing` 等旧字段填合成 refs 以兼容 `subscription_missing` 与列表进度。
  - `EpisodeDTO`/`CandidateDTO`/`SizeBlockedResource` 增加 `airDate`/`part`；`POST /api/candidates/:id/confirm` 接受 `airDate`/`part`。
  - 日期模式不自动完结、不参与自动换源/按集 fallback。
- `variety` 仍按「第 N 集」文案展示（无日期的期号模式）；带 `airDate` 的单元在 UI 优先显示日期。
- **电影（`movie`）是单资源**：只要存在**可用**归档媒体（`media_files.verify_state NOT IN ('missing','conflict')`，与覆盖率/QQ/对账同一口径；2026-12-12 起把库体检发现的 `conflict` 也排除），`status` 即为 `completed`（已完结）。
  - 写路径：`archiveTask` 成功归档电影后立即 `syncAiredCompletion`（best-effort，不影响归档结果）；调度扫描/手动重算同样幂等落库，只写 1 条「已自动识别完结：电影已入库」事件。
  - 读路径：`GET /api/dramas/:id` 由 `deriveAiredBoundary` 派生（`auto_completed` + `watching` → `completed`），不写库、不写事件。
  - 电影**不自动回退**：媒体缺失（`missing`）或删除不会把 `completed` 改回 `watching`；`paused/dropped/planned` 不被改写。
  - 存量回填：`022_movie_completion.sql` 只把「movie + watching + 有可用媒体」改为 completed，不改 `updated_at`、不写事件。
- 电视剧完结仍按「已观测集数 ≥ `total_episodes`」判定，语义不变。
- 前端状态文案：`completed` 统一显示「已完结」（追剧库卡片、筛选、详情一致）。
- 追剧库的「全部 / 电视剧 / 综艺节目 / 电影」是客户端筛选（`?type=all|tv|variety|movie`），与状态、搜索、缺集、排序组合；`GET /api/dramas` 契约不变，仍返回全量列表。「全部」分区顺序为 电视剧 → 综艺节目 → 电影 → 未分类。
- 已知缺口：`reconcile`/`import` 直接写 `media_files` 的恢复路径不触发完结同步，这类电影要等下一次扫描或重算才落库（详情读路径已即时派生）。

### coverage 可补 / 未定位口径（Task B）

`coverage` 在 `have/missing/missingTotal/total/totalKnown` 之外新增：

- `downloadableMissing: {season,episode}[]`：`missing` 中已有 `verdict='matched'` 或
  `review_state='confirmed'` 候选的子集（可直接建下载任务）；
- `downloadableMissingCount: number`：`downloadableMissing.length`；
- `unlocatedMissingCount: number`：`missingTotal - downloadableMissingCount`，即尚未找到候选的已播缺集。

`missingTotal` 语义不变（已播范围内未入库的集数）；`total_episodes` 未知或 `media_type='movie'`
时三者均为空数组 / `0`（不发明缺口）。列表接口的 `progress.missing` 保持原语义，不受影响。

### coverage 已播证据来源（加法字段）

`coverage` 追加两个只读字段，旧客户端可忽略：

- `observedMaxEpisode: number`：全来源 observed max（matched/confirmed 候选、`episodes`、归档媒体），电影恒为 `0`；
- `crossObservedMaxEpisode: number`：`source_id` 不同于该剧 primary 订阅来源的 matched/confirmed 候选最高集号，无跨来源证据或电影为 `0`。

`airedBoundarySource` 追加取值 `cross_observed`：仅当跨来源证据严格高于本订阅自有来源最高集、且是当前最高观察值时使用；
`manual` / `completed` / `auto_completed` 三条规则优先级不变。`missing` / `upcoming` 结构不变。
`coverage/recompute` 的 `hint` 另带 `crossObservedMaxEpisode`；来源为 `cross_observed` 时 hint 文案末尾追加
`（其它来源已到第 N 集）`，其余文案不变。

### 手动扫描与手动任务（不等定时调度）

- `POST /api/dramas/:id/scan` body `{queueMissing?: boolean}`（默认 true）→ 立即按订阅规则扫描来源（推进游标、写入候选、重算覆盖率），`queueMissing=true` 时同时为「有 matched/confirmed 候选的缺集」创建任务（`automated=0`，手动来源）。返回 `{scan:{scanned,ingested,matchedCandidates,tasksCreated,taskIds},subscription:{id,enabled}}`；无订阅规则 409；Telegram 未授权 409；维护态 409。`ingested` 只计本次新增/变化的候选行，`matchedCandidates` 是订阅已有 `verdict='matched'` 候选总数（只读、加法字段），用于区分「频道无命中」与「重复扫描无新行」。加法字段 `crossIngested: number`：本次扫描从其它剧已入库消息复用为本订阅候选的条数（0 表示无复用；旧客户端可忽略）。
  - **加法字段（详情页小体积资源）**：`sizeBlocked: SizeBlockedResource[]` 与 `sizeFloorBytes: number`。`SizeBlockedResource = {candidateId, mediaType:'tv'|'variety'|'movie', season:number|null, episode:number|null, sizeBytes, minSizeBytes, quality:string|null, fileName:string|null, messageLink:string|null}`；只列「仅因低于下限被跳过」且仍可用的资源（排除合集包、已入库、已有进行中任务；同集已有合格候选则不列；剧集按每集一条取体积最大/最新，电影至多一条且 `season/episode` 为 `null`）。`sizeFloorBytes` 为该订阅的有效下限（`allowSmallFiles=1` 或全局下限为 0 时为 0）。旧客户端可忽略这两个字段。当 `scan.airedBoundary` 的来源仅为 `observed`（没有任何 matched/confirmed 候选，或后面还有仅因体积被排除的集）时，服务端用 `max(airedBoundary, 该订阅全部候选（含 excluded、排除合集包）的最大集号)` 兜底，保证「全部或部分资源太小」时仍能返回救援项；`manual`/`completed`/`auto_completed` 边界不回退。
- `POST /api/dramas/:id/episodes/:season/:episode/download` body `{candidateId?: number, scan?: boolean, ignoreSizeFloor?: boolean}` → 为单集手动创建任务：优先使用已有 matched/confirmed 候选；没有时可自动刷新一次来源再查（`scan=false` 可关闭）；创建幂等键 `subscription:{subId}:episode:{season}x{episode}`，`automated=0`。已入库 409、无候选 409、候选待核对 409。返回 `{task, duplicate, candidate, scan}`（新建 201 / 重复 200）。
  - **仅因体积下限被拦截**：未传 `ignoreSizeFloor` 且没有合格候选、但存在 `sizeBlocked` 资源时，返回 `409`，`error.details = {reason:'size_floor', candidateId, season, episode, sizeBytes, minSizeBytes, quality, messageLink}`（加法字段；此前是通用「未找到候选」文案）。
  - **强制下载**：`ignoreSizeFloor=true` 允许使用被体积挡住的候选（即使 `verdict='excluded'`），跳过体积检查；未传 `candidateId` 时自动挑选该集被挡候选；显式 `candidateId` 必须属于该订阅且确为小体积候选，否则 409；其他 `needs_review` 候选仍不可下载。幂等键改为 `candidate:{candidateId}:{targetPath}`，避免复用旧的失败订阅任务。返回结构不变。
- `POST /api/dramas/:id/movie/download` body `{candidateId?: number, ignoreSizeFloor?: boolean}` → 电影单资源下载。默认路径行为不变（返回 `{taskId, message, created, targetPath, task}`，新建 201 / 重复 200）。
  - `startMovieDownload` 返回 `no_candidate` 且存在被体积挡住的电影资源时，返回 `409`，`error.details` 与单集下载相同的 `reason:'size_floor'` 结构（电影 `season/episode` 为 `null`）。
  - `ignoreSizeFloor=true` 时不走候选过滤：校验电影/订阅/未入库后，取 `candidateId` 或自动选择被挡电影候选（必须属于该订阅且确为小体积候选），以幂等键 `movie:{dramaId}:{candidateId}`、`automated=false` 创建任务（重复请求返回同一任务 200 / `created:false`），返回与默认路径相同的形状。
- 手动任务与定时任务共用同一队列、租约与归档链路；暂停订阅后仍可手动扫描/补集（仅不产生自动任务）。

### 测试（`03-catalog.test.ts`）

中文/SxxEyy 解析表驱动；建剧+规则+预览（fixtures 两页、20+ 消息）候选数正确、跨页游标推进；重复预览不重复候选（UNIQUE 幂等，`updated_at` 更新）；排除词生效；同名不同剧/跨季集/集合包 → needs_review；confirm 建 episode 且幂等；reject 后列表过滤；删除有文件的剧 204 且默认保留磁盘文件（`?deleteFiles=1` 才删除）；预览后 `download_tasks` 仍为 0 行。

---

## 5. VS04–VS07：下载、归档、调度、恢复、NAS（owner: backend-pipeline）

### 任务状态机

`queued → downloading → verifying → archiving → completed`
等待分支：`waiting_network`、`waiting_storage`、`waiting_auth`、`retry_scheduled`；终态：`failed`、`cancelled`；人工核对：`needs_review`。取消只允许 `queued/downloading/verifying`。

### 表约定

- `download_tasks`：幂等键 `candidate:{candidateId}:{targetPath}`；`automated` 标记订阅自动任务；租约 `lease_owner/lease_expires_at/generation`，认领用条件 UPDATE。
  **task-14 重试预算（迁移 `008_download_retry_policy.sql`）**：`attempts` 仍是总认领次数（UI/审计/`task_attempts.attempt_no` 不变）；
  另有三列独立预算：`network_retries`（网络/流中断，默认上限 50，env `DOWNLOAD_MAX_NETWORK_RETRIES`）、
  `recovery_retries`（进程中断/租约过期恢复，默认上限 10，env `DOWNLOAD_MAX_RECOVERY_RETRIES`）、
  `hard_failures`（校验/媒体/冲突/未知异常，上限 = `max_attempts`）。网络失败不再消耗 `max_attempts`；
  只有 `hard_failures >= max_attempts` 才 `failed(attempts_exhausted)`；恢复次数超过上限才 `failed(lease_expired)`。
  手动 `POST /api/tasks/:id/retry` 会把三个预算清零（`attempts` 继续递增）。
  **task-23 归档进度（迁移 `009_archive_progress.sql`）**：`archive_phase`（null/'copying'/'verifying'/'publishing'）、
  `archive_progress_bytes`（copy 已写字节，节流每 2s 落库）、`archive_total_bytes`。归档完成时 phase 清空、
  progress=total；失败/重试/cancel/needs_review 时 phase+bytes 清零。TaskDTO 对应新增
  `archivePhase`/`archiveProgressBytes`/`archiveTotalBytes`（历史任务默认 null/0/null）。
- `task_attempts`：每次尝试一行，记录 `staged_path`、字节、sha256、错误码；暂存目录 `<downloadsDir>/task-<id>/attempt-<n>/`。
- `archive_operations`：发布意图（先写库后动文件），崩溃对账依据。
- `media_files`：一个 `(episode_id, path)` 唯一；`sha256` 为本地计算值。

### 路由

- `POST /api/candidates/:id/download` body `{episode?:number, season?:number, quality?}` → `201 {task}`；candidate 需为 confirmed 或 matched（needs_review 未确认 → `409`）；重复请求返回同一任务 `{task, duplicate:true}`。
- `GET /api/tasks?state=&kind=&limit=&offset=` → `{tasks:[TaskDTO], total, counts:{[state]:number}}`（`limit` 1–1000，`offset` ≥0；`total` 受 state+kind 过滤，`counts` 仅受 kind 过滤）；`GET /api/tasks/:id` → `{task, attempts, candidate?, episode?, mediaFile?}`（`episode` 统一为 `{id, dramaId, season, episode, title}`；用户授权后由 S6.5 把旧字段名 `seasonNumber`/`episodeNumber` 改为 `season`/`episode`，与 `GET /api/dramas/:id/episodes`、下载 body `{season, episode}` 对齐；仓库内唯一消费者 web 已同步）
- `POST /api/tasks/:id/cancel` → `202 {task}`；不可取消状态 `409`。
- `PATCH /api/tasks/:id` body `{priority: number}` → 仅非终态可改（终态 `completed`/`failed`/`cancelled`/`needs_review`/`awaiting_manual` → `409`，行不改写）；`priority` 取 `-10..10`（越界/非整数 → `400`），同值重复幂等、不刷事件；**不动 `generation`**（避免作废在飞下载的写库权）与 `updated_at`（值守 `download.stalled` 的时钟）。**任务列表**按共享 `TASK_STATE_SORT_ORDER` 状态优先（进行中 → 排队/等待 → 失败/核对 → 待人工 → 已取消 → 已完成；`completed` 恒最后），同状态内 `priority DESC`、再 `id DESC`；`claimNextTask` 认领仍 `priority DESC, id ASC`（不按状态 rank）。前端剧内分组同步按状态 rank → priority → updatedAt 排序。
- `POST /api/tasks/:id/retry` → 仅失败/取消/等待态；重置为 `queued`，`attempts` 递增，`network_retries/recovery_retries/hard_failures` 清零，`next_retry_at=null`。
- `DELETE /api/tasks/:id` → 仅允许删除终态任务（`completed`/`failed`/`cancelled`/`needs_review`）：删除 `download_tasks` 行（`task_attempts`、`archive_operations` 按 FK 级联；`media_files.task_id` 置 NULL），并 best-effort 清理暂存目录 `<downloadsDir>/task-<id>`；**不删除已发布媒体文件**，不改 library。返回 `{ok:true, id}`；排队/执行/等待态 → `409`（「任务正在执行或等待中，请先取消后再删除」）；不存在 → `404`。
- `GET /api/library` → `{groups:[{dramaId,title,seasons:[{season,episodes:[{episodeNumber,title,airDate,part,mediaFiles:[...]}]}]}]}`；`GET /api/library/dramas/:id`。`airDate` 为 `YYYY-MM-DD`（日期型综艺），`part` 为 1/2 表示上/下、`null` 为整期或非日期型；日期型综艺按 `airDate` 归并为期（`web/src/library-periods.ts`），普通剧仍一行一集。
- **库体检（2026-12-12 新增）**：`POST /api/library/verify` body `{dramaId?, limit?(默认 200，硬上限 1000), offset?, hash?}` → `WireInventoryScanResult`：逐条 `stat`（`hash=true` 时再算 sha256，按行限批），把文件不存在/大小不符/哈希不符分别记 `missing` / `conflict`，恢复正确的行写回 `verified`；返回 `{checked, ok, missing, conflict, restored, scannedAt, problems[]}`。`GET /api/library/problems?type=missing|conflict&limit&offset` → `WireMediaProblemPage`（含 `counts` 与 `{dramaId,title,season,episode,quality,sizeBytes,relativePath,verifyState}` 行）。
  - **`verify_state='conflict'` 是不可用状态**：`services/units.ts` 的 `usableMediaSql()` 判据已从 `<> 'missing'` 扩为 `NOT IN ('missing','conflict')`，覆盖率/是否收齐/`alreadyHave`/可下载判定/首页可用计数一律经它，因此盘点发现坏文件后该集会重新变成缺口并可重下。`drama-progress` 的 `availability:'all'` 历史读数不变。
  - 本接口只盘点**不自动修复**：重新下载仍走剧集详情的缺集入口；单个请求会为问题行做 `stat`，问题行上千时需改为缓存/落表。
- `GET /api/home/summary` → `{tracking, completedToday, downloading, needsAttention, storage:{mediaOk,reason}, telegram:{state}, sources:{count,healthy}, missingTotal}`（首页）。
- `POST /api/storage/check` → 媒体/下载目录诊断（与 VS01 复用 `probeStorage`；如需独立路径返回）。

### worker（`server/src/workers/download-worker.ts` 注册 tick）

每次 tick（间隔 config.workerIntervalMs）：

1. 回收过期租约（task-14）：`state IN ('downloading','verifying','archiving') AND lease_expires_at < now` →
   先关闭悬挂 attempt、清理死执行的暂存目录与未发布归档 intent/temp（避免重下 'wx'/EEXIST 冲突），
   再按 `recovery_retries+1` 重新排队为 `retry_scheduled`（事件「任务 #N 在中断后重新排队（第 k 次恢复）」）；
   只有 `recovery_retries` 超过上限（默认 10）才 `failed(lease_expired)`。不再用 `attempts` 判死。
2. 认领 `queued` 或到期 `retry_scheduled` 的 1 个任务（单路下载并发；download 与 merge 各用独立车道可并行、同车道各自单飞，`workerConcurrency` 已废弃并从设置接口移除）。
3. 下载：解析 candidate → `adapter.download({channelKey,messageKey,attachmentKey,destPath:<staging>,signal,onProgress})`；进度写 `progress_bytes`（节流）。
4. 校验：`stat` 大小 == 下载字节且 > 媒体头阈值（≥ 1024），MP4 `ftyp` 探测（`lib/media.ts`：offset 4 'ftyp' 或 MKV/WebM EBML 头），失败 → 可重试失败；文件头与扩展名冲突 → `needs_review`。
5. 归档（`services/archive.ts`）：`probeStorage('media')` 失败 → `waiting_storage` + 事件，不创建本地回退目录；写 `archive_operations(state='intent')` → 复制到 `<targetDir>/.drama-tmp-<opId>` → 校验大小+SHA-256 → 发布（见下）→ 写 `media_files` → `archive_operations(state='published')` → 清理暂存 → `completed`。
   **task-23 归档进度**：进入 archiving 即写 `archive_phase='copying'+archive_total_bytes`；流式 copy 累计字节、
   节流每 2s 更新 `archive_progress_bytes`；copy 完成 → `verifying`；发布前 → `publishing`；每 30s 写一条
   `archive` 心跳事件（phase/bytes/total，防止「假死」）；成功后 phase 清空、progress=total。
6. 发布原语：优先 `fs.link(temp, target)`（同卷、原子、不覆盖）；`EEXIST` → 比较目标 sha256：相同则认领（删 temp），不同则冲突保留（`archive_operations(state='conflict')`，任务 `needs_review`，暂存保留）；`EXDEV/EPERM/ENOTSUP` → 回退 `copyFile(temp, target, COPYFILE_EXCL)` 后 `unlink(temp)`，若仍失败 → 任务 `needs_review` 且错误说明"存储不支持防覆盖发布"（禁止静默覆盖）。
7. 每个状态变化写 `recordEvent`。

### 启动对账（`services/reconcile.ts`，在 `server/src/index.ts` 与 buildApp 后调用）

顺序（task-21，「已发布目标」优先于重下）：
1. **已发布目标优先完成**：对过期租约任务，若 `task.target_path` 目标已存在且 size/SHA 与 archive intent
   （或 verified attempt）一致 → 直接写 `media_files`、关闭 attempt、清理暂存/temp、任务 `completed`，
   **不 requeue、不重新下载、不覆盖目标**；hash 不符 → `needs_review(archive_conflict)` 并保留暂存。
2. `archive_operations(state='intent')` 对账：目标存在且匹配 → 补写 media_files 并清理；目标不存在 →
   删除 intent 并重试（**verified 暂存保留**，重试跳过下载）；temp 残留 → 清理。
3. `archive_operations(state='published')`：补齐 media_files/任务完成。
4. 仅对剩余过期租约执行 requeue（见 worker 步骤 1）。
5. `media_files` 指向的文件缺失 → 标记 `verify_state='missing'` 并写事件（不自动删除记录）。

阶段级恢复：`downloading`（partial）不可续传需重下；`verifying`/`archiving` 的完整 verified 暂存
（attempt.bytes+sha256 与实际文件 size/SHA 一致）跨重启保留，`processTask` 复用同一 `staged_path`
并跳过 `adapter.download`（事件「复用已校验暂存文件，跳过重新下载」）；`requeueExpiredLeases` 只删除
partial 暂存（无 sha / 大小不符 / 文件缺失）。归档 copy/目标缺失等 transient 失败也保留 verified 暂存。

### 调度（`server/src/workers/scheduler.ts`）

每 tick 检查 `subscriptions.enabled=1 AND (next_run_at IS NULL OR next_run_at <= now)`：
1. 扫描来源（游标推进 + 有限重扫最近 1 页），解析候选（复用 matcher），缺集（`subscription_missing`）中的集生成自动下载任务（`automated=1`，幂等键 `subscription:{id}:episode:{season}x{episode}`）。
2. 更新 `last_scan_at`、`next_run_at = now + schedule_interval_seconds`、`subscription_missing`。
3. 停机错过只补一次：启动时若 `next_run_at` 已过期 → 立即一次，然后按间隔。
4. 暂停订阅（enabled=0）不产生新任务；已存在任务保留。

首建自动回补（迁移 `014_initial_catchup.sql`，计划 `docs/implementation/initial-catchup-plan.md`）：

- 新建游标行 `initial_catchup_remaining` = `INITIAL_CATCHUP_PAGES`（默认 100，夹在 0..300）；存量行为 0，不追溯。
- 回补中每 tick 读 `INITIAL_CATCHUP_BATCH_PAGES`（默认 5）页，只发现候选、写 `subscription_missing`/事件，**不建任务**；`next_run_at = now + INITIAL_CATCHUP_CONTINUE_MS`（默认 2000ms）。最新页已到底或游标 `backfill_done=1` 时，本轮即完成。
- 完成 tick（扫完 / 到页数上限 / 频道到底）一次性为所有已发现的匹配缺集建任务；到上限但频道未到底时事件注明「更早历史按小时继续回补」，之后按常规每小时回补。
- `fromLatest` 扫描只确认最新页，不推进回补位；频道只有一页时视为回补已完成，可在同一扫描内直接建任务。
- 事件 `data_json` 带 `initialCatchupRemaining`、`initialCatchupFinished`、`initialCatchupPages`；服务层导出 `getInitialCatchupRemaining(subscriptionId)`。

### 测试（`04-download.test.ts` / `05-schedule.test.ts` / `06-recovery.test.ts` / `07-storage.test.ts`）

必须覆盖：手动下载候选 → 媒体目录出现正确文件（字节/hash 与 fixture 一致）→ `media_files` 行 → 暂存清理；重复提交幂等；截断/伪装媒体不发布；同名不同内容冲突保留原件与暂存并 needs_review；同名同内容认领；`_test/tick` 驱动 worker；取消后终态且无正式文件；断网 → waiting_network/retry；网络连续失败 10 次仍重试（attempts 可 > max_attempts）、超过独立网络上限才 failed(attempts_exhausted)；恢复后从头重试成功；限流（faults.floodWaitSeconds）→ 等待且 `next_retry_at` 正确；授权失效 → waiting_auth；租约过期回收无双执行、第 k 次恢复事件、恢复超上限才 failed(lease_expired)、归档中断重排不重复入库；附件不可用按硬失败预算重试后才 failed；归档中媒体目录不可写 → waiting_storage 且无临时残留、恢复后继续；发布后未记库崩溃窗口 → 重启对账补记（直接构造 intent + 文件）；订阅启用 → 只下缺集；重复扫描不重复任务；暂停后不新增；重启补查一次；未知总集数不编造缺集。

> 时间敏感断言请使用可注入的 `now` 或直接把 `next_run_at` 设置为过去时间驱动，不要 sleep 真时钟过久（单测总时长目标 < 60s）。

---

## 6. VS08：旧项目导入（已于 2026-11-01 移除）

- `GET /api/import/legacy/preview`、`POST /api/import/legacy/run`、`GET /api/import/batches` 及前端
  `/import` 页面已删除，请求这些路径返回 404（契约不再覆盖）。
- `import_batches` / `import_mappings` 两张表保留，既有批次记录只读保留；不写迁移、不删表。
- 移除理由：当前部署没有需要迁移的历史数据；如将来需要，可从 git 历史恢复该切片后重新接入并补测试。
- 原切片测试 `08-import.test.ts` 随功能删除；删除前基线为 539 通过（含 08 的用例），删除后全量用例数相应减少。

## 7. VS09：备份与恢复（owner: integration）

- `POST /api/backup` → `{backup}`：进入维护态（暂停 worker 认领）→ `VACUUM INTO` 快照 DB → 复制 `browser-profile`（若存在，明确为"冷备，须已停止浏览器"）→ 写 `manifest.json`（版本、schemaVersion、文件清单+sha256、时间、路径映射）→ 完成；恢复 `backups` 行。
- `GET /api/backups` → 列表；`POST /api/backups/:id/verify` → 校验清单哈希。
- 恢复通过受支持运维入口：`node scripts/restore-backup.mjs --backup <id|path> --data-dir <dir>`（目标必须为空或显式 `--force`），校验清单后写入 DB/profile，输出 `BROWSER_REAUTH_REQUIRED` 等提示；API 侧 `GET /api/backups/:id` 返回步骤说明。
- 测试（`09-backup.test.ts`）：备份→校验→恢复 CLI 到空目录→用恢复目录启动 app（同 mock 配置）→ 管理员可登录、订阅/库存记录一致；篡改清单哈希 → verify 失败；目标非空 → 拒绝。

## 8. Docker / 文档（首轮历史交付清单，owner: integration）

> **历史说明（2026-12-20）**：以下 Dockerfile、docker-compose 与 `.dockerignore` 是 2026-10-26 首轮交付计划；当前仓库未包含这些文件，现行部署以 `README.md` 的 systemd 说明为准。以下保留为历史记录。

- `Dockerfile`（多阶段：deps → build web → runtime `node:24-bookworm-slim` + Playwright/Chromium 依赖 + 非 root `node` 用户），`docker-compose.yml`（`/config`、`/browser-profile`、`/downloads`、`/media` 四卷，`APP_DATA_DIR=/config`、`APP_MEDIA_DIR=/media`、`APP_DOWNLOADS_DIR=/downloads`）。
- `.dockerignore`；`README.md` 增加"新系统运行方式"。
- `scripts/e2e-controlled.mjs`：受控应用 E2E（真实 HTTP + 真实 SQLite + 真实文件系统 + mock Telegram），逐片输出到 `artifacts/e2e/<VSxx>/<timestamp>/report.json` + `summary.md`，并汇总 `artifacts/e2e/summary.json`。
- `docs/implementation/verification.md`：证据等级、已通过项、真实环境待验收项（真实 Telegram 扫码、真实 NAS、ARM64 原生、大文件）。

### 数据存储（迁移 016–021 后）

业务数组/对象状态一律存关系表（`drama_aliases` / `drama_cast` / `drama_directors` / `drama_genres` / `subscription_include` / `subscription_exclude` / `subscription_missing` / `subscription_fallback_episodes` / `subscription_revision_include` / `subscription_revision_exclude` / `qq_command_tasks` / `qq_command_choices` / `qq_command_size_episodes` / `qq_command_size_messages` / `qq_command_size_attachments` / `app_settings` / `qq_group_allowlist` / `maintenance_state` / `poster_assets`）。候选解析快照/QQ 意图/订阅规则历史/QQ 待答状态改为带类型的标量列（`candidates.parsed_*`、`qq_commands.intent_*`、`subscription_revisions.quality_pref`/`start_episode`、`qq_commands.pending_*`）。

仍保留的 JSON 列是**有意的审计/缓存/备份格式**：`events.data_json`、`import_batches.summary_json`、`backups.manifest_json`、`qq_commands.args_json`（迁移 021 后仅存 QQ 回复事实，如 `source/action/archivedCount/tasksCreated`，不再承载待答状态）、`metadata_cache.result_json`。`candidates[].parsed`、`qq_commands[].intent`、`GET /api/qq/messages` 的 `args` wire 形状不变：待答行由 `pending_*` 与 4 张子表重建，其余行仍读 `args_json` 事实。

---

## 9. 前端（owner: frontend）

React 19 + Vite，`web/` 目录，API 客户端统一放 `web/src/api.ts`（自动带 `x-dsh-client: web`、cookie）。路由用 `history` 手写简易路由（不新增依赖）。页面：首次初始化、登录、首页、追剧库、剧集详情（规则/预览/候选/集数/文件）、任务中心、来源管理（Telegram 扫码轮询/频道/诊断）、媒体库存、备份、设置、开发任务（`/dev-tasks`）、自动值守（`/watchdog`）。iOS 风格：系统字体、分组列表、大标题、底部 Tab（首页/追剧/任务/设置）、深色模式、44px 触控目标、空状态/错误状态齐全；SSE 进度 + 定时拉取兜底。

构建产物输出到 `public/`（`npm run build:web` 已配置）。前端只读 API；不得直接访问数据库。

---

## 10. Dev Agent（QQ 群主自动开发，Slice 1 + 2A + 2B 历史阶段；3A/3B 见 §10.9–§10.10）

契约来源：`docs/implementation/qq-dev-agent-plan.md`。Slice 1 实现准入、任务状态机与
推荐默认定稿（新需求不再向群主提问，直接入队）；
Slice 2A 实现**可注入执行器 + 独立 clone + diff 策略 + 确定性验收 + push 分支**；
Slice 2B1/2B2 实现 bwrap 沙箱、模型凭据代理、真实 OpenCode 驱动、judge-loop 兜底与生产接线。
以上是 Slice 2 阶段的契约；后续 Slice 3A/3B 已实现 finalizer、自动合并、重启与 push main，现行契约见 §10.9–§10.10（本节下文 §10.7 仍按 Slice 2A 阶段保留）。

### 10.1 迁移 026 与表

`server/src/db/migrations/026_qq_dev_jobs.sql`（只新增，不改已有表）：

- `dev_jobs`：`id`, `group_openid`, `requester_openid`, `requester_role`,
  `source_message_id` UNIQUE, `command_id`（→ `qq_commands.id` `ON DELETE SET NULL`）,
  `title`, `request_text`, `brief_json`, `risk`, `status`, `clarify_round`,
  `clarify_expires_at`, `branch`, `worktree_path`, `base_sha`, `head_sha`,
  `prev_main_sha`, `merge_sha`, `opencode_session_id`, `opencode_pid`, `attempt`,
  `lease_owner`, `lease_expires_at`, `heartbeat_at`, `deadline_at`, `verify_level`,
  `log_path`, `error`, `created_at`, `updated_at`, `finished_at`。
  索引：`(status, updated_at)`、`(group_openid, created_at)`。
- `dev_job_events`：`id`, `job_id`（→ `dev_jobs.id` cascade）, `kind`, `message`,
  `data_json`（审计 blob）, `created_at`；索引 `(job_id, id)`。
- `dev_job_questions`：`(job_id, sort_order)` 主键, `question`, `answer`, `answered_at`。
- `qq_dev_group_allowlist`：`group_openid` 主键, `sort_order`。
- `qq_dev_owner_allowlist`：`member_openid` 主键, `sort_order`。

状态（`services/dev/types.ts`）：

```text
received -> clarifying -> queued -> provisioning -> running -> testing
testing -> branch_ready (Phase A 终态：分支已推送，不合并/不重启)
testing -> merging -> restarting -> verifying -> pushing -> succeeded
verifying -> pushing -> succeeded | push_failed
restarting/verifying -> deploy_failed
finalizer lost -> deploy_interrupted -> verifying | rolling_back
any(active) -> blocked | superseded | cancelled | timed_out | failed | paused
merging/restarting/verifying -> rolling_back -> rolled_back | rollback_failed
process lost -> interrupted -> queued(有限重试) | failed
```

终态（`succeeded`/`push_failed`/`deploy_failed`/`branch_ready`/`blocked`/`superseded`/
`cancelled`/`timed_out`/`failed`/`paused`/`rolled_back`/`rollback_failed`）不可再迁移。
`deploy_interrupted` 是可恢复状态（阻止新任务，重新验证健康后才能继续）。
Slice 1 新 intake 只产生 `queued`（历史数据中的 `clarifying`/`paused`/`cancelled` 仍可读取和恢复）；
Slice 2A 产生 `provisioning`/`running`/`testing`/`branch_ready`/`failed`/`timed_out`/`interrupted`；
Slice 3A 扩展 `push_failed`/`deploy_failed`/`deploy_interrupted`；Slice 3B1 接上
`testing → merging → restarting`（自动合并成功只到 `restarting`，重启/健康/push main 由
finalizer 负责），预检失败落 `blocked`/`superseded`，finalizer 启动失败落 `deploy_failed`。

### 10.2 设置

新增 10 项（`server/src/services/settings.ts`，默认值严格按 plan §3）：

| key | 默认 | 说明 |
| --- | --- | --- |
| `qqDevEnabled` | `false` | 总开关 |
| `qqDevGroupAllowlist` | `[]` | 群白名单；**空 = 拒绝** |
| `qqDevOwnerOpenIds` | `[]` | 群主白名单；**空 = 拒绝** |
| `qqDevAutoMergeEnabled` | `false` | Phase B/C 自动合并总闸（false = 只出分支）；设置页可见标签为「自动上线」 |
| `qqDevPhaseCEnabled` | `false` | true = Phase C（允许 M/L、additive migration、前端产物）；设置页可见标签为「大改动与迁移也自动上线」 |
| `qqDevMaxRuntimeMinutes` | `60` | 执行 wall clock |
| `qqDevDailyLimit` | `3` | 每群最近 24h 任务上限 |
| `qqDevHourlyPerGroup` | `1` | 每群每小时任务上限 |
| `qqDevClarifyTimeoutMinutes` | `30` | 澄清超时 |
| `qqDevMaxClarifyRounds` | `2` | 澄清轮次上限 |

两个白名单存独立表（`qq_dev_group_allowlist` / `qq_dev_owner_allowlist`），与
`qq_group_allowlist` 的“空 = 不限制”语义**相反**：这里空表表示任何人都不能使用开发功能。
`PUT /api/settings` 校验：布尔/整数（范围见 `routes/settings.ts`）/字符串数组（≤200 项、单项 ≤128）；
`GET /api/settings` 随 `AppSettings` 原样返回。

设置页只改可见文案：`qqDevAutoMergeEnabled` 显示为「自动上线」，
`qqDevPhaseCEnabled` 显示为「大改动与迁移也自动上线」；设置 key、事件 kind
（`phase_c_required` / `auto_merge_disabled` / `branch_only`）与状态码均不变。

### 10.3 QQ 指令（不是 LLM intent）

`server/src/services/qq/dev-command.ts` 纯函数解析，只有显式前缀进入 dev：

| 输入 | 动作 |
| --- | --- |
| `/dev <需求>` / `开发 <需求>` / `修复 <需求>` | `brief` |
| `/dev <回答>`（该群有未超时的历史 `clarifying` 任务） | `answer` |
| `/dev 状态`、`开发状态`、`/dev 进度` | `status` |
| `/dev 重试`、`/dev 继续`、`/dev重试`、`/dev retry`、`/dev resume` | `retry` |
| `/dev 停止`、`取消开发`、`/dev 取消` | `cancel` |
| `/dev 帮助`、`开发帮助`、`/dev` | `help` |

容错：大小写不敏感、全角空格/全角字符经 `normalizeCommandText` 归一。普通
`想看/状态/选 N/帮助` 不会被识别为 dev；dev 也不新增 `QqIntentKind`，不进 `dispatchIntent`。
工作流审计 `qq_commands.command='dev'`；`QqWorkflowResult.kind` 允许 `'dev'`（`QqWorkflowKind`）。

处理路径：`prepareCommand` 在现有去重/群白名单/限流之后识别 dev；
`enqueueIncomingMessage` 只做 ack + 创建/更新任务后**立即返回**，不进入
`enqueueForGroup`、不调用 `finalizeCommand`；`handleIncomingMessage` 同步入口同语义。

### 10.4 准入（G0/G1）

固定拒绝（写 `events` 审计，不创建任务）：

- `provider !== 'official'`；入站事件不携带 appId，appId 由 official runtime 校验。
- `qqDevEnabled = false`。
- 群不在 `qqDevGroupAllowlist`（空表 → 全部拒绝）。
- `member_openid` 不在 `qqDevOwnerOpenIds`（空表 → 全部拒绝）。
- `memberRole !== 'owner'`（`admin`/`member`/`unknown` 全部拒绝）。
- 已有活跃任务（全局 1 个；同群也只能 1 个）。
- 上一次自动上线未收尾：存在 `push_failed`/`rollback_failed`/`deploy_interrupted`
  （`findBlockingDevJob()`）→ 新 brief 固定回复
  `上一次自动上线未收尾，请先处理任务 #<id>。`，不创建任务。
- 每群每小时 / 最近 24h 任务数超过设置。
- LLM 未启用/无 key/首次调用失败 → 固定回复
  `开发需求分析未启用或不可用，请先在设置中启用 LLM 后重试`，不创建任务。
  （模型已返回但输出不可用时不再拒绝，改走 §10.5 的服务端默认 brief。）

### 10.5 推荐默认定稿（G2）

首次 `brief` 通过 `requestQqChatCompletion`（复用 `services/qq/llm.ts` 的配置、超时与
测试注入 fetch）请求严格 JSON。系统提示为“开发需求定稿器”：**不再向用户提问**，
缺失信息采用最合理的推荐默认值，并把默认假设写入 `brief.risk` / `brief.outOfScope`。

```json
{"clear":true,"missing":[],"questions":[],"brief":{"goal":"","current":"","expected":"","acceptance":"","outOfScope":"","risk":""},"risk":"…"}
```

- 新 `brief` 只会产生 `queued`（`clarify_round=0`、`clarify_expires_at=NULL`），
  不写 `dev_job_questions`；`questions` 必须为空、`clear` 必须为 true。
- 模型返回 `clear=false` 或六段 brief 不完整 → 服务端追加“补推荐默认”纠正提示并
  **只重试一次**；仍不可用 → 使用服务端安全默认 brief 入队：
  `goal=requestText`、`current=按仓库现状实现`、
  `expected=按需求完成改动，不破坏现有行为`、
  `acceptance=npx tsc -p tsconfig.json --noEmit 与相关测试通过`、
  `outOfScope=不改未提及的模块、不新增依赖、不做破坏性数据库变更`、
  `risk=需求信息不完整，系统按推荐默认执行；如需调整请先停止任务再重新描述`，
  整体风险为“中：需求信息不完整，系统按推荐默认执行”。
- 用户回复固定为 `已按推荐默认进入开发队列（任务 #N）。`（模型直接定稿时为
  `需求已明确，已加入开发队列（任务 #N）。`），不再列问题。
- 历史 `clarifying` 任务（升级前创建）仍接受原群主带 `/dev` 前缀的回答；所有问题
  答完后用同一套推荐默认定稿并 `queued`，不再追加问题、不再按轮次/超时暂停。
- 分析请求 `max_tokens = 100000`（六段 brief + 问答上下文；900/2000 都曾在长上下文下截断；
  请求值只是输出上限，provider/model 高于自身限制时可能 clamp 或拒绝，拒绝走 `HTTP nnn` 回复）。首次输出不是
  可解析 JSON（无完整对象/截断）时，服务端追加一句「上一次输出不是合法 JSON（可能被
  截断）…」并**只重试一次**；模型已返回但两次都不可用时使用上面的默认 brief 入队，
  并在 `analysis_defaults` 事件记录 `error` / `contentLength` / `rawPreview`
  （≤600 字、单行，不含 API Key）。首次调用即不可用（未启用/无 key/HTTP 失败）
  仍不创建任务，回复按原因区分（未启用/无 key、超时、格式异常、`HTTP nnn`、其它）。
- `/dev 重试`（兼容 `/dev 继续`、`/dev重试`、`/dev retry`、`/dev resume`）：
  恢复本群最近一条 `paused`（error ∈ {`analysis_unavailable`, `clarify_timeout`, null}）
  或历史 `clarifying`（任意轮次/是否超时）任务；历史 `clarifying` 任务不因自身是活跃任务
  而被阻断，只有**其他**活跃任务会阻断。复用已存问答重新分析；未答问题直接忽略、不追加；
  无论模型输出是否可用，都按同一套推荐默认定稿并 `queued`（清空 error 与
  `clarify_expires_at`），记录 `analysis_retry`。无此类任务 → `没有可重试的开发任务。`。

### 10.6 HTTP（管理员会话；无公开路由）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dev/jobs?status=&q=&limit=&offset=` | `{jobs: DevJob[], total}`；`status` 为状态枚举，`q` 对 title/request_text 做子串匹配，`limit` 1–200 |
| POST | `/api/dev/jobs` | `201 {job}`；body `{title, requestText, brief?, risk?}`，无 QQ 来源，状态置 `queued` |
| GET | `/api/dev/jobs/:id` | `{job, questions, events}`；不存在 404 |
| PATCH | `/api/dev/jobs/:id` | `200 {job}`；仅更新 `title/requestText/brief/risk`，至少一个字段 |
| DELETE | `/api/dev/jobs/:id` | `204`；执行中/待人工收尾状态 `409` |
| POST | `/api/dev/jobs/:id/pause` | `202 {job}`；仅 `running → paused`，其它状态 `409` |
| POST | `/api/dev/jobs/:id/retry` | `202 {job}`；仅 `failed/paused → queued`，attempt+1；重复点击第二次 `409` |
| GET | `/api/dev/jobs/:id/status` | `{job}`；前端固定轮询用 |
| GET | `/api/dev/jobs/:id/logs` | `{jobId, files, lines, text, empty, truncated, updatedAt}`；只读 per-job 日志目录，无日志时 `empty:true`，已知密钥模式脱敏 |
| POST | `/api/dev/jobs/:id/cancel` | `202 {job}`；终态 `409` |

`DevJob` 为 camelCase wire 形状（`server/src/services/dev/types.ts`），包含
`status/clarifyRound/clarifyExpiresAt/brief/risk/createdAt/...`。QQ 取消 `/dev 停止`
与网页取消共用 `cancelJob`。暂停/重试使用条件 UPDATE 做幂等保护：并发或重复请求
只有一次能改变状态，第二次返回 `409`。

### 10.7 Slice 2A 执行器（只出分支）

模块与契约：

- `services/dev/git.ts`：`resolveRepoInfo`（从 cwd/`import.meta.dirname` 上溯读 `origin`）、
  `cloneJobRepo`（`clone --no-hardlinks` → `fetch origin main` → `checkout -B auto/<id> origin/main`，
  返回 `baseSha`）、`cloneLocalBranch`（验收用第二个 clone）、`headSha`/`isClean`（含 untracked）/
  `diffFiles`/`diffText`/`commitCount`/`pushBranch`/`fetchOrigin`。全部 `spawn` 参数数组，无 shell；
  失败返回 `{code,message,stderrTail,exitCode}`，stderr 只保留尾部。
- `services/dev/policy.ts`：`evaluateDiff({files,diffText,baseRef})` → `{ok,branchOnly,violations,reasons}`。
  - 禁止：`.env*`、`data/**`、`logs/**`、依赖锁文件、`package.json` 的
    `dependencies/devDependencies`、删除/修改已有迁移、`DROP TABLE/COLUMN`、`DELETE FROM`、
    `TRUNCATE`、疑似密钥（`sk-`、`gho_`、私钥、`APP_SESSION_SECRET`、QQ/LLM key）。
  - `branchOnly`：`services/qq/**`、`services/dev/**`、`routes/auth.ts`、`services/settings.ts`、
    `routes/settings.ts`、认证/权限、依赖、迁移。
  - 上限：源码/配置等普通文件 40 个 / 3000 changed lines；前端构建产物
    （`public/assets/**`、`public/index.html`、`public/icons/**`、`public/manifest.webmanifest`）
    单独预算 120 个，超限报 `diff_too_many_generated_files`。产物仍走禁止路径/依赖/迁移/密钥检查。
- `services/dev/verify.ts`：`selectVerification(files)` 按 `AGENTS.md §7.2` 返回 S/M/L 与
  `server/test/**` 列表；构建产物（同上）不计未知路径，仍触发 tsc + `build:web`（S）；
  app.ts、db/index.ts、testing、迁移、package.json、未知路径 → L。
  `runVerification({cwd,files,logDir,runner})` 在**全新 branch-tip clone** 上顺序执行：
  S/M `node --test --test-concurrency=1 <files>` + `npx tsc --noEmit`（前端改动再加
  `npm run build:web`）；L `npm test` + tsc +（前端）build:web。每命令 stdout/stderr 写入
  `<logDir>/<name>.log`；`runner` 可注入，测试不跑真实套件。
- `services/dev/runner.ts`：`runDevJob(jobId, deps)` 注入 git/agent/verify/notify/clock/workspaceRoot。
  流程：claim → provisioning → clone/base → 写 `brief.md`（clone 外）→ running → agentRunner →
  commit/clean 校验 → policy → testing → verify clone + 验收 → push `auto/<id>` → `branch_ready`。
  记录 `branch/base_sha/head_sha/worktree_path/verify_level/log_path/error`；取消/超时在每个阶段
  前检查，agent 运行期间每秒轮询 DB（取消即 `AbortSignal`；同时 `heartbeatJob` 续租），
  超时按 `qqDevMaxRuntimeMinutes` 标记 `timed_out`。默认 workspace 为
  `os.tmpdir()/drama-tracker-dev/<jobId>`（**不在 live 仓库/`data/` 内**，重启后按 lease 重排队重 clone）；
  验收 clone 会 symlink 共享 `node_modules` 后再跑 S/M/L。`runDevJob` 直接调用时默认 agent 仍是
  `disabledAgentRunner`；生产 worker 注入 `realDevAgentRunner`。Slice 2A 阶段 `autoMerge` 固定 false（即使设置打开）；后续 Slice 3B1 的自动合并见 §10.10。
- `workers/dev-worker.ts`：`registerTickHandler('dev', tick)` 自动加载。`qqDevEnabled=false` 立即返回；
  过期澄清 → `paused`；过期 lease → `interrupted` → 重排（最多 2 次）或 `failed`；
  无执行中任务时领取一个 `queued`，`void runDevJob()` 后立即返回（in-process in-flight 集合防重）。
  `agentRunner` 解析顺序：`overrides.agentRunner` → `overrides.runner.agentRunner` →
  `realDevAgentRunner`（bwrap + OpenCode）。
- 通知：`branch_ready/failed/paused/timed_out` 写对应 `qq_commands.final_reply_text` +
  `final_reply_state='pending'`，复用现有 flusher；不直接 import `workflow.ts`；文案只带任务号。
- 设置：`updateSettings` 写入后在**同一事务外**清空并重建 cache，两个白名单从独立表重新读取，
  因此 PUT/GET 不会回显重复/空项。


### 10.8 Slice 2B1/2B2：bwrap 沙箱 / 模型凭据代理 / OpenCode 真实驱动

契约来源：`docs/implementation/qq-dev-agent-plan.md` §6。2B2 完成真机冒烟、
judge-loop fallback 与生产默认接线；2B2 阶段 `autoMerge` 仍固定 false，后续 Slice 3A/3B 的 finalizer 与自动合并见 §10.9–§10.10。

#### `services/dev/sandbox.ts`

- `buildBwrapArgs(input)` → `string[]`（完整 bwrap argv，含 `--` 后的 command/args）。
  - 命名空间：`--die-with-parent --unshare-pid --unshare-uts --unshare-ipc`；
    **不包含 `--unshare-net`**（模型 API 需要网络，凭据由本地代理隔离）。
  - 只读绑定：存在的 `/usr` `/bin` `/lib` `/lib64` `/sbin`、`/etc/ssl`、必要的
    `/etc` 文件（resolv.conf/hosts/passwd/group/nsswitch.conf/ld.so.cache/ld.so.conf/
    openssl.cnf/localtime）、node 与 opencode 二进制及其目录、`extraRoPaths`。
  - 可写绑定：`jobRepo`（rw）、`jobHome`（rw）；`nodeModules` 以 ro 挂到
    `<jobRepo>/node_modules`（生产 runner 绑定 live `node_modules`）。
  - 环境：`--clearenv` + 固定白名单，`HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME`/
    `XDG_CACHE_HOME`/`TMPDIR` 强制指向 `jobHome`；调用方 env 不能覆盖这些键。
  - 保护：`assertSafeBindSource()` **显式拒绝**根目录、整个 home、包含/位于 live 仓库的路径、
    live `data/`/`logs/`/`artifacts/`、`~/.ssh`、`~/.config/gh`、`~/.config/opencode`、
    `~/.local/share/opencode`、`~/.local/state/opencode`；唯一例外是 live
    `node_modules`（按计划只读挂载）。symlink 会先 realpath 再判定。
- `runInSandbox(input)` → `{ok, exitCode, signal, timedOut, cancelled, durationMs,
  logPath, spawnError, sandboxUnavailable, outputTail}`；bwrap 以 `detached` 进程组启动，
  超时/`AbortSignal` 取消时 `SIGKILL(-pid)`；stdout+stderr 流式写入 `<logDir>/<logName>`，
  header 中 `--setenv` 的值替换为 `***`。bwrap 自身失败（`bwrap:`/namespace/uid-map/ENOENT）
  → `sandboxUnavailable=true`，不会伪装成 `opencode_exit_N`。
- `detectBwrapSupport()` → `{available, code: 'sandbox_unavailable'|null, reason}`；
  测试/runner 据此给出结构化 `sandbox_unavailable` 并 skip 需要沙箱的用例。

#### `services/dev/llm-proxy.ts`

- `startDevLlmProxy({upstreamBaseUrl, apiKey, model, sessionId?, maxBodyBytes?,
  headerTimeoutMs?, maxDurationMs?, fetchImpl?})` →
  `{baseUrl: 'http://127.0.0.1:<port>/v1', token, port, close()}`。
- 鉴权：`Authorization: Bearer <jobToken>`（constant-time）；缺失/错误 → `401`。
- 路由：`POST /v1/chat/completions`（JSON 与 SSE 透传到
  `<upstreamBaseUrl>/chat/completions`）、`GET /v1/models`（返回 `model`）、其它 `404`。
- 上游头：`Authorization: Bearer <真实 key>`、`User-Agent: drama-tracker-dev-agent/1.0`；
  host 以 `opencode.ai` 结尾时附加 `x-opencode-session`（job 级稳定 UUID，非密钥）。
- 限制：请求体默认 2MiB（超限 413）、上游首字节 60s、单请求硬上限 20min；
  上游失败只回 `{error:{message:'upstream_error'|'upstream_unavailable'}}`；
  不记录请求体/真实 key，`token !== apiKey`。
- `close()` 关闭监听、abort 在途上游请求。

#### `services/dev/agent-config.ts`

`writeAgentConfig(configDir, input)` 写入 `opencode.json`（mode 0600）与 `brief.md`：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "devproxy/<modelKey>",
  "default_agent": "dev-autopilot",
  "update": "disable",
  "providers": {
    "devproxy": {
      "name": "Dev Proxy",
      "env": ["DEV_AGENT_LLM_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "<proxy baseUrl>" },
      "models": { "<modelKey>": { "modelID": "<real model>", "name": "<real model>" } }
    }
  },
  "agents": {
    "dev-autopilot": {
      "description": "Repo dev autopilot",
      "mode": "primary",
      "system": "<brief + AGENTS.md 边界>",
      "permissions": [
        {"action":"edit","resource":"*","effect":"allow"},
        {"action":"shell","resource":"git push *","effect":"deny"},
        {"action":"shell","resource":"systemctl *","effect":"deny"},
        {"action":"shell","resource":"gh *","effect":"deny"},
        {"action":"shell","resource":"sudo *","effect":"deny"},
        {"action":"webfetch","resource":"*","effect":"deny"},
        {"action":"websearch","resource":"*","effect":"deny"}
      ]
    }
  }
}
```

- 文件里只有代理地址与 `DEV_AGENT_LLM_KEY` 的 **env 名**，没有真实 key，也不写 job token 值。
- 配置必须写到 `<jobHome>/.config/opencode/opencode.json`（沙箱内唯一可写且已挂载的位置），
  runner 设 `XDG_CONFIG_HOME=<jobHome>/.config`、`OPENCODE_CONFIG=<jobHome>/.config/opencode/opencode.json`；
  不得指向 `jobHome` 之外的路径。
- `brief.md` 含目标/现状/期望/验收标准/范围外/风险 + 必须遵守 AGENTS.md、完成后 commit
  到当前分支、不要 push/restart。

#### `services/dev/agent.ts`

- `buildOpencodeInvocation({repoDir, configDir, job, goal, briefPath, useGoal?})`：
  `run --standalone --auto --format json --agent dev-autopilot --title dev-<id> "<message>"`；
  `useGoal !== false` 时 message 为 `/goal <objective>`；objective 截断至 4000 字符。
- `createDevAgentRunner(deps)`：
  1. 先 `detectBwrapSupport()`；不可用直接 `{ok:false,error:'sandbox_unavailable'}`（不启动代理）；
  2. `loadQqLlmConfig()` → 起每 job 代理 → 在 `<jobHome>/.config/opencode` 写配置/brief；
  3. `/goal` 首轮（`run --standalone --auto --format json --agent dev-autopilot --title dev-<id>`）；
  4. 用 `judgeAgentProgress({repoDir, baseSha})` 判定：`base..HEAD` 有新提交且
     `git status --porcelain` 为空才算完成；
  5. `/goal` 未完成/未激活 → judge loop：普通 prompt 首轮 + `--session <id>` 续跑，
     最多 `AGENT_MAX_FALLBACK_ROUNDS=5` 轮；每轮结束都重新判定；任一轮失败/超时/取消立即终止；
  6. 结构化返回 `mode: 'goal'|'prompt'|'fallback'`、`rounds`、`goalRecognized`、`sessionId`、
     `exitCode`、`goalExitCode`；无法解析 session id 记 `null`，不阻塞。
- 真机结论（OpenCode v2.2.5）：`run` **不会激活**内置 GoalPlugin（session 中无 goal 表/状态，
  `/goal …` 作为普通文本发送），首轮通常直接完成；因此新增 `mode='prompt'` 与
  `goalRecognized=false`，judge loop 由 `--session` 续跑兜底。
- 失败语义：`agent_cancelled`、`agent_timeout`、`sandbox_unavailable`、
  `opencode_exit_<code>`、`goal_incomplete`、spawn/配置错误（经 `sanitizeAgentError`
  去 key/token/URL）；成功才 `ok:true`，绝不因模型自报完成而通过。
- 生产接线：worker 默认 `realDevAgentRunner`（真实 bwrap + OpenCode，ro 挂共享
  `node_modules`）；`qqDevEnabled=false` 时 tick 仍立即返回。

#### 策略/Git 加固（本切片一并落地）

- `git.diffFiles` / `git.diffText` 失败 **抛错**（不再返回空数组/空串）；runner 捕获后
  直接失败，杜绝“空 diff 被策略放行”。
- 新迁移只允许 `CREATE TABLE` / `CREATE [UNIQUE] INDEX` / `ALTER TABLE ... ADD COLUMN`；
  `DROP`/`RENAME`/`DELETE`/`TRUNCATE`/`PRAGMA`/`ATTACH`/`DETACH`/`VACUUM`/`REINDEX`/
  `UPDATE`/`INSERT`/`REPLACE`/`CREATE TRIGGER|VIEW` 等 → `migration_unsafe`。
- `package.json` 任何改动 → `package_json_changed`（不再只查依赖段）；锁文件仍
  `dependency_change`。
- `data/**`、`logs/**`、`artifacts/**`（含根路径本身）→ `forbidden_path`。
- `redactCredentials()` 清理 URL userinfo 与 `ghp_/gho_/github_pat_` 形态 token；
  `toGitError()` 的 message/stderrTail 全部经过脱敏。

### 10.9 Slice 3A：健康身份 / 独立 finalizer / systemd-run 启动器

本切片只提供“可调用能力”，不改 `runner.ts` 的 `autoMerge=false`，不接自动合并；后续 Slice 3B1 已接入自动合并（见 §10.10）。

健康身份：

- `services/build-info.ts`：`getBuildCommit()` 先读 `APP_BUILD_COMMIT`（每次调用都读），
  否则 `git -C <repo> rev-parse HEAD`（按 repo root 缓存；git 缺失/非仓库/超时返回 `null`）；
  `resetBuildInfoCacheForTests()` 清缓存。
- `GET /api/health` 增加：
  - `build: { commit: string | null, startedAt: string }`（`startedAt` 与顶层一致）
  - `worker: { lastTickAt: string | null }`（`workers/registry.ts` 每次 tick 完成写入）
- `GET /api/health/ready` 契约不变。

启动器 `services/dev/deploy.ts`：

- `launchFinalizer({job,repoRoot,dbPath,prevSha,mergeSha,service,port,expectedSchema,env})`
  → `{ok,unit,argv,error}`。
- argv（数组，无 shell）：`systemd-run --user --collect --no-block --unit=dev-finalize-<id>
  --working-directory=<repo> --setenv=XDG_RUNTIME_DIR=… --setenv=DBUS_SESSION_BUS_ADDRESS=…
  --setenv=HOME=… --setenv=PATH=… <绝对 node> <绝对 scripts/dev-finalizer.mjs>
  --job-id … --db … --repo … --service … --port … --prev-sha … --merge-sha …
  --expected-schema … --log <repo>/logs/dev-finalizer-<id>.log`。
- 可选 env 键（存在才传）：`SSH_AUTH_SOCK`、`GIT_SSH_COMMAND`、`LANG`。
- `runner` 可注入；默认 `spawn` 不经过 shell，超时 15s。

独立 finalizer `scripts/dev-finalizer.mjs`：

- 纯 ESM，不 import `server/src`；`runFinalizer(deps)` 注入
  `runCommand/health/sleep/now/getJob/updateJob/notify/disableDev/readMarker/writeMarker/log/readFailureTail`。
- 幂等：`dev_jobs.status` 终态或 `artifacts/dev-jobs/<id>/finalizer.json`
  （`state=done`，或 `state=running` 且 marker 内 `pid` 仍存活）→ 返回 `skipped`。
  `state=running` 但 pid 不存在/超时 → 可接管，不永久 skip（Slice 3B1）。
- 顺序：`systemctl --user stop → reset-failed → start`；90s/2s 轮询 health + ready。
  新代码 `build.commit === merge_sha`；旧代码无 `build.commit` 时要求
  `startedAt >= 本次启动 - 1s` 且 `schemaVersion === expected-schema`。
- 健康通过：`git -C repo push origin HEAD:main`（`GIT_TERMINAL_PROMPT=0`，绝对 git，
  最多 3 次）→ `git ls-remote` 校验远程 SHA → `succeeded`；失败 `push_failed`，不回滚。
- 健康失败：`stop → reset-failed → git reset --hard prev_sha → start` → 旧代码健康 →
  `rolled_back`；失败 → `rollback_failed` + `app_settings.qqDevEnabled='0'`，
  随后 `systemctl --user restart <service>` 重载设置缓存；重启失败则 `stop` 保证
  kill switch 生效（Slice 3B1）。
- 通知：写 `qq_commands.final_reply_text` + `final_reply_state='pending'`
  （`final_reply_sent=0` 时），文案固定、无路径/URL。
- 日志：`logs/dev-finalizer-<id>.log` + `artifacts/dev-jobs/<id>/finalizer.log`；
  失败原因取 `logs/app.log` 尾部；所有日志/错误经 `redactSensitive`。

### 10.10 Slice 3B1：Phase B/C 自动合并、G1 阻断与部署恢复

自动合并门槛（`runner.ts` `decideAutoMerge()`）：

| 设置 | 允许范围 | 其余情况 |
| --- | --- | --- |
| `qqDevAutoMergeEnabled=false` | 不合并 | `branch_ready` + 事件 `auto_merge_disabled` |
| `true` + `qqDevPhaseCEnabled=false` | `verify.level` ∈ S/M、无 `db/migrations/**`、无 `web/src/**`/`public/**`、`policy.branchOnly=false` | `branch_ready` + 事件 `phase_c_required`（带 `reasons`） |
| `true` + `qqDevPhaseCEnabled=true` | 上述 + M/L + additive migration + 前端产物 | `policy.branchOnly` 且非“仅迁移”且非“watchdog 来源任务的 watchdog 专属路径” → `branch_ready` + 事件 `branch_only` |

watchdog 来源自动修复任务（`group_openid='watchdog'` 且 `requester_role='system'` 且
`source_message_id` 以 `watchdog:` 开头）仅在 `qqDevAutoMergeEnabled=true` +
`qqDevPhaseCEnabled=true` 时，验收通过后可以自动合并
`server/src/services/watchdog/**`、`server/src/workers/watchdog-worker.ts`、
`server/src/routes/watchdog.ts`。`workers/registry.ts`、`services/dev/**`、`services/qq/**`、
auth、settings、依赖、迁移等其它受保护路径仍 `branch_only`；Phase B 与自动上线关闭时行为不变。

合并前预检（全部失败都保留分支并写终态事件/通知）：

- 全局合并锁：`app_settings.devMergeLock`，单条 UPSERT 原子 claim（值
  `<expiresAt ISO>|<owner>`，`devMergeLockMs` 默认 10 分钟）；忙 → `blocked`
  （`merge_lock_busy`），结束一律释放自己的租约。
- `git status --porcelain --untracked-files=normal` 为空；无法读取 → `blocked`
  （`live_status_unknown`）；有输出 → `blocked`（`live_dirty`）。
- `git fetch origin main` 后 `live HEAD === origin/main === base_sha`；
  `origin/main !== base_sha` → `superseded`；`live HEAD !== origin/main` → `blocked`
  （`live_head_mismatch`）。
- `git fetch origin auto/<id>` 后 `FETCH_HEAD === head_sha`，否则 `blocked`
  （`branch_tip_mismatch`）。
- 新增迁移的编号不得与 `origin/main:server/src/db/migrations` 已有编号重复，否则
  `blocked`（`migration_conflict`）。

合并与交付：

- `git merge --ff-only FETCH_HEAD`（绝不产生 merge commit）→ 记录 `prev_main_sha`/`merge_sha`
  → 状态 `testing → merging → restarting`；合并非 ff → `blocked`（`merge_not_fast_forward`）。
- `launchFinalizer({repoRoot,dbPath,prevSha,mergeSha,service,port,expectedSchema})`；
  默认从 `getRuntime().config` 取 `data/app.db`/port，service 为
  `APP_SERVICE_NAME ?? drama-tracker.service`，`expectedSchema` 取 diff 中最新新增迁移
  （无迁移时取当前 `schema_migrations.version`）。
- 启动失败 → `git reset --hard prev_main_sha`（服务仍跑旧代码）→ `deploy_failed` + 通知；
  回滚 reset 也失败时错误里明确“需人工处理”。该路径同样清 lease。
- 成功返回 `{merged:true,status:'restarting'}`；**runner 不 push main、不重启服务**。
  启动 finalizer 成功后立即 `clearJobLease(jobId)`，把所有权交给进程外 finalizer；
  `restarting` 不保留执行租约。

部署中断恢复（`dev-worker.ts`）：

- lease 回收只针对 `provisioning/running/testing/merging`（进程内执行器所有）。
  `restarting/verifying/pushing/rolling_back` **不在**回收集合内：它们的 owner 是 finalizer，
  只能由下面的 marker 扫描恢复；否则 finalizer 仍存活时也会被 `interrupted → queued`
  重新执行。
- 每 tick 扫描 `restarting/verifying/pushing` 且 `updated_at` 超过 10 分钟的 job，
  读取 `<repo>/artifacts/dev-jobs/<id>/finalizer.json`：
  - marker 缺失 → `deploy_interrupted`（`finalizer_marker_missing`）+ 事件 + 通知；
  - `state=running` 且 pid 不存在 → `deploy_interrupted`（`finalizer_pid_missing`）；
  - `state=running` 且 pid 存活 → 保持不动；
  - `state=done` 但 DB 未终态 → 只记事件 `deploy_finalizer_done`，交人工。
- 恢复扫描先于 lease 回收执行，避免把中断的部署重新入队跑 agent；**不自动重跑 finalizer**
  （防止重复 push main / 重启）。

Finalizer 加固（`scripts/dev-finalizer.mjs`）：

- 启动时校验入参 `merge_sha` 与 `dev_jobs.merge_sha ?? head_sha` 一致；缺失/不一致 →
  `deploy_interrupted`，不执行任何命令。
- 健康门禁：`worker.lastTickAt`（兼容 `build.worker.lastTickAt`）60 秒新鲜度。
  - 新构建（`build.commit === merge_sha`）必须可解析且在 60 秒内；`null`/缺失/不可解析/
    陈旧 → 健康失败（`worker_stale`），**不 push main**，走回滚。
  - 仅无 `build.commit` 的旧构建（回滚路径）跳过心跳门槛，保留 `startedAt`/schema 回退。
- 重启后读取 `systemctl --user show -p MainPID -p NRestarts`：要求 MainPID 变化、
  NRestarts 增量 ≤ 2（不可用/空输出则跳过并记日志）；失败按部署失败回滚。
- 回滚失败写 `qqDevEnabled=0` 后重启一次服务重载缓存；重启失败则 `stop`。
- `running` marker 只在 pid 存活时视为“仍在执行”；陈旧 marker 可接管。

### 10.11 Slice 4：设置页前端接线（自动开发）

设置页新增「自动开发」标签页（`web/src/pages/Settings.tsx` 的 `DevAgentCard`），只调用
现有接口，无新增服务端路由：

- 读取：`GET /api/settings`（dev 字段可缺省，前端回落默认值）与
  `GET /api/dev/jobs?limit=10`。
- 保存：`PUT /api/settings`，仅提交 10 个 `qqDev*` 字段。`qqDevPhaseCEnabled` 在
  `qqDevAutoMergeEnabled=false` 时强制提交 `false`；白名单沿用“空 = 拒绝”。
- 任务：展示最近 10 个任务的 `status/title/branch/updatedAt`；`查看` 调
  `GET /api/dev/jobs/:id` 在 `Sheet` 中显示 `brief/questions/events`（事件最多 20 条）；
  `取消` 仅对 `DEV_ACTIVE_STATUSES` 显示，调 `POST /api/dev/jobs/:id/cancel`。
- 旧后端缺少 dev 字段或 dev 路由时：表单回落默认值（关闭、空数组、60/3/1/30/2），
  任务区显示“开发任务暂不可用”，页面不崩。

### 10.12 独立“开发任务”菜单页（任务 #4）

- 路由 `/dev-tasks`，登录后的“管理”导航组显示；未登录用户看不到菜单，直接访问
  SPA 路由会落到登录页，所有 `/api/dev/jobs*` 请求仍由全局会话钩子返回 `401`。
- 页面提供列表、状态筛选、`q` 搜索、分页（20/页）、新建/编辑（标题 + 需求描述）、
  删除二次确认、暂停/重试、5 秒轮询刷新和日志 Sheet。
- 按钮可用性与服务端一致：`running` 才能暂停；`failed/paused` 才能重试；执行中或
  待人工收尾的任务禁用删除。禁用按钮通过 `title` 说明原因。
- 日志 Sheet 覆盖加载、刷新、空态与错误态；仅调用 `GET /api/dev/jobs/:id/logs`，
  不在前端拼接任何文件路径。

---

## 11. 机器人查询（@Youxiu_bot，2026-12-05）

第三方影视索引机器人 `@Youxiu_bot`（id `<bot_peer_id>`）通过同一 Telegram Web 会话查询：
发片名 → 单条结果消息（20 条/页，页脚「第 n/N 页·影片 M 部」，每条结果带
`t.me/Youxiu_bot?start=<token>`）→ 发 `/start <token>` → 回一条 `messageMediaDocument`
视频（`video/mp4`，实测单集约 1.4 GiB）+ 元数据 caption。可行性证据见
`artifacts/feasibility/youxiu-bot/20261205T031401Z/report.md`。

### 路由（管理员会话）

- `POST /api/bot/search` body `{query, page?}` → `{query, page, totalPages, totalCount, results:[{index,title,episode,year,region,token}], cached, fetchedAt}`。
  仅第 1 页会真实查询；已写入 `bot_queries` 的页可直接读缓存，未缓存的 `page>1` 返回 `422 bot_no_result`。
  广告行、广告按钮、标题命中黑名单（`JAV/无码/無碼/成人`，可配置）的条目不进入结果。
- `POST /api/bot/resolve` body `{token}` → `{token, messageKey, attachmentKey, fileName, sizeBytes, mimeType, caption, metadata}`。
  发 `/start <token>` 后取第一条新回复；若回复是「请先订阅」门槛 → `409 bot_subscription_required`；
  无媒体 → `409 bot_resource_unavailable`。
- `POST /api/bot/import` body `{token, dramaId?, episode?}` → `{dramaId, episodeId, candidateId, duplicate}`。
  建剧（`title/year/region/synopsis/别名`）/建集/建候选（`verdict='matched'`, `review_state='confirmed'`）；
  bot 来源 `sources.kind='bot'`，bot 订阅 `subscriptions.kind='bot'` 且 `enabled=0`，调度按 `kind <> 'bot'` 跳过。
- `GET /api/bot/status` → `{enabled, sessionReady, botUsername, cachedQueries}`。

### 错误与并发

- `409 bot_disabled` / `not_connected` / `bot_subscription_required` / `bot_resource_unavailable`；
  `422 bot_no_result`；`503 adapter_busy`（下载或扫描占用页面）、`503 web_changed`
  （打不开会话/输入框聚焦失败，**不是**授权失效）。
- 适配器层互斥：bot 会话动作与扫描/下载互斥；打开会话优先 `appImManager.setPeer`，其次点击会话行，
  hash 仅兜底；发送使用适配器层可信键盘（`focus` → `insertText` → `Enter`），以 `pFlags.out` 回显判定送达。
- `services/download.ts` 按 `sources.kind` 传 `peerKind`，保证进程重启后队列里的 bot 任务仍能下载。

### 前端

- 入口：剧集详情页操作区「机器人搜片」、媒体库「添加剧集」表单顶部「机器人搜片」。
- 面板：片名 → 结果表（序号/片名/集数/年份/地区，单选）→ 文件名/大小/mime → 「建剧并下载」/「仅建剧」；
  `not_connected` 提供「去连接」，`422` 走空状态，其余错误直接展示服务端文案。
- 结果列表不渲染 `token`；长标题截断但保留 `title` 全文。

---

## 12. 自动值守（ops watchdog，2026-12-05）

常驻 worker 周期扫描系统异常（网络/下载/重试/业务），按 `fingerprint` 去重落 `ops_incidents`；
对代码可修异常自动创建 `dev_jobs(group_openid='watchdog')`，复用 dev 流水线修复，并用 settle
观察窗口验收。默认关闭；检测与自动修复是两道独立开关，自动修复还要求 `qqDevEnabled=true`。
watchdog 来源自动修复任务在 Phase C 且自动上线开启、验收通过时可按 §10.10 的例外自动合并
watchdog 专属路径；其它受保护路径仍 `branch_only`。
完整契约见 `docs/implementation/ops-watchdog-plan.md`，决策见 `docs/adr/0009-ops-watchdog.md`。

### 迁移 031

- `ops_incidents`：`fingerprint` UNIQUE、`status`、`severity`、`occurrences`/`consecutive_seen`/
  `absent_scans`、`dev_job_id`（FK `ON DELETE SET NULL`）、`fix_attempts`、`settle_until`、
  `muted_until`、`resolution` 等；`evidence_json` 只存脱敏后的计数/枚举/样本 id。
- `ops_incident_events`：append-only 审计轨迹（`ON DELETE CASCADE`）。

状态：`open → fix_queued → fixing → observing → resolved`；`branch_ready`/`push_failed`/失败态 →
`escalated`；`resolved` 可因复发重开；`escalated` 可人工重试。

### 设置（PUT /api/settings 可写）

`opsWatchdogEnabled`（默认 false）、`opsWatchdogAutoFixEnabled`（false）、
`opsWatchdogIntervalSeconds`（120，60–3600）、`opsWatchdogSettleMinutes`（30，10–240）、
`opsWatchdogDailyJobLimit`（2，≥1；防御性上限 Number.MAX_SAFE_INTEGER）、`opsWatchdogProbeUrl`（空=关闭；仅 http/https、无凭据）。

### 路由（管理员会话 + `x-dsh-client`）

- `GET /api/watchdog/summary` → `{enabled, autoFixEnabled, devEnabled, intervalSeconds,
  settleMinutes, dailyJobLimit, lastScanAt, lastScanOk, lastError, counts:{open,fixQueued,
  fixing,observing,escalated,resolvedToday}, autoFix:{usedToday,dailyLimit,cooldownUntil},
  probe:{configured,lastOk}}`。
- `GET /api/watchdog/incidents?status=&kind=&limit=&offset=` → `{items, total}`；`limit` 1–200，
  `offset` 0–100000，非法 `status` 400。
- `GET /api/watchdog/incidents/:id` → `{incident, events}`；不存在 404。
- `POST /api/watchdog/scan` → `{result, summary}`；开关关闭/维护窗口时 `result.skipped` 为
  `disabled`/`maintenance`。
- `POST /api/watchdog/incidents/:id/mute` body `{minutes?}`（1–10080，默认 360）→ `{incident}`；
  只写 `muted_until`，状态不变。
- `POST /api/watchdog/incidents/:id/retry-fix` → `{jobId, incident}`；仅 `open`/`escalated` 可建，
  有活跃/阻断 dev 任务时 409；`queueFixJob` 事务内重读，双击第二次 409 且不留下孤儿任务。

### 健康检查

`GET /api/health` 增加 `watchdog:{lastScanAt,lastScanOk,lastError,findings,enabled,open,fixQueued,
fixing,observing,escalated}`，内存态 + 一次 GROUP BY，DB 异常不影响 health。

### 前端

- 菜单「管理 → 自动值守」，路由 `/watchdog`。
- 页面：状态/最近扫描/立即扫描、五项计数、异常列表、详情（证据 JSON + 事件时间线）、
  静音 60 分钟、重试修复、6 项值守设置。
- 未启用时显示启用入口；`devEnabled=false` 或自动修复关闭时提示「自动修复不会执行」。
