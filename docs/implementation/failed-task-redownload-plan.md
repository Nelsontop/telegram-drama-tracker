# 下载失败任务重新扫描/手动下载可重新下载（2026-11-09）

Lead 侧规划/契约。实现与验证由子 agent 执行。

## 1. 现象与根因（基于生产只读诊断）

生产库快照（2026-11-09T08:33Z）中没有 `failed` 行；真正卡住的是任务 **#106**：

- 2026-11-08 S01E08 下载完成后媒体头校验失败 → `needs_review`（`error_code='media_invalid'`），暂存已清理；
- 2026-11-09 手动扫描 #11：`覆盖率缺集 1 个 … 可自动下载 0 个`；
- 原因是 `scheduler.hasLiveTask()` 把所有非 `failed`/`cancelled` 状态都算“仍在跟踪”，
  `needs_review` 永远算 live，`computeMissingEpisodes()` 不会重建它，扫描也不会把它排回队列；
- 唯一出路是操作员手动 `DELETE /api/tasks/106`，再扫描才创建 #110。

同时存在第二处阻塞：`createTask()` 只要幂等键或同目标已有行就一律返回 `duplicate`，
即使该行是 `failed` / `cancelled` / `needs_review(media_invalid)`。因此：
- 详情页点击缺集下载 → 返回旧任务 → 前端提示「已有任务」→ 永远不会重新下载；
- `POST /api/candidates/:id/download`、电影下载同样；
- 每日对账 `createTask` 也无法复活失败任务。

## 2. 契约

### 2.1 分类（shared，`services/task-queue.ts`）

- `isScanRetryableTask(task)`：自动扫描可以重新排队的终态。
  - `state='failed'`；
  - `state='needs_review' AND error_code='media_invalid'`（下载/归档校验失败，暂存已清理或无意义）。
  - **不含** `cancelled`（用户主动取消，自动扫描不得复活）、`needs_review` 的
    `archive_conflict` / `publish_unsupported` / `episode_missing` / `web_changed`（需人工或适配器修复）。
- `isRevivableTask(task)`：显式用户动作（手动下载接口/手动扫描点击）可复活的终态。
  - `failed`、`cancelled`、`needs_review + media_invalid`。
- `hasLiveTask()` 必须把 `isScanRetryableTask` 的行视为**不 live**，但 `cancelled` 与
  其它 `needs_review` 保持 live（现有语义不变）。

### 2.2 调度扫描（`services/scheduler.ts`）

`computeMissingEpisodes(subscription, drama, airedBoundary, now, options?)`：

- 新增可选参数 `{ manual?: boolean; onRetried?: (taskId: number) => void }`；
- 已有 `awaiting_manual` + `scheduler_rebuilds >= cap` 的退休逻辑不变；
- 命中 `existingTask` 且 `isScanRetryableTask(existingTask)` 时：
  - `manual === true` → 立即 `retryTask(existingTask.id)`（`state='queued'`，预算清零，attempts+1），
    成功则 `onRetried(id)`；**不建新任务**；
  - 否则 → 走现有 `rebuildFailedTaskOrEscalate` 退避重建（10m / 1h / 6h，次数用尽后退休/转人工）。
- `rebuildFailedTaskOrEscalate` 放宽入口：接受 `failed` 与 `needs_review(media_invalid)`，
  重建时清空 `error_code` / `error_message`。
- 顺序：先处理 retryable 任务，再 `hasLiveTask`，最后 `existingTask`（非 retryable 的 live 保持跳过）。
- `runSubscription` 传 `manual: options.manual === true` 并收集 `retriedTaskIds`；
  `runSubscription` / `ManualScanResult` 增加 `tasksRetried`、`retriedTaskIds`；
  扫描事件 message 追加「重新排队 N 个失败任务」，事件 data 带这两个字段。
- 搜索命中小文件路径（`acceptSizeFloorResources` 附近，第 ~1099 行）按 manual 语义调用。

### 2.3 建任务（`services/task-queue.ts`）

`CreateTaskInput` 增加 `reviveTerminal?: boolean`（默认 false，保持现有 duplicate 语义）。

`createTask()`：

1. 幂等键命中：
   - `reviveTerminal === true` 且 `isRevivableTask(existing)` → 复活该行，返回 `duplicate:false`；
   - 否则维持 `duplicate:true`。
2. `sameTarget` 冲突：只有 `reviveTerminal === true` 时才把终态任务纳入查询并复活；
   默认行为不变（现查询仍排除 `failed`/`cancelled`）。
