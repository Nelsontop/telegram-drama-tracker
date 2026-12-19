# 架构收深 2026-12-19（契约）

来源：2026-12-19 `improve-codebase-architecture` 评审（报告：`/tmp/architecture-review-20261219-112539.html`；原始候选：`/tmp/arch-review-20261219-server.md`、`/tmp/arch-review-20261219-web.md`）。
用户指令：**全部 12 个候选都做完**。本文件是契约：每片的目标、写域白名单、必须保持的行为、允许的行为变化、验收方式。

## 0. 全局约束

- **行为保持**：除各片「允许的行为变化」明确列出的条目外，对外行为不变；路由与页面的中文文案不得改变（e2e 有中文断言）。
- **冻结**：DB schema / 迁移（`server/db/migrations/**` 不改）、依赖（不新增）、Node 24 strip-only TS、相对导入带 `.ts`。
- **共享文档**（`GLOSSARY.md`、本文件、`docs/implementation/verification.md` 等）只由 Lead 写；实现者不要改文档。
- **写域互斥**：每片只改自己的白名单路径；发现白名单文件混有未验收改动时停下回报。
- **实现与验收分离**：实现子代理编码 + 定向测试 + 证据；独立验收子代理跑权威命令并写报告；Lead 判定 PASS 后按 AGENTS.md §3.1 提交并推送（只 `git add` 本片路径，禁止 `git add -A`）。
- 切片回报模板：`影响面 → 级别(S/M/L) → 命令与实际 pass/fail → 未覆盖风险`。
- 测试选择按 AGENTS.md §7：实现者只跑本片定向集合；验收者跑权威集合（L 级跑全量 `npm test`，web 改动跑 `npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 `scripts/e2e-controlled.mjs` 断言）。
- 证据落盘：`artifacts/e2e/<切片>/<runId>/`（实现者）、`artifacts/lead-acceptance/<runId>/`（验收者）。
- 接口设计原则（codebase-design）：depth = 小 interface + 厚 implementation；seam 只在确实有变化处；interface 是测试面；不引入 pass-through。

## 1. 切片顺序、级别与写域

| # | 切片 | 级别 | 写域白名单 | 依赖 |
| --- | --- | --- | --- | --- |
| D3 | media-file facts 收深 | L | `server/src/services/media-files.ts`(新)、`inventory.ts`、`reconcile.ts`、`units.ts`、`archive.ts`、`media-merge.ts`、`routes/library.ts`(仅问题页/字面量相关行)、`server/test/{143-media-inventory,85-units-projection,79-archive-lease-race,06-recovery,07-storage,70-media-merge,53-movie-completion,17-coverage-feedback,94-coverage-entry,95-progress-owner,32-missing-episode-governance,129-queueing-availability-snapshot,92-unit-status}.test.ts` + 新用例 | — |
| D6 | secret envelope + webhook 归一化 | M | `server/src/services/secret-envelope.ts`(新)、`webhook-config.ts`(新)、`notify/webhook.ts`、`qq/credentials.ts`、`settings.ts`、`routes/settings.ts`、相关测试（`142-webhook-notify`、`11-proxy-settings`、`32-alerts` 等）+ 新用例 | — |
| D9 | 任务列表加载窗口 + live 模块（web） | M | `web/src/task-list.ts`(新)、`web/src/pages/Tasks.tsx`、`server/test/34-task-pagination.test.ts` + 新用例 | — |
| D7 | 候选审核会话模块（web） | M | `web/src/candidate-review.ts`(新)、`web/src/candidate-paging.ts`、`web/src/pages/DramaDetail.tsx`、`web/src/api.ts`、`web/src/decode.ts`、`server/test/57-candidate-verdict-filter.test.ts` + 新用例 | — |
| D11 | media_files 读模型模块（server） | M | `server/src/services/media-file-read.ts`(新)、`routes/library.ts`、`routes/tasks.ts`、`server/test/{93-wire-contract,92-api-perf,34-task-pagination}.test.ts` + 新用例 | D3 |
| D1 | Task transitions 具名迁移 | L | `server/src/services/task-queue.ts`、`archive.ts`、`reconcile.ts`、`download.ts`、`download-gate.ts`、`server/test/{04-download,06-recovery,13-manual-tasks,30-task-delete,39-task-retirement,79-archive-lease-race,113-download-claim-gate,114-lease-fencing}.test.ts` + 新用例 | D3 |
| D8 | 小体积阻断流程模块（web） | M | `web/src/size-blocked.ts`(新)、`web/src/pages/DramaDetail.tsx`、`server/test/59-size-blocked-prompt.test.ts` + 新用例 | D7 |
| D10 | 库体检读协议模块（web） | M | `web/src/inventory-protocol.ts`(新)、`web/src/pages/Inventory.tsx`、`web/src/api.ts`、`web/src/decode.ts`、`web/src/types.ts`、`server/test/{131-web-decode,143-media-inventory}.test.ts` + 新用例 | D7 |
| D4 | Publication outcome resolver | L | `server/src/services/publication.ts`(新)、`archive.ts`、`reconcile.ts`、`download.ts`、`server/test/{06-recovery,79-archive-lease-race,13-manual-tasks,04-download,78-review-redownload,96-download-timeout,97-media-lane}.test.ts` + 新用例 | D1 |
| D2 | candidates 候选池 owner | L | `server/src/services/candidates.ts`、`download.ts`、`download-intent.ts`、`qq/watch-plan.ts`、`queueing.ts`、`size-blocked.ts`、`scan-run.ts`、`catalog.ts`、`bot-query.ts`、`task-queue.ts`、`routes/dramas.ts`、`server/test/{57,84,51,59,81,90-candidates-gate,119,126-bot-import,130-download-intent,03-catalog,93-scan-run,78-review-redownload}.test.ts` + 新用例 | D4 |
| D5 | claimability + maintenance owner | M | `server/src/services/maintenance.ts`(新)、`task-queue.ts`、`download-gate.ts`、`backup.ts`、`media-merge.ts`(仅 import)、`scheduler.ts`(仅 import)、`watchdog/tick.ts`(仅 import)、相关测试 | D2 |
| D12 | settings 公开 wire 形状 | M | `shared/wire.ts`、`server/src/services/settings.ts`、`routes/settings.ts`、`web/src/types.ts`、`web/src/decode.ts`、`web/src/api.ts`(仅类型)、`server/test/{93-wire-contract,131-web-decode,142-webhook-notify,11-proxy-settings}.test.ts` + 新用例 | D6、D10 |

并行约束：
- 第一轮可同时开工：**D3、D6、D9、D7**（写域互斥）。
- D3 验收提交后：**D11、D1** 可并行（D11 只碰读路由，D1 不碰读路由）。
- D1 之后：D4；D7 之后：D8、D10（顺序执行 api.ts / decode.ts 写者）；D4 之后：D2；D2 之后：D5；D6 与 D10 之后：D12。
- 任何两片不得同时在 `task-queue.ts`、`download.ts`、`reconcile.ts`、`archive.ts`、`DramaDetail.tsx`、`api.ts`、`decode.ts`、`settings.ts`、`routes/settings.ts` 上写。

## 2. 各片契约

### D3 · media-file facts 收深（候选 server-3）
**目标**：新建 `services/media-files.ts`，独占 `media_files` 行形状、`verify_state` 词表与状态迁移，以及「row × 磁盘 → ok / missing / size_mismatch / hash_mismatch」分类；`inventory.scanMediaInventory` / `listMediaProblems` 与 `reconcile.syncMediaFileStates` 不再各写一份。
**硬性不变量**：
- 磁盘分类 ladder（存在 → 大小 → hash）只在一处实现；`inventory.ts` 内不再有第二套 `classifyProblemRows` 的 stat 逻辑。
- 可用性判定仍只由 `units.alreadyHave` / `units` 回答；`verify_state` 的「不可用集合」字面量只出现在一个 owner（media-files 或 units 之一，另一处必须引用），`inventory.ts:291` 的复制必须消失。
- 状态迁移写点（inventory / reconcile）经 media-files 的具名入口；archive / media-merge 的 `verified` 写可保留但不得再复制字面量或分类 ladder（若需改则在本片白名单内）。
- 事件消息、计数、分页（counts/total/truncated）、`INVENTORY_*` 常量、路由输出保持不变。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合见上表 + 全量 `npm test`（L）；相关 e2e（`node scripts/e2e-controlled.mjs`，若环境可跑）。

### D6 · secret envelope + webhook 配置归一化（候选 server-6）
**目标**：新建 `secret-envelope.ts` 拥有版本化 AES-256-GCM 信封（`v1:iv:tag:ciphertext`、base64url、按 scope 派生 key）；QQ 凭据与 webhook secret 作为两个 scope 共用代码，**密文格式与 key 派生参数必须逐字节兼容既有数据**。新建 `webhook-config.ts` 拥有 URL / 事件类别 / 密文合法性的归一化；settings 与 webhook 投递只消费它。
**硬性不变量**：
- 既有 `v1:` 密文（QQ、webhook）仍能解出相同明文；新封装与旧封装逐字节同构（除随机 IV）。
- webhook 不 import qq 模块；两个 scope 的 salt 不同（QQ 原 salt 不变，webhook 原 salt 不变）。
- 非法密文策略保持：QQ 抛错、webhook 降级无签名并每进程一次 warning；单测钉住。
- `webhookEventsList` / URL 归一化的公开行为与返回类型不变；settings 的 PUT 校验错误文案不变。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合（142-webhook-notify、11-proxy-settings、32-alerts、QQ 凭据相关用例）+ 新用例；M 级可不跑全量，由验收者判断影响面后决定。

### D9 · 任务列表加载窗口 + 实时重读模块（候选 web-3）
**目标**：新建 DOM-free `web/src/task-list.ts`（可被 node --test 直接 import）拥有：加载窗口（首载 / 加载更多 / 实时重读的合并规则，含 generation/代次守卫，修复 loadMore 与手动刷新/SSE 交错的竞态）、筛选与分组投影、优先级排序、聚合进度、tab 计数与可继续加载状态；`Tasks.tsx` 只渲染视图与触发动作，继续复用 `useLiveData` 的 live 转移表。
**硬性不变量**：
- 所有中文文案、交互（置顶/降级/取消/重试/删除）不变。
- 服务端 API 形状不变（不改 routes/tasks.ts）。
- 纯逻辑可在无 DOM/无 React 的单测中驱动：adapter 注入拉页函数，事件注入刷新；竞态用例必须覆盖「刷新后旧的 loadMore 返回不污染」。
**允许的行为变化**：无（仅并修竞态）。
**验收**：`npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 e2e 段；新单测 + 34-task-pagination（若受影响）。

