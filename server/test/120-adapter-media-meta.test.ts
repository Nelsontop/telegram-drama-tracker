import assert from 'node:assert/strict';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import type { AttachmentInfo } from '../src/adapters/types.ts';
import {
  historyProbes,
  peerProbes,
} from '../src/adapters/playwright/web-state.ts';

const { awaitPeerNewMessageInPage, readPeerMessagesInPage } = peerProbes;
const { resolveChannelInPage, scanMessagesInPage } = historyProbes;
import { mediaMetaOf } from '../src/services/resolution.ts';
import { installPageRuntime, PAGE_RUNTIME_KEY } from '../src/adapters/playwright/page-runtime.ts';

/**
 * 120: 页面侧实测分辨率映射（上游分辨率落库切片的适配器半边）。
 *
 * 什么必须成立
 *   Web K 的 `message.media.document` 里，`documentAttributeVideo` 带 `w/h/duration/
 *   video_codec`，`documentAttributeImageSize` 带 `w/h`；`services/resolution.ts`
 *   的 `mediaMetaOf` 会把这些落进 `candidates.width/height/duration_seconds/
 *   video_codec`。所以适配器只要把字段**如实**带出来，落库链路就通了 —— 本文件钉的是
 *   「如实」这个词：
 *     - 视频：四字段来自 `documentAttributeVideo`；
 *     - 圆视频 / 动图：四字段全 null（它们不是剧集画质依据），但附件照常返回；
 *     - 纯文件名文档（.mkv/.ts）：四字段全 null，不丢附件、不报错；
 *     - 图片：只有 w/h；
 *     - `w/h` 为 0 或非数字：输出 null，不许把 0 当成真实尺寸。
 *
 * 怎么测
 *   页面探针是自包含函数（Playwright 把函数体序列化进页面），所以可以在 Node 里直接
 *   调用，只要造出 `window` 假的 `appImManager.managers`（同 16-scan-history 的手法）。
 *   最后一条用假 `Page` 走 `adapter.scan()`，钉 `toScanPage` 的透传：页面里的字段必须
 *   出现在 `WebMessage.attachments` 上，否则 `scan-run` 拿到的还是四个 undefined。
 */

type Globals = Record<string, unknown>;

const globalBag = globalThis as unknown as Globals;

/* ------------------------------------------------------------- fakes */

function withFakeGlobals<T>(
  patch: { window?: unknown; document?: unknown; fetch?: unknown },
  run: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, unknown> = {};
  for (const key of ['window', 'document', 'fetch'] as const) {
    saved[key] = globalBag[key];
    if (patch[key] !== undefined) globalBag[key] = patch[key];
  }
  return run().finally(() => {
    for (const key of ['window', 'document', 'fetch'] as const) {
      if (saved[key] === undefined) delete globalBag[key];
      else globalBag[key] = saved[key];
    }
  });
}

function windowWithManagers(managers: Record<string, unknown>): Record<string, unknown> {
  return { appImManager: { managers } };
}

/** 一条带 `messageMediaDocument` 的消息；属性由调用方逐条指定。 */
function messageWithDocument(
  mid: number,
  options: {
    attributes: Record<string, unknown>[];
    size?: number;
    mime?: string;
    type?: string;
    documentId?: number;
  },
): Record<string, unknown> {
  return {
    _: 'message',
    mid,
    id: 10_000 + mid,
    date: 1_793_000_000 + mid,
    message: `尚公主 第${mid}集`,
    media: {
      _: 'messageMediaDocument',
      document: {
        id: options.documentId ?? 7_000 + mid,
        size: options.size ?? 1024,
        mime_type: options.mime ?? 'video/mp4',
        ...(options.type === undefined ? {} : { type: options.type }),
        attributes: options.attributes,
      },
    },
  };
}

function filenameAttribute(fileName: string): Record<string, unknown> {
  return { _: 'documentAttributeFilename', file_name: fileName };
}

