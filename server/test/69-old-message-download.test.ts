import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterError } from '../src/adapters/types.ts';
import { startDownloadInPage } from '../src/adapters/playwright/web-state.ts';
import { classifyDownloadError } from '../src/services/download.ts';

/**
 * Regression coverage for old-message attachment downloads (variety multi-seg
 * seg2/seg3 follow-up, plan §10).
 *
 * When a task is retried days later, the target mid is outside the loaded
 * history window: `__dramaAdapterMessages` has no entry and
 * `appMessagesManager.getMessageByPeer` returns nothing. `startDownloadInPage`
 * must then force-load a history page around the mid (`getHistory` with
 * `offsetId = mid + 1`, then `mid`) and resolve either return shape:
 *  - `{ messages: Message[] }` (full objects), or
 *  - `{ history: mid[] }` (mids resolved through awaited `getMessageByPeer`).
 *
 * The page probes are self-contained and only touch `window`/`fetch`, so they
 * are invoked directly in Node with fake globals (same harness style as
 * `16-scan-history.test.ts`).
 */

type Globals = Record<string, unknown>;

const globalBag = globalThis as unknown as Globals;

function fakeMessage(
  mid: number,
  options: { text?: string; fileName?: string } = {},
): Record<string, unknown> {
  return {
    _: 'message',
    mid,
    id: 10_000 + mid,
    date: 1_793_000_000 + mid,
    message: options.text ?? '',
    media: {
      _: 'messageMediaDocument',
      document: {
        id: 7_000 + mid,
        size: 2_976_463_792,
        mime_type: 'video/mp4',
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

function downloadManager(): Record<string, unknown> {
  return {
    downloadToDisc: (options: Record<string, unknown>) => {
      options.downloadId = 'dl-old';
      return Promise.resolve();
    },
  };
}

function streamFetch(): unknown {
  return async () => ({ ok: true, body: { getReader: () => ({}) } });
}

const PEER_ID = '-1001234567890';
const CACHE_PREFIX = 'demo_channel';

function downloadArg(mid: number) {
  return {
    peerId: PEER_ID,
    mid,
    cachePrefix: CACHE_PREFIX,
    preferredFileName: null,
  };
}

test('startDownloadInPage: 缓存与 getMessageByPeer 都未命中时按 mid 加载 history 并解析', async () => {
  const mid = 500;
  const offsets: number[] = [];
  const peerCalls: number[] = [];
  const managers = {
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        offsets.push(Number(options.offsetId));
        return { count: 1, history: [mid], isEnd: { top: false, bottom: true } };
      },
      getMessageByPeer: async (_peerId: number, target: number) => {
        peerCalls.push(target);
        // First call is the direct lookup for the old message: the loaded
        // window does not contain it. Afterwards it is resolvable because the
        // history call brought the mid into the page cache.
        if (peerCalls.length === 1) return undefined;
        return fakeMessage(target, { fileName: 'seg2.mp4' });
      },
    },
  };
  const window: Record<string, unknown> = {
    appImManager: { managers },
    appDownloadManager: downloadManager(),
  };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.downloadId, 'dl-old');
  assert.equal(result.fileName, 'seg2.mp4');
  assert.deepEqual(offsets, [mid + 1], '先按 offsetId=mid+1 打开目标所在窗口');
  assert.deepEqual(peerCalls, [mid, mid], '先直查目标 mid，再通过 history 解析同一 mid');
  const cache = window.__dramaAdapterMessages as Map<string, unknown>;
  assert.ok(cache, '回退解析出的消息必须写入页面缓存');
  const cached = cache.get(`${CACHE_PREFIX}:${mid}`) as Record<string, unknown> | undefined;
  assert.equal(cached?.mid, mid);
});

test('startDownloadInPage: getHistory 返回 {messages} 形态时直接使用消息对象', async () => {
  const mid = 501;
  const offsets: number[] = [];
  let peerCalls = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        offsets.push(Number(options.offsetId));
        return {
          count: 2,
          messages: [fakeMessage(520), fakeMessage(mid, { fileName: 'seg3.mp4' })],
          isEnd: { top: false, bottom: true },
        };
      },
      getMessageByPeer: async () => {
        peerCalls += 1;
        return undefined;
      },
    },
  };
  const window = { appImManager: { managers }, appDownloadManager: downloadManager() };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.fileName, 'seg3.mp4');
  assert.deepEqual(offsets, [mid + 1]);
  assert.equal(peerCalls, 1, 'messages 形态无需逐 mid 再解析');
});

