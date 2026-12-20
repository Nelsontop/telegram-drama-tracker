import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import { AdapterError } from '../src/adapters/types.ts';
import {
  historyProbes,
  mediaProbes,
} from '../src/adapters/playwright/web-state.ts';

const { listChannelsInPage, resolveChannelInPage, scanMessagesInPage } = historyProbes;
const { startDownloadInPage } = mediaProbes;

/**
 * Regression tests for the silent "scanned 0 messages" bug (task-11).
 *
 * The page probes are self-contained functions that Playwright serialises into
 * the page. Because they only touch `window`/`document`/`fetch` as globals, they
 * can be called directly in Node with fake globals, which lets us pin the two
 * `getHistory` return shapes without a browser:
 *  - legacy/search builds: `{ messages: Message[] }`
 *  - current Web K build: `{ count, history: mid[], isEnd }` + awaited
 *    `getMessageByPeer` per mid (worker-proxied manager methods are thenables).
 *
 * A non-empty history that resolves to zero messages MUST fail instead of
 * returning a successful empty page.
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
    message: options.text ?? `尚公主 第${mid}集`,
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

function scanArg(overrides: Partial<{ peerId: string; limit: number; offsetId: number; cachePrefix: string }> = {}) {
  return {
    peerId: '-1001234567890',
    limit: 50,
    offsetId: 0,
    cachePrefix: 'demo_channel',
    ...overrides,
  };
}

function channelChat(): Record<string, unknown> {
  return {
    _: 'channel',
    id: 1_001_234_567_890,
    title: '演示频道',
    username: 'demo_channel',
    pFlags: { broadcast: true, has_link: true },
  };
}

test('scanMessagesInPage: 旧构建 result.messages 非空时直接使用，不调用 getMessageByPeer', async () => {
  let peerCalls = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({
        count: 1,
        messages: [fakeMessage(11)],
        isEnd: { top: true, bottom: true },
      }),
      getMessageByPeer: async () => {
        peerCalls += 1;
        return fakeMessage(11);
      },
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'messages');
  assert.equal(result.count, 1);
  assert.equal(result.historyCount, 0);
  assert.equal(result.missingCount, 0);
  assert.equal(result.lastMid, 11);
  assert.equal(result.rows[0]?.attachments[0]?.fileName, 'ep-11.mp4');
  assert.equal(peerCalls, 0);
});

test('scanMessagesInPage: 当前构建 history(mid 数组) + await getMessageByPeer 组装消息', async () => {
  const calls: Array<[number, number]> = [];
  const managers = {
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        assert.equal(options.peerId, -1_001_234_567_890);
        assert.equal(Object.hasOwn(options, 'inputFilter'), false, '全量历史不需要 inputFilter');
        return {
          count: 8563,
          history: [101, 102, 103],
          isEnd: { top: false, bottom: false },
          messages: undefined,
        };
      },
      getMessageByPeer: async (peerId: number, mid: number) => {
        calls.push([peerId, mid]);
        return fakeMessage(mid);
      },
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'history');
  assert.equal(result.historyCount, 3);
  assert.equal(result.count, 3);
  assert.equal(result.rows.length, 3);
  assert.equal(result.firstMid, 101);
  assert.equal(result.lastMid, 103);
  assert.equal(result.rows[1]?.mid, 102);
  assert.equal(result.rows[1]?.attachments[0]?.mimeType, 'video/mp4');
  assert.equal(result.rows[1]?.attachments[0]?.sizeBytes, 1024);
  assert.deepEqual(calls, [
    [-1_001_234_567_890, 101],
    [-1_001_234_567_890, 102],
    [-1_001_234_567_890, 103],
  ]);
});

test('scanMessagesInPage: history 为 "peer_mid" 字符串时仍能解析 mid', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({
        count: 2,
        history: ['-1001234567890_201', '-1001234567890_202'],
        isEnd: { top: true, bottom: true },
      }),
      getMessageByPeer: async (_peerId: number, mid: number) => fakeMessage(mid),
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'history');
  assert.equal(result.historyCount, 2);
  assert.deepEqual(
    result.rows.map((row) => row.mid),
    [201, 202],
  );
  assert.equal(result.lastMid, 202);
});

test('scanMessagesInPage: history 非空但一条消息都取不到 → web_changed（不再静默 0 条）', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({
        count: 8563,
        history: [301, 302],
        isEnd: { top: false, bottom: false },
      }),
      getMessageByPeer: async () => undefined,
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'web_changed');
  assert.match(result.reason, /2 个 mid/);
  assert.match(result.reason, /拒绝把 0 条当成扫描成功/);
});

test('scanMessagesInPage: history 非空但 getMessageByPeer 全部抛错 → network', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({ count: 10, history: [401, 402], isEnd: { top: true } }),
      getMessageByPeer: async () => {
        throw new Error('worker proxy failed');
      },
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'network');
  assert.match(result.reason, /全部失败/);
});

test('scanMessagesInPage: 部分 mid 取不到时保留可读消息、记录 missingCount，游标仍取页尾 mid', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({
        count: 5,
        history: [501, 502, 503],
        isEnd: { top: false, bottom: false },
      }),
      getMessageByPeer: async (_peerId: number, mid: number) =>
        mid === 502 ? null : fakeMessage(mid),
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.count, 2);
  assert.equal(result.missingCount, 1);
  assert.equal(result.lastMid, 503);
  assert.deepEqual(
    result.rows.map((row) => row.mid),
    [501, 503],
  );
});

test('scanMessagesInPage: messages 与 history 都为空是合法结束，返回 0 条但不报错', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({ count: 0, history: [], messages: [], isEnd: { top: true } }),
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.count, 0);
  assert.equal(result.isEndTop, true);
  assert.equal(result.lastMid, null);
});

test('scanMessagesInPage: 分页游标使用上一页最后 mid（offsetId 推进）', async () => {
  const offsets: number[] = [];
  const pages = [
    { count: 2, history: [601, 602], isEnd: { top: false, bottom: false } },
    { count: 1, history: [600], isEnd: { top: true, bottom: false } },
  ];
  let call = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        offsets.push(Number(options.offsetId));
        return pages[call++];
      },
      getMessageByPeer: async (_peerId: number, mid: number) => fakeMessage(mid),
    },
  };
  const window = windowWithManagers(managers);
  const first = await withFakeGlobals({ window }, () => scanMessagesInPage(scanArg()));
  assert.ok(first.ok, first.ok ? '' : first.reason);
  assert.equal(first.isEndTop, false);
  assert.equal(first.lastMid, 602);

  const second = await withFakeGlobals({ window }, () =>
    scanMessagesInPage(scanArg({ offsetId: first.lastMid ?? 0 })),
  );
  assert.ok(second.ok, second.ok ? '' : second.reason);
  assert.deepEqual(offsets, [0, 602]);
  assert.equal(second.isEndTop, true);
  assert.equal(second.lastMid, 600);
});

test('listChannelsInPage: 当前构建无 getFolderDialogs 时回退 DOM，并 await getChat 解析频道', async () => {
  let getChatCalls = 0;
  const managers = {
    appMessagesManager: { getHistory: async () => ({}) },
    appChatsManager: {
      getChat: async (chatId: string) => {
        getChatCalls += 1;
        assert.equal(chatId, '1001234567890');
        return channelChat();
      },
    },
    dialogsStorage: {},
  };
  const nodes = [
    {
      getAttribute: (name: string) => (name === 'data-peer-id' ? '-1001234567890' : null),
      querySelector: () => ({ textContent: '演示频道' }),
      textContent: '演示频道',
    },
  ];
  const document = { querySelectorAll: () => nodes };
  const result = await withFakeGlobals(
    { window: windowWithManagers(managers), document },
    () => listChannelsInPage(),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'dom');
  assert.equal(result.channels.length, 1);
  assert.equal(result.channels[0]?.channelKey, 'demo_channel');
  assert.equal(result.channels[0]?.username, 'demo_channel');
  assert.equal(result.channels[0]?.title, '演示频道');
  assert.equal(result.channels[0]?.accessible, true);
  assert.equal(getChatCalls, 1);
});

test('listChannelsInPage: 旧构建 dialogs API 存在时优先使用并 await getChat', async () => {
  const managers = {
    appMessagesManager: { getHistory: async () => ({}) },
    appChatsManager: {
      getChat: async () => channelChat(),
    },
    dialogsStorage: {
      getFolderDialogs: async (folderId: number) => (folderId === 0 ? [{ peerId: '-1001234567890' }] : []),
    },
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    listChannelsInPage(),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.source, 'dialogs');
  assert.equal(result.channels[0]?.channelKey, 'demo_channel');
});

test('resolveChannelInPage: 数字频道 id 分支 await getChat（本构建 thenable）', async () => {
  const managers = {
    appChatsManager: { getChat: async () => channelChat() },
    appUsersManager: {},
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    resolveChannelInPage({ username: null, numericId: -1_001_234_567_890 }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.channel.kind, 'channel');
  assert.equal(result.channel.peerId, '-1001234567890');
  assert.equal(result.channel.title, '演示频道');
  assert.equal(result.channel.username, 'demo_channel');
});

test('resolveChannelInPage: getChat 不可用时数字 id 回退 await appPeersManager.getPeer', async () => {
  const managers = {
    appChatsManager: {},
    appPeersManager: {
      getPeer: async () => ({
        _: 'channel',
        id: 1_001_234_567_890,
        title: '演示频道',
        username: 'demo_channel',
      }),
    },
    appUsersManager: {},
  };
  const result = await withFakeGlobals({ window: windowWithManagers(managers) }, () =>
    resolveChannelInPage({ username: null, numericId: -1_001_234_567_890 }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.channel.peerId, '-1001234567890');
  assert.equal(result.channel.username, 'demo_channel');
});

test('startDownloadInPage: 缓存缺失时 await getMessageByPeer 回退（不再同步消费 thenable）', async () => {
  const managers = {
    appMessagesManager: {
      getHistory: async () => ({}),
      getMessageByPeer: async () => fakeMessage(11),
    },
  };
  const window = {
    appImManager: { managers },
    appDownloadManager: {
      downloadToDisc: (options: Record<string, unknown>) => {
        options.downloadId = 'dl-1';
        return Promise.resolve();
      },
    },
  };
  const fetch = async () => ({ ok: true, body: { getReader: () => ({}) } });
  const result = await withFakeGlobals({ window, fetch }, () =>
    startDownloadInPage({
      peerId: '-1001234567890',
      mid: 11,
      cachePrefix: 'demo_channel',
      preferredFileName: null,
    }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.downloadId, 'dl-1');
  assert.equal(result.attachmentKey, String(7_000 + 11));
  assert.equal(result.fileName, 'ep-11.mp4');
  assert.equal(result.totalBytes, 1024);
  assert.equal(result.mimeType, 'video/mp4');
});

/* ------------------------------------------------------------------------- */
/* Adapter boundary: a non-empty history that yields no messages must reject  */
/* with AdapterError instead of returning a successful empty ScanPage.        */
/* ------------------------------------------------------------------------- */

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