function videoMessage(mid: number, video: Record<string, unknown>, type?: string) {
  return messageWithDocument(mid, {
    attributes: [video, filenameAttribute(`ep-${mid}.mp4`)],
    type,
  });
}

function scanArg(overrides: Record<string, unknown> = {}) {
  return {
    peerId: '-1001234567890',
    limit: 50,
    offsetId: 0,
    cachePrefix: 'sangongzhu',
    ...overrides,
  };
}

function scanWindow(messages: Record<string, unknown>[]): Record<string, unknown> {
  return windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: messages.length, messages, isEnd: { top: true } }),
    },
  });
}

/** scanMessagesInPage 一行消息的附件（断言用）。 */
interface RowAttachment {
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
  mimeType: string | null;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

async function scanSingle(messages: Record<string, unknown>[]): Promise<RowAttachment[]> {
  const result = await withFakeGlobals({ window: scanWindow(messages) }, () =>
    scanMessagesInPage(scanArg()),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.rows.length, 1);
  return result.rows[0]!.attachments as unknown as RowAttachment[];
}

const NULL_MEDIA = {
  width: null,
  height: null,
  durationSeconds: null,
  videoCodec: null,
};

/* ------------------------------------------------------------- video */

test('120: 视频文档带出 w/h/duration/video_codec', async () => {
  const attachments = await scanSingle([
    videoMessage(11, {
      _: 'documentAttributeVideo',
      w: 1920,
      h: 1080,
      duration: 2713.4,
      video_codec: 'h264',
      supports_streaming: true,
      nosound: false,
      round_message: false,
    }),
  ]);
  assert.equal(attachments.length, 1);
  const attachment = attachments[0]!;
  assert.equal(attachment.fileName, 'ep-11.mp4');
  assert.equal(attachment.width, 1920);
  assert.equal(attachment.height, 1080);
  assert.equal(attachment.durationSeconds, 2713, '时长取整');
  assert.equal(attachment.videoCodec, 'h264');

  // 与上游 `mediaMetaOf` 的接缝：适配器带出来的就是落库的。（services 只读引用）
  const meta = mediaMetaOf(attachment as unknown as AttachmentInfo);
  assert.deepEqual(meta, {
    width: 1920,
    height: 1080,
    durationSeconds: 2713,
    videoCodec: 'h264',
  });
});

test('120: 视频 codec 缺失或非字符串时输出 null，不造值', async () => {
  const missing = await scanSingle([
    videoMessage(12, { _: 'documentAttributeVideo', w: 1280, h: 720, duration: 90 }),
  ]);
  assert.equal(missing[0]!.videoCodec, null);
  assert.equal(missing[0]!.width, 1280);

  const nonString = await scanSingle([
    videoMessage(13, {
      _: 'documentAttributeVideo',
      w: 1280,
      h: 720,
      duration: 90,
      video_codec: 42,
    }),
  ]);
  assert.equal(nonString[0]!.videoCodec, null);

  const blank = await scanSingle([
    videoMessage(14, {
      _: 'documentAttributeVideo',
      w: 1280,
      h: 720,
      duration: 90,
      video_codec: '   ',
    }),
  ]);
  assert.equal(blank[0]!.videoCodec, null);
});

/* ------------------------------------------------------- round / gif */

test('120: 圆视频（round_message）四字段全 null，附件仍然返回', async () => {
  const attributes = [
    {
      _: 'documentAttributeVideo',
      w: 384,
      h: 384,
      duration: 12,
      video_codec: 'h264',
      round_message: true,
    },
    filenameAttribute('circle.mp4'),
  ];
  const attachment = (await scanSingle([messageWithDocument(21, { attributes })],))[0]!;
  assert.equal(attachment.fileName, 'circle.mp4');
  assert.equal(attachment.width, null);
  assert.equal(attachment.height, null);
  assert.equal(attachment.durationSeconds, null);
  assert.equal(attachment.videoCodec, null);
});

test('120: 圆视频也能从 document.type="round" 认出来（属性没带 round_message）', async () => {
  const attachment = (
    await scanSingle([
      videoMessage(
        22,
        { _: 'documentAttributeVideo', w: 640, h: 640, duration: 8, video_codec: 'h264' },
        'round',
      ),
    ])
  )[0]!;
  assert.deepEqual(
    {
      width: attachment.width,
      height: attachment.height,
      durationSeconds: attachment.durationSeconds,
      videoCodec: attachment.videoCodec,
    },
    NULL_MEDIA,
  );
});

test('120: 动图（documentAttributeAnimated）四字段全 null，消息不丢', async () => {
  const attributes = [
    { _: 'documentAttributeVideo', w: 320, h: 320, duration: 3, video_codec: 'h264' },
    { _: 'documentAttributeAnimated' },
    filenameAttribute('sticker.webm'),
  ];
  const attachments = await scanSingle([messageWithDocument(31, { attributes })]);
  assert.equal(attachments.length, 1, '动图消息必须仍然作为附件返回');
  assert.equal(attachments[0]!.fileName, 'sticker.webm');
  assert.deepEqual(
    {
      width: attachments[0]!.width,
      height: attachments[0]!.height,
      durationSeconds: attachments[0]!.durationSeconds,
      videoCodec: attachments[0]!.videoCodec,
    },
    NULL_MEDIA,
  );
});

test('120: 动图也能从 document.type="gif" 认出来', async () => {
  const attachment = (
    await scanSingle([
      videoMessage(
        32,
        { _: 'documentAttributeVideo', w: 320, h: 240, duration: 3 },
        'gif',
      ),
    ])
  )[0]!;
  assert.equal(attachment.width, null);
  assert.equal(attachment.height, null);
});

/* ------------------------------------------------------- plain file */

test('120: 纯文件名文档（.mkv）四字段全 null，不报错不丢附件', async () => {
  const attributes = [
    filenameAttribute('尚公主.S01E03.2160p.mkv'),
    { _: 'documentAttributeVideo' },
  ];
  const attachments = await scanSingle([
    messageWithDocument(41, { attributes, mime: 'video/x-matroska', size: 4_294_967_296 }),
  ]);
  assert.equal(attachments.length, 1);
  const attachment = attachments[0]!;
  assert.equal(attachment.fileName, '尚公主.S01E03.2160p.mkv');
  assert.equal(attachment.sizeBytes, 4_294_967_296);
  assert.deepEqual(
    {
      width: attachment.width,
      height: attachment.height,
      durationSeconds: attachment.durationSeconds,
      videoCodec: attachment.videoCodec,
    },
    NULL_MEDIA,
  );
});

/* ------------------------------------------------------ numeric guard */

test('120: w/h 为 0、负数或非数字时输出 null', async () => {
  const zero = await scanSingle([
    videoMessage(51, { _: 'documentAttributeVideo', w: 0, h: 0, duration: 100, video_codec: 'h264' }),
  ]);
  assert.equal(zero[0]!.width, null);
  assert.equal(zero[0]!.height, null);
  assert.equal(zero[0]!.durationSeconds, 100, '其它合法字段不受影响');

  const junk = await scanSingle([
    videoMessage(52, {
      _: 'documentAttributeVideo',
      w: '1920',
      h: Number.NaN,
      duration: -1,
      video_codec: 'h264',
    }),
  ]);
  assert.equal(junk[0]!.width, null);
  assert.equal(junk[0]!.height, null);
  assert.equal(junk[0]!.durationSeconds, null);
  assert.equal(junk[0]!.videoCodec, 'h264', '宽高非法不影响编码');

  const fractional = await scanSingle([
    videoMessage(53, {
      _: 'documentAttributeVideo',
      w: 1919.6,
      h: 1079.2,
      duration: 0.4,
      video_codec: 'h264',
    }),
  ]);
  assert.equal(fractional[0]!.width, 1919, '取整而不是四舍五入');
  assert.equal(fractional[0]!.height, 1079);
  assert.equal(fractional[0]!.durationSeconds, null, '不足 1 秒取整后为 0 → null');
});

/* ------------------------------------------------------------- image */

test('120: 图片属性只带 w/h，时长与编码为 null', async () => {
  const attributes = [
    { _: 'documentAttributeImageSize', w: 1080, h: 1440 },
    filenameAttribute('poster.jpg'),
  ];
  const attachment = (
    await scanSingle([
      messageWithDocument(61, { attributes, mime: 'image/jpeg', type: 'photo' }),
    ])
  )[0]!;
  assert.equal(attachment.width, 1080);
  assert.equal(attachment.height, 1440);
  assert.equal(attachment.durationSeconds, null);
  assert.equal(attachment.videoCodec, null);
});

/* -------------------------------------------------- peer read mapping */

interface PeerMedia {
  documentId: string;
  fileName: string;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  videoCodec?: string | null;
}

async function readPeerMedia(messages: Record<string, unknown>[]): Promise<PeerMedia | null> {
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: messages.length, messages }),
    },
  });
  const result = await withFakeGlobals({ window }, () =>
    readPeerMessagesInPage({ peerId: '9000000001', limit: 10, offsetId: 0 }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  return (result.messages[0]?.media ?? null) as unknown as PeerMedia | null;
}

test('120: readPeerMessagesInPage 的 media 也带实测字段', async () => {
  const video = await readPeerMedia([
    videoMessage(71, {
      _: 'documentAttributeVideo',
      w: 2560,
      h: 1440,
      duration: 1234.9,
      video_codec: 'h265',
    }),
  ]);
  assert.ok(video);
  assert.equal(video.width, 2560);
  assert.equal(video.height, 1440);
  assert.equal(video.durationSeconds, 1234);
  assert.equal(video.videoCodec, 'h265');

  const round = await readPeerMedia([
    videoMessage(72, {
      _: 'documentAttributeVideo',
      w: 384,
      h: 384,
      duration: 9,
      round_message: true,
    }),
  ]);
  assert.ok(round);
  assert.equal(round.width, null);
  assert.equal(round.height, null);
});

test('120: awaitPeerNewMessageInPage 的轮询结果同样带实测字段', async () => {
  const reply = videoMessage(2474, {
    _: 'documentAttributeVideo',
    w: 3840,
    h: 2160,
    duration: 2713.5,
    video_codec: 'h265',
  });
  const window = windowWithManagers({
    appMessagesManager: {
      getHistory: async () => ({ count: 1, messages: [reply] }),
    },
  });
  const result = await withFakeGlobals({ window }, () =>
    awaitPeerNewMessageInPage({
      peerId: '9000000001',
      baselineMid: 2473,
      baselineText: null,
      timeoutMs: 2000,
    }),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.ok(result.message, '基线之上的新消息必须被取到');
  assert.equal(result.message.media?.width, 3840);
  assert.equal(result.message.media?.height, 2160);
  assert.equal(result.message.media?.durationSeconds, 2713);
  assert.equal(result.message.media?.videoCodec, 'h265');
});

/* --------------------------------------------- adapter passthrough */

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
    makeConfig(path.join(os.tmpdir(), 'drama-adapter-media-meta-test')),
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

test('120: adapter.scan 的 AttachmentInfo 透传四个实测字段', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, () => ({
    ok: true,
    channel: { kind: 'channel', peerId: '-123', title: '测试频道', username: 'testchannel' },
  }));
  handlers.set(scanMessagesInPage, () => ({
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
            width: 1920,
            height: 1080,
            durationSeconds: 2713,
            videoCodec: 'h264',
          },
        ],
      },
    ],
    count: 1,
    isEndTop: true,
    firstMid: 11,
    lastMid: 11,
    source: 'messages',
    historyCount: 0,
    missingCount: 0,
  }));

  const adapter = adapterWithFakePage(handlers);
  const page = await adapter.scan({ channelKey: 'demo_channel', cursor: null, limit: 50 });
  assert.equal(page.messages.length, 1);
  const attachment = page.messages[0]!.attachments[0]!;
  assert.equal(attachment.attachmentKey, '9011');
  assert.equal(attachment.width, 1920);
  assert.equal(attachment.height, 1080);
  assert.equal(attachment.durationSeconds, 2713);
  assert.equal(attachment.videoCodec, 'h264');
  assert.deepEqual(mediaMetaOf(attachment), {
    width: 1920,
    height: 1080,
    durationSeconds: 2713,
    videoCodec: 'h264',
  });
});

