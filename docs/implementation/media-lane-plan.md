# 切片 H3：媒体车道（merge 与 download 不再抢同一时段）

> **2026-12-20 变更（已验收）：本页 §1–§6 的「单 owner 互斥 + mergeRequested」
> 已被双独立车道取代（历史 H3 记录保留在下方）。**现行契约：
> `server/src/services/media-lane.ts` 是 `{download, merge}` 两条独立单飞闸；
> `tryAcquireMediaLane(lane)` 只检查/占用本 lane，`releaseMediaLane(lane)` 只清本 lane，
> `mediaLaneState()` 返回 `{download:boolean, merge:boolean}`；`requestMergeLane` /
> `clearMergeRequest` / `mergeRequested` 已删除。download 占用时 `runMergeTick` 照常合并，
> merge 占用时 `claimAndProcessOne` 照常认领；同一 lane 内仍互斥。测试见
> `server/test/97-media-lane.test.ts`（9 用例）与 `server/test/70-media-merge.test.ts`；
> 本轮验收记录见 `verification.md` 2026-12-20「媒体车道拆分（下载与合并独立）」。

- 状态：历史切片已验收（2026-11-13；2026-12-20 被双独立车道取代）
- 触发：2026-11-12《后会友期》期下 seg1 下载时，期上 7.15 GB 合并作业同时开始
  （合并入队 12:02:29.531Z，task #129 认领 12:02:29.519Z），下载流读取 65s 无响应。
  H2 已让这种超时可重试，本切片消除争用本身。

## 1. 目标

同一时刻只允许一条重媒体作业：要么在下载，要么在合并/校验；不允许两者并行。
下载队列不因此长期饥饿，合并也不会因为下载队列持续有活而永远排不上。

## 2. interface（Lead 定稿）

新模块 `server/src/services/media-lane.ts`（进程内单飞，纯状态机 + 测试 seam）：

```ts
export type MediaLane = 'download' | 'merge';
export function tryAcquireMediaLane(lane: MediaLane): boolean;
export function releaseMediaLane(lane: MediaLane): void;
export function requestMergeLane(): void;      // merge 想进场：挡住新的 download claim
export function clearMergeRequest(): void;     // 没有待合并工作时撤销
export function mediaLaneState(): { owner: MediaLane | null; mergeRequested: boolean };
export function resetMediaLaneForTests(): void;
```

规则：

- `tryAcquireMediaLane('download')`：`owner === null && !mergeRequested` 才成功；
- `tryAcquireMediaLane('merge')`：`owner === null` 才成功；成功后 `mergeRequested = false`；
- 同一 lane 重复 release 不得清掉别人的 owner；不同 lane 的 release 无效；
- 所有状态读写同步（单线程事件循环内无竞态）。

## 3. 接线

### 3.1 下载侧 `services/download.ts::claimAndProcessOne`

```
if (!tryAcquireMediaLane('download')) return null;
try {
  const task = claimNextTask(...);
  if (!task) return null;
  await processTask(task, options);
  return {...};
} finally { releaseMediaLane('download'); }
```

- 拿不到车道 = 本轮不认领（返回 `null`），下载 worker 语义不变（下一次 tick 再来）。
- 不改变认领、租约、重试与状态机。

### 3.2 合并侧 `services/media-merge.ts::runMergeTick`

- tick 开头（`disabled`/`maintenance` 判定之后）先 `clearMergeRequest()`；
- 找到**确实有活且 due** 的 job 后（`selectDueJob` 之后、`markJobRunning` 之前）：
  - `tryAcquireMediaLane('merge')` 失败 → `requestMergeLane()` 并返回
    `{ processed: false, outcome: 'busy' }`（不标记 running、不消耗 attempts）；
  - 成功 → `try { ...现有 processUnit/cleanup 逻辑... } finally { releaseMediaLane('merge'); }`。
- `MediaMergeOutcome` 追加 `'busy'`（纯加法）。
- 合并失败路径的 `markJobFailed` / 事件保持不变。

### 3.3 不变量

- 不改任务状态机、重试预算、租约、备份维护态语义。
- 不改 DTO/wire/DB/迁移/前端；不新增环境变量。
- 同一时刻只有一个重媒体作业；进程重启后车道自然清空（无持久化）。
- 合并 tick 每 1s 重试，`busy` 不写事件、不写 attempts（避免噪音）。

