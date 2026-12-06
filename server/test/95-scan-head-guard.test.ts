/**
 * 切片 H1：扫描最新页头部校验与自愈（scan head guard）。
 *
 * 生产故障（2026-11-12《后会友期》）：来源 `luolimeimei` 的 Web K 页面最新页冻结在
 * mid 20174，服务端已是 20191；`scan({cursor:null})` 每次「成功」返回同一页旧消息。
 * 这里钉住三层：
 *  - `decideHeadAction` 的五条规则与冷却边界（纯函数）；
 *  - `readPeerHeadInPage` 的调用形状（`messages.getPeerDialogs` + `inputDialogPeer`）；
 *  - 适配器接线：一致 → 只扫一次；落后 → 重载后重读；仍落后 → `stale_history`；
 *    探针不可用 → 保持旧行为；回补页不介入；冷却内只重载一次；下载在飞不重载。
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import { HEAD_RELOAD_COOLDOWN_MS, decideHeadAction } from '../src/adapters/playwright/head-guard.ts';
import { AdapterError, STALE_HISTORY_RETRY_AFTER_SECONDS } from '../src/adapters/types.ts';
import {
  authProbes,
  historyProbes,
} from '../src/adapters/playwright/web-state.ts';

const { readPeerHeadInPage, resolveChannelInPage, scanMessagesInPage } = historyProbes;
const { snapshotAuthState } = authProbes;
import { closeDb, getDb, initDb } from '../src/db/index.ts';

/* --------------------------------------------------- 1. 纯判定 decideHeadAction */

test('decideHeadAction: 服务端头部未知 → ok（没有证据不改变旧行为）', () => {
  const decision = decideHeadAction({
    localHead: 100,
    serverHead: null,
    lastReloadAt: null,
    now: 1_000,
    cooldownMs: HEAD_RELOAD_COOLDOWN_MS,
  });
  assert.deepEqual(decision, { action: 'ok', reason: 'server_head_unknown' });
});

test('decideHeadAction: 本地头部未知且服务端已知 → reload', () => {
  const decision = decideHeadAction({
    localHead: null,
    serverHead: 200,
    lastReloadAt: null,
    now: 1_000,
    cooldownMs: HEAD_RELOAD_COOLDOWN_MS,
  });
  assert.deepEqual(decision, { action: 'reload', reason: 'local_unknown' });
});

test('decideHeadAction: 本地 >= 服务端 → ok（相等与领先都算同步）', () => {
  const base = { lastReloadAt: null, now: 1_000, cooldownMs: HEAD_RELOAD_COOLDOWN_MS };
  assert.deepEqual(decideHeadAction({ ...base, localHead: 200, serverHead: 200 }), {
    action: 'ok',
    reason: 'in_sync',
  });
  assert.deepEqual(decideHeadAction({ ...base, localHead: 201, serverHead: 200 }), {
    action: 'ok',
    reason: 'in_sync',
  });
});

test('decideHeadAction: 落后且从未重载 → reload；冷却边界（恰好 5 分钟）仍 reload', () => {
  const base = { localHead: 100, serverHead: 200, cooldownMs: HEAD_RELOAD_COOLDOWN_MS };
  assert.deepEqual(decideHeadAction({ ...base, lastReloadAt: null, now: 1_000 }), {
    action: 'reload',
    reason: 'behind',
  });
  assert.deepEqual(
    decideHeadAction({ ...base, lastReloadAt: 1_000, now: 1_000 + HEAD_RELOAD_COOLDOWN_MS }),
    { action: 'reload', reason: 'behind' },
  );
});

test('decideHeadAction: 落后且冷却未满 → fail（不再盲目重载）', () => {
  const decision = decideHeadAction({
    localHead: 100,
    serverHead: 200,
    lastReloadAt: 1_000,
    now: 1_000 + HEAD_RELOAD_COOLDOWN_MS - 1,
    cooldownMs: HEAD_RELOAD_COOLDOWN_MS,
  });
  assert.deepEqual(decision, { action: 'fail', reason: 'behind_cooldown' });
});

/* ------------------------------------------------- 2. 页面探针 readPeerHeadInPage */

type Globals = Record<string, unknown>;
const globalBag = globalThis as unknown as Globals;

async function withFakeWindow<T>(windowValue: unknown, run: () => Promise<T>): Promise<T> {
  const saved = globalBag.window;
  globalBag.window = windowValue;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete globalBag.window;
    else globalBag.window = saved;
  }
}

