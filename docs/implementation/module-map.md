# Module 地图（重构前先读这一页）

> 目的：重构/排障时先定位 owner module、interface 与测试集合，避免全仓重复读码。
> 新收深或删除 module 后，由 Lead 在本页追加/修改一行（同时更新 `GLOSSARY.md`）。
> 词汇沿用 `codebase-design`：module / interface / implementation / seam / depth / leverage / locality。

## 0. 读码顺序（每轮重构）

1. `AGENTS.md` → `GLOSSARY.md` → 本页。
2. 相关 ADR（`docs/adr/`）与最近的 `docs/implementation/verification.md` 条目。
3. 查项目记忆（`query_memory` / `session_search`）与历史契约（`docs/implementation/deepening-*.md`）。
4. 才进入源码：先 `grep` 定位符号，再 `read` 带 `offset/limit` 只读函数区间；先读 module 头注释。
5. 输入/输出/日志落 `artifacts/`，回报只带摘要与文件路径。

## 1. 服务端 owner module

| 概念 / interface | owner module（入口符号） | 不变量 / 说明 | 最小测试集合 |
| --- | --- | --- | --- |
| 媒体文件事实与 `verify_state` | `server/src/services/media-files.ts`（`classifyMediaFile` / `auditMediaFile` / `classifyFlaggedMediaFile` / `markMediaFileMissing(ByPath)` / `VERIFY_STATES`） | `media_files` 行形状、verify_state 词表、磁盘分类 ladder 唯一 owner；可用性判定仍由 `units` 回答 | `143` `85` `79` `06` `07` `70-media-merge` `53` `17` `94` `95-progress-owner` `32-missing-episode-governance` `129` `92-unit-status` |
| media_files 读模型 / 序列化 | `server/src/services/media-file-read.ts`（`buildLibraryGroups` / `mediaFileDto` / `getTaskMediaFile`） | 列投影、`WireMediaFile`、库分组、任务媒体读取；路由不互引 | `150` `93-wire-contract` `92-api-perf` `34` `143` |
| 可用性（有没有这一集） | `server/src/services/units.ts`（`alreadyHave` / `archivedSnapshot` / `liveOwner` / `usableMediaSql`） | ADR-0007：`missing`/`conflict` 不可用；批量预筛在 module 内 | `85` `129` `92-unit-status` `32-missing-episode-governance` |
| 归档发布判定（target → media/op/task） | `server/src/services/publication.ts`（`publishArchivedTarget` / `adoptPublishedTarget` / `resolveArchiveIntent` / `finalizePublishedOperation` / `applyArchiveOutcome`） | `archive_operations` 行形状/状态词表唯一 owner；正常归档与启动对账共用 | `152` `06` `79` `13` `04` `78` `96` `97` |
| 任务状态迁移 | `server/src/services/task-queue.ts`（具名迁移 `completeTask` / `waitTaskForStorage` / `waitTaskForAuth` / `markTaskNeedsReview` 等 + `AttemptResult`） | 目标状态字段、attempt 收尾、archive 进度清理只在具名迁移；generation fencing | `149` `04` `06` `13` `30` `39` `79` `113` `114` |
| 队列 claimability / maintenance | `server/src/services/task-queue.ts`（`CLAIMABLE_WHERE` / `hasClaimableTask` / `claimNextTask` / `parkTasksBlockedByAuth`）；`server/src/services/maintenance.ts`（`isMaintenanceActive` / marker 读写） | claim 条件唯一；maintenance marker 只在 maintenance.ts；`download-gate` 仅 adapter readiness | `154` `113` `104` `09` `136` `139` `144` `102` |
| 候选池（candidate） | `server/src/services/candidates.ts`（`isUsable` / `candidateGateBlock` / `sizeFloorBytesForSubscription` / `upsertIngestedCandidate` / `confirmCandidateIdentity` / `rejectCandidateRow` / `candidateStatsForSubscription`） | `CandidateRow`、gate 字面量、订阅 size floor、候选写入/人工决定 CAS 唯一 owner | `153` `90-candidates-gate` `130` `119` `51` `81` `84` `57` `126-bot-import-media-type` |
| 下载意图 / 阻塞原因 | `server/src/services/download-intent.ts`、`queueing.ts`、`size-blocked.ts`、`routes/dramas.ts` | 路由只转译 outcome；候选可用性/floor 问 `candidates`；队列决策在 `queueing` | `130` `81` `51` `59` `129` |
| 扫描（plan / run / 次序） | `server/src/services/scan-plan.ts`、`scan-run.ts`、`scheduler.ts` | 游标唯一 owner 在 `scan-plan`；scan 次序由 `scan-run` 三层保证 | `83` `93-scan-run` `123-scan-order` `54` `44` `40` `38` `36` `05` `39` `32-missing-episode-governance` |
| 订阅行与子表 | `server/src/services/subscriptions.ts` | 订阅行与 include/exclude/fallback 子表唯一 owner；写入口是意图 | `121` `128` `50` `03` `04` `05` `17` `27` `36` `40` `44` `54` |
| 覆盖 / 完结 / 追剧进度 | `server/src/services/coverage.ts`、`server/src/services/drama-progress.ts` | 可用性口径用 `availability` 显式表达；grid/进度口径见 ADR-0010 | `17` `20` `28` `37` `45` `53` `94` `95-progress-owner` |
| 存储 / 归档 / 对账 | `server/src/services/archive.ts`、`reconcile.ts`、`media-merge.ts`、`backup.ts` | 发布判定在 `publication`；磁盘分类在 `media-files`；备份/恢复独立 | `06` `07` `31-storage-free-bytes` `33-json-compression` `09` `70-media-merge` `79` |
| settings 公开 wire | `shared/wire.ts`（`WireSettingsResponse` / `WIRE_SETTINGS_RESPONSE_KEYS`）+ `server/src/services/settings.ts`（`publicSettingsResponse`） | 公开字段集与 key 守卫唯一；`workerConcurrency`/`webhookSecret` 不外发 | `151` `93-wire-contract` `131-web-decode` `142` `11` |
| 密钥封装 / webhook 配置 | `server/src/services/secret-envelope.ts`、`webhook-config.ts`、`notify/webhook.ts`、`qq/credentials.ts` | `v1:iv:tag:ciphertext` 信封两 scope 共用；URL/事件/密文归一化单一 owner；webhook 不 import qq | `145-secret-envelope` `142` `11` `32-alerts` `14` `21` |
| 告警 / 通知 | `server/src/services/alerts.ts`、`notify/webhook.ts`、`daily-report.ts` | 告警队列/去重/小时上限在 alerts；webhook fire-and-forget | `32-alerts` `88-final-reply` `89-active-message` `142` |
| QQ 指令 / 绑定 / watch | `server/src/services/qq/**`（`watch-plan.ts` / `workflow.ts` / `bind.ts` / `official.ts` / `active-message.ts`） | plan/execute seam；最终回复恰好一次（ADR-0002）；`candidateStats` 用可用 gate | `15` `21` `32-qq-reliability` `35` `43` `50` `51` `52` `84` `112` `113-bot-fallback-queue` |
| matcher / metadata / 分辨率 | `server/src/services/matcher.ts`、`metadata/**`、`resolution.ts`、`match-context.ts` | 解析/匹配/画质/体积判定唯一 | `55` `51` `03` `18` `28` `22` `23` `24` `26` `27` `29` `30-metadata-merge` |
| 值守（ops watchdog） | `server/src/services/watchdog/{rules,tick}.ts` | 规则纯函数 + 副作用在 tick；告警走 alerts | `100-watchdog-rules` `101-watchdog-store` `102-watchdog-tick` `103-watchdog-route` |
| Telegram 适配 / 自愈 | `server/src/adapters/playwright*.ts`、`playwright/web-state.ts`、`services/telegram*.ts`、`telegram-recovery.ts` | 页面 runtime 预置、失败分类；会话自愈 | `02` `10` `12` `124` `125` `126-adapter-failure-table` `135` |
| 开发任务（job） | `server/src/services/dev/**` | 与下载 task 无关；策略/沙箱/自动合并 | `65` `66` `67-dev-runner` `68-dev-git` `69-dev-policy` `70-dev-sandbox` `74` `75` `86` |

