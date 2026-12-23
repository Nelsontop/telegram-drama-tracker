# 综艺「多段视频」支持（seg1/seg2/seg3）实施契约

> **2026-12-20 变更（merge-staging，已验收）**：§11 的原流程是分段先归档到
> `mediaDir` 再在 `mediaDir` 合并。现行行为：会被合并的多段综艺（variety +
> matched/confirmed 候选 distinct segment > 1）各分段先留在 `downloadsDir` 的
> `.merge-staging/`（`media_files.path = '@staging/<media-relative target>'`），
> 仍计入内部 `units`/coverage 防重下；用户可见的库/任务 media/卡片进度/日报/首页/
> QQ 最近入库读取过滤暂存行。合并 worker 的 ffmpeg list/临时输出只在
> `downloadsDir/.merge-staging/.work`，全部校验通过后才独占发布（首次）/原子替换
> （append，跨卷先隐藏副本校验）到 `mediaDir` canonical，并在 merged 行落库后清理
> 分段。单段综艺/TV/movie 仍直接归档到 `mediaDir`；已有旧分段/合并行（legacy）继续
> 兼容。详见 `verification.md` 2026-12-20「merge-staging」节。

状态：**已验收（PASS，2026-11-07）**——全量 819/819、tsc 0、build:web 0；
分段独立场景 25/25，合并独立场景 48/48（含崩溃恢复与多分组守卫）。
验收记录见 `docs/implementation/verification.md` §34/§35，证据
`artifacts/lead-acceptance/20261107T030000Z/`、`20261106T204538Z/`、`20261106T210228Z/`。
前置：`docs/implementation/variety-date-mode-plan.md`（日期命名 + 上/下）、`docs/implementation/verification.md` §23。

## 1. 问题与真实证据

真实频道把一期综艺（含上/下）再切成 **3 个独立视频消息**，每条消息一个附件：

```
《后会友期》20261105期下 #4K #后会友期 #综艺
  后2026_11_05_第4期（下）_4K_00_00_00_000_00_24_52_808_seg1.mp4   2,614,957,719 B
（空正文）
  后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg2.mp4   2,976,463,792 B
（空正文）
  后2026_11_05_第4期（下）_4K_00_53_27_321_01_22_38_784_seg3.mp4   3,089,123,156 B
```

（证据：`artifacts/e2e/variety-date/real-search/20261105T162122Z/scan-latest.json`）

现状：

- seg1 消息带完整正文，能过剧名/包含词门禁 → `matched`；
- seg2/seg3 是**空正文续传消息**，文件名只有 `第4期（下）`/时间码/`segN`，**不含剧名** →
  被标题门禁判为 `excluded`，只有 seg1 进入候选/任务；
- 因此一期只下载 1/3，用户看到「分成 3 个视频，实际只下载了一个」。

同类真实形态：

- 2 段：`第3期（上）…_seg1.mp4` + `…_seg2.mp4`（20261029 上）；
- 无日期期号形态：`第1期：再见朋友！出发前采_…_seg1/2.mp4`（20261022 期1），
  正文给出 `20261022期1`，附件名只有 `第1期`，续传消息正文为空。

## 2. 目标与非目标

### 2.1 目标

1. 同一「期单元」（日期 + 上/下，或期号）的 `seg1/seg2/seg3` 全部进入候选并分别建任务、分别下载、分别归档；
2. 一期是否「已入库」按**所有已观测分段都已归档**判定；缺任一段即仍为缺期，自动补下；
3. 幂等：重复扫描不重复建任务；已下载的分段不重下；
4. 现有单段资源、TV、movie、日期/期号两种综艺模式行为不变；
5. 修复历史数据：已经存为 `excluded` 的 seg2/seg3 候选，不依赖重新扫描到那条消息，也能被重新关联并补下。

### 2.2 非目标（本切片不做）

- **不合并/转码**分段视频；每段作为独立文件归档（用户要的是 3 个视频都下载）。
- 不支持 `20261022期1/期2` 这类「期N 槽位」（现有已知边界：会与同一日期单元合并）；
  本切片只解决 `segN` 分段。
- 不新增前端页面/交互；覆盖率修复后现有日期网格/「已入库 N 期」自然正确。
- 不处理 TV 的多段文件（TV 仍按原有一集一文件）。