## 4. 测试

新增 `server/test/97-media-lane.test.ts`：

1. 车道纯状态机：download 占用时 merge 失败；merge 请求后 download 失败；
   merge 成功后 `mergeRequested=false`；错误 lane 的 release 不释放；
   `resetMediaLaneForTests` 清空。
2. `claimAndProcessOne`：车道被 merge 占用时**不认领**（用 spy 证明 `claimNextTask` 未被调用），
   返回 `null`；释放后下一次正常认领。
3. `runMergeTick`：车道被 download 占用时返回 `busy`，且 job 仍为 `pending`、`attempts` 不变；
   download 释放后下一 tick 正常合并（用现有 merge fixture 或最小可达路径）。
4. 回归：`MEDIA_MERGE_ENABLED=0`、维护态、无候选时行为不变。

定向命令：

```bash
node --test server/test/97-media-lane.test.ts server/test/70-media-merge.test.ts \
  server/test/69-old-message-download.test.ts server/test/93-scan-run.test.ts
npx tsc -p tsconfig.json --noEmit
```

证据：`artifacts/e2e/media-lane-<runId>/`。

## 5. 不在范围

- ffmpeg `nice`/`ionice`、合并限速、跨进程协调（单实例部署，进程锁已保证）。
- 下载并发度调整（当前一次只跑一个下载）。

## 6. 实现备注（2026-11-13）

实现文件：

- 新增 `server/src/services/media-lane.ts`：`owner` + `mergeRequested` 两个进程内
  变量，全部同步读写；`tryAcquireMediaLane(releaseMediaLane)` 按 §2 规则实现，
  `releaseMediaLane` 只在 `owner === lane` 时清空（重复/错误 lane 的 release 无效）。
- `services/download.ts::claimAndProcessOne`：入口先 `tryAcquireMediaLane('download')`，
  失败直接返回 `null`（不触碰 `claimNextTask`）；整个认领 + 处理包在
  `try/finally` 中，`finally` 释放。
- `services/media-merge.ts::runMergeTick`：`disabled`/`maintenance` 判定后
  `clearMergeRequest()`；`selectDueJob` 命中后先 `tryAcquireMediaLane('merge')`，
  失败则 `requestMergeLane()` 并返回 `{ processed:false, outcome:'busy' }`；
  成功才 `markJobRunning`，原 processUnit/cleanup 逻辑整体包进
  `try/finally { releaseMediaLane('merge') }`。`MediaMergeOutcome` 追加 `'busy'`
  （纯加法，无其它消费方做穷尽 switch）。

不变量确认：

- `clearMergeRequest()` 与 `tryAcquireMediaLane('merge')` 之间没有 `await`（作业
  发现与句柄查询都是同步 SQL），因此“撤销请求 → 重新请求”在事件循环内是原子的，
  download tick 不可能插进这个窗口抢到车道。
- 没有待合并工作时 tick 以 `idle`/`skipped` 结束且 `mergeRequested === false`，
  下载不会被永久挡住；`busy` 不写事件、不写 attempts、不标 running。
- 未改任务状态机/重试预算/租约/维护态/备份语义，未新增环境变量，无 DB/迁移/
  DTO/前端改动。车道无持久化，进程重启自然清空。

测试：

- 新增 `server/test/97-media-lane.test.ts`（8 个用例，覆盖 §4 四组断言，含真实
  ffmpeg 两段合并的 busy→放行路径）。
- 契约 §4.2 的 “spy 证明 `claimNextTask` 未被调用” 在 strip-only ESM 下无法
  monkey-patch 模块命名空间导出，改为等价证据：认领本应产生的全部 DB 副作用
  （`state` 仍 `queued`、`attempts` 0、`lease_owner` NULL、`task_attempts` 0 行）
  一条都不出现，释放后同一个任务被正常认领（`attempts` 1）。
- 定向命令：`node --test server/test/97-media-lane.test.ts server/test/70-media-merge.test.ts
  server/test/69-old-message-download.test.ts server/test/93-scan-run.test.ts`（42/42 pass）、
  `npx tsc -p tsconfig.json --noEmit`（pass）；补充 download 相关回归
  `04` `96` `79`（29/29）与 `13` `34` `39` `49` `07`（28/28）。
- 证据：`artifacts/e2e/media-lane-<runId>/`。
