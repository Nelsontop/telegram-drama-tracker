# 业务 JSON 关系化计划（2026-10-30）

> **状态说明（2026-12-20）**：迁移 016–021 已实现并有验收记录；本文件 §5 的原始状态表保留为历史阶段记录，后续落地/验收见本文件 115–120 行与 `verification.md` §18。

## 1. 范围

只迁移**业务状态**；审计/缓存/备份格式保留 JSON。用户已确认该范围。

### 迁移到关系表

| 旧列 | 新表 |
| --- | --- |
| `dramas.aliases_json` | `drama_aliases(drama_id, alias, sort_order)` |
| `dramas.cast_json` | `drama_cast(drama_id, name, sort_order)` |
| `dramas.directors_json` | `drama_directors(drama_id, name, sort_order)` |
| `dramas.genres_json` | `drama_genres(drama_id, genre, sort_order)` |
| `subscriptions.include_json` | `subscription_include(subscription_id, keyword, sort_order)` |
| `subscriptions.exclude_json` | `subscription_exclude(subscription_id, keyword, sort_order)` |
| `subscriptions.missing_json` | `subscription_missing(subscription_id, season, episode)` |
| `subscriptions.fallback_episodes_json` | `subscription_fallback_episodes(subscription_id, season, episode)` |
| `qq_commands.task_ids_json` | `qq_command_tasks(command_id, task_id, sort_order)` |
| `settings.value_json`（`app` 行） | `app_settings(key, value, updated_at)` + `qq_group_allowlist` |
| `settings.value_json`（`maintenance` 行） | `maintenance_state(id, active, reason, started_at, updated_at)` |
| `sources.cursor_json` | 无（`subscription_cursors` 已是权威；旧列直接废弃） |
| `data/posters/index.json` | `poster_assets(drama_id, sha256, ext, mime_type, bytes, source_url, local_path, updated_at)` |
| `candidates.parsed_json` | `candidates.parsed_season` / `parsed_episode` / `parsed_range_from` / `parsed_range_to` / `parsed_quality` / `parsed_collection` |
| `qq_commands.intent_json` | `qq_commands.intent_kind` / `intent_title` / `intent_choice_index` / `intent_reason` / `intent_model` / `intent_latency_ms` / `intent_error`（+ 既有 `intent_source`） |
| `subscription_revisions.rules_json` | `subscription_revisions.quality_pref` / `start_episode` + `subscription_revision_include(revision_id, keyword, sort_order)` / `subscription_revision_exclude(...)` |

### 保留 JSON（明确不迁移）

- `events.data_json`：追加式事件审计，负载形状可变。
- `import_batches.summary_json`：导入报告（审计）。
- `backups.manifest_json` + 备份目录 `manifest.json`：备份自描述格式，必须保留文件才能在空目录恢复。
- `qq_commands.args_json`：命令临时状态（待选/来源选择）。
- `metadata_cache.result_json`：外部供应商响应缓存。
- Chromium profile 内部 JSON、日志 JSONL、旧项目导入 JSON、测试夹具：不属于应用业务存储。

## 2. 迁移策略

### `016_business_json_tables.sql`

1. 建全部新表 + 索引。
2. 用 SQLite JSON1 从旧列回填：
   - `json_each` 数组 → 子表（保留数组顺序为 `sort_order`）。
   - `missing_json` / `fallback_episodes_json` 的对象数组 → `(season, episode)` 行。
   - `task_ids_json` 数字数组 → `qq_command_tasks`。
   - `settings.value_json` 的 `app` 行 → `app_settings` 标量键 + `qq_group_allowlist` 数组。
   - `settings.value_json` 的 `maintenance` 行 → `maintenance_state`。
3. **不删除旧列**；旧列保留一版，代码切换到新表后由 `017` 再删。

### `017_drop_legacy_json.sql`

在全部代码/测试切换到新表并全量通过后执行：

- `ALTER TABLE ... DROP COLUMN`：`dramas.aliases_json/cast_json/directors_json/genres_json`、`subscriptions.include_json/exclude_json/missing_json/fallback_episodes_json`、`qq_commands.task_ids_json`、`sources.cursor_json`。
- `DROP TABLE settings`（旧 JSON 表；新表为 `app_settings`）。
- 不删除审计/缓存/备份 JSON 列。