/**
 * Inject a fake Playwright `Page` into the adapter (tests only). The adapter's
 * page probes are dispatched by function identity, so the fake emulates exactly
 * the `page.evaluate(fn, arg)` calls a real page would receive.
 */
function adapterWithFakePage(
  handlers: Map<unknown, (arg: unknown) => unknown>,
): PlaywrightTelegramAdapter {
  const adapter = new PlaywrightTelegramAdapter(
    makeConfig(path.join(os.tmpdir(), 'drama-adapter-scan-history-test')),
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

test('adapter.scan: history 路径成功时返回契约消息与游标', async () => {
  const scanArgs: Array<Record<string, unknown>> = [];
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, (arg) => {
    scanArgs.push(arg as Record<string, unknown>);
    return {
      ok: true,
      rows: [
        {
          mid: 11,
          id: 101,
          text: '尚公主 第11集',
          date: 1_793_000_011,
          attachments: [
            {
              attachmentKey: '9011',
              fileName: 'ep11.mp4',
              sizeBytes: 2048,
              mimeType: 'video/mp4',
            },
          ],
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
  });
  const adapter = adapterWithFakePage(handlers);
  try {
    const page = await adapter.scan({
      channelKey: 'https://t.me/testchannel',
      cursor: null,
      limit: 20,
    });
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0]?.messageKey, '11');
    assert.equal(page.messages[0]?.link, 'https://t.me/testchannel/101');
    assert.equal(page.messages[0]?.attachments[0]?.attachmentKey, '9011');
    assert.equal(page.nextCursor, null);
    assert.equal(page.end, true);
    assert.equal(page.buildFingerprint, 'test-build-fingerprint');
    assert.equal(scanArgs[0]?.peerId, '-123');
    assert.equal(scanArgs[0]?.limit, 20);
  } finally {
    await adapter.shutdown();
  }
});

test('adapter.scan: history 非空但取不到消息 → AdapterError(web_changed)，不返回成功空页', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, resolveHandler());
  handlers.set(scanMessagesInPage, () => ({
    ok: false,
    code: 'web_changed',
    reason: '读取频道历史返回 50 个 mid，但逐条 getMessageByPeer 一条消息都取不到；拒绝把 0 条当成扫描成功',
  }));
  const adapter = adapterWithFakePage(handlers);
  try {
    await assert.rejects(
      () => adapter.scan({ channelKey: 'testchannel', cursor: null, limit: 20 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, '必须抛 AdapterError');
        assert.equal(error.code, 'web_changed');
        assert.match(error.message, /拒绝把 0 条当成扫描成功/);
        return true;
      },
    );
  } finally {
    await adapter.shutdown();
  }
});
