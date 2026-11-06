# 全局异常捕获与 QQ 告警（incident alerts）实施计划

状态：**已验收（PASS）**——全量 720/720、tsc 0、build:web 0、VS10 10/10；验收记录见 `docs/implementation/verification.md` §27，证据见 `artifacts/lead-acceptance/incident-alerts/20261106T105329Z/`
日期：2026-11-06
关联：ADR 0005（告警走 QQ 主动消息）、`docs/implementation/api-contract.md`、`docs/implementation/verification.md`

---

## 0. 一句话目标

补上「异常 → 事件 → QQ 告警」之间缺失的桥接：进程级未捕获异常、HTTP 5xx、worker 崩溃、关键业务彻底失败都要落事件并在 1 分钟内推到 QQ；同时用签名去重 + 小时限额防止刷屏，崩溃时先落盘再发送，发不出去下次启动补发。

---

## 1. 现状与根因（已核实的证据）

数据来源：`data/app.db` 只读查询（2026-11-06）+ 代码走查。

| 事实 | 证据 |
| --- | --- |
| 告警通道正常 | `alert_messages` 13 条全部 `sent`：12 条 `daily.summary` + 1 条测试消息；每天 19:00 的日报确实送达 |
| 业务 P0 告警为 0 | 上述 13 条里没有任何事件类告警 |
| 映射表过窄 | `server/src/services/alerts.ts` 的 `ALERT_EVENT_MAP` 仅 4 项：`reconcile.gap_found`、`task.awaiting_manual`、`qq.gateway_disconnected`、`instance.lock_conflict` |
| 真实错误类别不在映射内 | 近 30 天 `severity='error'`：`qq` 36 条、`task` 7 条、`recovery` 1 条，全部未命中映射 |
| 网关事件从未产生 | `qq.gateway_disconnected` 在 `events` 表中 0 条（需持续断线 ≥3 分钟才触发） |
| 进程级兜底缺失 | 全仓库无 `process.on('uncaughtException')` / `unhandledRejection`，崩溃即静默退出 |
| HTTP 5xx 不落事件 | `server/src/app.ts` 的 `setErrorHandler` 只写 `request.log.error` |
| worker 失败不告警 | `server/src/workers/registry.ts` 的 `runTickOnce` 仅 `recordEvent({category:'worker'})` |
| 定时器隐患 | `startWorkerLoop` 中 `void runTickOnce().finally(...)` 无 `.catch`，自身 reject 会变成未处理 rejection |

**结论**：不是发送失败、不是 QQ 配额问题，而是「异常/事件 → 告警」的分类与捕获层没有接上。

---

## 2. 已确认的产品决策

| 决策点 | 结论 |
| --- | --- |
| 告警范围 | 真异常 + 关键业务失败（白名单，见 §3） |
| 崩溃行为 | `uncaughtException`：通知后 `exit(1)`；`unhandledRejection`：通知后继续运行 |
| 降噪 | 异常签名 1 小时内去重 + 全局每小时最多 6 条，超出合并汇总 |
| 正文内容 | 不含堆栈；堆栈只写本地 `events.data_json` |

补充决策：

- 关键业务失败一律用 **P0 即时发送**。现有 P1 语义是“等到 19:00 日报窗口”，不能用于故障通知；P1 继续只服务每日摘要。
- 关机流程中（`shuttingDown = true`）不再产生新告警。

---

## 3. 触发白名单

| 触发源 | category | 级别 | 备注 |
| --- | --- | --- | --- |
| 未捕获异常 | `incident.uncaught_exception` | P0 | 通知后退出 |
| 未处理 Promise | `incident.unhandled_rejection` | P0 | 通知后继续 |
| HTTP 5xx | `incident.http_5xx` | P0 | 按 `method + route + code` 归一 |
| worker tick 抛错 | `incident.worker_tick_failed` | P0 | 带 worker 名 |
| 告警维护 tick 抛错 | `incident.alert_maintenance_failed` | P0 | 现 `alert.maintenance_failed` 改走统一入口 |
| 任务硬失败用尽 | `task.failed_permanently` | P0 | 现由 `task` + 文案推断，改为显式 category |
| 中断恢复超限 | `recovery.failed_permanently` | P0 | `task-queue.ts` 现有 error 事件改名/映射 |
| QQ 网关持续断开 | `qq.gateway_disconnected` | P0 | 已映射，保留 |
| 对账缺口 | `reconcile.gap_found` | P0 | 保留 |
| 任务转人工 | `task.awaiting_manual` | P0 | 保留 |
| 实例锁冲突/丢失/启动失败 | `instance.*` | P0 | 保留现有逻辑 |

