# 功能缺口与优化评审（2026-12-12）

范围：`server/src`、`web/src`、`shared`、`scripts`、`deploy`、`docs`，以及线上库 `data/app.db`（只读）。
方法：四个评审 agent 并行只读盘点（功能 / 可靠性 / 前端 / 工程化），Lead 交叉核对并抽查证据；
线上数据取 `2026-12-12 15:2x` 快照。**未跑全量测试、未跑 e2e、未改任何源码。**

分报告（含逐条 `path:line` 证据）：

- [features.md](../../artifacts/review-20261212/features.md) — 19 条缺失 + 16 条半成品 + 17 条隐含限制
- [reliability.md](../../artifacts/review-20261212/reliability.md) — 故障自愈矩阵、性能、可观测性、运维
- [web.md](../../artifacts/review-20261212/web.md) — 服务端已做但前端无入口、交互、可访问性
- [engineering.md](../../artifacts/review-20261212/engineering.md) — 门禁、测试健康度、文档、部署

线上事实（只读查询）：8 部剧 / 141 集 / 143 条媒体（140 verified、3 missing）/ 161 个下载任务（全 completed）/
`candidates` 64,378 行 / `events` 29,921 行 / `backups` **0 行且 `data/backups` 不存在**；
`opsWatchdogEnabled=1`、间隔 **1200s**；`networkProxyEnabled=0`、`opsWatchdogProbeUrl=''`。

---

## 0. 结论

工程底子远好于"缺功能"的表象：wire 契约（`shared/wire.ts` + key 完整性守卫）、
状态词表单一 owner（`shared/taxonomy.ts`）、13 条值守规则（`watchdog/rules.ts`）、
迁移 34 版、154 个测试文件、可复现性能 harness（`tools/perf/bench.mjs`）。

真正的问题是三类，按危害排序：

1. **后端做完了，出口没接**——候选审核整条链路（预览/列表/确认/排除）后端与 `api.ts` 都齐了，
   网页上没有一个入口；补集订阅与自动换源写进了库但 DTO 不带，用户完全看不见；
   `workerConcurrency` 可调却无人消费，是一个"骗人设置"。
2. **无人值守仍有硬缺口**——备份等于零（从未执行、与库同盘、无保留与校验）；
   浏览器被杀导致的 `disconnected` 值守看不见（`setState` 不写库）；ffmpeg 无超时且媒体车道单飞，
   一次挂死 = 下载永久饥饿；磁盘满无预检，白烧重试预算；关闭不等待 in-flight。
3. **质量门禁靠人肉纪律**——无 CI / lint / pre-commit；`npm audit` 有 1 high（`@fastify/static 8.3.0`，
   正是本项目的静态交付件）与 1 critical；`test/69` 是一条本可修的陈旧断言；
   文档漂移已到"照文档写会写错"（`verification.md` §20.9 两条缺口实际已闭环、`deepening-2026-12.md`
   §6 与 §7 自相矛盾、`AGENTS.md` 的"130+ 文件 / 260s"实测为 154 个文件）。

---

## 1. 功能缺口

### 1.1 P0：计划里承诺过、现在缺或只做了一半

| # | 缺口 | 证据 | 说明 | 工作量 |
| --- | --- | --- | --- | --- |
| G1 | **候选审核闭环无 UI**（最高性价比） | 后端 `routes/dramas.ts:604/614/676/698`；`api.ts:389-419` 四个函数已写好；`grep listCandidates web/src` 只在 api.ts 命中；`DramaDetail.tsx` 无候选区块 | 追剧核心是"看一眼资源、确认或排除"，现在只能靠 QQ 或自动匹配；`wide-layout-design-v2.md` 把"候选"列为详情必需一节 | M |
| G2 | **下载优先级无入口** | `task-queue.ts:240/404/575` 已有列与 `ORDER BY priority DESC`；`routes/tasks.ts` 只有 cancel/retry/delete；全仓无 `priority:` 写入点 | 排序机制空转，P0 承诺的"优先级"不可用 | S |
| G3 | **容量预检缺失** | `grep ENOSPC|statfs server/src/services/{download,archive}.ts` 0 命中；只有事后规则 `watchdog/rules.ts:1293` | `waiting_storage` 状态已存在但只在归档失败后进入；下载前不比对剩余空间 | S |
| G4 | **多媒体根目录** | `services/settings.ts:27` 单值 `mediaDir`；`config.ts:63` 单值；计划 `nas-drama-system-plan.md:72` 的 P0 写"多路径配置" | 唯一剩下的 P0 硬缺口；NAS 换盘/冷热分层无处落，越晚做迁移越贵 | M |
| G5 | **`workerConcurrency` 是骗人设置** | 可写 `routes/settings.ts:112-118`、可存 `settings.ts:32/448`；**零消费方**（`workers/download-worker.ts:69` 单飞 + `media-lane.ts:18` 全局互斥） | 调 1→4 无任何效果；要么接线要么从设置页移除 | S/M |

