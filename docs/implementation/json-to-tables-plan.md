# 业务 JSON 关系化计划（2026-10-30）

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
| 迁移 018（候选/意图/规则历史，第二批） | 待验收（`018_candidate_intent_revision_tables.sql` + `48-json-batch2-migration.test.ts` 回填测试） |
| 第二批代码切换 | 待验收（`catalog.ts`/`scheduler.ts`/`routes/tasks.ts`/`qq/workflow.ts`/`routes/qq.ts`/`download.ts` 只读写 `parsed_*`/`intent_*`/revision 子表；DTO 形状不变） |
| 迁移 019（删第二批旧列） | 待验收（`019_drop_candidate_intent_revision_json.sql`：删 `parsed_json`/`intent_json`/`rules_json`） |
| 全量测试 | 已通过：`npm test` 481 通过 / 0 失败（016/017 批次）；第二批见实现备注 |
| 生产库副本演练 | 已通过（`VACUUM INTO` 副本上跑 016+017，行数/抽样一致；见 `artifacts/lead-acceptance/json-migration-20261030T061730Z/`） |
| 独立验收 | 待验收（由 Lead/独立验收 agent 复核证据） |
| 生产部署 | 未开始（需备份生产库后由运维执行） |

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
