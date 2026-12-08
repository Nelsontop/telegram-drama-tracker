/**
 * 104 — the worker loop schedules **each handler independently**.
 *
 * Before this slice every handler ran inside one `runTickOnce()` pass guarded by
 * a global `pumping` flag, so a slow handler (a scheduler scan: up to 5
 * subscriptions × paginated adapter reads) blocked download / media-merge /
 * watchdog / metadata / traffic-alert for its whole duration. The registry now
 * gives each handler its own slot; these tests pin the five properties that
 * matter:
 *
 *  1. a slow handler that is **waiting on IO** no longer delays a fast one (the
 *     whole point). A slow *synchronous* section still blocks every handler and
 *     the HTTP server — the slots only remove the waiting serialization; see
 *     `startWorkerLoop`'s doc in the registry;
 *  2. one handler never overlaps itself (the only mutex that remains);
 *  3. `runTickOnce()` stays strictly serial, registration order, one await each
 *     (tests 72/73 depend on that semantics);
 *  4. `stopWorkerLoop()` really stops every slot, and a throwing handler neither
 *     stops the others nor goes unreported;
 *  5. a finished handler touches the heartbeat (so "a handler really completed"
 *     is observable), while the loop's own unconditional liveness timer keeps
 *     the process alive even when a slot hangs; `everyMs` is per handler.
 *
 * The registry is process-global, so every test clears it after the real workers
 * have been autoloaded — `startWorkerLoop()` calls `autoloadWorkers()` itself, so
 * this file must never let the seven production handlers tick against a test DB.
 *
 * Run: node --test --test-concurrency=1 server/test/104-worker-slots.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { createTestApp, waitFor } from '../src/testing/harness.ts';
import {
  autoloadWorkers,
  getWorkerHeartbeat,
  registerTickHandler,
  resetTickHandlersForTests,
  resetWorkerHeartbeatForTests,
  runTickOnce,
  setWorkerHeartbeatIntervalForTests,
  startWorkerLoop,
  stopWorkerLoop,
  workerSlotsForTests,
  type TickHandler,
} from '../src/workers/registry.ts';

/* ----------------------------------------------------------------- helpers */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Registered {
  everyMs?: number;
}

/**
 * Hand the loop over to exactly `entries`: autoload the real workers first (so
 * the later `autoloadWorkers()` inside `startWorkerLoop` is a no-op), then drop
 * them.
 */
async function useOnlyHandlers(entries: { name: string; run: TickHandler; options?: Registered }[]): Promise<void> {
  await autoloadWorkers();
  resetTickHandlersForTests();
  for (const entry of entries) {
    registerTickHandler(entry.name, entry.run, entry.options ?? {});
  }
}

/** Every loop test starts and stops the loop on its own terms. */
async function withLoop(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } finally {
    stopWorkerLoop();
    resetTickHandlersForTests();
    setWorkerHeartbeatIntervalForTests(null);
  }
}

/* ------------------------------------------------------------------- tests */

test('104: 等 IO 的慢 handler 不再阻塞快 handler', async () => {
  let fastRuns = 0;
  let slowDone = 0;
  const fastAtSlowDone: number[] = [];
  await useOnlyHandlers([
    {
      name: 'slot-fast',
      run: async () => {
        fastRuns += 1;
      },
    },
    {
      name: 'slot-slow',
      run: async () => {
        await sleep(300);
        slowDone += 1;
        // What the fast slot had achieved while this one was still waiting.
        fastAtSlowDone.push(fastRuns);
      },
    },
  ]);

  await withLoop(async () => {
    await startWorkerLoop(50);
    await waitFor(async () => slowDone >= 1, { timeoutMs: 5_000, label: 'slow slot first completion' });

    // The old pump: `fast` would have run once per 300ms+ pass (≈1 here).
    assert.ok(
      fastAtSlowDone[0]! >= 3,
      `快 handler 应在慢 handler 完成前跑 ≥3 次，实际 ${fastAtSlowDone[0]}（fast 总 ${fastRuns}）`,
    );

    // And it keeps running while the slow one is in flight.
    const before = fastRuns;
    await waitFor(async () => fastRuns > before, { timeoutMs: 1_000, label: 'fast slot keeps ticking' });
    const snapshot = workerSlotsForTests();
    assert.deepEqual(
      snapshot.map((slot) => slot.name),
      ['slot-fast', 'slot-slow'],
      '槽位保持注册顺序',
    );
    assert.equal(snapshot[0]!.intervalMs, 50, '未指定 everyMs 时继承循环间隔');
  });
});

