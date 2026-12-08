# 全链路性能提升：诊断、分批与验收

> 目标：`把各方面潜在的性能提升 100 倍`。
> 本文回答三件事：现有哪些**实测**瓶颈、能达到多少倍、怎么证明。

## 0. 结论先行

"100 倍"不能作为一个整体数字成立，它是**按维度**的。以下是验收后的实测值（前两列为同一个
`tools/perf/bench.mjs` harness 在同一份 DB 上跑出来的前后对比；单查询类为专项微基准）：

| 维度 | 改前（实测） | 改后（实测） | 倍数 |
| --- | --- | --- | --- |
| `GET /api/dramas/:id`（drama 6，含 14258 条候选） | 233.81 ms / 11 820 716 B | **1.55 ms / 4 091 B** | **151× 延迟**，−99.97% 体积 |
| `GET /api/dramas/:id`（drama 1） | 45.58 ms / 1 933 085 B | **3.09 ms / 6 249 B** | 14.7× |
| 详情端点 p50（harness，drama 1） | 62.95 ms | **5.69 ms** | **11.6×** |
| `maxUsableEpisode` 查询 | 4.98 ms | **0.006 ms** | **~1000×** |
| `usableCandidates` 查询 | 5.04 ms | **0.12 ms** | **~50×** |
| `wasAutoCompleted`（冷页缓存） | 15 804 ms | **91.7 ms** | **172×** |
| `sourceExhaustedForTarget` | 4.36 ms | **0.030 ms** | ~145× |
| 2000 行 events：逐条提交 vs 单事务（理论上限） | 8 683 ms（FULL）/ 714 ms（NORMAL） | **28.4 ms（FULL）/ 20.1 ms（NORMAL）** | 306–354× |
| 实际 ingest 2000 条（改动前后同一工作树 A/B） | 381.0 ms / 2000 次 WAL commit | **78.9 ms / 1 次 commit** | 4.83× |
| 其余 10 个读端点 p50（harness） | 5.44–9.77 ms | 2.03–5.95 ms | **1.5×–2.7×** |
| `GET /api/dramas/:id/candidates` p50 | 53.44 ms | 48.84 ms | 1.06×（结果集本身是成本） |
| 冷启动（spawn → health 200） | 869 ms（中位） | 888 ms | 持平（+0.8%，噪声内） |
| 首屏入口 chunk（br） | 78 312 B | **17 016 B** | −78.3% |
| 首屏 JS 总量（br） | 85 063 B | 83 318 B | −2.05% |
| 发版后回访首屏 JS（vendor 命中旧 URL） | 85 063 B | **23 722 B** | **−72.1%** |
| 首屏启动 API | 2 个串行 | 2 个并发 | 省 1 RTT |
| 首屏静态请求数 | 4 | 5 | +1（vendor，靠 modulepreload 并行） |

**因此不承诺"处处 100×"，也不接受把"代码搬家"说成性能提升。** 真实结论分三类：

1. **单查询级：50×–1000× 真实达成。** 靠补对索引（部分索引把 57 906 行历史排除在外）与去掉
   `SELECT *` 的宽行读取，不是靠缓存。
2. **写路径：4.8× 实测，理论上限 300×+。** 差距来自事务之外的匹配/解析开销，那部分不随提交次数
   变化。真正的杠杆是"500 条 → 1 次提交"，已经拿到。
3. **端到端 HTTP：1.5×–11.6×。** 天花板由 JSON 序列化与结果集体积决定，不由 SQL 决定。唯一突破
   天花板的办法是**少返回数据**（`/api/dramas/:id` 就是这么做才拿到 151×）。

前端必须单独说明：**入口 chunk 的 −78% 是"把 React 挪进可长期缓存的 vendor"，不是首屏变快**。
按"首屏 JS 总量"只降 2.05%，因为 React 19 运行时单独就有 **59 395 B br**（实测），已超过 45 KB
预算本身。所以"入口 <45KB"只能当**代码分割护栏**用，不能当性能指标；对外应公布的是
"排除 React 后 23 725 B"与"改版回访 −72%"。

## 1. 已确认的瓶颈（实测，非推测）

### 1.1 数据访问层

- `server/src/db/index.ts` 的 `all/get/run` **每次都 `prepare()`**，无缓存 → 同一 SQL 重复编译，
  单次多付 ~0.037ms。扫描/调度路径上这个开销被循环放大成数十万次。
