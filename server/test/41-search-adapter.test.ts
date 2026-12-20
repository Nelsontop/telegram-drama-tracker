import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { MockTelegramAdapter } from '../src/adapters/mock.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import { AdapterError } from '../src/adapters/types.ts';
import {
  historyProbes,
} from '../src/adapters/playwright/web-state.ts';

const { resolveChannelInPage, searchMessagesInPage } = historyProbes;

/**
 * Keyword-search slice of the Telegram adapter.
 *
 * The page probes are serialisable functions that only touch `window`, so they
 * can be exercised in Node with fake globals. The pinned Web K contract is
 * `getHistory({ peerId, query, inputFilter, searchType:'uncached', limit, offsetId })`
 * → `result.messages` (full message objects), see
 * docs/implementation/diagnostics-0messages.md §2 V5.
 *
 * These are unit/mock tests only: no real Telegram Web instance is involved.
 */

type Globals = Record<string, unknown>;

const globalBag = globalThis as unknown as Globals;

interface FakeMessageOptions {
  text?: string;
  mime?: string | null;
  size?: number | null;
  fileName?: string | null;
}

function fakeMessage(mid: number, options: FakeMessageOptions = {}): Record<string, unknown> {
  const mime = options.mime === undefined ? 'video/mp4' : options.mime;
  return {
    _: 'message',
    mid,
    id: 10_000 + mid,
    date: 1_793_000_000 + mid,
    message: options.text ?? `#尚公主 第${mid}集`,
    media:
      mime === null
        ? null
        : {
            _: 'messageMediaDocument',
            document: {
              id: 7_000 + mid,
              size: options.size === undefined ? 1024 : options.size,
              mime_type: mime,
              attributes: [
                { _: 'documentAttributeVideo' },
                {
                  _: 'documentAttributeFilename',
                  file_name: options.fileName ?? `ep-${mid}.mp4`,
                },
              ],
            },
          },
  };
}

function windowWithManagers(managers: Record<string, unknown>): Record<string, unknown> {
  return { appImManager: { managers } };
}

async function withFakeGlobals<T>(
  patch: { window?: unknown; document?: unknown; fetch?: unknown },
  run: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, unknown> = {};
  for (const key of ['window', 'document', 'fetch'] as const) {
    saved[key] = globalBag[key];
    if (patch[key] !== undefined) globalBag[key] = patch[key];
  }
  try {
    return await run();
  } finally {
    for (const key of ['window', 'document', 'fetch'] as const) {
      if (saved[key] === undefined) delete globalBag[key];
      else globalBag[key] = saved[key];
    }
  }
}

function searchArg(
  overrides: Partial<{ peerId: string; query: string; limit: number; offsetId: number; cachePrefix: string }> = {},
) {
  return {
    peerId: '-1001234567890',
    query: '#尚公主',
    limit: 50,
    offsetId: 0,
    cachePrefix: 'demo_channel',
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Page probe: searchMessagesInPage                                            */
/* -------------------------------------------------------------------------- */

test('searchMessagesInPage: getHistory 收到 query + inputFilter + searchType:uncached，messages 映射为 rows', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        seen.push(options);
        return {
          count: 2,
          messages: [fakeMessage(11), fakeMessage(12, { mime: null })],
          isEnd: { top: false, bottom: false },
        };
      },
    },
  });
  const result = await withFakeGlobals({ window }, () =>
    searchMessagesInPage(searchArg({ limit: 25, offsetId: 900 })),
  );

  assert.equal(seen.length, 1);
  const options = seen[0]!;
  assert.equal(options.peerId, -1_001_234_567_890);
  assert.equal(options.query, '#尚公主');
  assert.deepEqual(options.inputFilter, { _: 'inputMessagesFilterEmpty' });
  assert.equal(options.searchType, 'uncached');
  assert.equal(options.limit, 25);
  assert.equal(options.offsetId, 900);

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'messages');
  assert.equal(result.count, 2);
  assert.equal(result.firstMid, 11);
  assert.equal(result.lastMid, 12);
  assert.equal(result.rows[0]?.attachments[0]?.attachmentKey, '7011');
  assert.equal(result.rows[0]?.attachments[0]?.fileName, 'ep-11.mp4');
  assert.equal(result.rows[0]?.attachments[0]?.mimeType, 'video/mp4');
  assert.deepEqual(result.rows[1]?.attachments, []);

  // Downloads rely on the page-side raw message cache.
  const cache = (window as unknown as { __dramaAdapterMessages?: Map<string, unknown> })
    .__dramaAdapterMessages;
  assert.ok(cache instanceof Map, '命中消息必须写入 __dramaAdapterMessages 缓存');
  const cached = cache.get('demo_channel:11') as Record<string, unknown> | undefined;
  assert.equal(cached?.mid, 11);
});