test('120: adapter.scan 对没有实测字段的旧页面结果不填假值', async () => {
  const handlers = new Map<unknown, (arg: unknown) => unknown>();
  handlers.set(resolveChannelInPage, () => ({
    ok: true,
    channel: { kind: 'channel', peerId: '-123', title: '测试频道', username: 'testchannel' },
  }));
  handlers.set(scanMessagesInPage, () => ({
    ok: true,
    rows: [
      {
        mid: 12,
        id: 102,
        text: '尚公主 第12集',
        date: 1_793_000_012,
        attachments: [
          { attachmentKey: '9012', fileName: 'ep12.mkv', sizeBytes: 4096, mimeType: null },
        ],
      },
    ],
    count: 1,
    isEndTop: true,
    firstMid: 12,
    lastMid: 12,
    source: 'messages',
    historyCount: 0,
    missingCount: 0,
  }));

  const adapter = adapterWithFakePage(handlers);
  const page = await adapter.scan({ channelKey: 'demo_channel', cursor: null, limit: 50 });
  const attachment = page.messages[0]!.attachments[0]!;
  assert.equal(attachment.width, null);
  assert.equal(attachment.height, null);
  assert.equal(attachment.durationSeconds, null);
  assert.equal(attachment.videoCodec, null);
});

/* ------------------------------------------------------- 页面 runtime 预置 */

