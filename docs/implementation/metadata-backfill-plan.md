# 元数据每日自动重抓（定时器）

## 1. 背景与目标

新建剧集时已经会异步跑一次元数据补全（`enqueueDramaMetadata`），但之后不再更新。
provider 数据会变化：例如《嫁金钗》首次抓到总集数 33，后来百科改为 30；封面、简介、主演等也可能更新。
用户只能进详情页手动点「刷新元数据」。

本切片增加一个周期性任务：后台 worker 每天把所有剧集重新抓取一遍，自动把 provider 的最新值写回剧集信息。
刷新仍走现有串行队列、provider 链和审计逻辑；手动编辑过的剧集也参与（用户决策）。

## 2. 产品决策（2026-11-09，第二次修订）

| 决策 | 取值 |
| --- | --- |
| 触发条件 | **所有未完结剧集**，`metadata_fetched_at` 为空或距上次抓取 ≥ 24h |
| 已完结剧集 | `dramas.status = 'completed'`（界面「已完结」）**跳过**，不再重抓 |
| 扫描间隔 | 10 分钟（`METADATA_BACKFILL_INTERVAL_SECONDS`，默认 600s） |
| 同一剧集重试间隔 | 24 小时（`METADATA_BACKFILL_RETRY_HOURS`，默认 24h） |
| 单次扫描上限 | 3 部（`METADATA_BACKFILL_BATCH`，默认 3） |
| 是否绕过缓存 | **是，force=true**：provider 成功缓存 TTL 是 30 天，不绕过就抓不到百科/豆瓣的更新 |
| 手动编辑的剧集 | **也重抓**；沿用既有策略，写回时审计记录「覆盖了手动值」 |
| 开关 | 仅环境变量，默认开启；沿用 `autoEnrich` 总开关，设置页不加开关 |
| 备份恢复期间 | 与 scheduler 一致，`isMaintenanceActive()` 为真时跳过 |

## 3. 实现契约

### 3.1 模块 `server/src/services/metadata/backfill.ts`

导出：

```ts
export interface MetadataRefreshSweepResult {
  /** 本轮 SQL 命中的到期剧集数（已按 batch 截断）。 */
  candidates: number;
  /** 实际调用 enqueueDramaMetadata 的剧集数。 */
  scheduled: number;
  /** 因开关/维护/batch 之外原因未排队的数量（candidates - scheduled，正常为 0）。 */
  skipped: number;
  dramaIds: number[];
}

export function metadataBackfillEnabled(): boolean;       // METADATA_BACKFILL_ENABLED，默认 true
export function metadataBackfillIntervalMs(): number;     // METADATA_BACKFILL_INTERVAL_SECONDS 默认 600，夹 60..86400
export function metadataBackfillRetryMs(): number;        // METADATA_BACKFILL_RETRY_HOURS 默认 24，夹 1..720
export function metadataBackfillBatchSize(): number;      // METADATA_BACKFILL_BATCH 默认 3，夹 1..20

export function refreshDueDramaMetadata(options?: {
  now?: Date;
  max?: number;
  retryAfterMs?: number;
}): MetadataRefreshSweepResult;
```

行为：

1. `METADATA_BACKFILL_ENABLED` 关闭、`getMetadataDeps().autoEnrich()` 为 false、或
   `isMaintenanceActive()` 为真时直接返回全 0，不查库、不写事件。
2. 查询到期剧集（不再判断封面/任何字段是否缺失）：
   - `dramas.status <> 'completed'`（已完结剧集跳过；`paused`/`dropped`/`planned` 仍参与）；
   - `metadata_fetched_at IS NULL OR metadata_fetched_at <= now - retryAfterMs`；
   - 不排除 `metadata_provider='manual'`。
3. 排序：从未抓取过的优先，其次 `metadata_fetched_at` 最旧，最后按 `id`。
4. 逐部调用 `enqueueDramaMetadata(id, { force: true })`：
   - 必须是 `force: true`，否则 30 天成功缓存会让每日重抓变成「读缓存」，抓不到总集数更新；
   - 不 await 网络任务，只入队；`pendingByDrama` 天然去重；
   - 用 `.catch(() => undefined)` 保证定时器不因单部失败中断。
5. `scheduled > 0` 时写一条 `category='metadata'` 事件：
   `每日元数据重抓：发现 N 部剧集到期，已排队 M 部`，data 带 `dramaIds`、`retryAfterHours`、`batch`。
   没有命中时不写事件，避免每 10 分钟刷屏。
6. 重试锚点复用 `metadata_fetched_at`：刷新成功/失败都会更新它，因此一部剧在一次尝试后至少 24h 才会再试；
   不需要新增数据库列或迁移。