> 迁移器对每个 SQL 文件各用一次 `BEGIN/COMMIT/ROLLBACK`：016 与 017 是**两个独立事务**。016 单独执行也安全（旧列保留，新代码可用）；017 自身原子。部署时应一次 runner pass 顺序执行 016/017，但不能假设两者会一起回滚。

### `018_candidate_intent_revision_tables.sql`

第二批业务 JSON（候选解析快照 / QQ 意图审计 / 订阅规则历史）：

1. `candidates` 增加 `parsed_season/parsed_episode/parsed_range_from/parsed_range_to/parsed_quality/parsed_collection`，用 `json_valid` 守卫从 `parsed_json` 回填。
2. `qq_commands` 增加 `intent_kind/intent_title/intent_choice_index/intent_reason/intent_model/intent_latency_ms/intent_error`，从 `intent_json` 回填；`intent_source = COALESCE(intent_source, json_extract(...,'$.source'))`。
3. `subscription_revisions` 增加 `quality_pref/start_episode`，新建 `subscription_revision_include/exclude` 子表，用 `json_each(...,'$.include'/'$.exclude')` 回填（`trim`、非空、数组下标即 `sort_order`）。
4. 旧 JSON 列**保留一版**，代码切换完成后再由 019 删除。

### `019_drop_candidate_intent_revision_json.sql`

- `ALTER TABLE ... DROP COLUMN`：`candidates.parsed_json`、`qq_commands.intent_json`、`subscription_revisions.rules_json`。
- 之后保留 JSON 仅 `events.data_json`、`import_batches.summary_json`、`backups.manifest_json`、`qq_commands.args_json`、`metadata_cache.result_json`。

> 018/019 同样是**两个独立事务**（每个文件各自 BEGIN/COMMIT）。018 单独执行也安全（旧列保留、新代码可用）；019 自身原子。部署时应一次 runner pass 顺序执行，但不能假设两者会一起回滚。

### Poster 索引

`poster_assets` 由 `016` 建表。启动时执行一次 `migrateLegacyPosterIndex(dataDir)`：

- 若 `data/posters/index.json` 存在：逐条 upsert 到 `poster_assets`；
- 成功后删除该 JSON 文件；失败则保留文件并记录 warning，不影响启动。
- 海报图片文件（`<sha256>.<ext>`）不迁移，仍由 `GET /api/dramas/:id/poster` 读取。
- 部署备注（生产库副本演练）：`index.json` 中 drama 已不存在的条目会被跳过——live 数据 7 条中导入 5 条、跳过 2 条；对应孤儿海报图片文件仍保留在 `data/posters/`，不自动删除。

## 3. 代码切换顺序

1. **基础设施**：设置表、maintenance_state、poster_assets、sources cursor 停用、迁移 016。
2. **核心目录/订阅**：`catalog.ts`、`scheduler.ts`、`qq/workflow.ts`、`qq/resolve.ts`、`routes/home.ts`、`routes/qq.ts`。
3. **元数据/导入**：`metadata/index.ts`、`import.ts`、剩余旧列读取。
4. **收尾**：迁移 017 删旧列；更新 API 契约/验证文档；全量测试。
5. **独立验收 + 生产库副本演练**：先在 `data/app.db` 副本上跑 016/017，核对行数与抽样数据；再备份生产库、部署、重启、只读校验。

## 4. 验收要点

- 迁移前/后行数对照：每个旧数组元素都必须在新表中有对应行，无丢失、无重复。
- `dramas`/`subscriptions` DTO 的数组字段与迁移前完全一致（顺序、去重）。
- 设置读写、备份 maintenance、代理设置、QQ 白名单、LLM 配置不变。
- 海报索引迁移后 `GET /api/dramas/:id/poster` 仍返回正确文件；`index.json` 已删除。
- 扫描/建订阅/候选/下载/归档全链路回归；`npm test` 0 失败、`tsc --noEmit` 0。
- 生产只读断言：别名/包含词/缺集/任务 ID/设置/海报与迁移前一致；旧 JSON 文件不存在。

## 5. 状态