/**
 * c9：prelude 收成 page runtime 之后，这些能力第一次有了**唯一实现**，所以直接钉住
 * 它自己的语义（过去 4 份 `mediaMetaOfDocument`、4 份 flood 归一、5 处文件名兜底各自
 * 为战，只能通过探针间接观察）。
 */
test('installPageRuntime: 装上页面全局并返回同一份能力', async () => {
  await withFakeGlobals({ window: {} }, async () => {
    const runtime = installPageRuntime();
    const bag = globalThis as unknown as Record<string, unknown>;
    assert.equal(bag[PAGE_RUNTIME_KEY], runtime, 'Node 侧回退实例挂在 globalThis');
    assert.equal(runtime.isObj({}), true);
    assert.equal(runtime.isObj(null), false);
    assert.deepEqual(runtime.fail('no_capability', '原因'), {
      ok: false,
      code: 'no_capability',
      reason: '原因',
    });
  });
});

test('runtime.mediaMetaOf: 视频/图片/圆视频/纯文件四条规则与 0 值收敛', () => {
  const runtime = installPageRuntime();
  assert.deepEqual(
    runtime.mediaMetaOf({
      attributes: [{ _: 'documentAttributeVideo', w: 1920, h: 1080, duration: 142.6, video_codec: ' h264 ' }],
    }),
    { width: 1920, height: 1080, durationSeconds: 142, videoCodec: 'h264' },
  );
  assert.deepEqual(
    runtime.mediaMetaOf({ attributes: [{ _: 'documentAttributeImageSize', w: 800, h: 600 }] }),
    { width: 800, height: 600, durationSeconds: null, videoCodec: null },
  );
  assert.deepEqual(
    runtime.mediaMetaOf({
      attributes: [{ _: 'documentAttributeVideo', w: 640, h: 640, duration: 9, round_message: true }],
    }),
    { width: null, height: null, durationSeconds: null, videoCodec: null },
  );
  assert.deepEqual(
    runtime.mediaMetaOf({ attributes: [{ _: 'documentAttributeAnimated' }] }),
    { width: null, height: null, durationSeconds: null, videoCodec: null },
  );
  assert.deepEqual(
    runtime.mediaMetaOf({ attributes: [] }),
    { width: null, height: null, durationSeconds: null, videoCodec: null },
  );
  // 0 / 负数 / 非数字都不是可信尺寸。
  assert.deepEqual(
    runtime.mediaMetaOf({ attributes: [{ _: 'documentAttributeVideo', w: 0, h: -1, duration: '9' }] }),
    { width: null, height: null, durationSeconds: null, videoCodec: null },
  );
});