test('readPeerHeadInPage: 用 getChat 的 access_hash 组装 inputDialogPeer 调 messages.getPeerDialogs', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const windowValue = {
    appImManager: {
      managers: {
        apiManager: {
          invokeApi: async (method: string, params: Record<string, unknown>) => {
            calls.push({ method, params });
            return {
              _: 'messages.peerDialogs',
              dialogs: [{ _: 'dialog', top_message: 20191, pts: 68323 }],
              messages: [],
              chats: [],
              users: [],
            };
          },
        },
        appChatsManager: {
          getChat: async (chatId: string) => {
            assert.equal(chatId, '1345733873');
            return { _: 'channel', id: 1_345_733_873, access_hash: '168056123' };
          },
        },
      },
    },
  };

  const result = await withFakeWindow(windowValue, () =>
    readPeerHeadInPage({ peerId: -1_345_733_873 }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.topMessage, 20191);
  assert.equal(result.pts, 68323);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'messages.getPeerDialogs');
  const peers = calls[0]!.params.peers as Array<Record<string, unknown>>;
  assert.equal(peers[0]?._, 'inputDialogPeer');
  const inputPeer = peers[0]!.peer as Record<string, unknown>;
  assert.equal(inputPeer._, 'inputPeerChannel');
  assert.equal(inputPeer.channel_id, 1_345_733_873);
  assert.equal(inputPeer.access_hash, '168056123');
});

test('readPeerHeadInPage: inputDialogPeer 不被接受时回退裸 inputPeerChannel', async () => {
  const forms: string[] = [];
  const windowValue = {
    appImManager: {
      managers: {
        apiManager: {
          invokeApi: async (_method: string, params: Record<string, unknown>) => {
            const peers = params.peers as Array<Record<string, unknown>>;
            forms.push(String(peers[0]?._));
            if (peers[0]?._ === 'inputDialogPeer') throw new Error('PEER_ID_INVALID');
            return { dialogs: [{ top_message: 55 }] };
          },
        },
        appChatsManager: { getChat: async () => ({ _: 'channel', access_hash: 77 }) },
      },
    },
  };
  const result = await withFakeWindow(windowValue, () => readPeerHeadInPage({ peerId: -42 }));
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.topMessage, 55);
  assert.equal(result.pts, null);
  assert.deepEqual(forms, ['inputDialogPeer', 'inputPeerChannel']);
});

test('readPeerHeadInPage: 缺少 invokeApi / access_hash 时返回 ok:false 且不抛异常', async () => {
  const noApi = await withFakeWindow(
    { appImManager: { managers: { appChatsManager: {} } } },
    () => readPeerHeadInPage({ peerId: -42 }),
  );
  assert.equal(noApi.ok, false);
  if (!noApi.ok) assert.match(noApi.reason, /invokeApi/);

  const noHash = await withFakeWindow(
    {
      appImManager: {
        managers: {
          apiManager: { invokeApi: async () => ({ dialogs: [] }) },
          appChatsManager: { getChat: async () => ({ _: 'channel' }) },
        },
      },
    },
    () => readPeerHeadInPage({ peerId: -42 }),
  );
  assert.equal(noHash.ok, false);
  if (!noHash.ok) assert.match(noHash.reason, /access_hash/);
});

/* ------------------------------------------------------- 3. 适配器接线（fake Page） */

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

async function withGuardDb(run: () => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'drama-head-guard-'));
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
  data_json: string | null;
}