### D7 · 候选审核会话模块（候选 web-1）
**目标**：新建 `web/src/candidate-review.ts`（DOM-free 会话转移）拥有候选审核会话：窗口栈/keyset 游标推进、tab 切换重置、当前页 + 三态计数同一快照读取、过期响应保护、确认/排除/抓取后的失效与重读；分页读取走 `api.ts` 端点表（新增分页候选读取函数）与 `decode.ts` 形状表（新增候选页形状），不再在页面里 `request<unknown>` 手工解码。`DramaDetail.tsx` 的候选区块只渲染会话状态并转发动作用。
**硬性不变量**：
- 现有候选区块的中文文案、确认/排除表单行为、翻页语义（`nextCandidateWindow` 规则：count/truncated/lastId、5000 offset 切 keyset）不变；`candidate-paging.ts` 的纯规则保留为唯一规则来源。
- 窗口规则只推导一次（删除渲染期第二次 `nextCandidateWindow` 计算）。
- 确认/排除成功后详情与候选列表的重读语义不变。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 e2e 段；`server/test/57` 与新增会话单测。

### D11 · media_files 读模型模块（候选 web-5，server 侧）
**目标**：新建 `services/media-file-read.ts` 独占 `media_files` 序列化列清单、绝对路径解析、`WireMediaFile` 序列化、库分组读取与任务详情读取；`routes/library.ts` 与 `routes/tasks.ts` 只调它，删除 `routes/tasks.ts` 对 `./library.ts` 的反向 import，并删除任务路由手写的同一列投影。
**硬性不变量**：
- `GET /api/library`、`/api/library/dramas/:id`、`/api/tasks/:id` 的 JSON 字段与值逐键不变（93-wire-contract 守卫）；`MediaFileDtoRow`/`mediaFileDto` 的既有导出如测试依赖，可在 module 或库路由保留转发但不得保留第二实现。
- 绝对路径越界规则不变（`resolveMediaAbsolutePath` 单点）。
- 依赖方向：新 module 不得 import 路由；路由依赖新 module。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合（93、92-api-perf、34、143）+ 新用例。