test('runtime.attachmentName: 首选名 > 文件名属性 > telegram-<id>[.ext]', () => {
  const runtime = installPageRuntime();
  const doc = {
    id: 42,
    mime_type: 'video/x-matroska',
    attributes: [{ _: 'documentAttributeFilename', file_name: 'ep12.mkv' }],
  };

  assert.equal(runtime.attachmentName(doc, 42, { withMimeExtension: true }), 'ep12.mkv');
  assert.equal(
    runtime.attachmentName(
      { id: 42, mime_type: 'video/x-matroska', attributes: [] },
      7,
      { withMimeExtension: true },
    ),
    'telegram-42.mkv',
  );
  // 下载/机器人路径不补扩展名：那会改变已归档文件的命名。
  assert.equal(
    runtime.attachmentName(
      { id: 42, mime_type: 'video/x-matroska', attributes: [] },
      7,
      { withMimeExtension: false },
    ),
    'telegram-42',
  );
  assert.equal(
    runtime.attachmentName({ id: 42, attributes: [] }, 7, {
      withMimeExtension: false,
      preferred: 'preferred.mp4',
    }),
    'preferred.mp4',
  );
  assert.equal(
    runtime.attachmentName({ id: 42, mime_type: 'video/mp4', attributes: [] }, 7, {
      withMimeExtension: true,
    }),
    'telegram-42.mp4',
  );
  assert.equal(
    runtime.attachmentName({ attributes: [] }, 7, { withMimeExtension: true }),
    'telegram-7',
  );
});

