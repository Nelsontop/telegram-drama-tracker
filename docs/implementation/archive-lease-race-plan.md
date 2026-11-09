# 归档阶段 media_invalid“文件不存在或不可读”根因修复（2026-11-09）

Lead 侧规划/契约。实现与验证由子 agent 执行。上一条「失败任务可重新下载」修复
（`docs/implementation/failed-task-redownload-plan.md`）继续保留，本片修的是**根因**。

## 1. 根因（生产只读取证，任务 #106 与 #110 两次复现）

证据（`events` + `archive_operations` + 文件系统只读检查）：

- #106：`verifying` 08:39:48.371 → `archiving` 08:40:05.308 → 08:40:48.853
  `archiving → retry_scheduled`（`lease_expired`，恰好在 verifying 后 +60s）→ 08:41:09.923
  `retry_scheduled → needs_review`（`media_invalid`）。
- #110（#106 删除后重扫新建）：`verifying` 08:41:55.071 → `archiving` 08:42:11.467 →
  08:42:55.698 `archiving → retry_scheduled`（+60.6s）→ 08:43:01.114
  `retry_scheduled → needs_review`（`media_invalid`，`error_message='归档文件媒体头校验失败：文件不存在或不可读'`）。
- #110 当前行：`needs_review / media_invalid`；`archive_operations.state='failed'`，temp 文件
  ENOENT；**staged 文件仍存在且 SHA-256 与 `expected_sha256` 完全一致**（1,797,465,439 字节）。

因果链：

1. 下载阶段的租约由 10s 定时器续租；下载返回后定时器立刻清理（`download.ts:500-503`）。
2. `verifying` 过渡把租约重置为 `now + 60s`（`download.ts:507-513`）；`archiving` 过渡
   **不刷新租约**（`download.ts:590-598`），归档复制 + 全量 SHA-256 对大文件必然超过 60s。
3. worker tick 每 1s 执行一次 `reclaimExpiredLeases`（`download-worker.ts:87`），
   `requeueExpiredLeases` 把 `archiving` 且租约过期的任务当掉线处理：
   `prepareInterruptedTask` 删除 `archive_operations` 中 `state='intent'` 的 temp 文件并把任务改回
   `retry_scheduled`（`task-queue.ts`）。
4. 仍在执行的归档 worker：`sha256File` 用的是已经打开的 fd，删路径不影响读取，
   所以 `verifyCopy` 仍返回成功；紧接着 `probeMediaFile(tempAbs)` 用路径 `stat` → ENOENT →
   返回“文件不存在或不可读”。
5. `applyArchiveOutcome` 重新读取任务后用同一 `generation` 写回，把 `retry_scheduled`
   覆盖成 `needs_review(media_invalid)`，形成用户看到的“下载失败/媒体头校验失败”。

## 2. 契约

### 2.1 租约覆盖完整生命周期（主修复，`services/download.ts`）

- 新增单一租约保活器（timer + `activeLeaseRenewTimers` 计数，`unref`，10s 周期，
  测试可经 `setLeaseRenewIntervalForTests` 缩短；续租失败仍静默，沿用现有兜底）。
- `processTask()`：认领后即启动，**整个函数体**（下载 → 校验 → 归档 → 写库）结束后在
  外层 `finally` 停止；删除下载分支内的旧 timer，避免双计时器。
- `resumeStagedTask()`：claim 成功后启动，归档结束（含异常/提前 return）后停止；
  覆盖 `waiting_storage` 恢复归档这条同样会超 60s 的路径。
- 进程真崩溃时不续租，`requeueExpiredLeases` 的原恢复语义不变。
- 断言：`processTask` / `resumeStagedTask` 返回后 `activeLeaseRenewTimersForTests() === 0`。

### 2.2 归档结果不得覆盖已被接管的任务（`services/download.ts`）

`applyArchiveOutcome()` 重新读取 current 后：

- 若 `current.generation !== task.generation` 或 `current.state !== 'archiving'`：
  **不写状态、不改 attempt、不删暂存**，记录一条 `recovery` info 事件
  （“归档结果已丢弃：任务已被重新排队/接管”），直接 return。