- 只有 3 个 pragma：`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。
  **没有** `cache_size` / `mmap_size` / `temp_store` / `synchronous` / `wal_autocheckpoint`。
  库 51MB，默认页缓存 2MB ⇒ 大量 page miss，数据盘又慢（冷读 2314 行 `SELECT *` 4.7s）。
- `candidates` 58217 行，只有 3 个索引；`WHERE verdict = ?`、`WHERE message_key = ?` 均为全表扫描。

### 1.2 写路径

- `scan-run.ts::ingestCandidateMessages()` 在循环里**逐条** `INSERT ... ON CONFLICT`，
  整个函数**没有事务** ⇒ N 条附件 = N 次隐式事务 = N 次 WAL fsync。
- `events.ts::recordEvent()` 每条一次 prepare + 单条 INSERT，无事务；`events` 已 29390 行。
- 实测同一库上：2000 行单条无事务 742.2ms，单事务批量 34.7ms。

### 1.3 读路径

- 全项目 **174 处**"循环体内调 DB"，`services/catalog.ts` 20 处最多。
- `routes/library.ts::buildLibraryGroups()` 用 `Array.find()` 做 `season` / `episode` 归组，
  是 O(n²)；当前 141 行数据无感，但结构随数据量线性恶化。
- `CandidateRow` 注释自陈"四条读取路径都是 `SELECT *`"——在 58k 行宽表上是 9× 的浪费。

### 1.4 调度与 worker

- `workers/registry.ts::runTickOnce()` **串行** `for (const handler) await handler.run()`：
  scheduler 一次慢扫描会阻塞 download / media-merge / metadata / watchdog 全部 handler。
- `services/scheduler.ts::tickScheduler()` 串行 `for (const subscription) await runScan(...)`，
  `MAX_SUBSCRIPTIONS_PER_TICK = 5`。订阅数增长时吞吐线性下降。
- `DEFAULT_SCAN_LIMIT = 50`，适配器 `clampLimit` 上限 100 ⇒ 每页 round-trip 数是理论值的 2 倍。

### 1.5 前端

- 主 chunk 292KB raw / 78KB br，**无路由级 code splitting**，所有 page 打进主包。
- 源码 17k 行里 `DramaDetail.tsx` 1520 行、`decode.ts` 1020 行。

## 2. 分批

### 第 1 批（并行，进行中）

| 代理 | 范围 | 关键动作 |
| --- | --- | --- |
| `perf-baseline` | `tools/perf/**` | 建立可比基准 harness + 基线数字（不改业务代码） |
| `impl-db` | `server/src/db/index.ts`、`033_perf_indexes.sql` | statement LRU cache、PRAGMA 调优、按实测补索引 |
| `impl-ingest` | `scan-run.ts`、`events.ts`、`scheduler.ts` | 写路径事务化 + 批量事件 |
| `impl-api` | `routes/**`、`catalog/match-context/coverage/units` | 消除 N+1、窄化 SELECT、只读短缓存 |
| `impl-web` | `web/src/**`、`vite.config.ts` | 路由级 code splitting、首屏体积、列表渲染 |

**接缝契约定死**（避免并行冲突）：
- `db/index.ts` 四个导出签名**不变**：`all<T>(sql,...params)`、`get<T>`、`run`、`transaction<T>(fn)`。
  statement cache 对调用方透明；新增 `dbStats()` 仅用于诊断与测试。
- `shared/wire.ts` **任何人不得修改**（前端契约）。
- 各自的写入范围互斥，见各代理任务书。

### 第 2 批（第 1 批验收后）

1. **worker 循环解耦**：`runTickOnce` 的串行改为按 handler 独立节奏（慢 handler 不阻塞快 handler）。
2. **调度并发**：`tickScheduler` 的 per-subscription 扫描改为受限并发（受适配器单页约束），
   并把 `DEFAULT_SCAN_LIMIT` 提到 100 减少 round-trip。
3. **HTTP 层**：`/api/*` 的 JSON 序列化路径、`ETag`/`304`、keep-alive 复用。
4. **冷启动**：DB 预热（`PRAGMA optimize` 之外，考虑启动时预热热点页）。

## 3. 验收标准

每一批必须同时满足：

1. **正确性**：`npx tsc -p tsconfig.json --noEmit` 0 错误；相关测试集全绿（按 AGENTS.md §7.2 选集合，
   不做无理由全量）；`shared/wire.ts` 未改动。
2. **行为不变**：HTTP 返回 JSON 结构与优化前逐字段一致（用固定 fixture 比对）；
   candidates/events 行数与关键列在同样输入下一致。
3. **数字**：同一份基准 harness 在"优化前快照"与"优化后工作树"上各跑一次，
   产出 `artifacts/perf/baseline-*.json` 与 `artifacts/perf/after-*.json`，逐项对比。
   **没有前后两个 JSON 的项，不算完成。**
4. **可回滚**：每批一个 commit，只 `git add` 本批路径。

## 4. 不做的事（明确排除）

- 不换数据库（SQLite 是项目既定约束，理由见 `docs/nas-drama-system-plan.md` §7）。
- 不加缓存层/消息队列等新基础设施。
- 不为压测数字改动业务语义（例如放宽去重、跳过校验）。
- 不引入任何新依赖。

## 5. 风险

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| 事务化改变失败语义（整批回滚 vs 部分落库） | 扫描中途异常时已入库的候选消失 | 由 `impl-ingest` 论证调用方是否依赖部分成功；必要时改分块事务 |
| 新索引放大写成本 | ingest 变慢 | 每个索引必须附实测收益；写放大 > 读收益则不加 |
| 只读缓存读到旧数据 | 前端显示滞后 | TTL ≤ 2s 或写路径主动失效；测试读到旧数据则不加缓存 |
| code splitting 破坏路由 | 页面白屏 | 逐路由核对 lazy 包裹 + 构建后手工验证 |
| 并发扫描触发适配器单页互斥 | 扫描报错 | 第 2 批做并发时受 `assertBotChatIdle` 约束 |

## 6. P0 回归复盘：`mmap_size` 是负优化

第 1 批里 `db/index.ts` 的第一个版本加了 `PRAGMA mmap_size = 256MB`，理由是"读变指针解引用、省 syscall"。
**实测是灾难**，由两路独立测量同时抓到：

- `perf-baseline` 从冷启动侧：同库同条件，基线代码 964 ms vs 优化版 12 257 ms。
- 我在 `/tmp/regress` 用 reflink 冷副本二分：`initDb` 之后第一条 `SELECT FROM app_settings`（48 行）
  从 3 ms 变成 6062 ms，`events LIMIT 100` 从 90 ms 变成 9637 ms；逐 pragma 隔离后
  **只有 `mmap_size` 复现**（`cache_size` / `temp_store` / `synchronous` / `wal_autocheckpoint` / `analysis_limit` 全部无害）。

根因：本机是 btrfs（CoW）+ WAL。`mmap_size` 让 SQLite 绕过 `pread` 的预读缓冲改用 mmap，
缺页变成 4 KiB 随机读，CoW 上每次缺页还要走 extent 查找，而这盘冷读约 0.8 MB/s。
**结论：默认不设 `mmap_size`**；需要时用环境变量显式 opt-in，不做文件系统类型自动判断。

教训（写在这里防止重犯）：**pragma 调优必须在这台机器的真实库 + 冷页缓存上测首次读**，
热态基准看不出来——热态下 mmap 甚至可能略快。

### 运行期发现的第二个 P0：分页把排序树塞进事件循环

第 2 批上线后，独立验收在**正在运行的生产实例**上抓到 `GET /api/dramas/6/candidates?offset=14000`
耗时 **20 651 ms**（`logs/app.log` 有 `RES 200 20651ms`）。暖缓存下只有 142 ms，
所以在副本 + 暖缓存上做过的验收没能发现它。

根因链（三步，缺一不可）：
1. 分页查询的 WHERE 只有 `drama_id`，而三个 `drama_id` 前缀索引的第二列分别是
   `air_date` / `segment_base` / `source_id, episode_number`——**没有一个是 `id`**，
   所以 `ORDER BY id` 无法由索引满足。
2. 于是 SQLite `USE TEMP B-TREE FOR ORDER BY`，树里装的是 **26 列整行（含 `raw_text`）**，
   14 258 行 ≈ 25 MB。
3. 这块盘冷读约 0.8 MB/s ⇒ 20 秒。`OFFSET` 越大越糟，因为它让被跳过的行也必须物化。

修法（迁移 034 + 两段式查询）：
- `CREATE INDEX idx_candidates_drama_id ON candidates (drama_id, id)`——让 `ORDER BY id` 有序。
- **延迟回表**：内层只查 id（covering index，`USING COVERING INDEX ... ` 且无 temp b-tree），
  外层 `WHERE id IN (...)` 只回表 `limit` 次（1000 次而不是 15 000 次）。
- `offset` 上限 5000（超过 400，提示改用 `?afterId=`），新增 keyset 分页 `?afterId=`。

实测（物理副本 + `posix_fadvise(DONTNEED)` 冷读）：`offset=0` 310 → **195 ms**、
`offset=1150` 484 → **68 ms**、`offset=5000` 1 806 → **67 ms**（27×）、
`offset=14000` 2 027 ms → **HTTP 400 / 2 ms**。索引写成本 **+0.99 µs/行（+7.7%）**，
一页 50 个附件合计 +0.05 ms。

**同一个运行期验收还揭示了一条架构限制**：`node:sqlite` 是同步 API，一次同步段里的宽表扫描
会把整个事件循环占住——观测到一次 `curl /api/health` 客户端等 10.99 秒、而服务端日志是
`REQ → RES 200 1ms`（请求连 dispatch 都没轮到）。所以第 2 批的 per-slot worker 调度
**只解决 `await` 型阻塞**，不解决同步工作的耗时上限；心跳也跑在同一条事件循环上，
因此"心跳新鲜"不能证明"没有长同步段"。判据是 `responseTime` 与客户端实测耗时的差异。
这条已写进 `workers/registry.ts` 的注释。

**教训**：性能验收必须在"冷页缓存 + 真实实例"上跑过一次，暖缓存的副本会掩盖 IO 放大；
而且要在**边界参数**上测（`offset` 取最大值、过滤组合取极值），不能只测默认路径。

## 7. 状态

**第 1 批：完成并已推送**（`be654a9` 服务端 / `b4f5c70` 前端 / `264a2d3` 工具与文档）。
两个独立验收代理均判 PASS WITH CAVEATS、阻塞项 0；caveat 已逐条修掉后提交。

**第 2 批：验收中发现一处真实回归，正在修**（三个切片）：

| 切片 | 结果 |
| --- | --- |
| worker 独立调度 | 慢 handler 不再阻塞（300ms 场景 fast 4→19 次/秒，3000ms 场景 1→59）；`runTickOnce()` 经逐字节确认未改。验收纠正了"旧代码心跳会停"的错误论据；又补了 `scheduleSlot` 先 `clearTimeout` 的一行，把"每 slot 恒一条 timer 链"从 timing 巧合变成代码保证（去掉该行测试即挂：16 次/400ms vs 上限 10） |
| candidates 端点防护 | `/candidates` 默认 11 816 642 B / 249 ms → **773 862 B / 21 ms**（15×）；`?include=candidates` 11 820 716 B / 232 ms → **777 932 B / 21 ms**。两出口共用同一 clamp，逐元素相同；detail 的候选作用域从 `subscription_id` 统一为 `drama_id`（8 部剧差额全 0） |
| CSS 裁剪 + 按路由拆分 | 删 41 条真死规则；拆成 13 片；`/` 首屏 CSS br 11 236 → **7 319**（−34.9%）；全站合计 11 236 → 14 405（+28.2%，分片压缩流开销） |

### 回归复盘：CSS 拆分破坏了移动端层叠顺序

验收代理在**移动 390×844** 下抓到两处真实渲染回归（桌面 1440 全等，测不出来）：

1. `.synopsis-toggle` / `.qq-replies-toggle` 的 `min-height` **44px → 32px**（≤900px）。原因：`@media(max-width:900px)` 的覆盖留在入口 CSS（先加载），基规则被搬进页面 CSS（后加载）⇒ 基规则赢，覆盖失效。
2. `.drama-progress-label` / `.drama-archived` 的 `font-size` **13px → 11px**（≤560px）。原因：HEAD 里那条 `≤560px { 11px }` 排在基规则**之前**，本来就是死规则；搬进 `library.css` 后排到基规则之后，死规则复活。

教训：**"只移动不改值"不足以保证等价**——CSS 是层叠的，位置本身就是语义。拆分后跨文件的加载顺序（入口 → 页面）会反转原先同文件内的顺序。修法与固化检查见 `tools/perf/cascade-check.mjs`（按实际加载顺序重建 `(媒体条件, 选择器, 属性)` 的胜者，两侧不一致即报错）。

第 2 批之后仍未处理（需要产品决策，不在性能切片内）：

- **数据保留策略**：`candidates` 58 217 行里 57 875 行是 `verdict='excluded'` 的历史（表 25 MB，
  占库一半）。索引已让热路径不再扫它，但冷启动仍要读满页 —— 根治只能靠按时间归档/清理。
- `POST /api/dramas/:id/preview` 仍是无上限出口（返回 `listCandidatesBySubscription` 全量）。
- `MAX_TASKS=1000` 展开后约 36k DOM / 93 ms long task：当前真实数据 157 条，不紧急。
- 长链路：Telegram 页面 round-trip（`DEFAULT_SCAN_LIMIT=50`，上限 100）。
- 死端点审计（88 路由 → 8 个 UI 不用）里 A 组仅 `POST /api/_test/mock/reset`，B 组
  `POST /api/storage/check` 与 `/api/settings/storage/check` 重复，可收敛。

本文件随验收结果更新，不写未发生的结论。