test('runtime.floodSeconds: 四个字段轮流取，非 flood 返回 null', () => {
  const runtime = installPageRuntime();
  assert.equal(runtime.floodSeconds({ flood: { seconds: 30 } }), 30);
  assert.equal(runtime.floodSeconds({ flood: { wait: 12 } }), 12);
  assert.equal(runtime.floodSeconds({ flood: { remaining: 5 } }), 5);
  assert.equal(runtime.floodSeconds({ flood: { next_rate: 2 } }), 2);
  // 有 flood 但没数字 → 0：调用方按 `|| 60` 兜底，语义与改造前一致。
  assert.equal(runtime.floodSeconds({ flood: {} }), 0);
  assert.equal(runtime.floodSeconds({}), null);
  assert.equal(runtime.floodSeconds(null), null);
});

test('runtime.messages/remember: 一个 owner 管缓存，超过 4000 丢最早写入的', async () => {
  await withFakeGlobals({ window: {} }, async () => {
    const runtime = installPageRuntime();
    const cache = runtime.messages();
    assert.ok(cache instanceof Map);
    assert.equal(runtime.messages(), cache, '同一个 window 只有一份缓存');

    runtime.remember('k1', { mid: 1 });
    assert.deepEqual(runtime.cached('k1'), { mid: 1 });
    assert.equal(runtime.cached('missing'), undefined);

    for (let index = 0; index < 4001; index += 1) runtime.remember(`k${index}`, { mid: index });
    assert.equal(runtime.messages().size, 4000);
    assert.equal(runtime.cached('k1'), undefined, '最早写入的应被淘汰');
    assert.deepEqual(runtime.cached('k4000'), { mid: 4000 });
  });
});