| 项 | 状态 |
| --- | --- |
| 迁移 016（建表+回填） | 待验收（实现完成：`016_business_json_tables.sql` + 回填测试） |
| 基础设施切换 | 待验收（settings / maintenance / poster index / sources cursor 已切表） |
| 核心目录/订阅切换 | 待验收（`catalog.ts` / `scheduler.ts` / `qq/workflow.ts` / `routes/home.ts` / `routes/qq.ts` 只读写子表，双写已移除） |
| 元数据/导入切换 | 待验收（`metadata/index.ts` 读写 `drama_aliases`/`drama_cast`/`drama_directors`/`drama_genres`；`import.ts` 写 `drama_aliases`/`subscription_include`，不再写 `sources.cursor_json`） |
| 迁移 017（删旧列） | 待验收（`017_drop_legacy_json.sql`：删 10 个旧列 + `settings` 表） |
| 迁移 018（候选/意图/规则历史，第二批） | 待验收（`018_candidate_intent_revision_tables.sql` + `48-json-batch2-migration.test.ts` 回填测试；该测试文件已于 2026-11-02 随旧库升级路径用例退场删除，见 `verification.md` §21） |
| 第二批代码切换 | 待验收（`catalog.ts`/`scheduler.ts`/`routes/tasks.ts`/`qq/workflow.ts`/`routes/qq.ts`/`download.ts` 只读写 `parsed_*`/`intent_*`/revision 子表；DTO 形状不变） |
| 迁移 019（删第二批旧列） | 待验收（`019_drop_candidate_intent_revision_json.sql`：删 `parsed_json`/`intent_json`/`rules_json`） |
| 全量测试 | 已通过：`npm test` **513 通过 / 0 失败**、`tsc --noEmit` 0（含第三批 021） |
| 生产库副本演练 | 已通过（016+017 见 `artifacts/lead-acceptance/json-migration-20261030T061730Z/`；018+019 见 `artifacts/e2e/json-batch2/2026-10-30T13-13-28-746Z/`；021 见 `artifacts/lead-acceptance/json-batch3/20261101T053302Z/`） |
| 独立验收 | 待验收（由 Lead/独立验收 agent 复核证据） |
| 生产部署 | 016–020 已生效（运行库 `schema_migrations` 最大版本 = 020，见 `artifacts/e2e/json-inventory/20261101T045053Z/`）；**021 待部署**（重启后应用）；本行原「未开始」表述作废 |
| 第三批盘点（剩余 JSON 复核） | 已完成（结论见 §6；只读副本统计见 `artifacts/e2e/json-inventory/20261101T045053Z/report.md`） |
| 第三批迁移（`qq_commands.args_json` 的待答状态 → 列 + 子表，`021`） | 已验收（方案见 §6.2；`args_json` 保留为回复事实审计，不删列） |
| 第三批独立验收 | 已验收（实现者与验收者分离；`npm test` 513/513、tsc 0、生产库副本 020→021 通过；证据见 §6.5） |

### 实现备注（2026-10-30，2B/收尾）

- 迁移 016 保留旧列一版用于回填；代码全部切到新表后，017 才 `DROP COLUMN`/`DROP TABLE`。runner 对每个文件单独事务：016 可单独先上，017 自身原子；不要假设 016+017 会一起回滚。
- `subscriptions` 的 include/exclude/missing/fallback 与 `dramas` 的 aliases/cast/directors/genres 只写子表；`replace*` 助手不再写 JSON 镜像。
- `qq_command_tasks` 是任务 ID 的唯一存储；`qq_commands.task_ids_json` 已删除。
- `sources.cursor_json` 已删除；`GET /api/sources` 的 `cursor` 字段恒为 `null`，仅保留 wire 兼容。
- `settings` 表已删除；设置/白名单/维护态分别存 `app_settings`、`qq_group_allowlist`、`maintenance_state`。
- 保留 JSON 仅限于审计/缓存/备份：`events.data_json`、`import_batches.summary_json`、`backups.manifest_json`、`qq_commands.args_json`、`metadata_cache.result_json`，以及备份目录的 `manifest.json`。
- 残留风险：多季剧的 `total_episodes` 仍是跨季总数（迁移前后一致，属既有语义）；无订阅/手动剧的缺集为空（无 `subscription_missing` 行），与迁移前一致。

### 实现备注（2026-10-30，第二批：候选/意图/规则历史）