3. 复活写入：`state='queued'`、`attempts=attempts+1`、`next_retry_at=NULL`、`progress_bytes=0`、
   `total_bytes=NULL`、`result_unknown=0`、`error_code=NULL`、`error_message=NULL`、
   `network_retries=0`、`recovery_retries=0`、`hard_failures=0`、`scheduler_rebuilds=0`、
   归档进度清空、lease 清空；并用入参更新 `candidate_id/episode_id/drama_id/target_path/
   target_quality/segment_index`；`automated` 保持原值。
4. 若候选或目标路径与旧行不同：删除 `<downloadsDir>/task-<id>` 暂存目录（best-effort），
   避免 `findReusableStagedAttempt` 复用旧候选的已校验字节；相同路径保留暂存以便“归档重试不重下”。
5. 写事件：`任务 #X 已重新排队（重新下载，原状态 …）`。

### 2.4 调用方

- `reviveTerminal: true`：`POST /api/dramas/:id/episodes/:season/:episode/download`、
  `POST /api/candidates/:id/download`、`POST /api/dramas/:id/movie/download`（强制/普通手动路径）、
  `startMovieDownload(..., {automated:false})`。
- `reviveTerminal` 不传：调度器 `enqueueMissingTasks` / `enqueueMovieTask`、每日对账
  （避免无预算的自动循环；自动路径由 2.2 的退避/退休机制负责）。
- 前端：`web/src/types.ts` + `web/src/api.ts` 增加 `tasksRetried` / `retriedTaskIds`；
  `DramaDetail.tsx` 扫描成功文案在 `tasksRetried > 0` 时显示「重新排队 N 个任务」；
  `buildScanHint` 在 `tasksRetried > 0` 时不再返回「没有可补的缺集」。

## 3. 测试（新增 `server/test/78-review-redownload.test.ts`）

用现有 harness（参考 `04-download` / `32-missing-episode-governance` / `39-task-retirement`）：

1. `needs_review(media_invalid)` + 定时 tick：任务变为 `retry_scheduled`，`next_retry_at = now + 10m`，
   `scheduler_rebuilds=1`，同一 task id，不新建任务。
2. `needs_review(media_invalid)` + 手动扫描 `POST /api/dramas/:id/scan`：同一任务立即 `queued`，
   `attempts` 递增、三类重试预算清零，`scan.tasksRetried=1`、`retriedTaskIds=[id]`，任务表行数不变。
3. 手动扫描后驱动 tick / mock 下载成功 → `completed` 且 `media_files` 有相应行（证明真的重新下载）。
4. `needs_review(media_invalid)` + `POST /api/dramas/:id/episodes/:s/:e/download`：
   201、`duplicate=false`、同 task id、`state='queued'`、无新增任务行。
5. `state='failed'` + 同一手动下载接口：复活（覆盖旧 failed 记录）。
6. `state='cancelled'` + 手动下载接口：复活；但**定时/手动扫描都不自动复活 cancelled**。
7. `needs_review(archive_conflict)`：扫描不重排、手动下载仍 `duplicate=true`，状态不变。
8. `needs_review(media_invalid)` + `scheduler_rebuilds >= cap` + auto 候选：下一次扫描按退休策略
   删除任务并停用候选（复用 39 的行为，不回退）。
9. 沿用回归：live `queued` 任务重复手动下载仍 `duplicate=true`（不重置进行中任务）。

## 4. 验收

影响面：`task-queue`、`scheduler`、`dramas/tasks` 路由、`DramaDetail` 前端 → **M**。

```bash
node --test --test-concurrency=1 \
  server/test/78-review-redownload.test.ts \
  server/test/04-download.test.ts \
  server/test/05-schedule.test.ts \
  server/test/07-storage.test.ts \
  server/test/13-manual-tasks.test.ts \
  server/test/20-aired-boundary.test.ts \
  server/test/32-missing-episode-governance.test.ts \
  server/test/34-task-pagination.test.ts \
  server/test/36-initial-backfill.test.ts \
  server/test/38-initial-catchup.test.ts \
  server/test/39-task-retirement.test.ts \
  server/test/40-episode-fallback.test.ts \
  server/test/44-search-seed.test.ts \
  server/test/49-task-push-all-groups.test.ts \
  server/test/54-auto-switch-source.test.ts
npx tsc -p tsconfig.json --noEmit
npm run build:web
```

证据：`artifacts/e2e/failed-task-redownload/<runId>/`（命令输出 + 断言数）。
独立验收：`artifacts/lead-acceptance/<runId>/report.md`（另一子 agent）。

## 5. 不做

- 不改数据库 schema / 迁移、不改退休策略的阈值与候选停用行为；
- 不复活 `cancelled` 于自动扫描，不自动复活 `archive_conflict` / `web_changed`；
- 不改 QQ 消息文案的主路径（扫描若已重排，QQ 回「正在下载」视为正确）。