function adapterEvents(): AdapterEvent[] {
  return getDb()
    .prepare("SELECT severity, message, data_json FROM events WHERE category = 'adapter' ORDER BY id")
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

interface GuardHarness {
  adapter: PlaywrightTelegramAdapter;
  /** page.evaluate 调用序列（按探针函数身份记录）。 */
  calls: string[];
  /** 每次 scanMessagesInPage 的入参。 */
  scans: Array<Record<string, unknown>>;
  internals: { activeDownload: boolean };
}

/**
 * 注入 fake Page：按探针函数身份分发，与 test/16 的 `adapterWithFakePage` 同构，
 * 额外记录调用顺序并支持 `page.reload`。
 */
function makeGuardHarness(options: {
  pages: Array<Record<string, unknown>>;
  head?: (arg: unknown) => unknown;
  withHeadHandler?: boolean;
}): GuardHarness {
  const calls: string[] = [];
  const scans: Array<Record<string, unknown>> = [];
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, () => ({
    ok: true,
    channel: { kind: 'channel', peerId: '-123', title: '测试频道', username: 'testchannel' },
  }));
  handlers.set(scanMessagesInPage, (arg) => {
    scans.push(arg as Record<string, unknown>);
    const page = options.pages[Math.min(scans.length - 1, options.pages.length - 1)];
    return page;
  });
  if (options.withHeadHandler !== false) {
    handlers.set(
      readPeerHeadInPage,
      options.head ?? (() => ({ ok: true, topMessage: null, pts: null })),
    );
  }

  const nameOf = (fn: unknown): string => {
    if (fn === readPeerHeadInPage) return 'head';
    if (fn === scanMessagesInPage) return 'scan';
    if (fn === resolveChannelInPage) return 'resolve';
    if (fn === snapshotAuthState) return 'auth';
    return 'other';
  };
  const fakePage = {
    isClosed: () => false,
    on: () => undefined,
    reload: async () => {
      calls.push('reload');
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      calls.push(nameOf(fn));
      if (fn === snapshotAuthState) return readySnapshot();
      const handler = handlers.get(fn);
      if (!handler) throw new Error(`unexpected page.evaluate call: ${nameOf(fn)}`);
      return await handler(arg);
    },
  };

  const adapter = new PlaywrightTelegramAdapter(
    makeConfig(path.join(os.tmpdir(), 'drama-head-guard-test')),
  );
  const internals = adapter as unknown as {
    page: unknown;
    context: unknown;
    state: string;
    buildFingerprint: string | null;
    activeDownload: boolean;
  };
  internals.page = fakePage;
  internals.context = {};
  internals.state = 'ready';
  internals.buildFingerprint = 'test-build-fingerprint';
  internals.activeDownload = false;

  return { adapter, calls, scans, internals };
}

/** reload 计数从调用序列推导（harness 不维护额外计数器）。 */
function reloadCount(harness: GuardHarness): number {
  return harness.calls.filter((call) => call === 'reload').length;
}