- 018 回填：`candidates.parsed_*`（`season`/`episode`/`episodeRange.from|to`/`quality`/`collection`）、`qq_commands.intent_*`（`kind`/`dramaTitle`/`choiceIndex`/`reason`/`model`/`latencyMs`/`error` + `intent_source` COALESCE）、`subscription_revisions.quality_pref`/`start_episode` 与 `subscription_revision_include/exclude`（下标即 `sort_order`）。全部带 `json_valid` 守卫，坏 JSON 降级为空值而不是中止迁移。
- 代码：`toCandidateDto`/任务详情 DTO 由列重建 `parsed`（`episodeRange` 仅在 from/to 都非空时存在）；`updateCommand` 接受带类型的 `intent` 并写 `intent_*` 列；`saveSubscription` 的三处 revision 写入统一走 `insertSubscriptionRevision`（标量 + 子表），不再写 `rules_json`。
- 019 删除 `candidates.parsed_json`、`qq_commands.intent_json`、`subscription_revisions.rules_json`。018/019 是两个独立事务，不能假设一起回滚。
- 全量测试：`npm test` 489 通过 / 0 失败（含新增 `48-json-batch2-migration.test.ts` 8 条）；`npx tsc -p tsconfig.json --noEmit` 0。
- 生产库副本演练：`VACUUM INTO` 副本上跑 018+019，候选/意图/规则历史逐项计数一致、抽样一致、`integrity_check=ok`；报告见 `artifacts/e2e/json-batch2/2026-10-30T13-13-28-746Z/report.md`。
- 残留风险：`intent` DTO 以 `intent_kind IS NULL` 判空（合法意图的 `kind` 恒非空）；历史 revision 行的关键词已成为规范化（trim/去重）后的快照，与旧 `rules_json` 原文可能存在空白差异。

## 6. 第三批盘点（2026-11-01，剩余 JSON 全量复核）

盘点对象不再局限于「已知的 5 个列」，而是把**运行库全部列 + 数据目录全部文件 + 非 `_json` 的 JSON 文本列**重新扫了一遍。证据：`artifacts/e2e/json-inventory/20261101T045053Z/report.md`（在 `data/app.db` + WAL 的只读副本上执行，源库 md5 未变）。

### 6.1 结论速览

| JSON 对象 | 位置 | 存量（2026-11-01 快照） | 形状 | 结论 |
| --- | --- | --- | --- | --- |
| `qq_commands.args_json` | DB 列 | 32 行（20 行 `{}`，最大 272 字节，最新写入 2026-10-30） | **混合三类**：待答选择（`ChoiceArgs`）、小文件确认（`SizeAcceptArgs`）、回复事实（`source/action/archivedCount/…`，审计），共 5 种 key 集合 | **待答状态迁移（第三批）；事实部分保留为审计 JSON** |
| `import_batches.summary_json` | DB 列 | 0 行 | 固定 4 个顶层 key，嵌套数组 | 可迁移，**优先级低**（一次性导入工具，生产无数据） |
| `events.data_json` | DB 列 | 1857 行（1487 有值 / 370 NULL / 0 非法，共 362 KB） | 多态：15 类 category，8 类 key 集合可变，最深 3 层 | **不迁移**（审计日志，改为按需瘦身） |
| `metadata_cache.result_json` | DB 列 | 8 行（均未过期，最大 1050 字节） | 固定 `captcha/failed/hit/reason`，`hit` 为供应商 DTO | **永久保留**（外部响应缓存） |
| `backups.manifest_json` | DB 列 | 0 行 | 备份自描述格式 | **永久保留**（必须与目录 `manifest.json` 同构） |
| `data/posters/index.json` | 文件 | 已不存在（`poster_assets` 6 行） | — | **已完成**（016 + 启动迁移器） |
| 备份目录 `manifest.json` | 文件 | 备份目录尚未创建 | 同上 | **永久保留**（空目录恢复的唯一依据） |
| mock 夹具 `state/channels/messages/faults.json` | 文件 | 仅 mock 模式生成 | 测试输入 | 不迁移（非业务数据） |
| Chromium profile 内 JSON、`profile.lock` | 文件 | 运行中生成 | 浏览器内部/单写者锁 | 不迁移（跨进程锁，不能依赖应用库） |

关键事实：运行时**没有任何 `json_extract`/`json_each` 查询**（只在迁移脚本里用）。也就是说剩下这 5 个列今天都是「整块读写」，关系化的收益是数据完整性与可查询性，而不是现有功能依赖。