- 其余分支保持现状（`completed` / `waiting_storage` / `needs_review` / `retry_scheduled` / `cancelled`）。

### 2.3 临时文件不可读 ≠ 媒体非法（`lib/media.ts`、`services/archive.ts`、`services/download.ts`）

- `MediaProbe` 增加 `unreadable: boolean`（仅 `stat` 失败为 true）；reason 追加 errno code：
  `文件不存在或不可读（ENOENT）`（无 code 时用 message）。`probeMediaBytes` 固定 `unreadable:false`。
- `archive.ts` `archiveTask()`：`!probe.ok && probe.unreadable` →
  `{ kind:'retry_scheduled', errorCode:'archive_temp_missing', errorMessage:'归档临时文件不可读：…' }`，
  temp 清理、op 置 `failed`、写 `archive` error 事件；**staged 保留**（重试只重归档，不重下）。
  其它 `!probe.ok`（文件过小 / 未知容器 / 扩展名不符）维持 `needs_review(media_invalid)`。
- `download.ts` `processTask()` 对 staged 文件的 probe：`probe.unreadable` →
  `finalizeFailure(..., { kind:'retry', code:'staging_unreadable', ... })`，不得落入
  `needs_review(media_invalid)`。

### 2.4 测试缝合（`services/archive.ts`）

新增 `setArchiveHooksForTests({ afterVerifyCopy?: (ctx:{tempPath:string; opId:string}) => void|Promise<void> } | null)`，
位置在 `verifyCopy` 成功之后、`probeMediaFile` 之前；生产默认 null，测试用后必须重置。

## 3. 测试（新增 `server/test/79-archive-lease-race.test.ts`）

1. 租约保活：`processTask` + mock 下载，`setLeaseRenewIntervalForTests(20)`、`leaseMs≈200`，
   `afterVerifyCopy` 挂起 ≥600ms；在挂起期间用**真实当前时间**调用
   `requeueExpiredLeases(new Date())` → 任务不被重排（仍 `archiving`、无 `lease_expired` 事件）；
   放行后任务 `completed`、media_files 有行、暂存清理、timer 计数归 0。
   （若保活缺失，该调用会重排并删 temp。）
2. temp 在 verify 后消失：`afterVerifyCopy` 里 `unlink(tempPath)` → `archiveTask` 返回
   `kind='retry_scheduled'`、`errorCode='archive_temp_missing'`，**不是** `needs_review/media_invalid`；
   staged 文件仍存在且哈希不变。
3. `probeMediaFile(不存在路径)` → `ok=false`、`unreadable=true`、reason 含 `ENOENT`。
4. 过期接管后旧归档结果被丢弃：把任务改成 `retry_scheduled`（同 generation）后调用
   `applyArchiveOutcome`（测试导出）传入 `needs_review` → 状态仍 `retry_scheduled`、attempt 不变、
   暂存文件仍在。
5. 回归：普通 `processTask` 成功流程（默认租约）→ `completed`、timer=0、无新增 `lease_expired`。

## 4. 验收

影响面：`download.ts`（worker 生命周期）、`archive.ts`、`lib/media.ts` → **M**。

```bash
node --test --test-concurrency=1 \
  server/test/79-archive-lease-race.test.ts \
  server/test/78-review-redownload.test.ts \
  server/test/04-download.test.ts \
  server/test/06-recovery.test.ts \
  server/test/07-storage.test.ts \
  server/test/13-manual-tasks.test.ts \
  server/test/31-storage-free-bytes.test.ts \
  server/test/34-task-pagination.test.ts \
  server/test/39-task-retirement.test.ts \
  server/test/49-task-push-all-groups.test.ts \
  server/test/70-media-merge.test.ts
npx tsc -p tsconfig.json --noEmit
```

（本片不改前端，不要求 `build:web`；若顺手改了前端必须补跑。）
证据：`artifacts/e2e/archive-lease-race/<runId>/`。
独立验收：`artifacts/lead-acceptance/<runId>/report.md`。

## 5. 不做

- 不提高 60s 租约、不改 `requeueExpiredLeases` 的预算策略；
- 不改 archive 的发布/冲突语义，不自动合并或覆盖目标文件；
- 不删除/迁移生产数据；`data/app.db` 只读。