test('adapter.scan: 最新页与服务端头部一致 → 只扫一次、不重载', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([201, 200, 199])],
      head: () => ({ ok: true, topMessage: 201, pts: 9 }),
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.deepEqual(
        page.messages.map((message) => message.messageKey),
        ['199', '200', '201'],
      );
      assert.deepEqual(harness.calls, ['resolve', 'scan', 'head']);
      assert.equal(harness.scans.length, 1);
      assert.equal(reloadCount(harness), 0);
      assert.equal(adapterEvents().length, 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 最新页落后 → 重载 1 次并重扫，返回新页', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99]), pageResult([200, 199])],
      head: () => ({ ok: true, topMessage: 200, pts: 9 }),
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.deepEqual(
        page.messages.map((message) => message.messageKey),
        ['199', '200'],
      );
      // reload 必须发生在两次 scanMessagesInPage 之间。
      assert.deepEqual(harness.calls, [
        'resolve',
        'scan',
        'head',
        'reload',
        'auth',
        'resolve',
        'scan',
      ]);
      assert.equal(harness.scans.length, 2);
      assert.equal(harness.scans[1]?.offsetId, 0);

      const events = adapterEvents();
      assert.equal(events.length, 1);
      assert.equal(events[0]!.severity, 'warning');
      assert.match(events[0]!.message, /最新页落后/);
      assert.match(events[0]!.message, /本地 100/);
      assert.match(events[0]!.message, /服务端 200/);
      assert.match(events[0]!.message, /已重载页面后重读/);
      assert.doesNotMatch(events[0]!.message, /access_hash|token|secret|\/vol3|browser-profile/i);
      assert.ok(events[0]!.data_json);
      assert.match(events[0]!.data_json!, /"channelKey":"testchannel"/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 页面 mid 带 2^32 命名空间时归一后比较（编码 4294987487.0001 = 20191 判同步）', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([4_294_987_487.0001, 4_294_987_486])],
      head: () => ({ ok: true, topMessage: 20_191, pts: 68_323 }),
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.equal(page.messages.length, 2);
      assert.deepEqual(harness.calls, ['resolve', 'scan', 'head']);
      assert.equal(reloadCount(harness), 0);
      assert.equal(adapterEvents().length, 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 编码 4294987470（mid 20174）落后服务端 20191 → 重载后重读', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([4_294_987_470.0001, 4_294_987_469]), pageResult([4_294_987_487.0001])],
      head: () => ({ ok: true, topMessage: 20_191, pts: 68_323 }),
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.deepEqual(
        page.messages.map((message) => message.messageKey),
        ['4294987487.0001'],
      );
      assert.equal(reloadCount(harness), 1);
      const events = adapterEvents();
      assert.equal(events.length, 1);
      assert.match(events[0]!.message, /本地 20174/);
      assert.match(events[0]!.message, /服务端 20191/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 重载后仍落后 → AdapterError(stale_history)，事件含本地/服务端 mid', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99])],
      head: () => ({ ok: true, topMessage: 200, pts: 9 }),
    });
    try {
      await assert.rejects(
        () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
          assert.equal(error.code, 'stale_history');
          assert.match(error.message, /testchannel/);
          assert.match(error.message, /本地 100/);
          assert.match(error.message, /服务端 200/);
          assert.match(error.message, /重载后仍落后/);
          assert.match(error.message, /拒绝把旧页当成成功/);
          assert.doesNotMatch(error.message, /access_hash|token|secret|\/vol3|browser-profile/i);
          // S5/E1：retryAfterSeconds 是契约的一部分——扫描侧据此决定下次扫描时间
          // （`scan-run` 的 retry window），不是装饰性的字段。
          assert.equal(error.retryAfterSeconds, STALE_HISTORY_RETRY_AFTER_SECONDS);
          assert.deepEqual(error.retry, {
            kind: 'after',
            afterMs: STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
          });
          return true;
        },
      );
      assert.deepEqual(harness.calls, [
        'resolve',
        'scan',
        'head',
        'reload',
        'auth',
        'resolve',
        'scan',
      ]);
      const events = adapterEvents();
      assert.equal(events.length, 2);
      assert.match(events[0]!.message, /已重载页面后重读/);
      assert.match(events[1]!.message, /重载后仍落后/);
      assert.match(events[1]!.message, /拒绝把旧页当成成功/);
      assert.match(events[1]!.message, /本地 100 \/ 服务端 200/);
      assert.match(events[1]!.data_json!, /"localHeadAfterReload":100/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 探针 ok:false → 不重载、不失败（保持旧行为）', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99])],
      head: () => ({ ok: false, reason: '页面缺少 managers.apiManager.invokeApi' }),
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.equal(page.messages.length, 2);
      assert.deepEqual(harness.calls, ['resolve', 'scan', 'head']);
      assert.equal(reloadCount(harness), 0);
      assert.equal(adapterEvents().length, 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 探针抛异常（能力缺失/超时）→ 不重载、不失败', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99])],
      head: () => {
        throw new Error('Target page, context or browser has been closed');
      },
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
      assert.equal(page.messages.length, 2);
      assert.equal(reloadCount(harness), 0);
      assert.equal(adapterEvents().length, 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 回补页（cursor != null）完全不调探针', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([150, 149])],
      withHeadHandler: false,
    });
    try {
      const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: '150', limit: 20 });
      assert.equal(page.messages.length, 2);
      assert.deepEqual(harness.calls, ['resolve', 'scan']);
      assert.equal(harness.scans[0]?.offsetId, 150);
      assert.equal(reloadCount(harness), 0);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 连续两次落后只重载一次（冷却按频道生效）', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99])],
      head: () => ({ ok: true, topMessage: 200, pts: 9 }),
    });
    try {
      await assert.rejects(
        () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
        (error: unknown) => error instanceof AdapterError && error.code === 'stale_history',
      );
      // 第二次用另一种写法（URL）：同一频道共用冷却，不得再次重载。
      await assert.rejects(
        () =>
          harness.adapter.scan({
            channelKey: 'https://t.me/testchannel',
            cursor: null,
            limit: 20,
          }),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError);
          assert.equal(error.code, 'stale_history');
          assert.match(error.message, /冷却中/);
          assert.match(error.message, /拒绝把旧页当成成功/);
          return true;
        },
      );
      assert.equal(reloadCount(harness), 1, '冷却内不得再次重载页面');
      const events = adapterEvents();
      assert.equal(events.length, 3);
      assert.match(events[2]!.message, /冷却中/);
      assert.match(events[2]!.data_json!, /"reason":"behind_cooldown"/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});

test('adapter.scan: 有下载在飞时不得重载页面（按 fail 处理）', async () => {
  await withGuardDb(async () => {
    const harness = makeGuardHarness({
      pages: [pageResult([100, 99])],
      head: () => ({ ok: true, topMessage: 200, pts: 9 }),
    });
    harness.internals.activeDownload = true;
    try {
      await assert.rejects(
        () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError);
          assert.equal(error.code, 'stale_history');
          assert.match(error.message, /下载任务在飞/);
          assert.match(error.message, /拒绝把旧页当成成功/);
          return true;
        },
      );
      assert.equal(reloadCount(harness), 0);
      const events = adapterEvents();
      assert.equal(events.length, 1);
      assert.match(events[0]!.data_json!, /"downloadInFlight":true/);
    } finally {
      await harness.adapter.shutdown();
    }
  });
});