test('searchMessagesInPage: count > 0 但页面没有 message 对象 → web_changed（不返回成功空页）', async () => {
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: 19, messages: [], isEnd: { top: false } }),
    },
  });
  const result = await withFakeGlobals({ window }, () => searchMessagesInPage(searchArg()));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'web_changed');
  assert.match(result.reason, /19 条命中/);
  assert.match(result.reason, /拒绝把 0 条当成搜索成功/);
});

test('searchMessagesInPage: count === 0 且 messages 为空是合法空页（end=true 语义）', async () => {
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: 0, messages: [], isEnd: { top: false, bottom: true } }),
    },
  });
  const result = await withFakeGlobals({ window }, () => searchMessagesInPage(searchArg()));
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.count, 0);
  assert.equal(result.rows.length, 0);
  assert.equal(result.isEndTop, true);
  assert.equal(result.lastMid, null);
});

test('searchMessagesInPage: flood → flood_wait 并带等待秒数', async () => {
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: 0, messages: [], flood: { seconds: 17 } }),
    },
  });
  const result = await withFakeGlobals({ window }, () => searchMessagesInPage(searchArg()));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'flood_wait');
  assert.equal(result.floodWaitSeconds, 17);
});

/* -------------------------------------------------------------------------- */
/* Adapter boundary: PlaywrightTelegramAdapter.search                          */
/* -------------------------------------------------------------------------- */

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

function adapterWithFakePage(
  handlers: Map<unknown, (arg: unknown) => unknown>,
): PlaywrightTelegramAdapter {
  const adapter = new PlaywrightTelegramAdapter(
    makeConfig(path.join(os.tmpdir(), 'drama-adapter-search-test')),
  );
  const fakePage = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async (fn: unknown, arg?: unknown) => {
      const handler = handlers.get(fn);
      if (!handler) throw new Error('unexpected page.evaluate call in fake Page');
      return await handler(arg);
    },
  };
  const internals = adapter as unknown as {
    page: unknown;
    context: unknown;
    state: string;
    buildFingerprint: string | null;
    messageMeta: Map<string, unknown>;
  };
  internals.page = fakePage;
  internals.context = {};
  internals.state = 'ready';
  internals.buildFingerprint = 'test-build-fingerprint';
  return adapter;
}

function resolveHandler(): (arg: unknown) => unknown {
  return () => ({
    ok: true,
    channel: { kind: 'channel', peerId: '-123', title: '测试频道', username: 'testchannel' },
  });
}

function okPage(rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const mids = rows.map((row) => Number(row.mid));
  return {
    ok: true,
    rows,
    count: rows.length,
    isEndTop: false,
    firstMid: mids[0] ?? null,
    lastMid: mids.length > 0 ? mids[mids.length - 1] : null,
    source: 'messages',
    historyCount: 0,
    missingCount: 0,
    ...extra,
  };
}

