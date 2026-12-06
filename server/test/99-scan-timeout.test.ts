/**
 * 切片 H5：扫描期页面超时归为可重试网络错误。
 *
 * 生产故障（2026-11-13 08:08–08:12Z source 3）：连续三次「读取频道消息超时」被归成
 * `web_changed`（`withTimeout` 默认值），语义上等同「页面改版需要人工核对」；
 * 实际 08:13:45 重试即成功，属于页面繁忙/网络抖动。这里钉住：
 *  - `classifyFailure` 对超时按阶段区分：`scan` → `network`，`page`/`search` 仍 `web_changed`；
 *  - `readScanPage` 的调用点真的给 `withTimeout` 传了 `45_000` + `'scan'` 阶段（4 参接线）；
 *  - 扫描超时不会继续触发头部探针，正常路径行为不变；
 *  - 搜索超时仍 `web_changed`（H5 不涉及）。
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import { classifyFailure } from '../src/adapters/playwright/failure.ts';
import { AdapterError } from '../src/adapters/types.ts';
import type { TimeoutPhase } from '../src/adapters/playwright/failure.ts';
import {
  historyProbes,
} from '../src/adapters/playwright/web-state.ts';

const { readPeerHeadInPage, resolveChannelInPage, scanMessagesInPage, searchMessagesInPage } = historyProbes;

/* ------------------------------------------------------------- 1. classify */

test('classifyFailure: 扫描期超时 → network（可重试），文案保留原始细节', () => {
  const error = classifyFailure(new Error('Timeout of 45000ms exceeded'), {
    phase: 'scan',
    surface: 'driver',
  });
  assert.equal(error.code, 'network');
  assert.match(error.message, /扫描频道消息等待页面响应超时/);
  assert.match(error.message, /Timeout of 45000ms exceeded/);
});

test('classifyFailure: page / search 超时仍是 web_changed（不放宽结构变更判定）', () => {
  const page = classifyFailure(new Error('Timeout of 45000ms exceeded'), {
    phase: 'page',
    surface: 'driver',
  });
  assert.equal(page.code, 'web_changed');
  assert.match(page.message, /等待页面结构超时（page）/);

  const search = classifyFailure(new Error('Timeout of 45000ms exceeded'), {
    phase: 'search',
    surface: 'driver',
  });
  assert.equal(search.code, 'web_changed');
  assert.match(search.message, /等待页面结构超时（search）/);
});

test('classifyFailure: navigation/connect/download 超时行为不变', () => {
  const driver = (message: string, phase: 'navigation' | 'connect' | 'download') =>
    classifyFailure(new Error(message), { phase, surface: 'driver' });
  assert.equal(driver('Timeout of 45000ms exceeded', 'navigation').code, 'network');
  assert.equal(driver('Timeout of 60000ms exceeded', 'connect').code, 'network');
  assert.equal(driver('Timeout of 30000ms exceeded', 'download').code, 'network');
});

test('classifyFailure: 已是 AdapterError 时原样透传（不重复分类）', () => {
  const original = new AdapterError('network', '读取频道消息超时');
  assert.equal(classifyFailure(original, { phase: 'scan', surface: 'driver' }), original);
});

/* ------------------------------------------------------- 2. 适配器接线（fake Page） */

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

interface FakePageHarness {
  adapter: PlaywrightTelegramAdapter;
  /** page.evaluate 调用序列（按探针函数身份记录）。 */
  calls: string[];
}

function nameOf(fn: unknown): string {
  if (fn === scanMessagesInPage) return 'scan';
  if (fn === searchMessagesInPage) return 'search';
  if (fn === resolveChannelInPage) return 'resolve';
  if (fn === readPeerHeadInPage) return 'head';
  return 'other';
}

/**
 * 注入 fake Playwright `Page`（与 test/16 的 `adapterWithFakePage` 同构）。
 * 适配器的页面探针按函数身份分发，fake 只模拟 `page.evaluate(fn, arg)`。
 */
function adapterWithFakePage(
  handlers: Map<unknown, (arg: unknown) => unknown>,
): FakePageHarness {
  const calls: string[] = [];
  const adapter = new PlaywrightTelegramAdapter(
    makeConfig(path.join(os.tmpdir(), 'drama-adapter-scan-timeout-test')),
  );
  const fakePage = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async (fn: unknown, arg?: unknown) => {
      calls.push(nameOf(fn));
      const handler = handlers.get(fn);
      if (!handler) {
        throw new Error(`unexpected page.evaluate call in fake Page: ${nameOf(fn)}`);
      }
      return await handler(arg);
    },
  };
  const internals = adapter as unknown as {
    page: unknown;
    context: unknown;
    state: string;
    buildFingerprint: string | null;
  };
  internals.page = fakePage;
  internals.context = {};
  internals.state = 'ready';
  internals.buildFingerprint = 'test-build-fingerprint';
  return { adapter, calls };
}

