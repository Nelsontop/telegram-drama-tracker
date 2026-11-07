# 综艺「日期命名」支持（air_date）实施契约

状态：**已验收（PASS，T3 最终冻结树）**——全量 612/612、tsc 0、build:web 0、63/64 28/28、独立场景 28/28、TV 回归 6/6、真实搜索确认 20261105 上/下。验收记录见 `docs/implementation/verification.md` §23；证据 `artifacts/lead-acceptance/20261105T164014Z/`。
前置：综艺 `variety` 媒体类型与 tv→variety→movie 自动顺序已验收（`docs/implementation/verification.md` §22）。

## 1. 需求与事实

用户明确：综艺节目通常不是 `01/02` 集号，而是**按日期命名**。现实现只识别「第N期」/裸 `N期`；
纯日期资源（如 `你好2026.10.24-期.mp4`、`2026.05.30-正片.mp4`）没有期号，
在 unknown 剧上会落到 movie 兜底（被当成电影，只下一份），这是必须修复的缺口。

真实来源形态（已观测）：

- `偏爱2026.10.27_第2期上_4K.mp4`（日期 + 期号）
- `后2026_11_05_第4期（上）_4K_…seg1.mp4`（日期 + 期号）
- `你好2026.10.24-期.mp4` / `你好2026.10.17-期(2).mp4`（**只有日期**）
- `2026.05.30-正片.mp4`、`2026.07.25-期.mp4`（**只有日期**）
- `《running man》20261101期 #4k …`（正文日期 + 附件 `RM E825…`）

## 2. 数据模型

### 2.1 迁移 025

```sql
ALTER TABLE dramas ADD COLUMN variety_format TEXT;      -- 'episode' | 'date' | NULL，无 CHECK
ALTER TABLE candidates ADD COLUMN air_date TEXT;        -- 'YYYY-MM-DD'
ALTER TABLE episodes ADD COLUMN air_date TEXT;          -- 'YYYY-MM-DD'
ALTER TABLE candidates ADD COLUMN part INTEGER;         -- 1=上, 2=下, NULL=整期
ALTER TABLE episodes ADD COLUMN part INTEGER;           -- 1=上, 2=下, NULL=整期
CREATE INDEX IF NOT EXISTS idx_candidates_air_date ON candidates(drama_id, air_date);
CREATE INDEX IF NOT EXISTS idx_episodes_air_date ON episodes(drama_id, air_date);
```

- 不设 CHECK，保持 007 的「未来类型免重建」风格。
- 存量行 NULL；不写回填迁移（当前无存量日期型综艺）。
- `episodes` 现有 `UNIQUE(drama_id, season_number, episode_number)` 不变。

### 2.2 日期型 episode 的表示

**日期优先**：variety 资源只要带日期，身份就是日期 + 上/下 part（即使同时有第N期）。

- `episodes.season_number = 1`
- `episodes.episode_number = YYYYMMDD * 10 + partKey`，其中 `partKey`：整期=0、上=1、下=2
  （如 `2026-11-05 上` → `202611051`；不是展示集号）
- `episodes.air_date = 'YYYY-MM-DD'`，`episodes.part = 1|2|NULL`
- `candidates.air_date` / `candidates.part` 同上；`candidates.season_number/episode_number` 写 `1 / 合成键`
- 这样 `20261105 上/下` 是**两个独立单元**，可分别建任务/入库/显示。

无日期的期号资源保持原语义：`episode_number = 期号`，`air_date = NULL`；上下暂不拆分（已知边界）。
`episode_number >= 10000000` 或 `air_date IS NOT NULL` 的行视为「日期键」行，
所有按集数计数的逻辑必须跳过/改写（见 §4）。

### 2.3 `dramas.variety_format`

- 首次 ingest 综艺候选时确定（CAS，只写 NULL）：
  - 候选**带日期**（无论是否同时有期号）→ `'date'`
  - 候选无日期、仅有期号 → `'episode'`
- 用户口径「综艺按日期命名」：带日期的资源一律走日期模式，`20261105 上/下` 各自独立。
- 一旦确定不覆盖；混合节目（同剧既有日期消息又有纯期号消息）按首次命中的格式处理，
  纯期号消息在日期模式下不会进入日期缺期集合（已知边界）。
- 非综艺剧保持 NULL，现有 tv/movie 行为不变。

## 3. matcher / bind

