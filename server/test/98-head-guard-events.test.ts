/**
 * 切片 H4：头部守卫事件节流。
 *
 * H1 的守卫每次落后都写一条 warning 事件；同一频道 6 个订阅每小时各扫一次，
 * 头部持续落后时事件列表会被同一条消息刷屏。这里钉住两层：
 *  - `throttleHeadGuardEvent` 纯函数：首次/窗口到期记录，窗口内只累加；
 *  - 适配器接线：同频道同类事件一个窗口只写 1 条，不同频道/不同动作互不压制，
 *    被压掉的次数在下一条事件里带出；**抛错次数与重载冷却一字不改**。
 *
 * 时间窗口通过 internals 里的两张 Map 注入，不依赖真实等待。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import {
  HEAD_GUARD_EVENT_INTERVAL_MS,
  throttleHeadGuardEvent,
} from '../src/adapters/playwright/head-guard.ts';
import { AdapterError } from '../src/adapters/types.ts';
import {
  authProbes,
  historyProbes,
} from '../src/adapters/playwright/web-state.ts';

const { readPeerHeadInPage, resolveChannelInPage, scanMessagesInPage } = historyProbes;
const { snapshotAuthState } = authProbes;
import { closeDb, getDb, initDb } from '../src/db/index.ts';

/* ------------------------------------------- 1. 纯函数 throttleHeadGuardEvent */

test('throttleHeadGuardEvent: 从未记录过 → 首次一定记录，无 suppressed', () => {
  assert.deepEqual(
    throttleHeadGuardEvent({
      lastEmittedAt: null,
      suppressed: 0,
      now: 1_000,
      intervalMs: HEAD_GUARD_EVENT_INTERVAL_MS,
    }),
    { emit: true, suppressedToReport: 0 },
  );
});

test('throttleHeadGuardEvent: 窗口内 → 不记录，suppressedToReport 为 0', () => {
  assert.deepEqual(
    throttleHeadGuardEvent({
      lastEmittedAt: 1_000,
      suppressed: 4,
      now: 1_000 + HEAD_GUARD_EVENT_INTERVAL_MS - 1,
      intervalMs: HEAD_GUARD_EVENT_INTERVAL_MS,
    }),
    { emit: false, suppressedToReport: 0 },
  );
});

test('throttleHeadGuardEvent: 恰好等于窗口（now - last === intervalMs）→ 记录并带出累计次数', () => {
  assert.deepEqual(
    throttleHeadGuardEvent({
      lastEmittedAt: 1_000,
      suppressed: 3,
      now: 1_000 + HEAD_GUARD_EVENT_INTERVAL_MS,
      intervalMs: HEAD_GUARD_EVENT_INTERVAL_MS,
    }),
    { emit: true, suppressedToReport: 3 },
  );
});

test('throttleHeadGuardEvent: 首次记录时已存在的 suppressed 数字原样带出（非正数归零）', () => {
  const base = { now: 1_000, intervalMs: HEAD_GUARD_EVENT_INTERVAL_MS };
  assert.deepEqual(throttleHeadGuardEvent({ ...base, lastEmittedAt: null, suppressed: 2 }), {
    emit: true,
    suppressedToReport: 2,
  });
  assert.deepEqual(throttleHeadGuardEvent({ ...base, lastEmittedAt: null, suppressed: -1 }), {
    emit: true,
    suppressedToReport: 0,
  });
});

/* ------------------------------------------- 2. 适配器接线（fake Page，同 test/95） */

function makeConfig(dataDir: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    adapterMode: 'playwright',
    staticDir: path.join(dataDir, 'static'),
    sessionSecret: 'test-session-secret-not-used',
    allowTestRoutes: false,
    workerEnabled: false,
    workerIntervalMs: 1000,
    logLevel: 'silent',
  };
}

async function withEventDb(run: () => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drama-head-guard-events-'));
  initDb(path.join(dir, 'app.db'));
  try {
    await run();
  } finally {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  }
}

interface AdapterEvent {
  severity: string;
  message: string;
  ref_id: string | null;
  data_json: string | null;
}

function adapterEvents(): AdapterEvent[] {
  return getDb()
    .prepare("SELECT severity, message, ref_id, data_json FROM events WHERE category = 'adapter' ORDER BY id")
    .all() as unknown as AdapterEvent[];
}

