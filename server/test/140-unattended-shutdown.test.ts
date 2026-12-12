/**
 * R5：关闭收尾要等 in-flight（并给重型子进程发信号）。
 *
 * 现场（2026-12-12 只读评审 reliability.md D 第 4 条）：`shutdown()` 只
 * `stopWorkerLoop()`，`awaitDownloadWorkerIdle` / `awaitWatchdogIdle` 已经写好却
 * 没接线，也不给 ffmpeg 发信号。20s 强退到点时：任务停在 `downloading`、
 * staging 残留、`closeDb()` 之后仍有槽位写库报错。
 *
 * Covers:
 *  1. 有 in-flight 下载/校验时**真的等**：收尾发生在 closeApp 之前，顺序可断言；
 *  2. 等待超时：记一条 error 事件、**继续**往下关（不把收尾卡死），仍然 close；
 *  3. 值守扫描超时同上；
 *  4. 关闭时给正在跑的重型子进程发信号（复用 ffmpeg 的 kill 路径），
 *     子进程的 `runProcess` 收到 killed 并 resolve；
 *  5. 实例锁在 `app.close()` 之前释放（closeDb 之后释放会写不进库）。
 *
 * 用例全部注入时钟/假对象，不 sleep 真实秒数（唯一的真实等待是子进程被 SIGTERM
 * 收掉的那几十毫秒）。
 *
 * Run: node --test --test-concurrency=1 server/test/140-unattended-shutdown.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import type { RecordEventInput } from '../src/events.ts';
import {
  gracefulShutdown,
  SHUTDOWN_CHILD_GRACE_MS,
  SHUTDOWN_DOWNLOAD_DRAIN_MS,
  SHUTDOWN_HARD_EXIT_MS,
  SHUTDOWN_WATCHDOG_DRAIN_MS,
  type GracefulShutdownDeps,
} from '../src/index.ts';
import {
  activeChildProcessCount,
  runProcess,
  setProcessTimeoutsForTests,
  terminateActiveChildProcesses,
} from '../src/services/media-merge.ts';

const SLEEP_BIN = '/bin/sleep';

interface Harness {
  events: Array<RecordEventInput & { severity?: string }>;
  order: string[];
  exits: number[];
  closes: number;
  deps: GracefulShutdownDeps;
}

function harness(overrides: GracefulShutdownDeps = {}): Harness {
  const events: Harness['events'] = [];
  const order: string[] = [];
  const exits: number[] = [];
  let closes = 0;
  const deps: GracefulShutdownDeps = {
    log: { info: () => undefined, error: () => undefined },
    recordEvent: (input) => {
      events.push(input as RecordEventInput & { severity?: string });
      return { id: events.length } as never;
    },
    stopWorkerLoop: () => order.push('stopWorkerLoop'),
    stopAlertScheduler: () => order.push('stopAlertScheduler'),
    awaitDownloadIdle: async () => {
      order.push('downloadIdle');
    },
    awaitWatchdogIdle: async () => {
      order.push('watchdogIdle');
    },
    terminateChildren: async () => {
      order.push('terminateChildren');
      return 0;
    },
    stopQqRuntime: async () => {
      order.push('stopQqRuntime');
    },
    releaseInstanceLock: () => order.push('releaseInstanceLock'),
    closeApp: async () => {
      closes += 1;
      order.push('closeApp');
    },
    exit: (code) => exits.push(code),
    ...overrides,
  };
  return { events, order, exits, get closes() {
    return closes;
  }, deps } as Harness;
}

/* ------------------------------------------------------ 1) 真的等 in-flight */