test('104: 同一个 handler 绝不重叠（inFlight 恒为 1）', async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  let runs = 0;
  await useOnlyHandlers([
    {
      name: 'slot-self',
      // 80ms of work on a 50ms cadence: an unguarded scheduler would overlap.
      run: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(80);
        runs += 1;
        concurrent -= 1;
      },
    },
  ]);

  await withLoop(async () => {
    await startWorkerLoop(50);
    await waitFor(async () => runs >= 3, { timeoutMs: 5_000, label: 'self slot ran three times' });
    assert.equal(maxConcurrent, 1, `同一个 handler 不得重叠，实际并发峰值 ${maxConcurrent}`);
    const inFlight = workerSlotsForTests().filter((slot) => slot.inFlight);
    assert.ok(inFlight.length <= 1);
  });
});

test('104: runTickOnce 仍严格串行（进入 A → 退出 A → 进入 B → 退出 B）', async () => {
  const order: string[] = [];
  await useOnlyHandlers([
    {
      name: 'serial-a',
      run: async () => {
        order.push('a:enter');
        await sleep(30);
        order.push('a:exit');
      },
    },
    {
      name: 'serial-b',
      run: async () => {
        order.push('b:enter');
        await sleep(10);
        order.push('b:exit');
      },
    },
  ]);

  await withLoop(async () => {
    // Deliberately not starting the loop: this is the deterministic seam.
    await runTickOnce();
  });
  assert.deepEqual(order, ['a:enter', 'a:exit', 'b:enter', 'b:exit'], 'tick 必须按注册顺序串行');
});

test('104: stopWorkerLoop 之后不再有任何 tick', async () => {
  let runs = 0;
  await useOnlyHandlers([
    {
      name: 'slot-stop',
      run: async () => {
        runs += 1;
      },
    },
  ]);

  await withLoop(async () => {
    await startWorkerLoop(30);
    await waitFor(async () => runs >= 2, { timeoutMs: 5_000, label: 'slot ticked before stop' });
    stopWorkerLoop();
    const frozen = runs;
    await sleep(120);
    assert.equal(runs, frozen, '停止后不得再有 tick');
    assert.equal(
      workerSlotsForTests().every((slot) => slot.inFlight === false),
      true,
      '停止后不能留下在飞槽位',
    );
  });
});