### 3.1 日期解析（matcher）

新增 `parseAirDate(text): string | null`，归一化为 `YYYY-MM-DD`，接受：

- `2026-10-24`、`2026.10.24`、`2026_10_24`、`2026/10/24`
- `20261024`（8 位，需数字边界，避免从更长数字串截取）
- `2026年10月24日`

校验：年份 2000–2099、月 1–12、日 1–31（不引入日期库）。
同一文本多个日期时：优先取距离 `期|正片|完整版|高清` 最近的一个；否则取第一个。
`ParsedInfo` / `MatchDecision` 增加 `airDate: string | null`。

### 3.2 variety 规则

- **有日期 → 日期身份优先**：`matched`，`episodeNumber=null`，`airDate=日期`，`part=上/下或null`；
  期号保留在 `parsed.episode` 供审计，不作为身份。
- 无日期但有期号 → `episodeNumber=期号`，`airDate=null`。
- 两者都无 → `excluded`（无法解析期号/日期）。
- 日期 + 显式期号区间/合集词仍按集合包 → `needs_review`。
- `2026.10.24-期`、`2026.05.30-正片`、`20261024期`、`《后会友期》20261105期上` 都走日期身份。

### 3.1.1 上/下 part

- `parsePart(text)`：`ParsedInfo`/`MatchDecision` 增加 `part: 1 | 2 | null`（1=上，2=下）。
  只识别期/日期/集附近或括号内的 `上/下`：`第4期（上）`、`2026.11.05-期上`、`第3期下`、`(下)`；
  不从标题普通字符猜测。
- 日期身份合成键：`YYYYMMDD * 10 + (part ?? 0)`；同一日期上下为两个单元。
- 同一资源的正文/附件 part 不一致时（如正文上、附件下）→ `needs_review`。
- 无日期的期号资源暂不拆分上下（已知边界，保持现状）。
- `tv` 规则：**日期不作为集标识**，行为不变（无期号/集号仍 excluded）。
- `movie` 规则不变；日期型综艺必须先在 variety 规则命中，不能落 movie。
- bind 的 `looksLikeTvEpisode` 增加 `airDate` 判定，避免 movie 兜底把日期型资源当电影文件。
- `MatchedEpisode` 增加 `airDate`；去重键：有期号用 `sx e`，纯日期用 `date:YYYY-MM-DD`。
- 自动顺序仍为 **tv → variety → movie**；unknown + 纯日期资源 → variety。

## 4. 调度与任务

- `ingestCandidateMessages` 写入 `air_date`、`part`；日期候选写
  `season=1, episode=YYYYMMDD*10+(part??0), air_date, part`。设置 `dramas.variety_format`（§2.3）。
- `computeMissingEpisodes`：
  - 日期键行：跳过 `start_episode`、`airedBoundary`、`total_episodes` 三项检查；
    按 `(air_date, part)` 去重；已入库/有活跃任务判断沿用合成 episode 键。
  - `MissingEpisode` 增加 `airDate: string|null`、`part: number|null`。
- `enqueueMissingTasks`：
  - 日期键：`ensureEpisode(drama, 1, 合成键, airDate, part)`（episodes 写 air_date/part）；
    幂等键 `subscription:{id}:date:{YYYY-MM-DD}:{partKey}`；目标路径按 §5。
  - 期号键：行为完全不变。
- `syncAiredCompletion`：`variety_format='date'` 时不自动完结（没有可靠的集数分母）。
- `checkAndSwitchLaggingSource`：日期键的 max 比较可用 YYYYMMDD；跳过 `total_episodes` 相关判断。
- 自动换源/失败重建：日期键 task 沿用现有 `episode_id`；fallback 目标按合成 episode 工作，
  若发现语义不成立则在日期模式下不建 fallback 订阅（记录为边界）。
- 事件文案：日期模式显示「已知 N 期 / 可下载 N 期」，不显示「已播边界」集号。

## 5. 命名与归档

- 日期键目标路径：`剧名 (年份)/Season 01/YYYY-MM-DD [上|下] - 2160p.ext`
  （无年份时省略年份；画质缺失用 `unknown`；扩展名沿用附件；part 1/2 分别加 ` 上`/` 下`，整期不加）。
  自 2026-11-07 起文件名不再重复剧名（见 `variety-multiseg-plan.md` §12）；
  已存在的旧命名文件不会因该规则被重命名。
  实际实现见 `server/src/services/archive.ts` 的 `buildMediaRelativePath`。