**明确不告警**（仍写 `events`，只是不进 QQ）：

- `scheduler` 单次调度超时后重试
- QQ WebSocket 单次连接出错/重连
- 任务普通重试、软失败
- `storage` 媒体文件缺失（warning）
- 元数据抓取失败（可重试）

---

## 4. 代码设计

### 4.1 新增 `server/src/services/incident.ts`

```ts
export interface IncidentInput {
  kind: string;
  title: string;
  error: unknown;
  context?: Record<string, string | number | null>;
}

export function describeError(error: unknown): {
  name: string;
  message: string;   // 首行，截断 200 字
  signature: string; // sha1(name + 归一化 message)
  stack: string | null;
};

export function reportIncident(input: IncidentInput): void;
export async function reportIncidentAndFlush(input: IncidentInput, timeoutMs?: number): Promise<void>;

export function createProcessGuardHandlers(deps: {
  isShuttingDown: () => boolean;
  onFatal: (code: number) => void;
  timeoutMs?: number;
}): {
  onUncaughtException: (error: unknown) => void;
  onUnhandledRejection: (reason: unknown) => void;
};

export function installProcessGuards(deps: {...}): void; // 幂等注册 process.on
```

行为：

1. `describeError` 归一化 message：去掉 `#123`、ISO 时间戳、随机 id，保证同类异常签名稳定。
2. `recordEvent({ severity:'error', category: kind, message, data:{ stack, context } })`，落库失败必须吞掉。
3. `enqueueAlert({ level:'P0', eventType: kind, dedupeKey:`incident:${kind}:${signature}`, title, content })`。
4. 崩溃守卫：
   - `uncaughtException`：`fatal` 标志防递归 → 落盘 → 最多等待超时（默认 5000ms）→ `onFatal(1)`
   - `unhandledRejection`：上报后继续
   - 关机中直接跳过

### 4.2 `server/src/services/alerts.ts`

- `ALERT_EVENT_MAP` 增加 §3 中 6 个新 category（其余 4 个保留）。
- `export function sanitizeAlertText(...)`（供 incident.ts 复用）。
- `enqueueAlertOnly(input): AlertEnqueueResult`：与 `enqueueAlert` 相同的去重与插入，不调用 `deliverAlert`。
- `flushAlerts(timeoutMs): Promise<{ sent: number; pending: number }>`：只发送本进程 `enqueueAlertOnly` 新增的 pending P0，硬超时。
- 限额 `ALERT_MAX_PER_HOUR = 6`（排除 `daily.summary`）：
  - 超限不插入新行，`recordEvent({ category:'alert.suppressed', severity:'warning' })` 并累计内存计数；
  - 下一次成功入队的告警正文追加「最近 1 小时另有 N 条异常被合并」。
- 积压合并：`runAlertMaintenance` 单次待发 P0 超过 3 条时，只发最近 3 条，其余标记 `skipped`（`last_error='coalesced'`），并记录 `alert.coalesced` 事件（含条数）。

正文格式（不含堆栈）：

```
⚠️ 服务异常

类型：TypeError: Cannot read properties of undefined
位置：下载任务调度（worker: scheduler）
时间：2026-11-06 14:32:10
处理：已记录，堆栈见网页事件详情。
```

### 4.3 `server/src/index.ts`

- `buildApp` 之后安装 `installProcessGuards`，`isShuttingDown` 通过模块级可变变量暴露。
- `onFatal`：`releaseInstanceLock(ownerId)`（未获取时无操作）→ `process.exit(code)`。
- 原有 `main().catch` 的 `notifyStartupFailure` 保留，内部改走 `reportIncident`。

### 4.4 `server/src/app.ts`

`setErrorHandler` 内 5xx 时：

```ts
reportIncident({
  kind: 'incident.http_5xx',
  title: '接口请求异常',
  error,
  context: {
    method: request.method,
    route: request.routeOptions?.url ?? request.url,
    status: appError.statusCode,
  },
});
```

路由用 `routeOptions.url` 模板归一，避免把具体 id 拼进签名。

### 4.5 `server/src/workers/registry.ts`

- `runTickOnce` catch → `reportIncident({ kind:'incident.worker_tick_failed', context:{ worker: handler.name } })`。
- 定时回调补 `.catch` 后再 `.finally`。

### 4.6 业务失败事件改显式 category

