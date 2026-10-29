# 重试耗尽任务自动退休计划（2026-10-29）

Lead 侧规划/契约。实现与验证由子 agent 执行。

## 1. 背景

任务失败后现有策略：硬失败 3 次 → `failed`；调度器按 10m / 1h / 6h 自动重建 3 次；
仍失败则转 `awaiting_manual`。`computeMissingEpisodes` 把任何已存在任务（包括
`awaiting_manual`）都视为“已跟踪”，导致同一集永久卡住：即使后来出现新来源/新附件，
也不会再建任务。用户要求：**重试超过 3 次后自动删除任务，等待新源再建**。

## 2. 关键约束：只删任务会死循环

`computeMissingEpisodes` 只要求候选 `verdict='matched' OR review_state='confirmed'`。
如果只删任务，下一轮扫描会立刻用同一个坏候选（同一 `attachment_key`）重新建任务，
形成“失败→删除→重建”死循环。因此退休任务时必须同时停用该候选。

## 3. 契约

### 3.1 任务退休（server/src/services/scheduler.ts）

在 `rebuildFailedTaskOrEscalate` 达到 `SCHEDULER_REBUILD_HARD_CAP`（=3）时：

- 若任务候选的 `review_state='auto'`：
  1. 停用候选：`verdict='excluded'`, `review_state='rejected'`,
     `reason='自动重试 3 次仍失败，已停用该候选（等待新的候选/来源）'`；
  2. 删除任务行（释放 `idempotency_key`），级联清理 attempts/archive_operations；
  3. 删除暂存目录 `<downloadsDir>/task-<id>`；
  4. 记录事件：`任务 #X 自动重试 3 次仍失败，已自动删除并停用候选（等待新的候选/来源）`。
- 若候选是人工 `confirmed`：**不自动删除**，保持原 `awaiting_manual` 路径（人的决定优先）。
- 若任务没有 candidate（异常/电影），按原 `awaiting_manual` 处理或仅删除任务（实现时按
  最小风险处理并写测试）。

### 3.2 存量清理

`computeMissingEpisodes` 遇到已存在的 `awaiting_manual` 任务时：
- 若 `scheduler_rebuilds >= 3` 且候选 `review_state='auto'` → 按 3.1 退休（删除+停用候选）；
- 若候选已 `confirmed` 或重建次数不足 → 保持原状（人工处理）。

### 3.3 重新建任务的路径

- 同一坏附件：候选已 `rejected`，`ingestCandidateMessages` 的 upsert 不会覆盖
  （WHERE `review_state='auto'`），不会再次入选。
- 新来源/换源：`saveSubscription` 换源会删除旧 auto 候选；新源扫描产生新候选 → 正常建任务。
- 同源重发/新附件：新的 `attachment_key` 生成新候选行 → 正常建任务。
- 人工确认被停用的候选（`review_state='confirmed'`）→ 可再次建任务。

## 4. 测试

- `rebuilds=3` + auto 候选：下一次扫描自动删除任务、候选变 `verdict=excluded/review_state=rejected`、
  事件落库；再扫描不会重建；插入一个不同 `attachment_key` 的新候选后能正常建任务。
- `rebuilds<3`：仍按 10m/1h/6h 重建（行为不变）。
- 人工 `confirmed` 候选 + `rebuilds>=3`：不删除，保持 awaiting_manual。
- 存量 `awaiting_manual` + `scheduler_rebuilds>=3` + auto 候选：下一次扫描被清理。
- 暂存目录被删除。
- 全量 `npm test` 与基线相比零新增失败。

## 5. 验收

```bash
node --test --test-concurrency=1 server/test/<new>.test.ts server/test/32-missing-episode-governance.test.ts server/test/05-schedule.test.ts
npx tsc -p tsconfig.json --noEmit
npm test
```

证据：`artifacts/e2e/task-retirement/<runId>/`；独立验收：`artifacts/lead-acceptance/<runId>/`。

## 6. 状态

| 项 | 状态 |
|---|---|
| 契约确认 | 用户已提出策略（>3 次自动删除，等待新源） |
| 实现 | 已验收（含对账闭环、裸 #1080 修复） |
| 独立验收 | 已验收（ACCEPT WITH CAVEATS） |
| 线上部署 | 代码在工作区；需重启后生效 |

验收记录：`artifacts/lead-acceptance/20261029T062836Z/report.md`
（定向 33/27/6，6 个均为既有基线失败；tsc exit 0；全量 410/353/57，零新增失败）。