// 码值演进（2026-12-12，切片「质量门禁」E3）：早先「历史窗口两次都找不到 mid」
// 返回 `attachment_unavailable`，那会把一次可恢复的加载失败按终态丢弃。实现已改为
// `message_not_loaded`（`web-state.ts:1455-1466`），适配器据此先按消息链接强制加载
// 再重试；`attachment_unavailable` 只留给「消息读到了但没有可下载文档」。
// `test/116-download-message-load.test.ts:68` 已钉住新语义，本断言与之对齐。
test('startDownloadInPage: history 两次都找不到目标 mid → message_not_loaded（可重试，不是终态）且 reason 含 mid', async () => {
  const mid = 777;
  const offsets: number[] = [];
  const managers = {
    appMessagesManager: {
      getHistory: async (options: Record<string, unknown>) => {
        offsets.push(Number(options.offsetId));
        return { count: 0, history: [], messages: [], isEnd: { top: true, bottom: true } };
      },
      getMessageByPeer: async () => null,
    },
  };
  const window = { appImManager: { managers }, appDownloadManager: downloadManager() };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'message_not_loaded');
  assert.match(result.reason, new RegExp(`mid=${mid}`));
  assert.match(result.reason, new RegExp(`offsetId=${mid + 1}`));
  assert.deepEqual(offsets, [mid + 1, mid], '两次 offsetId 都尝试过');
});

test('startDownloadInPage: getHistory 返回 flood → flood_wait（带等待秒数）', async () => {
  const mid = 802;
  let historyCalls = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async () => {
        historyCalls += 1;
        return { flood: { seconds: 42 } };
      },
      getMessageByPeer: async () => undefined,
    },
  };
  const window = { appImManager: { managers }, appDownloadManager: downloadManager() };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'flood_wait');
  assert.equal(result.floodWaitSeconds, 42);
  assert.equal(historyCalls, 1, 'flood 后不再尝试第二个 offsetId');
});

test('startDownloadInPage: 页面缓存命中时不调用 getHistory / getMessageByPeer', async () => {
  const mid = 600;
  let historyCalls = 0;
  let peerCalls = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async () => {
        historyCalls += 1;
        throw new Error('cache hit must not page history');
      },
      getMessageByPeer: async () => {
        peerCalls += 1;
        throw new Error('cache hit must not query the manager');
      },
    },
  };
  const cache = new Map<string, unknown>([[`${CACHE_PREFIX}:${mid}`, fakeMessage(mid)]]);
  const window = {
    appImManager: { managers },
    appDownloadManager: downloadManager(),
    __dramaAdapterMessages: cache,
  };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(historyCalls, 0);
  assert.equal(peerCalls, 0);
});

test('startDownloadInPage: 直接 getMessageByPeer 命中时不调用 getHistory', async () => {
  const mid = 601;
  let historyCalls = 0;
  const managers = {
    appMessagesManager: {
      getHistory: async () => {
        historyCalls += 1;
        throw new Error('direct hit must not page history');
      },
      getMessageByPeer: async (_peerId: number, target: number) => fakeMessage(target),
    },
  };
  const window = { appImManager: { managers }, appDownloadManager: downloadManager() };
  const result = await withFakeGlobals({ window, fetch: streamFetch() }, () =>
    startDownloadInPage(downloadArg(mid)),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(historyCalls, 0);
});

test('classifyDownloadError: attachment_unavailable 保留页面给出的具体 reason', () => {
  const reason =
    `启动附件下载失败：来源消息 mid=500 不可读：页面缓存与 getMessageByPeer 均未返回该消息，` +
    '历史窗口加载（offsetId=501 返回 0 条消息/0 个 mid）也未找到目标 mid';
  const disposition = classifyDownloadError(new AdapterError('attachment_unavailable', reason));
  assert.equal(disposition.code, 'attachment_unavailable');
  assert.equal(disposition.kind, 'fatal', '保持硬失败分类，不改变重试语义');
  assert.equal(disposition.message, reason);
  assert.doesNotMatch(disposition.message, /^附件不可用或已被删除$/);
});

test('classifyDownloadError: 其它硬失败仍使用固定文案', () => {
  const deleted = classifyDownloadError(new AdapterError('message_deleted', '来源消息不存在'));
  assert.equal(deleted.code, 'message_deleted');
  assert.equal(deleted.message, '来源消息已删除');
});