| 文件 | 位置 | 改动 |
| --- | --- | --- |
| `server/src/services/download.ts` | 两处「硬失败次数用尽」 | `category: 'task'` → `'task.failed_permanently'` |
| `server/src/services/task-queue.ts` | 中断恢复超限 | `category: 'recovery'` → `'recovery.failed_permanently'` |

如有前端/测试依赖旧 category，同步更新。

---

## 5. 测试计划

### 5.1 新增测试

- `server/test/70-incident-alerts.test.ts`
  - 签名稳定性（不同 `#id`/时间戳同签名；不同错误不同签名）
  - 脱敏（`sk-`、token、绝对路径）
  - 去重：同签名 1 小时只入队一次
  - 限额：第 7 条不同签名被抑制，下一条正文带合并计数
  - `enqueueAlertOnly` 只写 pending
  - `flushAlerts` 超时后保持 pending
  - 积压合并：5 条 pending → 最近 3 条 + 汇总事件
- `server/test/71-process-guards.test.ts`
  - 直接调用 `createProcessGuardHandlers` 返回的 handler（不真杀进程）
  - `uncaughtException`：写 1 条事件 + 1 条 P0 pending，调用 `onFatal(1)`
  - `unhandledRejection`：写事件但不调用 `onFatal`
  - 关机中：不写事件、不告警
  - 告警代码抛错不递归、不阻断退出

### 5.2 扩展现有测试

- `server/test/32-alerts.test.ts`：补 `incident.*` 映射、P0 即时投递、小时限额。

### 5.3 受控 E2E

- `scripts/e2e-controlled.mjs` 增加测试路由触发 500 的段，断言 `/api/settings/alerts` 出现 `incident.http_5xx`。
- 证据写入 `artifacts/e2e/incident-alerts/<runId>/`。

---

## 6. 分片与委派

| 切片 | 内容 | 写入范围 | 必跑测试 |
| --- | --- | --- | --- |
| **A** | 异常归一化、映射、去重/限额、`enqueueAlertOnly`/`flushAlerts`、积压合并 | `server/src/services/incident.ts`（新建）、`server/src/services/alerts.ts`、`server/test/70-incident-alerts.test.ts` | `70` + `32` + `npx tsc -p tsconfig.json --noEmit` |
| **B** | 进程守卫与启动接线 | `server/src/index.ts`、`server/test/71-process-guards.test.ts` | `71` + `32` + `tsc` |
| **C** | HTTP 5xx、worker tick、业务失败 category | `server/src/app.ts`、`server/src/workers/registry.ts`、`server/src/services/download.ts`、`server/src/services/task-queue.ts` + 测试 | `00` `01` `47` `70` `71` + `tsc` |
| **D** | 独立验收 + 文档 | `docs/implementation/verification.md` | 全量 `npm test` + `tsc` + `build:web` + 受控 e2e |

依赖：A → B → C，D 在 C 之后由另一个子 agent 执行。

级别判定：动了 `app.ts` / `index.ts` / 共享 `alerts.ts` 接缝 → 按 AGENTS §7 属 **L**，D 必须全量。

---

## 7. 风险与边界

| 风险 | 处置 |
| --- | --- |
| QQ 掉线时故障告警也发不出去 | 先落 `pending`，维护任务每 5 分钟重试；恢复后合并补发 |
| 主动消息配额耗尽 | 小时上限 6 条 + 1h 签名去重 + 积压合并 |
| `uncaughtException` 退出打断下载 | 5s 硬超时；重启后 lease 恢复机制接管 |
| 告警代码自身抛错 | 全入口 try/catch；`fatal` 标志防递归 |
| 进程在 DB 初始化前崩溃 | 只能写 stderr，属不可避免边界 |
| 5xx 端点被探测刷屏 | 路由模板归一 + 1h 去重 |

---

## 8. 验收标准

1. 未捕获异常：`events` 有新 `incident.uncaught_exception` 行，`alert_messages` 有对应 P0 行，进程退出码 1。
2. 未处理 Promise：写入事件与告警，进程继续存活。
3. HTTP 500：`/api/settings/alerts` 能看到 `incident.http_5xx`，同路由 1 小时内不重复。
4. worker 抛错：事件与告警均出现，带 worker 名。
5. 任务硬失败用尽：category 为 `task.failed_permanently` 并触发 P0。
6. 第 7 条不同签名告警被抑制，下一条正文包含合并计数。
7. 告警正文不含堆栈、绝对路径、密钥。
8. 全量 `npm test`、`tsc`、`build:web` 全绿；证据齐全。