- `candidateRelativeTargetPath` 增加可选 `airDate` 参数；日期键优先。
- `ensureEpisode`（`download.ts` 与 `catalog.ts`）增加可选 `airDate`：
  插入时写 `air_date`；已存在同键行时若 `air_date` 为空则补齐。
- `archiveTask` 通过 task 的 episode 行拿到 air_date，媒体文件关联不变。
- `media_files` 无需新列；通过 `episodes.air_date` 关联。

## 6. 覆盖率 / DTO / 前端

### 6.1 `CoverageDTO`（加法式）

新增：

- `mode: 'episode' | 'date'`
- `missingDates: string[]`（已观测但未入库的**日期单元标签**：`2026-11-05` / `2026-11-05 上` / `2026-11-05 下`）
- `downloadableMissingDates: string[]`（同标签格式）
- `observedDates: string[]`、`archivedDates: string[]`（同标签格式，按日期+part 去重）
- `unlocatedMissingCount` 语义复用（日期模式下 = missingDates − downloadableMissingDates）

日期模式：

- `have = archivedDates.length`，`total = observedDates.length`，`totalKnown = observedDates.length > 0`
- `missingTotal = missingDates.length`
- 为兼容列表/`subscription_missing`，`missing` / `missingEpisodes` / `downloadableMissing`
  仍填**合成 refs** `{season:1, episode:YYYYMMDD}`；UI 日期分支改用 `missingDates`
- `upcoming`/`upcomingCount`/`airedMissing` 为空；`knownAiredEpisode=0`；
  `observedMaxEpisode=0`；`crossObservedMaxEpisode=0`；`completedAutoDetected=false`；
  `airedBoundarySource='observed'`；`special=null`
- `mediaType='variety'`

期号模式：现有字段与语义完全不变，`mode='episode'`，日期数组为空。

- `listDramas.progress`：`have` 仍按 media_files 去重；`total` 仍用 `total_episodes`（未知则 null）；
  `missing` 仍取 `subscription_missing`（日期模式写入合成 refs，因此计数有效）。

### 6.2 其他 DTO

- `EpisodeDTO` 增加 `airDate: string | null`、`part: number | null`。
- `CandidateDTO` 增加 `airDate: string | null`、`part: number | null`。
- `SizeBlockedResource` 增加 `airDate: string | null`、`part: number | null`；日期键 `season=1`、`episode=合成键`。
- `GET /api/dramas/:id/episodes` 返回 airDate。
- `POST /api/candidates/:id/confirm`：日期键候选允许只传 `{airDate}`（或自动从候选读取），
  不再强制集号；期号候选行为不变。
- 单集手动下载接口继续接受合成 `season/episode`；日期模式的 UI 用 `1 / YYYYMMDD` 调用。

### 6.3 前端

- 详情页 `coverage.mode==='date'`：
  - 集数网格改为**日期列表/网格**：显示 `YYYY-MM-DD`，状态为已入库/缺期/可补/未播出；不再显示「第N集」。
  - 进度文案：`已入库 N 期 / 已知 M 期`；缺期计数用 `missingDates.length`。
  - 候选卡片、体积救援列表、手动下载按钮显示日期；手动下载用 `1 / YYYYMMDD`。
  - 期号模式保持现状。
- 追剧库卡片进度沿用 `progress.have/total/missing`，日期模式显示「N/M 期」不显示「集」。
- 类型/筛选/表单/Pill 沿用 variety，不改。

### 6.4 QQ / 日报（最小改动）

- `QqReplyFacts` 增加 `dateMode: boolean` 与 `dates?: string[]`；
  日期模式用「期」而非「集」的措辞，已入库/缺期数量来自 coverage。
- 日报 `DailyAddition` 增加 `dates: string[]`；日期模式行显示 `《X》2026-10-24、2026-10-31`。
- 不改 LLM 分类提示词；不新增技术术语。

## 7. 实施切片与写入范围

### 切片 D1：schema + matcher + bind（先做）

- `server/src/db/migrations/025_variety_air_date.sql`（新增）
- `server/src/services/matcher.ts`
- `server/src/services/qq/bind.ts`
- `server/test/63-variety-date-parser.test.ts`（新增）