## 2. 前端 / shared owner module

| 概念 / interface | owner module（入口符号） | 不变量 / 说明 | 最小测试集合 |
| --- | --- | --- | --- |
| 候选审核会话 | `web/src/candidate-review.ts`（`createCandidateReviewSession`）；`web/src/candidate-paging.ts`（`nextCandidateWindow`） | 窗口规则唯一来源；当前页+三态计数同快照；过期响应保护；确认/排除后失效重读 | `57` `146` `131` |
| 任务列表加载窗口 | `web/src/task-list.ts`（`createTaskList`） | 首载/加载更多/实时重读合并、generation 竞态守卫、分组/排序/进度/tab 计数 | `145-task-list-window` `34` |
| 小体积阻断流程 | `web/src/size-blocked.ts`（`createSizeBlockedSession`） | 扫描行与 409 `size_floor` 归一化；顺序强制下载/部分失败/提示生命周期 | `147` `59` |
| 库体检读协议 | `web/src/inventory-protocol.ts`（`createInventoryProtocol`） | 问题页分页/代次；扫描循环 `offset += checked`；扫描成功失效 | `148` `131` `143` |
| 实时生命周期 | `web/src/live.ts` + `web/src/hooks.ts`（`nextLiveAction` / `useLiveData`） | 重读转移表唯一；重读不清数据 | `132-live-resource` |
| wire 解码 / shape 表 | `web/src/decode.ts`（`readObject` / `readList` / `readPage` + shape 表） | 载荷解码唯一入口；`api.ts` 只留端点表 | `131-web-decode` `93-wire-contract` `151` |
| 业务视图模型 | `web/src/drama-grid.ts`、`web/src/library-periods.ts`；进度 owner 是服务端 `server/src/services/drama-progress.ts` | 一集显示成什么、期合并、进度口径 | `133` `134` `95-progress-owner` |
| 设置 wire 形状 | `shared/wire.ts` → `web/src/types.ts` → `web/src/decode.ts` | `AppSettings = WireSettingsResponse`；`decodeSettings` 严格校验并接入 `api.getSettings` | `151` `131` `93-wire-contract` |