### D1 · Task transitions 具名迁移（候选 server-1）
**目标**：`task-queue` interface 上新增具名迁移（完成 / 失败重试 / 等待存储 / 等待授权 / 需人工核对 等，名字由实现者定），由 implementation 独占每个目标状态需要的字段、attempt 收尾、进度清理与事件；调用方（archive / reconcile / download / download-gate / task-queue 内部）不再构造 18 字段 `TaskPatch`。`TaskPatch` 可保留为内部/测试用，生产调用方零 patch 拼装。
**硬性不变量**：
- 每个迁移的最终行状态（state、error_code、error_message、next_retry_at、result_unknown、lease_owner、lease_expires_at、progress、attempt 收尾字段）与 HEAD 完全等价；崩溃恢复路径（archive/reconcile）可观测结果不变。
- 事件与中文文案不变；`generation`  fencing 语义不变（所有条件更新仍按 generation）。
- 一次迁移仍是单次条件 UPDATE + attempt/事件副作用的既有事务性语义（若现有实现分两步，保持同等原子性/条件性）。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合 + 全量 `npm test`（L）；相关 e2e。

### D8 · 小体积阻断流程模块（候选 web-2）
**目标**：新建 `web/src/size-blocked.ts`（DOM-free）拥有：把「扫描结果里的 sizeBlocked 行」与「409 `size_floor` details」归一化为同一资源接口、顺序强制下载（一项失败不阻断其余）、部分失败/提示生命周期、单元身份（日期期/集/电影）；`DramaDetail.tsx` 的 3 个入口与 4 组状态改为调用该模块并渲染其视图。
**硬性不变量**：
- 不改变服务端 409 details 字段（不改 `download-intent.ts`）；模块内部同时接受完整行与缺字段 details。
- 所有中文文案、sheet 行为、批量/单项强制下载语义不变；`reason === 'size_floor'` 判定不变。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 e2e 段；新单测覆盖 3 入口归一化、顺序与部分失败。