### 6.2 `qq_commands.args_json`（唯一需要拆的列）

**先修正 §6.1 的初判**：`args_json` 不是两个接口的封闭载荷，而是三类内容混在一个列里（7 个写入点）：

| 类别 | 写入点 | 是否被读回 | 处理 |
| --- | --- | --- | --- |
| 待答剧集选择 `{kind:'drama', candidates}` | `handleWatch` 歧义分支 | 是（`handleChoose`、`pendingChoiceContext`） | **关系化** |
| 待答来源选择 `{kind:'source', candidates}` | 旧流程遗留（已被自动选源取代，仅历史行） | 是（同上） | **关系化**（回填） |
| 小文件确认 `SizeAcceptArgs`（含最多 500 条 `messages`、附件数组） | `promptSizeAccept`；接受后追加 `action/subscriptionId` | 是（`handleSizeAcceptAnswer`） | **关系化** |
| 回复事实 `{source, action, archivedCount, latestTaskState, latestTaskId, retriedTaskId, tasksCreated}` | `continueWatch` 收尾 | 否，仅供 `GET /api/qq/messages` 诊断 | 保留 JSON |
| 回复事实 `{sourceId, sourceTitle, matchedEpisodes, qualityPref, usedDefaultSource, qualityFallback, fallbackQuality, seedMessages, skippedCatchup, inferredMediaType, autoPickedSource, consideredSources}` | `startSubscriptionForSource` 收尾 | 否，同上 | 保留 JSON |
| 事实 `{source, action:'scan_failed'}` | 扫描失败分支 | 否，同上 | 保留 JSON |
| `{}` | 建行默认 | — | — |

结论：只迁**待答状态**（业务状态），回复事实留在 `args_json` 作审计。理由与 §6.3 一致——事实字段有 19 个、分散在 3 个写入点、`source` 与 `sourceId` 语义不同，硬拆成 19 个稀疏列会让操作表变差，且以后加一个事实就要迁移。因此**没有 `022` 删列**：`args_json` 保留，但语义收窄为「回复事实审计」，不再承载待答状态。

迁移 `021_qq_command_pending_state.sql`（单文件、单事务、只增不删）：

- `qq_commands` 新增 `pending_kind`（`drama`/`source`/`size_accept`/NULL）、`pending_action`（`accept`）、`pending_title`、`pending_source_id`、`pending_source_title`、`pending_size_floor_bytes`、`pending_drama_id`。
- `qq_command_choices(command_id, sort_order, kind, drama_id, title, source_id, matched_episodes, best_quality, quality_fallback)`，数组下标即 `sort_order`；`matched_episodes`/`best_quality`/`quality_fallback` 可空，用来保留「键不存在」与「键为 false/null」的区别。
- `qq_command_size_episodes(command_id, sort_order, season, episode, quality, size_bytes, file_name)`。
- `qq_command_size_messages(command_id, sort_order, message_key, link, text, posted_at)` + `qq_command_size_attachments(command_id, message_order, sort_order, attachment_key, file_name, size_bytes, mime_type)`，用于接受后重放发现消息。
- 全部子表 `REFERENCES qq_commands(id) ON DELETE CASCADE`（保留期清理依赖它）。
- 回填带 `json_valid` + `json_type` 守卫；坏 JSON 落空值、不中止。回填后把待答行的 `args_json` 置为 `'{}'`（先回填 `action`/`subscriptionId`，`subscriptionId` 复用既有 `qq_commands.subscription_id`），使该列只剩事实。

代码切换：`updateCommand` 的写入口由 `argsJson` 拆成 `pending`（判别联合）与 `factsJson`；`parseChoiceArgs`/`parseSizeAcceptArgs` 改为按列/子表装配；`GET /api/qq/messages` 的 `args` 字段对待答行由列重建（形状与迁移前一致），非待答行仍取 `args_json`。

验收要点：`选 N` / `接受` / `取消` 三条链路回归；`args` wire 形状不变（含 `qualityFallback:false` 这类显式 false）；历史 `kind=source` 行回填后仍能「选 N」；子表随命令保留期删除级联清理；迁移后运行时代码不再读写待答 JSON。

### 6.3 明确不迁移的三项，及理由