### 1.2 P1：后端闭环已完成、只缺出口（先做这些，用户立刻能感知）

| # | 缺口 | 断在哪 |
| --- | --- | --- |
| G6 | 备用源补集订阅不可见/不可停 | `subscriptions.kind` 已入库驱动调度（`scheduler.ts:192/440`），但 `WIRE_SUBSCRIPTION_KEYS`（`shared/wire.ts:348-373`）无 `kind` |
| G7 | 自动换源结果不可见 | `auto_switch_*`（迁移 023/024）不进 DTO；计划自己写着"前端不展示"（`auto-switch-source-plan.md:132`） |
| G8 | 详情首屏不带候选 | `GET /api/dramas/:id?include=candidates`（`dramas.ts:409`）无人使用；`api.getDrama` 不带 `include` |
| G9 | 库存盘点 ≠ 归档对账 | `reconcile.ts:400` 只校验"归档操作的目标路径"；外部拷入/被改名的文件永不被发现。线上已有真实案例：`media_files.id=80`（后会友期 2026-10-22，3.9 GB）`verify_state='missing'` 至今无修复入口 |
| G10 | 手动导入已有媒体目录 | VS08 下线后无替代：`import_batches/import_mappings` 两张表 0 引用 |
| G11 | 手动下载体积门槛不对称 | `download-intent.ts:493` 已按订阅口径 `sizeFloorBytesForSubscription()`，但 `:373` 的 pinned 分支仍只读全局值 |
| G12 | 电影订阅的 `allow_small_files` 永不复位 | `scan-run.ts:1569` `clearAllowSmallFiles = !movie && ...`——电影分支被排除在外，一次"接受小文件"永久生效 |
| G13 | 集级手工编辑 | `episodes.title` 有列无写入口；唯一改写点是候选确认 `dramas.ts:676` |

### 1.3 P1/P2：能力本身还没有

暂停/继续（状态机无 `paused`）、限速（`download.ts:39` 只有进度写库节流）、字节续传（Web K 流无 Range，
**结构性限制**，只能停到任务级）、Jellyfin/Emby 刷新与跳转（全仓 0 命中）、
Webhook/Telegram 通知（`alerts.ts` 只走 QQ）、Telegram Bot 入口（只有 QQ）、
TMDB（只有豆瓣+百科）、播出日历、手动"已看"、画质洗版、编码/HDR/字幕偏好、特别篇映射、
统计报表、批量订阅操作、QQ 富媒体回复（`official.ts:1208/1220` 全 `msg_type:0`）、
多用户与权限（`001_init.sql:11` `CHECK (id = 1)`，schema 层锁死）。

---

## 2. 可靠性优化（无人值守）