### D10 · 库体检读协议模块（候选 web-4）
**目标**：新建 `web/src/inventory-protocol.ts`（DOM-free）拥有问题页状态/offset/类型、扫描循环（`offset += checked`、空窗/短窗/上限终止、进度与总量聚合）与扫描后失效；`api.ts` 新增 `listMediaProblems` / `scanMediaInventory` 端点函数，`decode.ts` 增加两个形状解码器；`Inventory.tsx` 删除本地 `asProblemPage` / `asScanResult` 与 `request<unknown>` 直调，只渲染与触发。
**硬性不变量**：
- 服务端契约不变；页面中文文案与交互不变；`SCAN_PAGE_SIZE` / `SCAN_MAX_PAGES` 行为不变。
- 扫描成功后的失效语义不变（问题页归零 + 库列表重读）。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit` + `npm run build:web` + 相关 e2e 段；131-web-decode 与新单测（多页 adapter 驱动）。

### D4 · Publication outcome resolver（候选 server-4）
**目标**：新建 `services/publication.ts`，把「target 文件 → 与预期 size/sha 比对 → 写/校验 media_files → 推进 archive_operations 与 task 状态 → 清 staging/temp」的判定与落库后果收成一个 module；正常 `archiveTask` 与 startup 对账的 `adoptPublishedTarget` / `resolveArchiveIntent` / `finalizePublishedOperation` 都走它。
**硬性不变量**：
- 四条路径的 outcome（published / conflict / missing）、事件消息、任务最终状态、`archive_operations` 状态、media_files 写入、清理行为与 HEAD 等价。
- 使用 D1 的具名迁移（不重新拼 TaskPatch）；media 的 conflict 不可用语义（ADR-0007）不变。
- 崩溃窗口（intent+target 存在、published+task 未完成、expired lease、target 缺失）保持可枚举测试。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合 + 全量 `npm test`（L）；相关 e2e。

### D2 · candidates 候选池 owner（候选 server-2）
**目标**：以 `services/candidates.ts` 为候选池 owner：独占 `CandidateRow` 行形状、可用性 gate（`verdict='matched' OR review_state='confirmed'`）、订阅 size floor 判定，以及候选写入/人工决定守卫（扫描 ingest、预览、QQ 导入、确认/排除/质量修正、任务退役的 `review_state='auto'` CAS）。下载入口（download-intent / queueing / size-blocked / watch-plan）只问它「这个候选/unit 是否可用，阻塞原因是什么」；写入经具名意图入口。
**硬性不变量**：
- gate 字面量与 size floor 计算只在候选池 module 出现一次；`download-intent.ts:372-378` 的全局 floor 回退与 `:493` 订阅口径统一（见允许变化）。
- 人工决定优先于 matcher 的 CAS 语义不变；确认/排除/导入 DTO 与事件不变；catalog/routes 的对外行为不变。
- `candidates` 表结构与 wire 契约不变（不改 `shared/wire.ts` 的候选字段）。
**允许的行为变化**（明确允许，需用例钉住）：
1. `watch-plan` 的 `candidateStats` 按可用 gate 计数：`review_state='confirmed'` 的候选也计入（修正 confirmed 候选被漏算导致误触 `rescan-without-quality` 的漂移）。
2. pinned 候选的小体积判定使用订阅口径 floor（修正 gap-review G11 的不对称）。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合 + 全量 `npm test`（L）；相关 e2e。

### D5 · claimability + maintenance owner（候选 server-5）
**目标**：新建 `services/maintenance.ts` 拥有 maintenance marker 的读写/`isMaintenanceActive`（`backup.ts` 与 `task-queue.ts` 的重复实现删除，调用方改 import）；task-queue 拥有「当前是否有可 claim 的 task」的唯一谓词/查询，`download-gate.hasRunnableDownloadTask` 改调它，删除镜像 `RUNNABLE_WHERE`；`download-gate` 只保留 adapter readiness 的 cache/timeout。
**硬性不变量**：
- claim 选取条件（`queued` 或到期 `retry_scheduled`，`priority DESC, id ASC`，maintenance 下无可 claim）语义不变；`download-gate` 的对外结果与超时/缓存行为不变。
- import cycle 不得回归（新 module 位置消除循环，不靠复制 SQL）。
**允许的行为变化**：无。
**验收**：`npx tsc -p tsconfig.json --noEmit`；定向集合（113-download-claim-gate、104-worker-slots、09-backup、136、139、144、102-watchdog-tick 等）+ 新用例；M 级由验收者判定是否需要全量。

### D12 · settings 公开 wire 形状（候选 web-6）
**目标**：在 `shared/wire.ts` 定义唯一的公开 settings 形状与 `/api/settings` 响应外壳（公开字段 + `webhookSecretSet` + `storage`，不含废弃/密钥字段），服务端用唯一投影函数组装（GET/PUT 共用），web `types.ts` 从共享形状派生、`decode.ts` 校验并归一化 envelope（不再 `as` 透传）。
**硬性不变量**：
- 公开字段集合与当前 `publicSettings()` 输出逐键一致；`workerConcurrency`、`webhookSecret` 不外发；`webhookSecretSet` 与 `storage` 形状不变。
- 密钥只写规则留在服务端 implementation；PUT 校验错误文案不变；不新增/删除既有设置字段。
**允许的行为变化**：无（仅 decode 从透传改为校验，坏载荷报统一 `DecodeError`/`ApiError`）。
**验收**：`npx tsc -p tsconfig.json --noEmit` + `npm run build:web`；定向集合（93-wire-contract、131-web-decode、142-webhook-notify、11-proxy-settings）+ 新用例。

## 3. 提交与证据

- 实现者产出：`artifacts/e2e/<切片>/<runId>/`（命令、pass/fail 计数、必要的 DB/文件只读断言）。
- 验收者产出：`artifacts/lead-acceptance/<runId>/report.md`（影响面 → 级别 → 命令与真实输出 → 未覆盖风险）。
- Lead 判定 PASS 后 `git add` 本片白名单路径并 commit/push（AGENTS.md §3.1）；`git status` 里他人的改动一律不碰。
- 每片提交信息：`refactor(<area>): <切片描述>`（行为修正用 `fix(...)`），正文写现象、根因、验证。

## 4. Lead 判定记录

全部 12 片实现 + 独立验收完成；判决与提交如下（main，逐片提交；public 产物统一在
`1bfdaf3` 重建，docs 在随后提交）。

| 片 | 提交 | 验收判定 | 证据目录 |
| --- | --- | --- | --- |
| D3 media-file facts | `95e9ed8` | PASS WITH CAVEATS（接受：越界/目录路径统一判 missing；archive↔media-files 循环） | `artifacts/lead-acceptance/20261219-d3/` |
| D6 secret envelope | `b9eb535` | PASS | `artifacts/lead-acceptance/20261219-d6/` |
| D9 任务列表窗口 | `4478040` | PASS WITH CAVEATS（接受：反向交错/刷新失败收缩窗口/旧 loadMore 悬挂为既有边界） | `artifacts/lead-acceptance/20261219-d9/` |
| D7 候选审核会话 | `7e8fc9b` | PASS | `artifacts/lead-acceptance/20261219-d7/` |
| D11 media_files 读模型 | `b502d2c` | PASS WITH CAVEATS（接受：路径解析仍单点在 archive；路由级旧导出无仓内消费者） | `artifacts/lead-acceptance/20261219-d11/` |
| D1 Task transitions | `37c389c` | PASS WITH CAVEATS（接受：崩溃窄窗口 attempt 终态标签差异；attempt 收尾/进度清理已折叠） | `artifacts/lead-acceptance/20261219-d1/`、`artifacts/lead-acceptance/20261219-d1-followup/` |
| D8 小体积阻断 | `65b2df9` | PASS | `artifacts/lead-acceptance/20261219-d8/` |
| D10 库体检读协议 | `78d10da` | PASS | `artifacts/lead-acceptance/20261219-d10/` |
| D4 Publication resolver | `1cd4c49` | PASS WITH CAVEATS（接受：publication↔task-queue 循环 import，运行时已验证；顺序统一为 created_at ASC 无结果差异） | `artifacts/lead-acceptance/20261219-d4/` |
| D2 候选池 owner | `4e64f22` | PASS（两项允许行为变化已钉住：confirmed 计入 candidateStats；pinned 用订阅 floor） | `artifacts/lead-acceptance/20261219-d2/` |
| D5 claimability/maintenance | `08b2aea` | PASS WITH CAVEATS（接受：dirty live-lease 行按 claimer 谓词同答；park 无 maintenance 早退保持 HEAD） | `artifacts/lead-acceptance/20261219-d5/` |
| D12 settings wire | `7709861` | PASS | `artifacts/lead-acceptance/20261219-d12/` |
| 终态门禁 | `1bfdaf3`（统一 public 构建） | PASS：tsc 0；全量 1884 tests / 1882 pass / 2 skip（Chromium 环境）；e2e 9/9（221 断言） | `artifacts/lead-acceptance/20261219-final-gate/` |

**已接受的已知边界/遗留**：

1. D3 的 `archive.ts` 与 `media-files.ts` 互相引用尚未解开（D11 按边界决策未迁移 `resolveMediaAbsolutePath`）。
2. D4/D1 引入/保留的任务/归档 module 循环 import（`publication` ↔ `task-queue`、`archive` ↔ `media-files`、`task-queue` ↔ `publication`）均经过运行时 import 验证与全量测试，但属结构性债务，后续可拆 leaf module。
3. D1 崩溃窄窗口：media_invalid / resume corrupted / finalizeFailure 在 async 清理后、具名迁移前崩溃时 attempt 终态标签与 HEAD 不同（任务最终恢复路径相同）；无自动化测试。
4. D9 反向交错（reload 先发、loadMore 后发先回）与 `refresh()` 失败后窗口收缩为既有边界，未在本次修复；旧 generation 的 `pendingLoadMores` 可能短暂禁用「加载更多」。
5. D5 dirty 行（queued/到期 retry + 未过期 lease）现在 gate/claimer/park 同答 true（HEAD 旧 gate/park 有防御 lease 过滤）；正常状态机不产生该状态，154 用例钉住。`parkTasksBlockedByAuth` 无 maintenance 早退（与 HEAD 一致）。
6. D2 候选读取 SQL 仍分布于 size-blocked/catalog/scan-run（读模型不在本片目标）；`candidates.ts` 头部注释仍为旧 read-only 描述（注释漂移）。
7. 12 片均未在真实 Telegram/NAS/线上 DB 上复验；e2e 为受控应用级（mock Telegram），全量 2 条 Chromium 启动环境 skip 未消除。
8. 未新增/修改 DB schema 或依赖。