test('adapter.search: 命中消息映射为契约消息、附件缓存与 buildFingerprint', async () => {
  const searchArgs: Array<Record<string, unknown>> = [];
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, (arg) => {
    searchArgs.push(arg as Record<string, unknown>);
    return okPage([
      {
        mid: 11,
        id: 101,
        text: '#尚公主 第11集',
        date: 1_793_000_011,
        attachments: [
          { attachmentKey: '9011', fileName: 'ep11.mp4', sizeBytes: 2048, mimeType: 'video/mp4' },
        ],
      },
    ]);
  });
  const adapter = adapterWithFakePage(handlers);
  try {
    const page = await adapter.search({
      channelKey: 'https://t.me/testchannel',
      query: '  #尚公主  ',
      cursor: null,
      limit: 20,
    });
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0]?.messageKey, '11');
    assert.equal(page.messages[0]?.link, 'https://t.me/testchannel/101');
    assert.equal(page.messages[0]?.text, '#尚公主 第11集');
    assert.equal(page.messages[0]?.postedAt, new Date(1_793_000_011 * 1000).toISOString());
    assert.equal(page.messages[0]?.attachments[0]?.attachmentKey, '9011');
    assert.equal(page.buildFingerprint, 'test-build-fingerprint');
    // The keyword is trimmed before it reaches the page probe.
    assert.equal(searchArgs[0]?.query, '#尚公主');
    assert.equal(searchArgs[0]?.peerId, '-123');
    assert.equal(searchArgs[0]?.limit, 20);

    const internals = adapter as unknown as { messageMeta: Map<string, unknown> };
    assert.ok(
      internals.messageMeta.has('https://t.me/testchannel:11:9011'),
      '搜索命中必须写入下载用 messageMeta 缓存',
    );
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.search: 分页时第二次调用使用上一页返回的游标', async () => {
  const offsets: number[] = [];
  const pages = [
    okPage([
      { mid: 900, id: 90, text: '#尚公主 900', date: 1_793_000_900, attachments: [] },
      { mid: 899, id: 89, text: '#尚公主 899', date: 1_793_000_899, attachments: [] },
    ]),
    okPage([{ mid: 898, id: 88, text: '#尚公主 898', date: 1_793_000_898, attachments: [] }], {
      isEndTop: true,
    }),
  ];
  let call = 0;
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, (arg) => {
    offsets.push(Number((arg as Record<string, unknown>).offsetId));
    return pages[call++];
  });
  const adapter = adapterWithFakePage(handlers);
  try {
    const first = await adapter.search({ channelKey: 'testchannel', query: '尚公主', cursor: null });
    assert.equal(first.messages.length, 2);
    assert.equal(first.nextCursor, '899');
    assert.equal(first.end, false);

    const second = await adapter.search({
      channelKey: 'testchannel',
      query: '尚公主',
      cursor: first.nextCursor,
    });
    assert.deepEqual(offsets, [0, 899]);
    assert.equal(second.nextCursor, null);
    assert.equal(second.end, true);
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.search: 空结果是成功页且 end=true', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, () => ({
    ok: true,
    rows: [],
    count: 0,
    isEndTop: true,
    firstMid: null,
    lastMid: null,
    source: 'messages',
    historyCount: 0,
    missingCount: 0,
  }));
  const adapter = adapterWithFakePage(handlers);
  try {
    const page = await adapter.search({ channelKey: 'testchannel', query: '不存在', cursor: null });
    assert.deepEqual(page.messages, []);
    assert.equal(page.nextCursor, null);
    assert.equal(page.end, true);
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.search: count>0 但无消息 → AdapterError(web_changed)，不返回成功空页', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, () => ({
    ok: false,
    code: 'web_changed',
    reason: '搜索返回 19 条命中，但页面没有给出可解析的消息对象；拒绝把 0 条当成搜索成功',
  }));
  const adapter = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => adapter.search({ channelKey: 'testchannel', query: '#尚公主', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'web_changed');
        assert.match(error.message, /拒绝把 0 条当成搜索成功/);
        return true;
      },
    );
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.search: 页面 flood → AdapterError(flood_wait) 并保留等待秒数', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, () => ({
    ok: false,
    code: 'flood_wait',
    reason: 'Telegram 限制搜索频率，请稍后重试',
    floodWaitSeconds: 23,
  }));
  const adapter = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => adapter.search({ channelKey: 'testchannel', query: '尚公主', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'flood_wait');
        assert.equal(error.retryAfterSeconds, 23);
        return true;
      },
    );
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.search: 空关键词在触达页面之前就被拒绝', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(searchMessagesInPage, () => {
    throw new Error('空查询不应当触达页面探针');
  });
  const adapter = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => adapter.search({ channelKey: 'testchannel', query: '   ', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        // 空关键词 = 请求内容不可用：S5 收尾把它从 `unsupported` 拆成 `invalid_request`。
        assert.equal(error.code, 'invalid_request');
        return true;
      },
    );
  } finally {
    await adapter.shutdown();
  }
});

/* -------------------------------------------------------------------------- */
/* Mock adapter: fixture keyword search                                        */
/* -------------------------------------------------------------------------- */

const MOCK_CHANNEL = 'mockchannel';