| # | 问题 | 证据 | 后果 | 工作量 |
| --- | --- | --- | --- | --- |
| R1 | **备份等于零** | 唯一触发 `routes/backup.ts:28` 手动 POST；线上 `backups` 0 行、目录不存在；落在 `data/backups` 与库同盘（`backup.ts:225`）；无保留策略；`verifyBackup` 只在手动调用 | 库损坏 = 全丢；盘坏 = 两份同时丢 | M |
| R2 | **`disconnected` 值守不可见** | `setState()` 只改内存（`adapters/playwright.ts:2249`）；规则只认 `error`（`watchdog/rules.ts:984`） | 浏览器被外部杀掉后，最长 5 min 镜像不刷新、值守建不出单 | S |
| R3 | **ffmpeg 无超时 + 媒体车道单飞** | `media-merge.ts:155-172` `runProcess` 无 timeout/kill；车道单值 owner（`media-lane.ts:18`） | 一次挂死 ⇒ 下载永久饥饿，且没有任何规则能说出原因 | S |
| R4 | **磁盘满无预检、无分类、无止血** | 全仓无 `ENOSPC` 分支；`storage.unhealthy` 规则 `autoFixable:false`；探针 15 min 节流 × 扫描 20 min | 写入失败落 `retry`，白烧 attempts 到 `failed` | S |
| R5 | **关闭不等 in-flight** | `index.ts:146-170` 只 `stopWorkerLoop()`；`awaitDownloadWorkerIdle`/`awaitWatchdogIdle` 已存在却未接线；不 kill ffmpeg | 留 `downloading` 悬挂任务、staging 残留、`closeDb()` 后槽位写库报错 | S |
| R6 | **扫描与下载共用同一 page 无互斥** | `verification.md:2242` 已知未修；重载保护只挡 reload（`playwright.ts:1438`） | 并发 `evaluate` 可把下载流拖到分钟级（H2 事故同源） | M |
| R7 | **事件循环被同步 sqlite + 宽行阻塞** | `workers/registry.ts:302-336` 自带线上实测：客户端等 **10.99 s**，服务端记 `RES 200 1 ms`；候选列表带 `raw_text` 等宽列 | 期间 worker 与 HTTP 全停；`busy_timeout=5000`（`db/index.ts:95`）是同步自旋 | M |
| R8 | **数据无保留策略** | `candidates` 64,378 行（其中 64,064 条 excluded）、`events` 29,921 行，均无清理；只有 `alerts.ts` 有 retention | 库 51 MB 单调增长，备份/查询成本随之涨 | S |
| R9 | **观测面缺口** | 无 `/api/metrics`；`dbStats()`（`db/index.ts:288`）写好但**零调用**；`/api/health` 自身查库无 try/catch（`health.ts:20`），DB BUSY 时返回 500 而不是"DB 不健康"；无外部存活探针 | 卡死只能靠人发现 | M |
| R10 | **值守实际生效面缩水** | 间隔 1200s；`networkProxyEnabled=0` 与 `opsWatchdogProbeUrl=''` 使两条探针规则永久失效（`rules.ts:253-267`） | 13 条规则只有 11 条说得出话；磁盘/掉线检测时延 20–35 min | S |
| R11 | **内存与连接泄漏点** | `messageMeta` 无上限无逐出（`playwright.ts:460`）；`lastProgressBroadcast` Map 只增不删（`task-queue.ts:1000`）；SSE 无连接数上限/背压（`routes/events.ts:27`）；`withAdapterTimeout` 用 `Promise.race` 不取消底层 evaluate（`playwright.ts:416`） | 长跑累积；超时后页面里操作还在跑 | S/M |
| R12 | **调度相位漂移** | 8 个订阅 `next_run_at` 落在 3 个相位，一次 sweep 跨 5 m 22 s（`scheduler.ts:116/1372`） | 单槽位长期 in-flight，不收敛 | S |

---

## 3. 前端体验优化

- 追剧库是唯一"既不实时又不分页"的主列表：`Library.tsx:175` 全量 `listDramas()` + `:207` 全量渲染；
  `useLiveData` 只用于首页/任务/开发任务。
- 表单没用服务端 `details`：`Field` 的 `error` 通道（`Ui.tsx:290`）与 `TextInput invalid` 零使用
  （`grep "invalid={"` 无命中），除了详情页两处，400 一律退化成整块 flash。
- 全站缺批量选择、列排序（DevTasks 表头静态）、撤销、乐观更新、写失败重试入口。
- 可访问性：无 skip link、路由切换不移动焦点（`router.tsx:47-57`）、无 `aria-live`。
- 视觉：详情页 `episode-legend` 常显长句违反 `AGENTS.md` §6（应收进已有 `InfoTip`）；
  `Sources.tsx:378-383` 有教学段落；日志终端硬编码深色（`dev-tasks.css:393`）在浅色主题下是孤岛；
  无手动主题切换。
- 回归保护：设计文档要求 375–2560 不横向溢出，但 `scripts/e2e-controlled.mjs` 是纯 HTTP/DB 断言，
  没有浏览器视口断言，390px 只能人工发现。

---

## 4. 工程质量与部署