function pageResult(mids: number[], isEndTop = false): Record<string, unknown> {
  const rows = mids.map((mid) => ({
    mid,
    id: 10_000 + mid,
    text: `第${mid}集`,
    date: 1_793_000_000 + mid,
    attachments: [],
  }));
  return {
    ok: true,
    rows,
    count: rows.length,
    isEndTop,
    firstMid: mids[0] ?? null,
    lastMid: mids[mids.length - 1] ?? null,
    source: 'history',
    historyCount: mids.length,
    missingCount: 0,
  };
}

function readySnapshot(): Record<string, unknown> {
  return {
    kind: 'ready',
    detail: 'fake-ready',
    accountId: '1',
    accountLabel: '@tester',
    hasManagers: true,
    hasDownloadManager: true,
    hasServiceWorker: true,
    qrPresent: false,
  };
}

interface GuardInternals {
  page: unknown;
  context: unknown;
  state: string;
  buildFingerprint: string | null;
  activeDownload: boolean;
  headReloadAt: Map<string, number>;
  headGuardEventAt: Map<string, number>;
  headGuardSuppressed: Map<string, number>;
}

interface EventHarness {
  adapter: PlaywrightTelegramAdapter;
  internals: GuardInternals;
  /** 每次 scanMessagesInPage 的入参。 */
  scans: Array<Record<string, unknown>>;
}

/**
 * 注入 fake Page：resolve 按 `username` 回显频道（支持多频道），scan 永远返回
 * 落后的一页（[100, 99]），head 永远报服务端 200。与 test/95 的
 * `adapterWithFakePage` 同构，额外暴露节流表便于注入时间。
 */
function makeEventHarness(): EventHarness {
  const scans: Array<Record<string, unknown>> = [];
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, (arg) => {
    const username = (arg as { username?: string | null }).username ?? 'testchannel';
    return {
      ok: true,
      channel: { kind: 'channel', peerId: `-${username.length}`, title: username, username },
    };
  });
  handlers.set(scanMessagesInPage, (arg) => {
    scans.push(arg as Record<string, unknown>);
    return pageResult([100, 99]);
  });
  handlers.set(readPeerHeadInPage, () => ({ ok: true, topMessage: 200, pts: 9 }));

  const fakePage = {
    isClosed: () => false,
    on: () => undefined,
    reload: async () => undefined,
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (fn === snapshotAuthState) return readySnapshot();
      const handler = handlers.get(fn);
      if (!handler) throw new Error('unexpected page.evaluate call in fake Page');
      return await handler(arg);
    },
  };

  const adapter = new PlaywrightTelegramAdapter(
    makeConfig(path.join(os.tmpdir(), 'drama-head-guard-events-test')),
  );
  const internals = adapter as unknown as GuardInternals;
  internals.page = fakePage;
  internals.context = {};
  internals.state = 'ready';
  internals.buildFingerprint = 'test-build-fingerprint';
  internals.activeDownload = false;

  return { adapter, internals, scans };
}

/** 调一次 scan 并把结果折叠成「抛了什么」，便于统计失败次数。 */
async function scanOutcome(
  adapter: PlaywrightTelegramAdapter,
  channelKey: string,
): Promise<unknown> {
  try {
    await adapter.scan({ channelKey, cursor: null, limit: 20 });
    return null;
  } catch (error) {
    return error;
  }
}

function assertStaleHistory(error: unknown, channelKey: string): void {
  assert.ok(error instanceof AdapterError, '落后必须抛 AdapterError');
  assert.equal(error.code, 'stale_history');
  assert.match(error.message, new RegExp(channelKey));
  assert.match(error.message, /拒绝把旧页当成成功/);
}