### 3.2 worker 接入 `server/src/workers/metadata-worker.ts`

保留现有 `metadata-maintenance` handler 名称与 60s 缓存维护节奏，在同一 handler 内追加：

```ts
let lastSweepAt = 0;
const now = Date.now();
if (now - lastSweepAt >= metadataBackfillIntervalMs()) {
  lastSweepAt = now;
  refreshDueDramaMetadata();
}
```

- handler 不 await 重抓网络任务，避免 20s provider 预算阻塞共享 tick pump（下载/调度）。
- 进程重启后内存节流归零，但数据库的 `metadata_fetched_at` 仍然保证同一部剧 24h 内不会重复请求。

### 3.3 现有刷新逻辑

`refreshDramaMetadata` 已支持 `force` 并绕过 `metadata_cache`（成功 30d / 失败 1d），
本切片不修改 provider 抓取、字段应用、海报下载和审计逻辑。手动剧集被覆盖时，
现有 `buildAuditNote` 会追加「覆盖了手动值」。

## 4. 失败路径

| 场景 | 期望 |
| --- | --- |
| provider 无结果 / 抓取失败 | 剧集保留原值，`metadata_fetched_at` 更新；24h 后重试；不抛错、不影响 worker 心跳 |
| provider 数据变化（如 33 → 30 集） | 下一次每日重抓写回最新值，事件记录 `总集数 33 → 30` |
| 封面下载失败 | 刷新仍写入其它字段；`poster_url` 不变；24h 后重试 |
| 队列中已有同一部剧 | `enqueueDramaMetadata` 返回已有 promise，不并发跑两次 |
| 备份/恢复维护中 | 本轮直接跳过 |
| `APP_METADATA_ENRICH=0` | 整个自动重抓关闭（创建时和定时器都不跑） |
| 手动编辑过的剧集 | 参与重抓，provider 非空字段覆盖手动值，审计注明「覆盖了手动值」 |
| 已完结剧集（`status='completed'`） | 永久跳过，不再打 provider；用户把它改回「追更中」后恢复参与 |

## 5. 测试与验收

修改 `server/test/80-metadata-backfill.test.ts`，必须覆盖：

1. 到期剧集（`metadata_fetched_at IS NULL`）→ 命中、排队；`metadataQueueIdle()` 后 provider 最新值写回。
2. `metadata_fetched_at` 在 24h 内 → 不命中；早于 24h → 命中。
3. **force 证据**：预先写入一条 30 天有效的 provider 成功缓存（含旧总集数），fake provider 返回新总集数；
   重抓后 DB 变成新值（证明没有读 30 天缓存）。
4. `metadata_provider='manual'` 且到期 → 参与重抓，值被覆盖，`metadata_note` 含「覆盖了手动值」。
5. 已有封面的剧集同样参与，不再以「缺封面」为条件。
6. `autoEnrich=false`、`METADATA_BACKFILL_ENABLED=0`、维护中 → 全 0 且不写事件。
7. batch 上限：两部到期、`max=1` 时只排队一部。
8. provider 失败不抛错，`metadata_fetched_at` 更新，下一轮（重试窗口内）不再命中。
9. 事件只在命中时写一条，message/data 字段符合契约。
10. 综艺/电影同样参与，且不改变 `media_type`。
11. **已完结跳过**：`status='completed'` 且 `metadata_fetched_at` 已过期 → 不命中、provider 不被调用；
    手动改回 `watching` 后同一部剧恢复命中。
12. 环境变量默认值与上下限夹取。

验收命令（实现者与验收者各跑一次）：

```bash
node --test server/test/80-metadata-backfill.test.ts
METADATA_BACKFILL_BATCH=1 METADATA_BACKFILL_RETRY_HOURS=1 node --test server/test/80-metadata-backfill.test.ts
node --test server/test/22-metadata.test.ts server/test/23-metadata-e2e.test.ts \
  server/test/24-metadata-overwrite.test.ts server/test/26-metadata-extended.test.ts \
  server/test/27-media-type.test.ts server/test/29-metadata-auto-apply.test.ts \
  server/test/30-metadata-merge.test.ts server/test/61-metadata-variety.test.ts
npx tsc -p tsconfig.json --noEmit
```

不涉及 `web/src`、数据库迁移、路由或下载/归档逻辑，无需 `npm run build:web` 与全量 `npm test`。

## 6. 范围外

- 不做 provider 选择策略/频率自适应；固定 24h 退避 + 10 分钟扫描。
- 不做设置页开关（按用户决策使用环境变量）。
- 不主动清理或跳过外部 `poster_url`。
- 不检查封面文件是否损坏（已有 `poster_assets` 记录但文件丢失的极端场景）。