| # | 缺口 | 证据 | 工作量 |
| --- | --- | --- | --- |
| E1 | 无 CI / lint / pre-commit | 无 `.github/`、`.gitlab-ci.yml`、`eslint.config.*`、`core.hooksPath` 未设；AGENTS §7 的 S/M/L 分级无机器复核 | 1d |
| E2 | 依赖漏洞 | `npm audit`：4 条（1 high `@fastify/static 8.3.0` path-traversal advisory，修需升 11；1 critical `cross-spawn` devDep） | 1–2d |
| E3 | `test/69` 陈旧断言（本可修） | `69-old-message-download.test.ts:189` 期望 `attachment_unavailable`，实现已是 `message_not_loaded`（`web-state.ts:1455`），`test/116:68` 已钉住新语义——与"预存在失败"的叙述不符 | 0.2d |
| E4 | `test/10` 的 skip 条件只判二进制存在 | `10-playwright-adapter.test.ts:195-198`；本机 Chromium 直接启动 exit 133（SIGTRAP），于是必红且伪装成产品回归 | 0.5d |
| E5 | tsconfig 严格度 | `noUncheckedIndexedAccess` 未开（实测 49 错/23 文件，`server/src` 仅 3 处）；`exactOptionalPropertyTypes` 未开（81 错/54 文件） | 1d / 3d |
| E6 | Node 未钉死 | `engines: >=24.0.0`、无 `.nvmrc`；本机实测 **v25.8.2**；`node:sqlite` 无版本守卫 | 0.5d |
| E7 | 部署不入库 | `deploy/` 只有 8 个文件，**主服务 unit 只在机器上**；无备份 timer；无 Dockerfile/compose（与方案里的 Docker 通用部署不符）；README 的 unit 不设 `APP_BUILD_COMMIT` → 无 `.git` 时 `build.commit` 静默为 null | 1d |
| E8 | 文档漂移 | `docs/**` 59 篇 13,145 行；`verification.md` 2,842 行追加式流水账；§20.9 两条缺口实际已闭环（e2e 体积门槛由 `e8d0731` 设为 0）；`deepening-2026-12.md` §6 与 §7 矛盾；`AGENTS.md` "130+ 文件/260s" 过时（154 文件、1674 用例） | 1d |
| E9 | 全量测试串行无分片 | `--test-concurrency=1`；1674 用例的全量时长无记录（260s 是 543 用例时代数据） | 2–3d |
| E10 | 性能证据不可复算 | `artifacts/` 被忽略，`artifacts/perf/optimized-*.json` 不在盘上，`perf-100x-plan.md` 的倍数无法从仓库验证 | S |

---

## 5. 建议的下一步切片（收益/成本排序）

| 序 | 切片 | 覆盖 | 级别 | 为什么先做 |
| --- | --- | --- | --- | --- |
| 1 | **备份自动化** | R1 + E7（timer 入库） | M | 唯一"出事不可恢复"的缺口；线上 0 份备份 |
| 2 | **候选审核 UI + 详情 include** | G1 + G8 | M | 后端与客户端函数都写好了，只差界面；直接补齐追剧核心动作 |
| 3 | **设置诚实化 + 优先级入口** | G5 + G2 | S | 一个"假设置"加一个"空转机制"，都是一天的活 |
| 4 | **无人值守三补丁** | R2 + R4 + R5 | M | `disconnected` 规则、`ENOSPC` 预检与分类、关闭等 in-flight |
| 5 | **质量门禁** | E1 + E3 + E2 | M | CI + `test/69` 清零 + `@fastify/static` 升级，让后面的切片有可信门槛 |

第二批（确认方向后再开）：订阅出口补 `kind`/`autoSwitch*`（G6/G7，S）、
库存盘点与修复（G9，M，含 `media_files.id=80` 的真实案例）、
ffmpeg 超时与车道告警（R3，S）、`events`/`candidates` 保留策略（R8，S）、
`/api/metrics` 与 `dbStats` 挂载（R9，M）。

## 6. 本次评审的未验证项

- 未跑全量 `npm test`、未跑 `scripts/e2e-controlled.mjs`：**当前绿灯数未知**；
  "e2e 因体积门槛而红"这条已确认过时（`e2e-controlled.mjs:713` 在 VS01 里把 `minDownloadSizeMb` 置 0）。
- 未做真实 Telegram / QQ 端到端；"自愈重连后能真实读消息"仍是历史未闭环项（`verification.md:2834`）。
- `pickSizeBlockedCandidate` 在重扫分支是否漏用（features B10）**未核实到调用点**，不计入本报告。