## 3. 解析与关联

### 3.1 matcher 新增纯函数

`server/src/services/matcher.ts`：

```ts
/** 文件名中的 segN 标记；1..99，其他返回 null。只认独立 seg 记号。 */
export function parseSegment(text: string): number | null;

/** 分段组键：去掉时间码与 segN 后的文件名主干；没有 segN 返回 null。 */
export function segmentGroupKey(fileName: string): string | null;
```

规则：

- 标记：`/(?:^|[^a-z0-9])seg[._-]?(\d{1,2})(?![0-9])/i`，值 1..99；
- 组键：取 basename 去扩展名，去掉结尾的
  `[._-](?:\d{2,4}[._-]){3,}\d{0,4}seg\d+`（时间码 + segN）后，再做 NFKC + 小写 + 去首尾空白；
  没有时间码时只去掉结尾 `[._-]?seg\d+`；
- 例：`后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg2.mp4`
  → 组键 `后2026_11_05_第4期（下）_4k`；
- `第1期：再见朋友！出发前采_00_57_13_131_01_53_55_699_seg2.mp4`
  → 组键 `第1期：再见朋友！出发前采`。

`ParsedInfo` 与 `MatchDecision` 增加 `segment: number | null`（仅从附件名解析）；
`matchMessage` 填充，但**不因 segment 单独改 verdict**（关联在调度层做）。

### 3.2 续传消息关联（调度层）

`ingestCandidateMessages` 内，先按现有逻辑跑 `matchMessage`，再做一次修正：

- 候选条件：`decision.segment >= 2` 且 `message.text.trim() === ''` 且
  `segmentGroupKey(attachment.fileName) !== null` 且 `decision.verdict === 'excluded'`；
- 在同一批消息里找锚点：同 group key、`segment === 1`、`verdict === 'matched'` 的附件；
- 唯一锚点 → 继承其 `season/episode/airDate/part/episodeNumber` 身份，改为 `matched`，
  原因：`分段续传（segN），随主消息并入 <日期/期号标签>`；画质取续传文件自身标注，缺失则继承锚点；
- 多个锚点且身份不同 → 保持 `excluded`，原因注明「分段续传无法唯一归属主消息，已跳过」；
- 续传消息不重新做剧名/包含词/画质门禁：它继承锚点的门禁结果；
- 锚点也可以是 `needs_review` 且 `review_state='confirmed'`（DB relink 阶段）。

**历史数据 relink**：每次 ingest 末尾执行 `relinkSegmentContinuations(subscriptionId, dramaId, now)`：

- 读取该订阅下 `attachment_name LIKE '%seg%'` 的候选，解析 segment/group key；
- 用同订阅、同剧、同 group key、segment=1 且 `matched`（或 `review_state='confirmed'`）的候选做锚点；
- 唯一身份时，把 `verdict='excluded'` 且 `review_state='auto'` 的续传候选更新为 `matched` 并补齐
  `season_number/episode_number/air_date/part/segment_index/segment_base`；不要覆盖人工
  `needs_review/confirmed/rejected`；
- 该步骤必须能修复生产库中已存在、但当前扫描游标不会再读到的 seg2/seg3。

## 4. 数据模型（迁移 027）

新增 `server/src/db/migrations/027_variety_segments.sql`：

```sql
ALTER TABLE candidates   ADD COLUMN segment_index INTEGER; -- 1..N；NULL = 未标注
ALTER TABLE candidates   ADD COLUMN segment_base TEXT;     -- 组键（去时间码/segN）
ALTER TABLE download_tasks ADD COLUMN segment_index INTEGER; -- NULL/1 = 单段或旧行
ALTER TABLE media_files  ADD COLUMN segment_index INTEGER;   -- NULL/1 = 单段或旧行

CREATE INDEX IF NOT EXISTS idx_candidates_segment ON candidates(drama_id, segment_base);
CREATE INDEX IF NOT EXISTS idx_media_episode_segment ON media_files(episode_id, segment_index);
```

- `episodes` **不新增行**：一期仍是一行（日期合成键或期号）。
- 所有读取处用 `COALESCE(segment_index, 1)`，旧行天然视为 segment 1。
- 只有 `drama.media_type === 'variety'` 时持久化 segment 字段；TV/movie 保持 NULL。

