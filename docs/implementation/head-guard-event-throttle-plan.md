# 切片 H4：头部守卫事件节流

- 状态：已验收（2026-11-13）
- 背景：H1 的头部守卫在每次扫描落后时都写一条 `warning` 事件。同一频道有 6 个订阅、
  每小时各扫一次；若头部持续落后，事件与「最近事件」列表会被同一条消息刷屏，
  而真正需要看到它的人反而会忽略。

## 1. 目标

同一频道、同一动作的守卫事件按时间窗口去重；被压掉的次数在下一条事件里带出。
**失败判定与重载行为完全不变**（该失败时仍然失败），只节流「记录」。

## 2. interface（Lead 定稿）

在 `server/src/adapters/playwright/head-guard.ts` 追加纯函数：

```ts
export const HEAD_GUARD_EVENT_INTERVAL_MS = 10 * 60_000;

export function throttleHeadGuardEvent(input: {
  lastEmittedAt: number | null;
  suppressed: number;
  now: number;
  intervalMs: number;
}): { emit: boolean; suppressedToReport: number };
```

规则：

- `lastEmittedAt === null` 或 `now - lastEmittedAt >= intervalMs` → `emit: true`，
  `suppressedToReport` = 已累计的 suppressed；
- 否则 `emit: false`，`suppressedToReport: 0`。

## 3. 接线（`server/src/adapters/playwright.ts`）

- 维护两张按频道归一 key（复用 `headCooldownKey`）的表：
  `headGuardEventAt: Map<string, number>`、`headGuardSuppressed: Map<string, number>`；
- key 由「频道 + action」组成（`reload` / `fail` / `reload_still_behind` 分开计）；
- `recordHeadGuardEvent` 改为：先过 `throttleHeadGuardEvent`；`emit=false` 时
  suppressed++ 并直接返回；`emit=true` 时写事件，消息末尾在有 suppressed 时追加
  `（过去 <interval> 分钟内另有 N 次同类事件）`，然后清零；
- `disconnect()` / `shutdown()` 清空两张表（与 `headReloadAt` 一起）；
- 事件正文与 data 仍不含路径、密钥、消息正文；data 里可加 `suppressed`（数字）。

## 4. 不变量

- 不改 `decideHeadAction`、重载冷却、错误码、抛错时机；
- 不改扫描/下载/搜索行为、DTO/wire/DB/前端；
- 同一窗口内最多 1 条同类事件；不同频道互不影响；
- 事件审计失败不影响扫描（沿用现有 try/catch）。

## 5. 测试

新增 `server/test/98-head-guard-events.test.ts`：

1. `throttleHeadGuardEvent`：首次 emit；窗口内不 emit；`=== intervalMs` 边界 emit；
   带 suppressed 时数字正确。
2. 适配器 fake-page 集成（复用 `test/16`/`95` 的 `adapterWithFakePage`）：
   - 同一频道连续 3 次 stale → 只有 1 条 warning 事件；
   - 事件消息含 `本地 … / 服务端 …`，且不含路径/密钥；
   - 不同频道各 1 条，互不压制；
   - 抛错次数仍为 3（节流不改变行为）。
3. 回归：`test/95` 全绿（守卫语义未变）。

定向命令：

```bash
node --test server/test/98-head-guard-events.test.ts server/test/95-scan-head-guard.test.ts \
  server/test/16-scan-history.test.ts server/test/10-playwright-adapter.test.ts
npx tsc -p tsconfig.json --noEmit
```

证据：`artifacts/e2e/head-guard-events-<runId>/`。

## 6. 不在范围

- P0 告警桥（`ALERT_EVENT_TABLE`）已按 signature 1 小时去重，本切片不动。
- 事件表保留策略与 UI 折叠。

## 7. 实现备注（2026-11-13）

- 纯函数落在 `server/src/adapters/playwright/head-guard.ts`：
  `HEAD_GUARD_EVENT_INTERVAL_MS = 10 * 60_000`、`HeadGuardEventAction`、
  `throttleHeadGuardEvent`。`lastEmittedAt` 非有限数按「从未记录」处理；
  `suppressed` 非正数归零，避免脏数据渗进消息。
- 接线在 `server/src/adapters/playwright.ts`：`headGuardEventAt` /
  `headGuardSuppressed` 两张 Map，key 为 `${headCooldownKey(channelKey)}:${action}`；
  `recordHeadGuardEvent` 新增 `action` 参数，三个调用点分别传
  `reload` / `reload_still_behind` / `fail`。
- `emit=false` 只做 `suppressed++`；`emit=true` 且累计数 > 0 时，消息追加
  `（另有 N 次同类事件因节流未记录）`，data 增加 `suppressed: N`，随后清零。
  文案刻意不写时间范围：被压掉的次数可能横跨多个窗口，时间断言不成立。
- `disconnect()` / `shutdown()` 在清 `headReloadAt` 的同时清空两张节流表。
- 判定、冷却、错误码、抛错时机、扫描/下载/搜索行为未改动；事件审计仍在 try/catch 内。
- 验证：`node --test server/test/98 ...`（53 pass）、`npx tsc -p tsconfig.json --noEmit`（通过）；
  证据 `artifacts/e2e/head-guard-events-20261113-144436/`。