test('序列化契约：runtime 与探针的函数体在空 vm 上下文里自包含', async () => {
  // Playwright 只把函数源码送进页面。这里用一个没有任何模块作用域的空上下文重放：
  // runtime 必须能装出来，探针必须只靠它就能跑（缺 managers 时按原样返回 no_capability）。
  const context = vm.createContext({});
  // 页面里 window === globalThis；空上下文里补上这一条就是浏览器的最小形状。
  vm.runInContext('globalThis.window = globalThis;', context);
  const runtime = new vm.Script(`(${installPageRuntime.toString()})()`).runInContext(context);
  assert.equal(typeof runtime.isObj, 'function');
  assert.equal(typeof runtime.mediaMetaOf, 'function');

  const probe = new vm.Script(`(${scanMessagesInPage.toString()})`).runInContext(context);
  const result = await probe({ peerId: '-100', limit: 20, offsetId: 0, cachePrefix: 'ch' });
  // 跨 realm 的对象原型不同，逐字段断言。
  assert.equal(result.ok, false);
  assert.equal(result.code, 'no_capability');
  assert.equal(result.reason, '页面管理器 appImManager.managers 尚未就绪，无法扫描消息');
});

test('探针在 runtime 缺失时 fail-closed（不伪造 no_capability）', async () => {
  const context = vm.createContext({});
  const probe = new vm.Script(`(${scanMessagesInPage.toString()})`).runInContext(context);
  await assert.rejects(
    () => probe({ peerId: '-100', limit: 20, offsetId: 0, cachePrefix: 'ch' }),
    /页面 runtime 未预置/,
  );
});

/* -------------------------------------- attachmentName：与 HEAD 的细节对照 */

test('runtime.attachmentName: 单条文件名属性在两种模式下都生效', () => {
  const runtime = installPageRuntime();
  const doc = {
    id: 42,
    mime_type: 'video/x-matroska',
    attributes: [{ _: 'documentAttributeFilename', file_name: 'ep12.mkv' }],
  };
  // 有文件名属性时，补不补扩展名都一样：属性值原样返回（扩展名只在兜底名上生效）。
  assert.equal(runtime.attachmentName(doc, 42, { withMimeExtension: true }), 'ep12.mkv');
  assert.equal(runtime.attachmentName(doc, 42, { withMimeExtension: false }), 'ep12.mkv');
});

test('runtime.attachmentName: 多条文件名属性取最后一个（**有意收敛**）', () => {
  const runtime = installPageRuntime();
  const doc = {
    id: 7,
    attributes: [
      { _: 'documentAttributeFilename', file_name: 'first.mp4' },
      { _: 'documentAttributeFilename', file_name: 'second.mkv' },
    ],
  };
  // HEAD 的四处实现并不统一（a22f461）：
  //  - scanMessagesInPage / searchMessagesInPage / readPeerMessagesInPage /
  //    awaitPeerNewMessageInPage：循环不 break → 最后一个非空字符串生效；
  //  - startDownloadInPage：`if (fileName) break` → 第一个非空字符串生效。
  // runtime 统一成「最后一个生效」。Telegram 一份文档只有一条
  // `documentAttributeFilename`，线上零差异；这里把收敛结果钉住，避免以后被当成
  // 回归"修"回两套。
  assert.equal(runtime.attachmentName(doc, 7, { withMimeExtension: true }), 'second.mkv');
  assert.equal(runtime.attachmentName(doc, 7, { withMimeExtension: false }), 'second.mkv');
});

test('runtime.attachmentName: 非字符串 file_name 被忽略（与 HEAD 同规则，不是差异）', () => {
  const runtime = installPageRuntime();
  // a22f461 的五处取值都只接受字符串：四处带 `typeof attribute.file_name === 'string'`
  // 判据（scan:1135 / search:1373 / readPeer:2680 / awaitPeerNew:3058），
  // startDownload:1678 用 `asText()`（非字符串同样得 ''）。所以 runtime 这里不是收紧，
  // 而是同一条规则；钉住它，防止以后有人把 `typeof` 判据去掉。
  const doc = {
    id: 42,
    mime_type: 'video/mp4',
    attributes: [
      { _: 'documentAttributeFilename', file_name: 123 },
      { _: 'documentAttributeFilename', file_name: null },
    ],
  };
  assert.equal(runtime.attachmentName(doc, 42, { withMimeExtension: true }), 'telegram-42.mp4');
  assert.equal(runtime.attachmentName(doc, 42, { withMimeExtension: false }), 'telegram-42');
});