## 5. 调度与任务

### 5.1 观测分段与完整性

对每个 episode 单元：

- `expectedSegments(unit)` = 该单元 matched/confirmed 候选的 `DISTINCT COALESCE(segment_index,1)`；
  没有候选时视为 `{1}`；
- `archivedSegments(unit)` = 可用 `media_files`（`verify_state <> 'missing'`；
  2026-12-12 起订正为 `NOT IN ('missing','conflict')`，见 `deepening-2026-12.md` I1 的订正条）的
  `DISTINCT COALESCE(segment_index,1)`；
- 单元完整 ⇔ `expectedSegments ⊆ archivedSegments`；
- 缺失分段 = `expectedSegments - archivedSegments`，逐段建任务。

`MissingEpisode` 增加 `segment?: number`（默认 1）。`computeMissingEpisodes` 按
`(season, episode, segment)` 逐段返回；`hasMedia` / `hasLiveTask` 增加 segment 过滤。
fallback 订阅保持一集一任务（视为 segment 1，不参与多段）。

### 5.2 幂等键与候选选择

- 幂等键：`segment >= 2` 时追加 `:seg{N}`，`segment === 1` 保持旧键：
  - 日期：`subscription:{id}:date:{YYYY-MM-DD}:{partKey}:seg{N}`（seg1 仍无 `:seg`）；
  - 期号：`subscription:{id}:episode:{season}x{episode}:seg{N}`（seg1 仍无 `:seg`）。
- `pickBestCandidate` 增加 segment 条件：`COALESCE(segment_index,1) = ?`；
  同一段内仍按画质偏好 → 体积 → 最新排序。
- 建议抽一个共享函数 `unitTaskIdempotencyKey(subscriptionId, item)`，供调度、手动下载、对账共用。

### 5.3 归档命名

`buildMediaRelativePath` / `candidateRelativeTargetPath` 增加可选 `segment`：

- `segment >= 2`：在扩展名前追加 ` - segN`；
  - 日期：`后会友期 - 2026-11-05 下 - 2160p - seg2.mp4`
  - 期号：`后会友期 - S01E04 - 2160p - seg3.mp4`
- `segment === 1` 或 NULL：**保持现有文件名不变**（向后兼容已归档 seg1）。
- `candidateRelativeTargetPath` 的 override 增加 `segment`，默认取候选自身。

### 5.4 任务/媒体落库

- `task-queue.ts`：`TaskRow`/`TaskDTO`/`CreateTaskInput` 增加 `segmentIndex`（可选）；
  INSERT 写入 `segment_index`；`taskToDto` 返回 `segmentIndex`。
- `archive.ts`：`MediaFileRow`/`ensureMediaFileRecord` 增加 `segmentIndex`，
  `archiveTask` 从 `task.segment_index` 写入。
- `download.ts`：`CandidateRow`/`EpisodeRow` 增加 `segment_index`；`candidateRelativeTargetPath`
  支持 segment override。
- `reconcile.ts`：`ingestCandidateMessages` 已负责 relink；对账自身循环遇到
  variety 单元 expectedSegments > 1 时**跳过**（避免用旧键建一条无 segment 的任务），
  多段补下由调度 tick 完成。日期型仍按现状跳过。

## 6. 覆盖率 / QQ / 路由

### 6.1 coverage.ts

- `queryArchivedEpisodes(dramaId, season)` 改为「完整单元」集合：
  每个 episode 的 expectedSegments 全部有可用 media；
- `computeDateCoverage`：`archived` 同样按完整单元过滤，`have = archived.length`；
  `missingDates/archivedDates` 语义不变（标签仍为 `YYYY-MM-DD 上/下`）；
- 新增内部 helper（如 `queryUnitSegmentState(dramaId, season?)`）避免重复查询；
- 不新增 DTO 字段；`have` 不再等于 media 行数。

### 6.2 QQ / 状态文案

- `qq/workflow.ts` 的 `countArchivedMedia` 语义改为「完整单元数」：
  可直接用 `computeDramaCoverage(dramaId).have`，或等价 SQL；
  部分分段不得再说「已经下载好了」。
- `qq/progress.ts` 已用 `queryArchivedEpisodeNumbers`，随 6.1 自动正确。