function resolveHandler(): (arg: unknown) => unknown {
  return () => ({
    ok: true,
    channel: { kind: 'channel', peerId: '-123', title: '测试频道', username: 'testchannel' },
  });
}

function pageResult(): Record<string, unknown> {
  return {
    ok: true,
    rows: [
      {
        mid: 11,
        id: 10_011,
        text: '尚公主 第11集',
        date: 1_793_000_011,
        attachments: [],
      },
    ],
    count: 1,
    isEndTop: true,
    firstMid: 11,
    lastMid: 11,
    source: 'history',
    historyCount: 1,
    missingCount: 0,
  };
}

test('adapter.scan: 页面 evaluate 超时 → AdapterError(network)，且不触发头部探针', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, () => {
    throw new Error('Timeout of 45000ms exceeded');
  });
  handlers.set(readPeerHeadInPage, () => {
    throw new Error('超时后不得再读头部');
  });
  const harness = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'network');
        assert.match(error.message, /扫描频道消息等待页面响应超时/);
        assert.match(error.message, /Timeout of 45000ms exceeded/);
        return true;
      },
    );
    assert.deepEqual(harness.calls, ['resolve', 'scan'], '超时后不得继续调用头部探针');
  } finally {
    await harness.adapter.shutdown();
  }
});

test('adapter.scan: 调用点接线 —— 45_000 + scan 阶段（用缩短的超时替身，避免真等 45s）', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, () => new Promise<never>(() => {
    /* 永不 settle：由 withTimeout 兜底 */
  }));
  handlers.set(readPeerHeadInPage, () => {
    throw new Error('超时后不得再读头部');
  });
  const harness = adapterWithFakePage(handlers);

  const internals = harness.adapter as unknown as {
    withTimeout: (
      promise: Promise<unknown>,
      timeoutMs: number,
      message: string,
      phase?: TimeoutPhase,
    ) => Promise<unknown>;
  };
  const original = internals.withTimeout.bind(harness.adapter);
  const wired: Array<{ timeoutMs: number; message: string; phase: string }> = [];
  internals.withTimeout = (promise, timeoutMs, message, phase) => {
    wired.push({ timeoutMs, message, phase: phase ?? 'page' });
    // 只把定时器换成 10ms，参数原样转交，验证调用点第 4 参数真的接上。
    return original(promise, 10, message, phase);
  };

  try {
    await assert.rejects(
      () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'network');
        assert.equal(error.message, '读取频道消息超时');
        return true;
      },
    );
    assert.deepEqual(wired, [
      { timeoutMs: 45_000, message: '读取频道消息超时', phase: 'scan' },
    ]);
    assert.deepEqual(harness.calls, ['resolve', 'scan']);
  } finally {
    await harness.adapter.shutdown();
  }
});

test('adapter.scan: 正常路径行为不变（1 次 resolve + 1 次 scan + 1 次头部探针）', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, () => pageResult());
  handlers.set(readPeerHeadInPage, () => ({ ok: true, topMessage: null, pts: null }));
  const harness = adapterWithFakePage(handlers);
  try {
    const page = await harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 });
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0]?.messageKey, '11');
    assert.equal(page.nextCursor, null);
    assert.equal(page.end, true);
    assert.deepEqual(harness.calls, ['resolve', 'scan', 'head']);
  } finally {
    await harness.adapter.shutdown();
  }
});

test('adapter.scan: 页面结构失败（非超时）仍是 web_changed', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, () => ({
    ok: false,
    code: 'web_changed',
    reason: '读取频道历史返回 50 个 mid，但逐条 getMessageByPeer 一条消息都取不到',
  }));
  const harness = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => harness.adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'web_changed');
        return true;
      },
    );
  } finally {
    await harness.adapter.shutdown();
  }
});

/* ------------------------------------------------------------- 3. 搜索不回归 */

test('adapter.search: 超时仍 web_changed（H5 不改搜索归因）', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, () => {
    throw new Error('Timeout of 45000ms exceeded');
  });
  const harness = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () =>
        harness.adapter.search({
          channelKey: 'testchannel',
          query: '尚公主',
          cursor: null,
          limit: 20,
        }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'web_changed');
        assert.match(error.message, /等待页面结构超时（search）/);
        return true;
      },
    );
    assert.deepEqual(harness.calls, ['resolve', 'search']);
  } finally {
    await harness.adapter.shutdown();
  }
});