## 3. 共享契约 / 文档入口

| 文件 | 用途 |
| --- | --- |
| `GLOSSARY.md` | 领域词与 module 名；新增/删除 module 先改这里 |
| `docs/adr/` | 已定决策（0001–0010），不要重新讨论；冲突时先看摩擦是否值得重开 ADR |
| `docs/implementation/api-contract.md` | HTTP/wire 契约 |
| `docs/implementation/deepening-*.md` | 收深契约、写域、判定记录 |
| `docs/implementation/verification.md` | 每轮交付的提交链、命令结果、已知边界、证据路径 |
| `docs/implementation/module-map.md` | 本页：概念 → owner → 测试集合 |

## 4. 变更笔记模板（每片收尾追加到 `verification.md`）

```text
## <日期> <切片名>
- 新增 module / interface：
- 删除或收口的旧入口：
- 写域（文件）：
- 影响面 → 级别：S/M/L
- 权威命令与真实 pass/fail：
- 已接受边界 / 未覆盖：
- 证据路径：
```

## 5. 子代理 Context Pack 模板（派单必带）

```text
任务：<切片 id + 一句话目标>
必读：<contract §>；<module-map 行>；<候选/证据文件>；<owner module path:line 范围>
禁止：重读全仓、改白名单外文件、改文档、commit/push
写域：<文件清单>
必须保持：<不变量 1–3 条>
允许变化：<无 / 明确列出>
验收：tsc + <定向测试文件>；L 级才全量；build:web（web 改动）
证据：artifacts/e2e/<切片>/<runId>/ 或 artifacts/lead-acceptance/<runId>/
回报：改了什么 / 命令与真实 pass-fail / 遗留 / 需决策
```