### 6.3 手动下载路由

`POST /api/dramas/:id/episodes/:season/:episode/download`：

- 「已入库」判定改为单元完整（`hasArchivedEpisode` 语义同步改为完整单元）；
- 未完整时允许进入；若显式给 `candidateId`，只下载该候选对应的分段；
- 自动模式：为该单元**所有缺失分段**各建一个任务（`automated:false`），
  幂等键/目标名按 5.2/5.3；
- 返回保持兼容：至少返回第一个/实际创建的任务；可新增 `tasks` 数组（加法式）。
- `POST /api/candidates/:id/download` 单候选下载时，幂等键与目标名带上该候选的 segment。

`routes/dramas.ts` 的日期/期号手动下载、`size-blocked` 选中候选路径同样使用带 segment 的
`candidateRelativeTargetPath` 与幂等键。

## 7. 实施切片与写入范围

### 切片 S1：schema + 解析 + 历史 relink

写入白名单：

- `server/src/db/migrations/027_variety_segments.sql`（新增）
- `server/src/services/matcher.ts`
- `server/src/services/scheduler.ts`（仅 ingest/relink 与相关 import/row 类型）
- `server/src/services/download.ts`（仅 CandidateRow 类型字段）
- `server/src/services/reconcile.ts`（仅 CandidateRow 类型字段/透传）
- `server/src/services/catalog.ts`（仅 CandidateRow/EpisodeDTO 相关类型，若需要）
- `server/test/67-variety-segment-parser.test.ts`（新增）

验收：

- `parseSegment` / `segmentGroupKey` 表单覆盖真实 1/2/3 段、日期段、期号段、误报（`segment`、`seg` 非数字）；
- `matchMessage` 返回 segment，且单条续传消息本身仍 excluded；
- ingest：seg1 正文 + seg2/3 空正文 → 3 条 candidate 全部 matched、同一身份、segment 1/2/3；
- 历史 relink：先插入匹配/排除候选（模拟旧数据），再跑一次 ingest 其他消息 → seg2/3 被重新关联；
- TV/movie 不写 segment。

### 切片 S2：任务/归档/覆盖/路由

写入白名单：

- `server/src/services/scheduler.ts`（missing/enqueue/pick/helper）
- `server/src/services/task-queue.ts`
- `server/src/services/download.ts`
- `server/src/services/archive.ts`
- `server/src/services/coverage.ts`
- `server/src/services/reconcile.ts`
- `server/src/routes/dramas.ts`
- `server/src/routes/tasks.ts`
- `server/src/services/qq/workflow.ts`
- `server/test/68-variety-segment-pipeline.test.ts`（新增）
- 既有测试按 DTO/命名最小同步（64 现有单段断言必须保持通过）

验收：

- 3 段真实形态：3 候选 → 3 任务（键 `...:seg2/3`、目标名 ` - seg2/3`）→ 重扫幂等 0 新任务；
- 只归档 seg1 时 coverage 仍把该期算缺期、have 不增加；归档 2/3 后仍缺；归档 3 后完成、have=1；
- 手动下载：seg1 已归档后调用期下载 → 只补 seg2/seg3；
- 期号模式 2 段（`第1期...seg1/seg2`，正文 `20261022期1`）同样 3/2 任务，命名正确；
- TV 回归：TV 文件名带 `seg1` 仍只 1 个任务、不写 segment；
- 单段综艺、日期模式、movie、QQ 文案回归。

## 8. 验收（L 级）

改动跨 schema / matcher / scheduler / download / archive / coverage / routes / qq →
**L 级**：`npm test` 全量 + `npx tsc -p tsconfig.json --noEmit` + `npm run build:web`
+ 独立场景脚本（真实 3 段形态）。

独立验收 agent 必须：

1. 在实现者交付后重新跑全量 `npm test`（不是复述实现者日志）；
2. 用 `createTestApp` + 真实文件名形态跑独立场景：
   - 20261105 下 seg1/seg2/seg3（空正文续传）→ 3 任务、3 归档、coverage 完成；
   - 20261029 上只有 seg1/seg2 → 2 任务；
   - 只归档 2/3 → 仍为缺期；
   - 历史 excluded 候选 relink → 补 2 任务；
   - TV `某剧.S01E05.seg1.mp4` 回归 1 任务；
