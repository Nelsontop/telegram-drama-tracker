# 综艺节目媒体类型（variety）实施契约

状态：**已验收（PASS）**——全量 584/584、tsc 0、build:web 0、独立脚本 13/13；验收记录见 `docs/implementation/verification.md` §22，证据见 `artifacts/e2e/variety/` 与 `artifacts/lead-acceptance/20261105T151928Z/`。
测试剧目：**后会友期**（综艺节目）
自动匹配顺序：**电视剧（tv） → 综艺节目（variety） → 电影（movie）**

## 1. 背景与事实

- `dramas.media_type` 自迁移 007 起是不带 CHECK 的 TEXT，默认 `unknown`；007 注释明确预留
  `variety/anime` 等未来类型，因此**本次不需要迁移**。
- 真实来源消息形态（`scripts/e2e-controlled.mjs` 快照）：
  `#尚公主     第2集    #电视剧   #4k`。
- 生产库实测（2026-11-05 只读调查，source_id=3）综艺资源形态：
  - 消息：`《后会友期》20261105期上 #4K #后会友期 #综艺`
  - 附件：`第1期：再见朋友！出发前采_…seg1.mp4`、`第3期（上）…`、`第3期（下）…`、
    `后2026_11_05_第4期（上）_4K_…seg1.mp4`
  - 其它节目：`偏爱2026.10.27_第2期上_4K-…mp4`、`2026.07.19-第4期下-4K.高码率.mp4`
- 生产库现状：`dramas.id=10 后会友期` 已被**错误判为 `movie`**（6 条候选
  `parsed_episode=null`，reason「电影资源：命中…」）；百度百科 `genres=["友情治愈纪实真人秀"]`、
  `mediaType=null`；豆瓣 `totalEpisodes=12`、`mediaType=null`。
- 来源页脚几乎每条消息都带「综艺」二字（`来这选择🎞电视剧 综艺 电影 …`），
  **不能**用「消息含综艺」作为类型判据；必须看期号/百科类型。
- 现行为：`unknown` 剧集在绑定来源时先跑 tv 规则，再跑 movie 规则
  （`server/src/services/qq/bind.ts` 的 `bindSourceForDramaWithPlan` /
  `bindToSourceWithPlan`），命中后 CAS 回填 `dramas.media_type`。
- 现有 `parseEpisode()` 只认 `SxxEyy / 02x03 / 第N集 / EPn / N集` 等，**不认「第N期」**。
  这正是综艺资源会漏过 tv 规则、需要独立规则集的原因。

## 2. 类型与语义

`media_type ∈ { unknown, tv, variety, movie }`

| 类型 | 语义 |
| --- | --- |
| `tv` | 分集资源；必须解析出集号 |
| `variety` | 分集资源；必须解析出「期」号；期号在内部复用 episode 字段 |
| `movie` | 单资源；行为完全不变 |
| `unknown` | 不猜类型；只在追剧库「全部」视图出现 |

- `variety` 在调度、覆盖率、归档、下载命名、任务幂等键等**所有 episodic 路径上与 `tv` 同构**，
  唯一差异是匹配规则接受「期」标记。
- `variety` 的 episodic pipeline 还包含**分段自动合并**（date 与 episode 两种命名模式）：
  完整分段由常驻 `media-merge` worker 自动合并成一集，无手动入口/逐资源开关
  （仅 `MEDIA_MERGE_ENABLED=0` 全局停用）。该规则只适用于 `media_type='variety'`，
  `tv` / `movie` 永不参与分段合并。
- UI 类型名统一为「综艺节目」；来源标签 `#综艺` 只作为消息文本，不作为唯一判据。

## 3. 匹配规则（核心）

### 3.1 matcher

- `MatchContext.mediaType` 扩展为 `'tv' | 'variety' | 'movie' | 'unknown'`。
- `variety` 模式在现有集号解析之外，额外识别（中文数字同样支持）：
  - `第12期` / `第十二期` / `第3期（上）` / `第4期下` → 12 / 3 / 4
  - `12期` → 12（裸 `N期` 必须带非数字左边界，避免把 `20261105期` 解析成 105 期）
  - `第6-12期` / `全12期` → episodeRange（集合包 → `needs_review`，不得当单集下载）