test('adapter.scan: 同频道 3 次 stale（同一 fail 动作）→ 只有 1 条 warning 事件，3 次仍然抛错', async () => {
  await withEventDb(async () => {
    const harness = makeEventHarness();
    // 注入「刚重载过」：三次扫描都落在冷却内，动作恒为 fail。
    harness.internals.headReloadAt.set('testchannel', Date.now());
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const error = await scanOutcome(harness.adapter, 'testchannel');
        assertStaleHistory(error, 'testchannel');
      }
      assert.equal(harness.scans.length, 3, '节流只压事件，不得减少扫描次数');

      const events = adapterEvents();
      assert.equal(events.length, 1, '同一窗口内最多 1 条同类事件');
      assert.equal(events[0]!.severity, 'warning');
      assert.match(events[0]!.message, /本地 100 \/ 服务端 200/);
      assert.match(events[0]!.message, /冷却中/);
      assert.doesNotMatch(
        events[0]!.message,
        /access_hash|token|secret|\/vol3|browser-profile/i,
      );
      assert.equal(harness.internals.headGuardSuppressed.get('testchannel:fail'), 2);
      assert.equal(events[0]!.data_json?.includes('"suppressed"'), false, '首条不带 suppressed');
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 窗口到期后的下一条事件带出被压次数，随后清零', async () => {
  await withEventDb(async () => {
    const harness = makeEventHarness();
    harness.internals.headReloadAt.set('testchannel', Date.now());
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');
      }
      assert.equal(adapterEvents().length, 1);

      // 注入时间：把上次记录推到窗口边界之前，模拟 10 分钟过去。
      harness.internals.headGuardEventAt.set(
        'testchannel:fail',
        Date.now() - HEAD_GUARD_EVENT_INTERVAL_MS,
      );
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');

      const events = adapterEvents();
      assert.equal(events.length, 2);
      assert.match(events[1]!.message, /另有 2 次同类事件因节流未记录/);
      assert.match(events[1]!.data_json!, /"suppressed":2/);
      assert.equal(harness.internals.headGuardSuppressed.has('testchannel:fail'), false);

      // 新窗口重新开始累计：紧接着的一次被压掉，不产生第 3 条事件。
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');
      assert.equal(adapterEvents().length, 2);
      assert.equal(harness.internals.headGuardSuppressed.get('testchannel:fail'), 1);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 不同频道互不压制（各 1 条），同频道重复才被压', async () => {
  await withEventDb(async () => {
    const harness = makeEventHarness();
    const now = Date.now();
    harness.internals.headReloadAt.set('channelA', now);
    harness.internals.headReloadAt.set('channelB', now);
    try {
      assertStaleHistory(await scanOutcome(harness.adapter, 'channelA'), 'channelA');
      assertStaleHistory(await scanOutcome(harness.adapter, 'channelB'), 'channelB');
      assertStaleHistory(await scanOutcome(harness.adapter, 'channelA'), 'channelA');

      const events = adapterEvents();
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.map((event) => event.ref_id),
        ['channelA', 'channelB'],
      );
      assert.equal(harness.internals.headGuardSuppressed.get('channelA:fail'), 1);
      assert.equal(harness.internals.headGuardSuppressed.has('channelB:fail'), false);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: reload / reload_still_behind / fail 按动作分开计（同频道首次共 2 条）', async () => {
  await withEventDb(async () => {
    const harness = makeEventHarness();
    try {
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');

      let events = adapterEvents();
      assert.equal(events.length, 2, '重载与「重载后仍落后」是两个动作，各记 1 条');
      assert.match(events[0]!.message, /已重载页面后重读/);
      assert.match(events[1]!.message, /重载后仍落后/);
      assert.equal(events[1]!.severity, 'warning');

      // 第二次扫描落在冷却内 → 第三个动作 fail，仍应记录。
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');
      events = adapterEvents();
      assert.equal(events.length, 3);
      assert.match(events[2]!.message, /冷却中/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.disconnect: 与 headReloadAt 一起清空两张节流表', async () => {
  await withEventDb(async () => {
    const harness = makeEventHarness();
    harness.internals.headReloadAt.set('testchannel', Date.now());
    try {
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');
      assertStaleHistory(await scanOutcome(harness.adapter, 'testchannel'), 'testchannel');
      assert.equal(harness.internals.headGuardEventAt.size, 1);
      assert.equal(harness.internals.headGuardSuppressed.size, 1);

      await harness.adapter.disconnect();

      assert.equal(harness.internals.headReloadAt.size, 0);
      assert.equal(harness.internals.headGuardEventAt.size, 0);
      assert.equal(harness.internals.headGuardSuppressed.size, 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});