3. 只读检查生产库现有 `后会友期` 行（如允许）：确认 seg2/seg3 候选存在且当前 excluded；
   不写生产库；
4. 证据落盘 `artifacts/lead-acceptance/<runId>/`（命令原始输出、场景脚本、pass/fail 数、只读 DB 断言）。

## 9. 已知边界 / 风险

- 续传关联依赖文件名 `segN` 与组键；文件名没有 seg 标记的拆分（如 `part1`、`cd1`）不在本切片。
- 如果 seg1 锚点消息不在同一次扫描/同订阅，relink 只能在锚点候选存在后生效；
  锚点本身被排除时不会关联。
- 分段总数未知：以「当前已观测到的分段」为期望集合；新分段晚到会让该期重新变为缺期并补下。
- `20261022期1/期2` 槽位仍合并为同一日期单元（沿用现有已知边界）。
- 非综艺的 `segN` 文件不做多段支持。
- 生产应用需重启后加载新代码；历史 seg2/seg3 在下一次扫描的 relink 中修复。
- 并发进程/测试树若含其他未提交切片，全量测试结果需说明基线。

## 10. 追加修复：旧消息附件下载（2026-11-07 线上暴露）

上线并重扫后，候选/任务创建与历史 relink 全部正确，但 seg2/seg3 任务立即以
`attachment_unavailable` 硬失败（0 字节）。原因链路：

- `startDownloadInPage` 先读页面内存缓存 `__dramaAdapterMessages`，再回退
  `appMessagesManager.getMessageByPeer(peerId, mid)`；
- 补下的是数天前的旧消息，扫描窗口只加载最近消息，页面缓存里没有；
  `getMessageByPeer` 对超出已加载窗口的 mid 返回空；
- 于是页面侧报 `attachment_unavailable`，但 `download.ts` 把具体 reason 折成固定
  「附件不可用或已被删除」，无法从任务记录判断是哪一支失败。

### 10.1 修复

- `web-state.ts` 的 `startDownloadInPage`：缓存/`getMessageByPeer` 都取不到消息时，
  用 `appMessagesManager.getHistory` **按 mid 加载历史窗口**（`offsetId = mid + 1`，
  再尝试 `offsetId = mid`），把返回的 `history` mid 或 `messages` 逐个
  `getMessageByPeer` 解析并缓存，找到目标 mid 后继续原下载流程；
  只有历史加载也取不到时才返回 `attachment_unavailable`，reason 包含 mid。
- `services/download.ts`：`attachment_unavailable` 保留 `error.message`（页面具体
  reason），不再折成固定文案；`error_code` 不变。
- 测试（`server/test/16-scan-history.test.ts` 或新增 69）：
  - 缓存未命中 + 首次 `getMessageByPeer` 为空 + `getHistory` 能返回目标 mid/消息 →
    下载启动成功；
  - `getHistory` 也找不到 → 仍是 `attachment_unavailable`，reason 含 mid；
  - 现有 scan/cache 行为与 download 成功路径不回归。

### 10.2 验收

- `node --test --test-concurrency=1 server/test/16-scan-history.test.ts`（及相关 adapter 测试）
  + `npx tsc -p tsconfig.json --noEmit`；
- 重启服务后重扫，确认 seg2/seg3 任务离开 `failed` 且 `progress_bytes > 0`，
  最终归档为 `media_files` 的 seg2/seg3 行。

## 11. 分段自动合并成一集（2026-11-07）

### 11.1 需求

seg1/seg2/seg3 全部下载并归档后，自动用 ffmpeg **无损封装合并**成一个文件，
最终媒体库中一期只保留一个文件；旧的「后会友期」已下载分段也要由后台自动处理。

### 11.2 数据模型（迁移 028）

```sql
ALTER TABLE media_files ADD COLUMN merged_at TEXT;            -- 合并产物标记
ALTER TABLE media_files ADD COLUMN merged_segment_count INTEGER; -- 已合并到的最大段号
CREATE INDEX IF NOT EXISTS idx_media_merged ON media_files(episode_id, merged_at);

CREATE TABLE IF NOT EXISTS media_merge_jobs (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  drama_id INTEGER NOT NULL,
  state TEXT NOT NULL,              -- pending | running | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_merge_due ON media_merge_jobs(state, next_retry_at);
```