- 解析顺序：先走现有 `SxxEyy/第N集/EPn/N集`，再走「期」标记；两者都有时以先命中者为准。
- `tv` 模式**不认「期」**，保证「电视剧优先、综艺第二」的顺序可判定。
- 文件体积下限、标题/别名门禁、其它剧集同名检查、画质规则与 tv 完全一致。
- 已知限制（本切片不解决）：`第3期（上）` 与 `第3期（下）` 解析为同一期，
  调度层每期只建 1 个任务，因此只会下载其中一份；频道按 `seg1/seg2` 切片的附件同理。
  多部分/切片合并需要独立的数据模型，另开切片。
- 纯日期形态（`2026.05.30-正片.mp4`、`20260530期` 且无 `第N期`）无法确定期号，保持 excluded。

### 3.2 自动识别顺序（unknown 剧绑定来源时）

按 `tv → variety → movie` 依次对全部候选来源跑规则：

1. tv 有命中 → `inferredMediaType='tv'`；
2. 否则 variety 有命中 → `inferredMediaType='variety'`；
3. 否则 movie 有命中 → `inferredMediaType='movie'`；
4. 全部无命中 → `no_match`，不建剧/订阅（保持 ADR 0004）。

命中后仍用 CAS（`WHERE media_type='unknown'`）回填并写审计事件：
`根据来源资源自动识别媒体类型：综艺节目`。

显式指定 `tv/variety/movie` 的剧集只跑对应规则集，不回落。

### 3.3 调度与自动换源

- `buildMatchContext` 把 `media_type` 原样传入 matcher（`movie` → movie，其余 → 自身）。
- `variety` 走 episodic 分支：首轮回补、缺集、已播边界、自动换源、换源探测与 tv 相同。
- `RunSubscriptionOutcome.mediaType` 扩展为 `'tv' | 'variety' | 'movie'`。

## 4. 元数据分类（自动识别类型）

- 百度百科：`类型`/`作品类型`/标题/描述出现 `综艺|真人秀|脱口秀|选秀|访谈|晚会` → `variety`；
  综艺信号优先于同页可能出现的 `季播/分集` 等 tv 弱信号。实测「后会友期」的
  类型值为 `友情治愈纪实真人秀`，加词后即可判为 `variety`。
- 豆瓣：`sub_type` 或标题出现同类词 → `variety`；**绝不**依据通用 `type:'movie'` 推断。
  （实测 `subject_suggest?q=后会友期` 无 `sub_type`，该剧类型最终由百科/来源规则判定。）
- 应用策略不变：非空建议默认写入，`applied.mediaType` 记录 `before → after` 并写审计。

## 5. API 契约

- `POST /api/dramas`、`PATCH /api/dramas/:id` 的 `mediaType` 接受
  `unknown | tv | variety | movie`；非法值 400。
- `GET /api/dramas` / `GET /api/dramas/:id` 原样返回 `variety`。
- `CoverageDTO.mediaType` 扩展为 `tv | variety | movie | unknown`；`special` 仍只对 movie 置位。
- `SizeBlockedResource.mediaType` 扩展为 `tv | variety | movie`。
- 其余响应形状不变；本次**无迁移、无路由新增**。

## 6. 前端

- 追剧库类型筛选：`全部 / 电视剧 / 综艺节目 / 电影`（顺序即自动匹配顺序）。
- 「全部」分区顺序：`电视剧 → 综艺节目 → 电影 → 未分类`。
- 新建/编辑表单类型选项：`自动识别 / 电视剧 / 综艺节目 / 电影`。
- 类型 Pill：`variety` → 文案「综艺节目」，tone `green`。
- 空状态：筛选综艺时显示「还没有综艺节目」。
- `?type=variety` 可深链。综艺详情页沿用分集 UI，不进入电影单资源分支。

## 7. 实施切片与写入范围

### 切片 A：后端核心（类型 + matcher + 自动顺序 + 调度/覆盖）