test('140/1 in-flight 收尾在 closeApp 之前完成，退出码 0', async () => {
  const h = harness({
    awaitDownloadIdle: async () => {
      h.order.push('downloadIdle:start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      h.order.push('downloadIdle:end');
    },
    downloadDrainMs: 1_000,
  });
  const result = await gracefulShutdown('SIGTERM', h.deps);

  assert.equal(result.downloadDrain, 'done');
  assert.equal(result.watchdogDrain, 'done');
  assert.equal(result.closed, true);
  assert.deepEqual(h.exits, [0]);
  assert.equal(h.events.length, 0, '正常收尾不记 error 事件');

  const order = h.order;
  assert.ok(order.indexOf('downloadIdle:end') >= 0, '必须等到 in-flight 结束');
  assert.ok(
    order.indexOf('downloadIdle:end') < order.indexOf('closeApp'),
    'closeApp（关数据库）必须晚于 in-flight 收尾',
  );
  assert.ok(
    order.indexOf('stopWorkerLoop') < order.indexOf('terminateChildren'),
    '先停调度再收子进程',
  );
});

/* ---------------------------------------------------------- 2) 超时后继续 */

test('140/2 下载 worker 收尾超时：记 error 事件后继续关闭，不把收尾卡死', async () => {
  const h = harness({
    awaitDownloadIdle: () => new Promise<void>(() => undefined),
    downloadDrainMs: 25,
  });
  const startedAt = Date.now();
  const result = await gracefulShutdown('SIGTERM', h.deps);
  const elapsed = Date.now() - startedAt;

  assert.equal(result.downloadDrain, 'timeout');
  assert.equal(result.closed, true, '超时也必须继续关闭');
  assert.deepEqual(h.exits, [0]);
  assert.ok(elapsed < 2_000, `超时必须按预算放弃等待（实际 ${elapsed}ms）`);

  const errorEvent = h.events.find(
    (event) => event.severity === 'error' && event.category === 'server.shutdown',
  );
  assert.ok(errorEvent, '超时必须记一条 error 事件');
  assert.match(String(errorEvent?.message), /收尾超时/);
  assert.equal((errorEvent?.data as { stage?: string })?.stage, '下载 worker');

  assert.ok(h.order.indexOf('watchdogIdle') >= 0, '下载超时后仍然继续走值守收尾');
  assert.ok(h.order.indexOf('closeApp') >= 0);
});

test('140/3 值守扫描收尾超时：同样记 error 并继续关闭', async () => {
  const h = harness({
    awaitWatchdogIdle: () => new Promise<void>(() => undefined),
    watchdogDrainMs: 20,
  });
  const result = await gracefulShutdown('SIGTERM', h.deps);

  assert.equal(result.watchdogDrain, 'timeout');
  assert.equal(result.closed, true);
  const errorEvent = h.events.find(
    (event) => event.severity === 'error' && event.category === 'server.shutdown',
  );
  assert.equal((errorEvent?.data as { stage?: string })?.stage, '值守扫描');
});

/* ------------------------------------------------------ 3) 重型子进程信号 */

test('140/4 关闭时给正在跑的重型子进程发信号（复用 ffmpeg 的 kill 路径）', async (ctx) => {
  if (!existsSync(SLEEP_BIN)) {
    ctx.skip(`${SLEEP_BIN} 不可用`);
    return;
  }
  setProcessTimeoutsForTests({ timeoutMs: 60_000, killGraceMs: 500 });
  let pending: Promise<{ code: number; killed: boolean; timedOut: boolean }> | null = null;
  try {
    pending = runProcess(SLEEP_BIN, ['30'], { timeoutMs: 60_000 });
    // 等它真的起来（spawn 是异步的）：轮询 activeChildren 而不是 sleep 固定值。
    const deadline = Date.now() + 2_000;
    while (activeChildProcessCount() === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(activeChildProcessCount(), 1, 'sleep 必须在 activeChildren 里');

    const h = harness({ terminateChildren: terminateActiveChildProcesses });
    const result = await gracefulShutdown('SIGTERM', h.deps);
    assert.equal(result.childrenSignalled, 1);
    const infoEvent = h.events.find((event) => event.category === 'server.shutdown');
    assert.match(String(infoEvent?.message), /终止 1 个重型子进程/);

    const stopped = await pending;
    assert.equal(stopped.killed, true, '收到 SIGTERM 的进程必须标记 killed');
    assert.equal(stopped.timedOut, false, '关闭收尾不是超时路径');
    assert.equal(activeChildProcessCount(), 0, '收尾结束后不得残留活动子进程');
  } finally {
    setProcessTimeoutsForTests(null);
    if (pending) await pending.catch(() => undefined);
  }
});

test('140/5 没有在跑的子进程时 terminateActiveChildProcesses 立即返回 0', async () => {
  assert.equal(await terminateActiveChildProcesses({ graceMs: 10 }), 0);
});

/* -------------------------------------------------------------- 4) 顺序 */

test('140/6 实例锁在 app.close() 之前释放（否则 closeDb 之后写不进库）', async () => {
  const h = harness();
  await gracefulShutdown('SIGINT', h.deps);
  assert.ok(h.order.indexOf('releaseInstanceLock') < h.order.indexOf('closeApp'));
  assert.ok(h.order.indexOf('downloadIdle') < h.order.indexOf('releaseInstanceLock'));
});

test('140/7 关闭标题预算常量：分配之和小于 20s 强退线', () => {
  assert.equal(SHUTDOWN_HARD_EXIT_MS, 20_000);
  assert.ok(
    SHUTDOWN_CHILD_GRACE_MS + SHUTDOWN_DOWNLOAD_DRAIN_MS + SHUTDOWN_WATCHDOG_DRAIN_MS <
      SHUTDOWN_HARD_EXIT_MS,
    '子进程 + 下载 + 值守三段预算必须留出 app.close() 的余量',
  );
});