- 合并产物：一条 `media_files` 行，`segment_index = NULL`、`merged_at` 非空、
  `merged_segment_count = N`，路径为不带 ` - segN` 的 canonical 路径。
- 合并成功后**删除**被合并的 segment `media_files` 行与磁盘文件；审计靠 `events`。
- 迟到的更高段号（seg4…）：已合并行覆盖 `1..merged_segment_count`；
  只下载缺失段，随后把新段追加到既有合并文件并更新 `merged_segment_count`。

### 11.3 完整性判定调整

- 单元 complete ⇔ `expected ⊆ archivedSegments ∪ {1..mergedSegmentCount}`；
- `computeMissingEpisodes` / `unitSegmentDemand` / `coverage` / `hasArchivedEpisode`
  统一使用该规则；合并产物本身不再被当作 segment 1 参与集合比较；
- 已合并且没有新段时，不得再为一期建任何下载任务；
- `archivedDates`/`have`/`queryArchivedEpisodeNumbers` 行为不变（一期仍算 1）。

### 11.4 合并服务与 worker

新增 `server/src/services/media-merge.ts`：

- `runMergeTick()`：非维护态下最多处理一个到期单元；
- 单元来源：同一 episode 有 ≥2 个可用 segment 媒体行，且 expected 段全部已归档、
  或已有合并文件但存在更高段号的已完成新段；
- job 状态机：`pending → running → done`；失败 `failed` + `attempts` +
  `next_retry_at`（10m/1h/6h，3 次后保持 failed 等人工）；
  `running` 超过 30 分钟视为崩溃，回收为 `failed` 并允许重试；
- 合并输入：已有合并文件（若有）+ 未合并的 segment 文件（按段号升序）；
- 用 concat demuxer + `-c copy`（无损、不重编码），临时文件写在目标目录，
  成功后原子 rename 到 canonical 路径；
- 合并前用 ffprobe 校验所有输入的容器/视频/音频 codec、分辨率一致；
  不一致则失败并保留分段，不产出坏文件；
- 合并后校验：文件可 probe、时长 ≈ 输入时长之和（容差 max(5s, 2%)）、
  大小 > 最大输入文件；否则回滚；
- 安全不变量：
  - 绝不覆盖未知文件；canonical 若已存在但不是本单元 segment/合并行 → 失败；
  - 旧 seg1 文件当前占 canonical 名时，先改名为 ` - seg1` 并同步 DB 路径；
    ffmpeg 失败则改回；
  - 发布（rename）成功但 DB 写失败时，下一次重试必须**认领**已存在的 canonical 文件
    （probe + 时长校验），补写 DB，不重新下载；
  - 分段文件只在合并产物已落 DB 且校验通过后删除；
  - 任何失败路径都不能让该期既没有 canonical 文件、也没有分段文件。
- ffmpeg/ffprobe 路径：`FFMPEG_PATH` / `FFPROBE_PATH`，默认 `ffmpeg`/`ffprobe`；
  `MEDIA_MERGE_ENABLED=0` 可关闭。
- `server/src/workers/merge-worker.ts` 注册 tick（排在 download-worker 之后）：
  每 tick 最多合并一个单元；维护态跳过。

### 11.5 与归档/覆盖的接缝

- `archiveTask` 成功后无需内联合并：worker 下一 tick 自然发现完整单元；
- `coverage.ts` 的 segment 查询排除 `merged_at IS NOT NULL` 的合并行，并读取
  `MAX(merged_segment_count)`；完整性按 §11.3；
- `computeMissingEpisodes`/`unitSegmentDemand` 的 archived 映射排除合并行，
  另取 merged 覆盖段；只有 `segment > mergedSegmentCount` 的缺失段才建任务；
- `buildLibraryGroups`/媒体列表在合并完成后只剩一条合并行（segment 行已删），
  无需新增 UI；
- `deleteDrama`/陈旧媒体清理：segment 行已删除；canonical 合并文件仍阻止误删，
  行为不变。

### 11.6 测试