写入白名单：

- `server/src/services/matcher.ts`
- `server/src/services/qq/bind.ts`
- `server/src/services/qq/workflow.ts`
- `server/src/services/scheduler.ts`
- `server/src/services/coverage.ts`
- `server/src/services/size-blocked.ts`
- `server/src/services/alerts.ts`
- `server/src/services/qq/llm.ts`
- `server/src/routes/dramas.ts`
- `server/test/60-variety-mode.test.ts`（新增）
- 既有测试只做词表兼容的最小改动：`15`、`27`、`28`、`43`、`54`、`58`、`59`、`32-alerts`

必须覆盖：

1. `parseEpisode`：variety 模式解析 `第12期/第十二期/12期`，tv 模式返回 `null`；
   `第6-12期`/`全12期` 为 range。
2. matcher：`#后会友期 第12期 #综艺 #4k` 在 variety 上下文 matched（episode=12），
   在 tv 上下文 excluded（无法解析集数）。
3. bind：unknown 剧、来源仅有综艺资源 → `inferredMediaType='variety'`；
   同时存在 tv 与综艺资源 → 选 tv；仅有电影整片 → 选 movie（回归）。
   显式 variety 剧只跑 variety 规则。
4. workflow：QQ「想看 后会友期」→ 建剧、CAS 回填 `variety`、订阅、任务、回复含
   「已自动识别为综艺节目」；再次触发不再回填/不写第二个审计事件。
5. 调度：variety 订阅扫描 `第N期` 资源可建任务；缺集/覆盖率与 tv 同构；
   电影单资源回归不变。
6. API：POST/PATCH `mediaType=variety` 接受并读回；`sizeBlocked.mediaType` 可为 variety。

### 切片 B：元数据分类

写入白名单：

- `server/src/services/metadata/types.ts`
- `server/src/services/metadata/douban.ts`
- `server/src/services/metadata/baike.ts`
- `server/src/services/metadata/index.ts`
- `server/test/61-metadata-variety.test.ts`（新增；`27` 由切片 A 维护，避免并行写冲突）
- `server/test/22-metadata.test.ts`（如需）

必须覆盖：百科「类型=真人秀」→ variety；豆瓣 `sub_type=真人秀` → variety；
通用 `type:'movie'` 不得判为 movie；refresh 写入 `applied.mediaType`。

### 切片 C：前端

写入白名单：

- `web/src/pages/Library.tsx`
- `web/src/pages/DramaDetail.tsx`
- `web/src/api.ts`
- `web/src/types.ts`

验证：`npx tsc -p tsconfig.json --noEmit`、`npm run build:web`；
人工核对筛选/分区/表单/详情 Pill 的顺序与文案。

## 8. 验收

按 AGENTS.md §7：改动跨 matcher/bind/scheduler/routes/metadata/web（≥4 模块）→ **L 级**。

- `npm test`（全量）
- `npx tsc -p tsconfig.json --noEmit`
- `npm run build:web`
- `node scripts/e2e-controlled.mjs`（相关段落；如脚本无综艺段，由实现 agent 增加受控 E2E 场景）
- 独立验收 agent 复核原始输出与 artifacts，禁止实现者自证通过。

证据落盘：`artifacts/e2e/variety/<runId>/`、`artifacts/lead-acceptance/<runId>/`。

## 9. 已知边界

- 频道若用日期（如 `2026-11-01` 或 `20260530期`）且无 `第N期`，本切片不自动识别为 variety；
  此类资源会落入 movie 兜底或需要人工指定类型。若真实频道确为日期制，另开切片扩展。
- `第N期（上/下）` 与 `seg1/seg2` 切片：本切片按同一期处理，只下载其中一份；
  多部分合并另开切片。
- 综艺仍按「第 N 集」文案展示集数（本次不改全站文案），只改变解析与类型。
- 存量数据：`dramas.id=10 后会友期` 当前是 `movie`，本次**不做数据订正**；
  部署后需在网页端把类型改为「综艺节目」或重新建剧，才能走 variety 任务路径。