async function readyMockAdapter(run: (adapter: MockTelegramAdapter) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'drama-mock-search-'));
  const fixtureDir = path.join(dataDir, 'mock', 'telegram');
  await mkdir(fixtureDir, { recursive: true });
  const messages = {
    [MOCK_CHANNEL]: [
      { messageKey: '101', text: '#尚公主 第1集', postedAt: '2026-10-01T00:00:00.000Z' },
      {
        messageKey: '102',
        text: '#tag 合集 #tag',
        postedAt: '2026-10-02T00:00:00.000Z',
        attachments: [
          { attachmentKey: 'a-102', fileName: 'tag.mp4', sizeBytes: 10, mimeType: 'video/mp4' },
        ],
      },
      { messageKey: '103', text: '普通消息 尚公主 第3集', postedAt: '2026-10-03T00:00:00.000Z' },
      { messageKey: '104', text: '无关内容', postedAt: '2026-10-04T00:00:00.000Z' },
    ],
  };
  await writeFile(path.join(fixtureDir, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`);
  await writeFile(
    path.join(fixtureDir, 'channels.json'),
    `${JSON.stringify([{ channelKey: MOCK_CHANNEL, title: '模拟频道' }], null, 2)}\n`,
  );

  const adapter = new MockTelegramAdapter(dataDir);
  try {
    await adapter.connect();
    let status = await adapter.simulateQrScanned();
    if (status.state === 'password_pending') {
      status = await adapter.submitPassword(process.env.MOCK_TELEGRAM_PASSWORD ?? 'mock-passcode');
    }
    assert.equal(status.state, 'ready');
    await run(adapter);
  } finally {
    await adapter.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
}

test('mock.search: #tag 与纯 tag 都能命中含 #tag 的消息', async () => {
  await readyMockAdapter(async (adapter) => {
    const withHash = await adapter.search({ channelKey: MOCK_CHANNEL, query: '#tag', cursor: null });
    assert.deepEqual(
      withHash.messages.map((message) => message.messageKey),
      ['102'],
    );
    assert.equal(withHash.messages[0]?.attachments[0]?.attachmentKey, 'a-102');
    assert.equal(withHash.end, true);

    const plain = await adapter.search({ channelKey: MOCK_CHANNEL, query: 'tag', cursor: null });
    assert.deepEqual(
      plain.messages.map((message) => message.messageKey),
      ['102'],
    );

    const upper = await adapter.search({ channelKey: MOCK_CHANNEL, query: '#TAG', cursor: null });
    assert.deepEqual(
      upper.messages.map((message) => message.messageKey),
      ['102'],
    );
  });
});

test('mock.search: 关键词分页沿用 scan 的游标约定', async () => {
  await readyMockAdapter(async (adapter) => {
    const first = await adapter.search({ channelKey: MOCK_CHANNEL, query: '尚公主', cursor: null, limit: 1 });
    assert.deepEqual(
      first.messages.map((message) => message.messageKey),
      ['101'],
    );
    assert.equal(first.nextCursor, '1');
    assert.equal(first.end, false);

    const second = await adapter.search({
      channelKey: MOCK_CHANNEL,
      query: '尚公主',
      cursor: first.nextCursor,
      limit: 1,
    });
    assert.deepEqual(
      second.messages.map((message) => message.messageKey),
      ['103'],
    );
    assert.equal(second.nextCursor, null);
    assert.equal(second.end, true);
  });
});

test('mock.search: 无命中时返回成功空页；空关键词拒绝', async () => {
  await readyMockAdapter(async (adapter) => {
    const empty = await adapter.search({ channelKey: MOCK_CHANNEL, query: '不存在的剧', cursor: null });
    assert.deepEqual(empty.messages, []);
    assert.equal(empty.nextCursor, null);
    assert.equal(empty.end, true);

    await assert.rejects(
      () => adapter.search({ channelKey: MOCK_CHANNEL, query: '  ', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'invalid_request', '与真实适配器同码');
        return true;
      },
    );
  });
});

test('mock.search: 沿用既有故障（flood_wait / networkDown）', async () => {
  await readyMockAdapter(async (adapter) => {
    await adapter.setFaults({ floodWaitSeconds: 30 });
    await assert.rejects(
      () => adapter.search({ channelKey: MOCK_CHANNEL, query: '尚公主', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'flood_wait');
        assert.equal(error.retryAfterSeconds, 30);
        return true;
      },
    );

    await adapter.setFaults({ floodWaitSeconds: undefined, networkDown: true });
    await assert.rejects(
      () => adapter.search({ channelKey: MOCK_CHANNEL, query: '尚公主', cursor: null }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'network');
        return true;
      },
    );
  });
});