验收：日期解析表单（含真实形态）、tv 不认日期、variety 纯日期 matched、
unknown + 纯日期 → inferredMediaType=variety、movie 兜底不再误吞、期号回归。

### 切片 D2：调度/覆盖/命名/归档/API/告警/QQ

- `server/src/services/scheduler.ts`
- `server/src/services/catalog.ts`
- `server/src/services/coverage.ts`
- `server/src/services/download.ts`
- `server/src/services/archive.ts`
- `server/src/services/size-blocked.ts`
- `server/src/routes/dramas.ts`
- `server/src/services/alerts.ts`
- `server/src/services/qq/llm.ts`
- `server/src/services/qq/workflow.ts`
- `server/test/64-variety-date-pipeline.test.ts`（新增）
- 既有测试按 DTO 词表最小同步（17/20/28/32/37/45/54/58/59/60）

验收：日期候选入库写 air_date、`variety_format='date'`；每个日期建 1 个任务且幂等；
命名 `剧名 - YYYY-MM-DD - 2160p.ext`；覆盖率 mode=date、missingDates/archivedDates 正确；
确认候选/手动下载/体积救援支持日期；期号模式与 movie 全回归。

### 切片 D3：前端

- `web/src/pages/DramaDetail.tsx`
- `web/src/pages/Library.tsx`
- `web/src/types.ts`
- `web/src/api.ts`

验收：`tsc` + `build:web`；代码审查日期模式渲染（无法浏览器视觉验证的项列风险）。

## 8. 验收

改动跨 schema/matcher/bind/scheduler/coverage/routes/archive/web → **L 级**：
`npm test` 全量 + `tsc` + `build:web` + `node scripts/e2e-controlled.mjs`（既有基线失败不变）
+ 独立验收脚本（真实日期形态：`你好2026.10.24-期`、`2026.05.30-正片`、
`偏爱2026.10.27_第2期上`、`后2026_11_05_第4期（上）`）。

独立验收需覆盖：
1. unknown + 纯日期综艺 → variety（不是 movie）；有期号日期 → 按 tv 优先顺序不变。
2. 日期型扫描：每个日期 1 任务、重复扫描幂等、目标文件名含日期。
3. 覆盖率 mode=date：observed/archived/missing/downloadable 日期集合正确。
4. 期号模式、movie 模式、tv 模式全回归。
5. 前端日期显示（代码审查 + tsc/build）。

## 9. 已知边界

- 混合格式节目按首次命中格式处理（第一条候选决定 `variety_format`）。
- 同一文本多个日期取「靠近期/正片」或第一个；不做日期区间解析。
- **seg1/seg2/seg3 切片**：已由 `docs/implementation/variety-multiseg-plan.md` 修复（2026-11-07）：
  同组 seg2/seg3 续传消息继承 seg1 锚点身份，逐段建任务/归档；「一期」全部已观测分段归档后才算已入库。
  仍需注意该切片不支持分段合并/转码，每段是独立文件。
- 同一日期用 `期1/期2`（而非上/下）区分时，当前 `part` 只认上/下，两个 `期N` 会合并为同一日期单元
  （真实数据 `20261022期1/期2`）。如需支持，扩展 `part` 为日期槽位（后续切片）。
- TV/movie 资源即使文件名带日期也不写 `air_date`（ingest 仅 variety 写），因此 TV 同日多集不会被日期合成键吞并；
  `computeMissingEpisodes`/`size-blocked`/`download` 的日期判定另有 `media_type='variety'` 门禁。
- `scheduler.refreshCrossSourceCandidates` 的跨来源复用 INSERT 尚未写日期键：variety 纯日期候选复用时
  `episode_number` 为空，只损失复用收益，不会误建任务（后续切片）。
- `reconcile.ts` 对日期资源跳过（不重复建任务、无漏集告警）。
- 完成卡（`qq/progress.ts`）日期模式输出 `已入库 2026-11-05 上、2026-11-05 下（共 N 期）`；标题仍用
  「已全部完成/已追平更新」通用文案。
- 日期型不自动完结；`total_episodes` 仅作展示参考。
- 日期型 `episode_number=YYYYMMDD` 是内部键，API 会同时返回 `airDate`；旧客户端若直接展示集号会看到 8 位数字。
- 日期型自动换源/失败 fallback 沿用以合成 episode 的现有路径；若不适用则在实现中禁用并记录。
- 前端不做真实浏览器视觉验证。