- `server/test/70-media-merge.test.ts`：
  - 真实 ffmpeg 生成 2–3 个 1 秒小视频 → 合并成功：canonical 文件存在、
    `media_files` 只剩合并行、`merged_segment_count=3`、时长 ≈ 之和、
    segment 文件/行已删除、coverage `have=1`、无缺失任务；
  - seg1 占 canonical 名 → 改名/合并/最终只有一个 canonical；
  - ffmpeg 失败（注入不存在的 `FFMPEG_PATH`）→ 分段保留、job `failed`、
    coverage 仍算已入库、事件记录错误、无 canonical 半成品；
  - 合并后追加 seg4 → 只合并新段，`merged_segment_count=4`，最终仍一个文件；
  - ffprobe 流不一致（可用不同分辨率的小视频）→ 失败且保留分段。
- 回归：67/68 相关用例、`computeMissingEpisodes` 不因合并重复建任务、
  `queryArchivedEpisodeNumbers` 正常。

### 11.7 存量处理

- 服务重启后 merge-worker 自动扫描完整分段单元；`后会友期` 的 10-29 上/下、
  11-05 上等完整单元会依次合并；11-05 下需等 seg2/seg3 下载完成后再合并。
- 验收时至少确认 11-05 上（seg1+seg2+seg3）合并成功，且 11-05 下在补齐后自动合并；
  合并后的 canonical 文件可被 ffprobe 读取，媒体库该期只剩一条媒体记录。

### 11.8 综艺类型固化

- 分段自动合并是 **`dramas.media_type='variety'` 的内在规则**，不是通用规则：
  - merge 发现查询 join `dramas` 并强制 `d.media_type='variety'`，首次合并、
    append 合并与残留清理分支共用该门禁；
  - `processUnit` 仍保留防御性检查，非 variety 剧集即使被构造为候选也会拒绝合并并报错；
  - `tv` / `movie` 永远不参与分段合并（即使存在异常的 `segment_index` 数据）。
- 覆盖综艺两种命名模式：`variety_format='date'` 与 `'episode'`；门禁只看
  `media_type`，不区分 `variety_format`。
- 执行者是常驻 worker loop 中注册的 `media-merge` tick，因此合并是自动且长期的；
  不提供手动脚本/API/逐资源操作，也没有 per-drama 或 per-resource 开关。
  `MEDIA_MERGE_ENABLED=0` 仍是唯一的全局停用开关（运维用）。

## 12. 命名规则：文件名不带剧名（2026-11-07）

- 未来的 episodic（tv / variety）归档文件名**不再重复剧名**，因为目录已经包含
  `剧名 (年份)/Season 01`，NAS 刮削器按目录识别剧集：
  - 日期单元：`后会友期 (2026)/Season 01/2026-11-05 上 - 2160p.mp4`
  - 期号/集号单元：`后会友期 (2026)/Season 01/S01E04 - 2160p - seg2.mp4`
  - 画质缺失的期号/集号单元：`S01E04.mp4` / `S01E04 - seg2.mp4`
  - 分段只在扩展名前追加 ` - segN`（segment >= 2）；seg1 无后缀。
- 目录结构保持不变：`${title} (${year})/Season NN/`；无年份时省略 `(年份)`。
- 电影（`movieRelativeTargetPath`）命名不变，仍为
  `剧名 (年份)/剧名 (年份) - 画质.ext`。
- 该规则只影响**未来**任务与首次合并生成的 canonical 名字；
  已存在的媒体文件**不会**被重命名/迁移。
- 合并服务对已有合并行必须继续使用 `mergedRow.path`（可能是旧的带剧名路径）：
  append 原地替换、D3 残留清理也针对旧路径，不得把旧合并文件改名成新命名。

### 12.1 合并产物文件名不带清晰度（2026-12-22）

- 首次合并生成的 canonical 路径不再附加清晰度标签（不出现 ` - 2160p` / ` - 1080p` / ` - unknown`）：
  - 日期单元：`后会友期 (2026)/Season 01/2026-11-05 上.mp4`
  - 期号/集号单元：`后会友期 (2026)/Season 01/S01E04.mp4`
- 仅合并产物省略清晰度（`buildMediaRelativePath` 传 `omitQuality: true`）；分段文件与普通下载文件仍按既有规则携带清晰度。
- 已有合并产物继续使用 `media_files.path`，不重命名；`media_files.quality` 字段的写入规则不变。