test('104: 单个 handler 抛错不影响其它 handler，且写入 incident', async () => {
  const app = await createTestApp({});
  try {
    let okRuns = 0;
    await useOnlyHandlers([
      {
        name: 'slot-boom',
        run: async () => {
          throw new Error('slot boom');
        },
      },
      {
        name: 'slot-ok',
        run: async () => {
          okRuns += 1;
        },
      },
    ]);

    await withLoop(async () => {
      await startWorkerLoop(30);
      await waitFor(async () => okRuns >= 2, { timeoutMs: 5_000, label: 'healthy slot keeps running' });
    });

    const row = getDb()
      .prepare(
        "SELECT data_json, message FROM events WHERE category = 'incident.worker_tick_failed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { data_json: string; message: string } | undefined;
    assert.ok(row, '抛错的 handler 必须留下 incident 事件');
    assert.match(row.message, /slot boom/);
    const data = JSON.parse(row.data_json) as { context?: { worker?: string } };
    assert.equal(data.context?.worker, 'slot-boom', 'incident 必须带 handler 名');
    assert.ok(okRuns >= 2, '另一个 handler 不受影响');
  } finally {
    await app.close();
  }
});

test('104: everyMs 按 handler 独立生效，且任一 handler 完成都会推进心跳', async () => {
  const app = await createTestApp({});
  try {
    let fastRuns = 0;
    let slowRuns = 0;
    await useOnlyHandlers([
      {
        name: 'slot-every-fast',
        options: { everyMs: 50 },
        run: async () => {
          fastRuns += 1;
        },
      },
      {
        name: 'slot-every-slow',
        options: { everyMs: 400 },
        run: async () => {
          slowRuns += 1;
        },
      },
    ]);

    resetWorkerHeartbeatForTests();
    // Only the per-handler touch can move the heartbeat: the liveness timer is
    // pushed far beyond this test's lifetime.
    setWorkerHeartbeatIntervalForTests(60_000);

    await withLoop(async () => {
      await startWorkerLoop(50);
      const slots = workerSlotsForTests();
      assert.equal(slots[0]!.intervalMs, 50);
      assert.equal(slots[1]!.intervalMs, 400, '显式 everyMs 覆盖循环间隔');

      const heartbeat = await waitFor(async () => getWorkerHeartbeat().lastTickAt, {
        timeoutMs: 3_000,
        label: 'heartbeat from a finished handler',
      });
      assert.ok(Number.isFinite(Date.parse(heartbeat)), 'handler 完成必须推进心跳');

      await sleep(500);
      assert.ok(fastRuns >= 5, `50ms 槽位应跑 ≥5 次，实际 ${fastRuns}`);
      assert.ok(slowRuns <= 2, `400ms 槽位应跑 ≤2 次，实际 ${slowRuns}`);
      assert.ok(fastRuns > slowRuns, '快慢槽位互不影响');
    });
  } finally {
    await app.close();
  }
});

test('104: 槽位卡死时心跳仍前进（liveness 定时器无条件，与 slot 无关）', async () => {
  // The corrected fact this test pins: `lastTickAt` is kept fresh by the loop's
  // own unconditional timer (HEAD had the same timer), not by a handler
  // finishing. A slot stuck forever must therefore not make the process look
  // dead — the same reading the `/api/health` probe relies on.
  await useOnlyHandlers([
    {
      name: 'slot-hang',
      options: { everyMs: 50 },
      run: () => new Promise<void>(() => {}),
    },
  ]);
  resetWorkerHeartbeatForTests();
  setWorkerHeartbeatIntervalForTests(20);

  await withLoop(async () => {
    await startWorkerLoop(50);
    await waitFor(async () => workerSlotsForTests()[0]?.inFlight === true, {
      timeoutMs: 3_000,
      label: 'hung slot in flight',
    });
    const first = await waitFor(async () => getWorkerHeartbeat().lastTickAt, {
      timeoutMs: 3_000,
      label: 'heartbeat while the slot hangs',
    });
    const advanced = await waitFor(
      async () => {
        const current = getWorkerHeartbeat().lastTickAt;
        return current && Date.parse(current) > Date.parse(first) ? current : null;
      },
      { timeoutMs: 3_000, label: 'heartbeat advanced while the slot hangs' },
    );
    assert.ok(Date.parse(advanced) > Date.parse(first));
  });
});

test('104: stop→start 在飞时，slot 仍只有一条 timer 链', async () => {
  // The invariant: `scheduleSlot` clears the previous timer before arming the
  // next one, so a slot can never have two live chains. Without that clear, a
  // run that is in flight across `stopWorkerLoop()` → `startWorkerLoop()` arms a
  // second chain from its `finally`, and the slot ticks at **twice** its cadence
  // (~16 runs per 400ms instead of ~8).
  //
  // Upper bound: one chain can fire at most once per `INTERVAL`, so a 400ms
  // window admits `ceil(400 / 50) = 8` runs; +2 covers timer alignment at the
  // window edges and `setTimeout` slack. A second chain lands at ~16 and blows it.
  const INTERVAL = 50;
  const WINDOW = 400;
  const MAX_SINGLE_CHAIN = Math.ceil(WINDOW / INTERVAL) + 2;

  let runs = 0;
  let first = true;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  await useOnlyHandlers([
    {
      name: 'slot-chain',
      run: async () => {
        if (first) {
          first = false;
          signalStarted();
          // Hold this run in flight across the stop/start below.
          await gate;
        }
        runs += 1;
      },
    },
  ]);

  await withLoop(async () => {
    await startWorkerLoop(INTERVAL);
    await started;
    assert.equal(workerSlotsForTests()[0]?.inFlight, true, '第一跑必须在飞');

    stopWorkerLoop();
    await startWorkerLoop(INTERVAL); // arms a fresh chain while the old run is in flight
    open(); // the old run settles now → its finally calls scheduleSlot again
    await sleep(5); // let that settle + reschedule happen
    assert.equal(workerSlotsForTests()[0]?.inFlight, false);

    runs = 0;
    await sleep(WINDOW);
    assert.ok(
      runs <= MAX_SINGLE_CHAIN,
      `单链窗口上限 ${MAX_SINGLE_CHAIN} 次/${WINDOW}ms，实测 ${runs} 次——说明同一 slot 有两条 timer 链`,
    );
  });
});