- `events.data_json`：同一 category 内 key 集合就会漂移（`scheduler` 11 种、`qq` 15 种、`task` 8 种），含 `coverage.*` 深度 3 嵌套；关系化需要按 category 建子表 + 兜底 key-value 表，而查询侧无需求、总量仅 362 KB、保留 30 天。真要减负，正确做法是**改写入侧**（`scheduler.coverage` 已与 `subscription_missing`/`reconcile_runs` 重复，可停止入库或只留计数），不是换存储。
- `metadata_cache.result_json`：供应商 DTO 随 provider 变（`hit` 对象），缓存价值在于原样回放；拆列等于把外部契约抄进本地 schema，供应商加字段就要迁移。
- `backups.manifest_json` + 目录 `manifest.json`：备份必须在「空数据目录 + 备份目录」条件下自描述恢复，文件是契约的一部分；DB 行只是镜像。

### 6.4 盘点附带发现（与 JSON 无关但需记账）

- `events` 有 11 条悬空引用（7 条 `ref_type=drama`、4 条 `ref_type=subscription` 指向已删除对象）。日志表没有外键，属预期；若将来给事件加外键必须先回填。
- `data/posters/` 有 1 个孤儿图片（`770fa1ca…jpg`）不被 `poster_assets` 引用；表内无孤儿行。
- 运行库 `schema_migrations` 最大版本已是 `020_size_floor_accept.sql`，说明 016–019 已在当前运行库生效；本文件第 5 节「生产部署：未开始」的表述已过期，按实际部署情况更新。
- `import_batches` / `import_mappings` / `backups` 三表在生产库均为 0 行，第三批若做 `summary_json` 只有代码路径可验证、没有真实数据可演练。

### 6.5 第三批实现与验收记录（2026-11-01）

交付：

- `server/src/db/migrations/021_qq_command_pending_state.sql`：7 个 `pending_*` 列 + `qq_command_choices` / `qq_command_size_episodes` / `qq_command_size_messages` / `qq_command_size_attachments`，带守卫回填；回填后待答行 `args_json` 置 `{}`。
- 代码：`workflow.ts` 的 `updateCommand` 拆 `factsJson` / `pending` / `pendingAction`（标量 + 子表同事务），`loadChoiceArgs` / `loadSizeAcceptArgs` 取代两个 JSON 解析函数；`routes/qq.ts` 的 `commandArgsDto` 由列/子表重建 `args`，列表页按 4 条批量查询装配（无 N+1）。
- 测试：新增 `52-qq-command-pending-migration.test.ts`（7 条：两类选择回填、size_accept 三层结构、accept 行、事实行原样、坏 JSON、级联、迁移序列）；更新 `21/50/51` 的 legacy 待答 seed 与读取方式，`46/48` 的 `MIGRATION_LATEST` 提到 021。

验收（实现者与验收者分离）：

- 实现者：`npm test` 513/513、`tsc --noEmit` 0、wire 对照 5/5 深等；证据 `artifacts/e2e/json-batch3/20261101T052514Z/`。
- 独立验收：`npm test` 513/513、tsc 0；生产库副本两次 020→021，`quick_check=ok`、`foreign_key_check` 空，除 `schema_migrations` 与 4 张新表外 47 张表行数 0 变化；32/32 行 `args` wire 深等，960 个非 `args_json` 列值 0 差异；待答行 1/1 清空、事实行 31/31 逐字节未变；保留期 SQL 删除后子表归零；`data/app.db` md5 未变。证据 `artifacts/lead-acceptance/json-batch3/20261101T053302Z/`。

已知非阻塞缺口（接受，不阻塞上线）：

1. `pending_action='accept'` 后若订阅被删除，重建的 `args.subscriptionId` 变 `null`（旧 JSON 会保留陈旧数字）——新行为更准确，未回填。
2. 上游 JSON 里 `bestQuality: null` 与「键不存在」在列里都落 NULL，重建时统一省略该键（生产无此形状）。
3. 仓库套件未把「021 回填的历史 `kind=source` 行」与「选 N」串成端到端用例；验收 agent 已在生产副本上用 DTO/列映射间接闭合。
4. 30 分钟待答窗口、pending 写入失败注入无专项测试（本批未改变窗口语义）。
5. `size_accept.messages` 的 500 条上限在写路径（`serializeSizeBlockedMessages`）保证，读路径不再重复截断；去重也在写路径完成。
