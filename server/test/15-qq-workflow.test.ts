import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createDrama, getSubscriptionForDrama, listDramas, saveSubscription } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { dateEpisodeKey } from '../src/services/units.ts';
import {
  buildQqUserReplyTemplate,
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  validateComposedReply,
  type QqLlmFetch,
  type QqReplyFacts,
} from '../src/services/qq/llm.ts';
import { parseQqCommand, sanitizeReplyText, QQ_HELP_TEXT } from '../src/services/qq/commands.ts';
import { normalizeDramaTitle, resolveDramaTitle } from '../src/services/qq/resolve.ts';
import {
  commandTaskIds,
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
  sendPassiveReplyForTests,
  setCommandTaskIdsForTests,
} from '../src/services/qq/workflow.ts';
import { clearMetadataCache } from '../src/services/metadata/cache.ts';
import { configureMetadataDeps, resetMetadataDeps } from '../src/services/metadata/deps.ts';
import { resetMetadataRuntimeForTests } from '../src/services/metadata/index.ts';
import { metadataQueueIdle, metadataQueueSize, resetMetadataQueueForTests } from '../src/services/metadata/queue.ts';
import type { MetadataDeps, MetadataFetcher, MetadataFetchResponse } from '../src/services/metadata/types.ts';
import {
  processProgressEventForTests,
  resetProgressNotifierForTests,
  startProgressNotifier,
} from '../src/services/qq/progress.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  waitFor,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * QQ02 — command parsing, drama resolve, source binding, download kickoff,
 * staged text replies, rate limiting, white list and progress notifications.
 * Everything runs against the mock Telegram adapter + fake QQ transport; no real
 * QQ/Telegram network access.
 */

interface SentMessage {
  kind: 'passive' | 'active';
  groupOpenId: string;
  messageId?: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
  handlers: Set<QqMessageHandler>;
  emit(message: QqIncomingMessage): void;
}

function createFakeTransport(): FakeTransport {
  const handlers = new Set<QqMessageHandler>();
  const sent: SentMessage[] = [];
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    handlers,
    async start() {
      /* fake */
    },
    async stop() {
      handlers.clear();
    },
    status() {
      return status;
    },
    onMessage(handler: QqMessageHandler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', groupOpenId: target.groupOpenId, messageId: target.messageId, text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
    emit(message: QqIncomingMessage) {
      for (const handler of handlers) handler(message);
    },
  };
}

interface Scene {
  t: TestApp;
  fake: FakeTransport;
  sourceIds: Record<string, number>;
  dispatch(text: string, overrides?: Partial<QqIncomingMessage>): Promise<DispatchResult>;
  dispatchMessage(message: QqIncomingMessage): Promise<DispatchResult>;
  close(): Promise<void>;
}

/** What the production entry point produced, reconstructed for assertions. */
interface DispatchResult {
  kind: string;
  commandId: number | null;
  ignored?: string;
  state: string | null;
  replies: string[];
}

let messageCounter = 0;

function nextMessage(text: string, overrides: Partial<QqIncomingMessage> = {}): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-main',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, now, now);
  return Number(result.lastInsertRowid);
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

interface FixtureSpec {
  channels: Array<{ channelKey: string; title: string; messages: Array<{ messageKey: string; text: string; fileName: string; content: Buffer }> }>;
}

function buildFixturePayload(spec: FixtureSpec): Parameters<typeof seedTelegramFixtures>[1] {
  const messages: Record<string, Array<{ messageKey: string; text: string; attachments: Array<{ attachmentKey: string; fileName: string; content: Buffer }> }>> = {};
  for (const channel of spec.channels) {
    messages[channel.channelKey] = channel.messages.map((message) => ({
      messageKey: message.messageKey,
      text: message.text,
      attachments: [
        { attachmentKey: `${message.messageKey}-att`, fileName: message.fileName, content: message.content },
      ],
    }));
  }
  return {
    channels: spec.channels.map((channel) => ({
      channelKey: channel.channelKey,
      title: channel.title,
      username: `@${channel.channelKey}`,
      accessible: true,
    })),
    messages,
  };
}

async function createScene(fixtures: FixtureSpec): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: true,
    qqRateLimitPerUserPerMinute: 5,
    qqRateLimitPerGroupPerMinute: 20,
    // The synthetic MP4 fixtures are a few KB; the production 500 MiB floor
    // would classify every one of them as "too small" and nothing could match.
    minDownloadSizeMb: 0,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, buildFixturePayload(fixtures));
  const sourceIds: Record<string, number> = {};
  for (const channel of fixtures.channels) {
    sourceIds[channel.channelKey] = insertSource(channel.channelKey, channel.title);
  }
  async function dispatchMessage(message: QqIncomingMessage): Promise<DispatchResult> {
    const before = fake.sent.length;
    const dispatched = await enqueueIncomingMessage(message);
    const immediate = fake.sent.slice(before).map((item) => item.text);
    await drainQqQueueForTests();
    const row =
      dispatched.commandId === null
        ? null
        : (getDb()
            .prepare(
              'SELECT command, state, intent_kind, final_reply_text FROM qq_commands WHERE id = ?',
            )
            .get(dispatched.commandId) as
            | { command: string | null; state: string | null; intent_kind: string | null; final_reply_text: string | null }
            | undefined);
    const finalText = row?.final_reply_text ?? null;
    return {
      kind: row?.intent_kind ?? dispatched.kind,
      commandId: dispatched.commandId,
      ignored: dispatched.ignored,
      state: row?.state ?? null,
      replies: finalText === null || finalText === '' ? immediate : [...immediate, finalText],
    };
  }
  return {
    t,
    fake,
    sourceIds,
    dispatch: (text, overrides) => dispatchMessage(nextMessage(text, overrides)),
    dispatchMessage,
    async close() {
      resetProgressNotifierForTests();
      resetQqTransportForTests();
      resetQqLlmForTests();
      await t.close();
    },
  };
}

function video(episode: number, qualityTag: string): Buffer {
  // Real MP4 header; the fixture text carries the quality label.
  return makeMp4({ episode, paddingBytes: 4096 + episode * 16 + qualityTag.length });
}

/* --------------------------------------------------- metadata test doubles */

interface FakeMetadataOptions {
  autoEnrich?: () => boolean;
  /** Douban suggestion title (defaults to 尚公主). */
  suggestTitle?: string;
  /** `sub_type` hint so the metadata layer classifies the drama as movie/tv. */
  mediaType?: 'movie' | 'tv' | null;
  /** Episode count on the suggestion; movies use '' by default. */
  episodes?: string;
  /** Delay (ms) before the suggest response — simulates slow enrichment. */
  delayMs?: number;
  /** Never resolve the suggest request — simulates a hung provider. */
  neverResolve?: boolean;
}

function fakeSuggestJson(options: FakeMetadataOptions): string {
  const title = options.suggestTitle ?? '尚公主';
  return JSON.stringify([
    {
      id: '35861007',
      title,
      subTitle: title,
      year: '2026',
      episode: options.episodes ?? (options.mediaType === 'movie' ? '' : '40'),
      img: 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2936873942.jpg',
      type: 'movie',
      ...(options.mediaType === null || options.mediaType === undefined
        ? {}
        : { sub_type: options.mediaType }),
    },
  ]);
}

function jsonMetadataResponse(url: string, payload: string): MetadataFetchResponse {
  return {
    status: 200,
    url,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(payload, 'utf8'),
  };
}

/**
 * Fake metadata providers (no network/Chromium): 百度百科 always 404 → 豆瓣
 * suggest returns a configurable title/type. Poster downloads 404 (poster
 * failure must not block the metadata write).
 */
function installFakeMetadataDeps(options: FakeMetadataOptions = {}): {
  calls: string[];
} {
  const calls: string[] = [];
  const payload = fakeSuggestJson(options);
  const fetcher: MetadataFetcher = async (input) => {
    calls.push(input.url);
    if (input.url.includes('/j/subject_suggest')) {
      if (options.neverResolve === true) return new Promise<never>(() => undefined);
      if (options.delayMs !== undefined && options.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      return jsonMetadataResponse(input.url, payload);
    }
    if (input.url.includes('/subject/')) {
      return {
        status: 200,
        url: input.url,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<html><body>集数:</span>40 集</body></html>', 'utf8'),
      };
    }
    return { status: 404, url: input.url, headers: {}, body: Buffer.alloc(0) };
  };
  const baikeLoader: NonNullable<MetadataDeps['baikeLoader']> = async (
    url: string,
  ) => ({ status: 404, finalUrl: url, html: '' });
  configureMetadataDeps({
    fetcher,
    baikeLoader,
    now: () => new Date(),
    sleep: async () => undefined,
    autoEnrich: options.autoEnrich ?? (() => false),
    logger: () => undefined,
  });
  return { calls };
}

/** Restore the real metadata deps/queue/cache so other tests stay isolated. */
async function resetMetadataForQqTests(): Promise<void> {
  await resetMetadataRuntimeForTests();
  resetMetadataQueueForTests();
  resetMetadataDeps();
  try {
    clearMetadataCache();
  } catch {
    // Called before createTestApp() (no DB yet): nothing cached to clear.
  }
}

function dramaRow(dramaId: number):
  | { total_episodes: number | null; metadata_provider: string | null; metadata_fetched_at: string | null }
  | undefined {
  return getDb()
    .prepare('SELECT total_episodes, metadata_provider, metadata_fetched_at FROM dramas WHERE id = ?')
    .get(dramaId) as
    | { total_episodes: number | null; metadata_provider: string | null; metadata_fetched_at: string | null }
    | undefined;
}

function metadataEventCount(dramaId: number): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM events WHERE category = 'metadata' AND ref_id = ?")
    .get(String(dramaId)) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** One channel/two 4K episodes of 测试剧. */
function standardFixtures(): FixtureSpec {
  return {
    channels: [
      {
        channelKey: 'channel-a',
        title: '测试频道A',
        messages: [
          {
            messageKey: 'a-101',
            text: '测试剧 第1集 2160p',
            fileName: 'a-ep01.mp4',
            content: video(1, '2160p'),
          },
          {
            messageKey: 'a-102',
            text: '测试剧 第2集 2160p',
            fileName: 'a-ep02.mp4',
            content: video(2, '2160p'),
          },
        ],
      },
    ],
  };
}

/** One channel/two 4K episodes of `title` (positive-path metadata/watch tests). */
function seriesFixtures(title: string): FixtureSpec {
  return {
    channels: [
      {
        channelKey: 'channel-a',
        title: '测试频道A',
        messages: [
          {
            messageKey: `${title}-101`,
            text: `${title} 第1集 2160p`,
            fileName: `${title}-ep01.mp4`,
            content: video(1, '2160p'),
          },
          {
            messageKey: `${title}-102`,
            text: `${title} 第2集 2160p`,
            fileName: `${title}-ep02.mp4`,
            content: video(2, '2160p'),
          },
        ],
      },
    ],
  };
}

/** One channel carrying a two-file movie release (no episode numbers). */
function movieFixtures(title: string): FixtureSpec {
  return {
    channels: [
      {
        channelKey: 'channel-movie',
        title: '电影频道',
        messages: [
          {
            messageKey: 'mv-1',
            text: `${title} 国语音轨 2160p`,
            fileName: `${title}.国语音轨.4K.mp4`,
            content: video(1, '2160p'),
          },
          {
            messageKey: 'mv-2',
            text: `${title} 粤语音轨 2160p`,
            fileName: `${title}.粤语音轨.4K.mp4`,
            content: video(1, '2160p'),
          },
        ],
      },
    ],
  };
}

/** tv episode file in channel-a + movie file in channel-movie (same title). */
function mixedFixtures(title: string): FixtureSpec {
  return {
    channels: [
      {
        channelKey: 'channel-a',
        title: '测试频道A',
        messages: [
          {
            messageKey: `mix-tv-1`,
            text: `${title} 第1集 2160p`,
            fileName: `${title}.第1集.4K.mp4`,
            content: video(1, '2160p'),
          },
        ],
      },
      {
        channelKey: 'channel-movie',
        title: '电影频道',
        messages: [
          {
            messageKey: 'mix-mv-1',
            text: `${title} 国语音轨 2160p`,
            fileName: `${title}.国语音轨.4K.mp4`,
            content: video(1, '2160p'),
          },
        ],
      },
    ],
  };
}

/** Temporarily override the bounded metadata wait (task-11 addendum). */
function setMetadataWaitEnv(ms: number | null): () => void {
  const previous = process.env.QQ_METADATA_WAIT_MS;
  if (ms === null) delete process.env.QQ_METADATA_WAIT_MS;
  else process.env.QQ_METADATA_WAIT_MS = String(ms);
  return () => {
    if (previous === undefined) delete process.env.QQ_METADATA_WAIT_MS;
    else process.env.QQ_METADATA_WAIT_MS = previous;
  };
}

function dramaMediaType(dramaId: number): string | null {
  const row = getDb()
    .prepare('SELECT media_type FROM dramas WHERE id = ?')
    .get(dramaId) as { media_type: string | null } | undefined;
  return row?.media_type ?? null;
}

function mediaTypeInferenceEvents(dramaId: number): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM events WHERE category = 'metadata' AND ref_id = ? AND message LIKE '根据来源资源自动识别媒体类型%'",
    )
    .get(String(dramaId)) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/* ------------------------------------------- task-13: LLM fallback copy tests */

const FALLBACK_LLM_KEY = 'sk-llm-fallback-secret-1234';

interface FakeLlmResponse {
  status?: number;
  content?: string;
}

/** Enable QQ LLM + inject a scripted fake fetch; returns captured request bodies. */
function installFallbackLlm(responses: FakeLlmResponse[]): { bodies: string[] } {
  updateSettings({ qqLlmEnabled: true });
  saveQqLlmApiKey(FALLBACK_LLM_KEY);
  const bodies: string[] = [];
  let index = 0;
  const fetchImpl: QqLlmFetch = async (_url, init) => {
    bodies.push(init.body);
    const next = responses[Math.min(index, responses.length - 1)] ?? {};
    index += 1;
    if (next.status !== undefined && next.status >= 400) {
      return { ok: false, status: next.status, text: async () => '{}' };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: next.content ?? '' } }] }),
    };
  };
  setQqLlmFetchForTests(fetchImpl);
  return { bodies };
}

function clearFallbackLlm(): void {
  resetQqLlmForTests();
  updateSettings({ qqLlmEnabled: false });
}

function preinsertMovieMedia(dramaId: number): void {
  const now = nowIso();
  const episode = ensureEpisode(dramaId, 1, 1);
  getDb()
    .prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
          archived_at, created_at)
       VALUES (?, ?, NULL, '2160p', ?, 1024, ?, 'verified', ?, ?)`,
    )
    .run(dramaId, episode.id, `media/movie-${dramaId}.mp4`, 'a'.repeat(64), now, now);
}

/* ------------------------------------------------------------------ tests */

test('QQ02: 指令解析（表驱动）', () => {
  const cases: Array<{ text: string; kind: string; title?: string | null; index?: number }> = [
    { text: '想看 繁花', kind: 'watch', title: '繁花' },
    { text: '想看《繁花》', kind: 'watch', title: '繁花' },
    { text: '追 漫长的季节', kind: 'watch', title: '漫长的季节' },
    { text: '我想看空枪', kind: 'watch', title: '空枪' },
    { text: '我想追 空枪', kind: 'watch', title: '空枪' },
    { text: '想追空枪', kind: 'watch', title: '空枪' },
    { text: '想订阅 空枪', kind: 'watch', title: '空枪' },
    { text: '帮我看空枪', kind: 'watch', title: '空枪' },
    { text: '帮我找 空枪', kind: 'watch', title: '空枪' },
    { text: '订阅：庆余年', kind: 'watch', title: '庆余年' },
    { text: '想看', kind: 'watch', title: null },
    { text: '状态', kind: 'status', title: null },
    { text: '状态 繁花', kind: 'status', title: '繁花' },
    { text: '进度 繁花', kind: 'status', title: '繁花' },
    { text: '更新到哪了', kind: 'status', title: null },
    { text: '更到哪', kind: 'status', title: null },
    { text: '播到哪了', kind: 'status', title: null },
    { text: '帮我看看进度', kind: 'unknown', title: null },
    { text: '帮助', kind: 'help' },
    { text: '?', kind: 'help' },
    { text: '选 2', kind: 'choose', index: 2 },
    { text: '选择第3号', kind: 'choose', index: 3 },
    { text: '随便说点什么', kind: 'unknown' },
  ];
  for (const item of cases) {
    const parsed = parseQqCommand(item.text);
    assert.equal(parsed.kind, item.kind, item.text);
    if (item.title !== undefined) assert.equal(parsed.dramaTitle, item.title, item.text);
    if (item.index !== undefined) assert.equal(parsed.choiceIndex, item.index, item.text);
  }
  // Full-width input and @ mention prefixes are normalized.
  const parsed = parseQqCommand('＠追剧机器人　想看　繁花');
  assert.equal(parsed.kind, 'watch');
  assert.equal(parsed.dramaTitle, '繁花');
  assert.equal(normalizeDramaTitle('《繁花》 第二季'), '繁花');
});

test('QQ02: 想看 → 建剧/绑定来源/建订阅/立即建任务/阶段回复', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.kind, 'watch');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.ok(result.replies.length >= 2, JSON.stringify(result.replies));
    assert.match(result.replies[0] ?? '', /收到：想看《测试剧》/);
    assert.match(result.replies.join('\n'), /《测试剧》找到了，已经开始下载（4K 画质）。/);
    assert.doesNotMatch(result.replies.join('\n'), /来源：|命中|下载任务|回填/);

    const dramas = listDramas();
    assert.equal(dramas.length, 1);
    assert.equal(dramas[0]?.title, '测试剧');
    const subscription = getSubscriptionForDrama(dramas[0]!.id);
    assert.ok(subscription, 'subscription must be created');
    assert.equal(subscription?.enabled, true);
    assert.equal(subscription?.qualityPref, '2160p');
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-a']);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE state = ?', 'queued'),
      2,
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 2);
    const command = getDb().prepare('SELECT * FROM qq_commands ORDER BY id DESC LIMIT 1').get() as any;
    assert.equal(command.state, 'done');
    assert.equal(command.drama_id, dramas[0]!.id);
    assert.equal(commandTaskIds(command.id).length, 2);

    // Replies never contain URLs.
    for (const reply of result.replies) assert.equal(/https?:\/\//i.test(reply), false);
  } finally {
    await scene.close();
  }
});

test('phase2A: qq_commands 任务 ID 写入 qq_command_tasks，重复更新替换旧行', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const command = getDb()
      .prepare('SELECT * FROM qq_commands ORDER BY id DESC LIMIT 1')
      .get() as { id: number };
    const taskIds = commandTaskIds(command.id);
    assert.equal(taskIds.length, 2);

    const rows = getDb()
      .prepare('SELECT task_id, sort_order FROM qq_command_tasks WHERE command_id = ? ORDER BY sort_order ASC')
      .all(command.id) as { task_id: number; sort_order: number }[];
    assert.deepEqual(
      rows.map((row) => ({ taskId: Number(row.task_id), sortOrder: Number(row.sort_order) })),
      taskIds.map((taskId, sortOrder) => ({ taskId, sortOrder })),
      'sort_order follows the array index',
    );

    // A duplicate update with a subset replaces the rows: no stale ids remain.
    setCommandTaskIdsForTests(command.id, [taskIds[1]!]);
    assert.deepEqual(commandTaskIds(command.id), [taskIds[1]]);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM qq_command_tasks WHERE command_id = ?', command.id),
      1,
    );

    // Reordering and de-duplication keep the first occurrence's order.
    setCommandTaskIdsForTests(command.id, [taskIds[0]!, 999, taskIds[0]!]);
    assert.deepEqual(commandTaskIds(command.id), [taskIds[0], 999]);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM qq_command_tasks WHERE command_id = ?', command.id),
      2,
    );
  } finally {
    await scene.close();
  }
});

test('QQ02: 幂等（同一 message_id 只处理一次）与未知指令提示', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const message = nextMessage('想看 测试剧');
    const first = await scene.dispatchMessage(message);
    assert.equal(first.ignored, undefined);
    const sentAfterFirst = scene.fake.sent.length;
    const second = await scene.dispatchMessage(message);
    assert.equal(second.ignored, 'duplicate');
    assert.equal(scene.fake.sent.length, sentAfterFirst);
    assert.equal(count('SELECT COUNT(*) AS n FROM qq_commands'), 1);

    const unknown = await scene.dispatch('随便说点什么');
    assert.equal(unknown.kind, 'unknown');
    assert.match(unknown.replies.join('\n'), /没听懂|可用/);
  } finally {
    await scene.close();
  }
});

test('QQ02: 群白名单（空=任意群；非白名单忽略并记录）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    updateSettings({ qqBotGroupAllowlist: ['group-allowed'] });
    const denied = await scene.dispatch('帮助', { groupOpenId: 'group-other' });
    assert.equal(denied.ignored, 'group_not_allowed');
    assert.equal(denied.replies.length, 0);
    assert.equal(scene.fake.sent.length, 0);
    const row = getDb()
      .prepare("SELECT state, error FROM qq_commands WHERE group_openid = 'group-other'")
      .get() as { state: string; error: string };
    assert.equal(row.state, 'ignored_group');
    assert.match(row.error, /白名单/);

    const allowed = await scene.dispatch('帮助', { groupOpenId: 'group-allowed' });
    assert.equal(allowed.kind, 'help');
    assert.match(allowed.replies[0] ?? '', /想看/);

    // Empty allowlist means any group can trigger.
    updateSettings({ qqBotGroupAllowlist: [] });
    const open = await scene.dispatch('帮助', { groupOpenId: 'group-wild' });
    assert.equal(open.kind, 'help');
  } finally {
    await scene.close();
  }
});

test('QQ02: 默认来源优先（即使其它来源命中更多）', async () => {
  const scene = await createScene({
    channels: [
      {
        channelKey: 'channel-a',
        title: '默认频道',
        messages: [
          { messageKey: 'a1', text: '测试剧 第1集 2160p', fileName: 'a1.mp4', content: video(1, '2160p') },
        ],
      },
      {
        channelKey: 'channel-b',
        title: '更多命中频道',
        messages: [1, 2, 3].map((episode) => ({
          messageKey: `b${episode}`,
          text: `测试剧 第${episode}集 2160p`,
          fileName: `b${episode}.mp4`,
          content: video(episode, '2160p'),
        })),
      },
    ],
  });
  try {
    updateSettings({ qqDefaultSourceId: scene.sourceIds['channel-a'] });
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /《测试剧》找到了/);
    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-a']);
  } finally {
    await scene.close();
  }
});

test('QQ02: 无默认来源时按命中集数打分选来源；近似并列时自动选覆盖更多的频道', async () => {
  const fixturesWith = (keyA: number, keyB: number): FixtureSpec => ({
    channels: [
      {
        channelKey: 'channel-a',
        title: '频道A',
        messages: Array.from({ length: keyA }, (_, index) => ({
          messageKey: `a${index + 1}`,
          text: `测试剧 第${index + 1}集 2160p`,
          fileName: `a${index + 1}.mp4`,
          content: video(index + 1, '2160p'),
        })),
      },
      {
        channelKey: 'channel-b',
        title: '频道B',
        messages: Array.from({ length: keyB }, (_, index) => ({
          messageKey: `b${index + 1}`,
          text: `测试剧 第${index + 1}集 2160p`,
          fileName: `b${index + 1}.mp4`,
          content: video(index + 1, '2160p'),
        })),
      },
    ],
  });

  // 3 vs 1 → clear winner.
  const scored = await createScene(fixturesWith(3, 1));
  try {
    const result = await scored.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scored.sourceIds['channel-a']);
    assert.match(result.replies.join('\n'), /《测试剧》找到了/);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 3);
  } finally {
    await scored.close();
  }

  // 3 vs 2 → near tie, still a clear coverage winner: auto-picked, no 选 N.
  const tied = await createScene(fixturesWith(3, 2));
  try {
    const result = await tied.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /《测试剧》找到了/);
    assert.doesNotMatch(result.replies.join('\n'), /有多个频道都有|回复：选 1/);
    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, tied.sourceIds['channel-a']);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM qq_commands WHERE state = 'awaiting_source_choice'"),
      0,
    );
    const command = getDb()
      .prepare("SELECT args_json FROM qq_commands WHERE command = 'watch' ORDER BY id DESC LIMIT 1")
      .get() as { args_json: string };
    const args = JSON.parse(command.args_json) as {
      autoPickedSource?: boolean;
      consideredSources?: number;
    };
    assert.equal(args.autoPickedSource, true);
    assert.equal(args.consideredSources, 2);
  } finally {
    await tied.close();
  }
});

test('QQ02: 4K 无候选回退到可用画质并说明', async () => {
  const scene = await createScene({
    channels: [
      {
        channelKey: 'channel-a',
        title: '测试频道A',
        messages: [
          {
            messageKey: 'a-101',
            text: '测试剧 第1集 1080p',
            fileName: 'ep01.mp4',
            content: video(1, '1080p'),
          },
        ],
      },
    ],
  });
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /没找到 4K/);
    assert.match(result.replies.join('\n'), /1080P/);
    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.qualityPref, null, 'fallback subscription drops the 4K filter');
    const tasks = getDb().prepare('SELECT * FROM download_tasks').all() as any[];
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].target_quality, '1080p');
  } finally {
    await scene.close();
  }
});

test('QQ02: 多义剧名 → 候选 + 选 N 后继续', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const first = createDrama({
      title: '繁花',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const second = createDrama({
      title: '繁花',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const result = await scene.dispatch('想看 繁花');
    assert.equal(result.state, 'awaiting_choice', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /找到多部可能相关的剧/);
    const chosen = await scene.dispatch('选 2');
    assert.equal(chosen.state, 'no_match', JSON.stringify(chosen));
    assert.match(chosen.replies.join('\n'), /暂时没找到它/);
    const command = getDb()
      .prepare("SELECT drama_id FROM qq_commands WHERE command = 'choose' ORDER BY id DESC LIMIT 1")
      .get() as { drama_id: number | null };
    assert.equal(command.drama_id, second.id);
    assert.notEqual(first.id, second.id);
  } finally {
    await scene.close();
  }
});

test('QQ02: 无来源 → 0 命中不建剧/订阅/任务，并明确回复', async () => {
  const scene = await createScene({ channels: [] });
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'no_source', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /没找到《测试剧》/);
    assert.match(result.replies.join('\n'), /还没有可用的频道/);
    // ADR 0004: 0 hits (including "no source to scan") must not persist anything.
    assert.equal(listDramas().length, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('QQ02: 已存在剧集与订阅 → 复用、启用并扫描补集', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧',
      aliases: ['别名测试'],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: ['测试剧'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: false,
    });

    const result = await scene.dispatch('想看 别名测试');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /找到了，已经开始下载/);
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.enabled, true);
    assert.equal(listDramas().length, 1, 'must not create a duplicate drama');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);
  } finally {
    await scene.close();
  }
});

test('QQ02: 状态查询（指定剧名 / 本群最近一次）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    await scene.dispatch('想看 测试剧');
    const drama = listDramas()[0]!;
    // Finish both downloads so the status has 已入库 data.
    await scene.t.client.post('/api/_test/tick');
    await scene.t.client.post('/api/_test/tick');
    const mediaRows = count("SELECT COUNT(*) AS n FROM media_files WHERE verify_state != 'missing'");
    assert.equal(mediaRows, 2);
    const mediaFacts = (await listFileFacts(scene.t.mediaDir)).filter((fact) =>
      fact.relativePath.endsWith('.mp4'),
    );
    assert.equal(mediaFacts.length, 2);

    const byName = await scene.dispatch('状态 测试剧');
    assert.match(byName.replies.join('\n'), /《测试剧》/);
    assert.match(byName.replies.join('\n'), /已入库：2 集/);
    assert.match(byName.replies.join('\n'), /最近入库：S01E0/);

    const byLatest = await scene.dispatch('状态');
    assert.match(byLatest.replies.join('\n'), /《测试剧》/);
    assert.equal(byLatest.state, 'done');

    const missing = await scene.dispatch('状态 不存在的剧');
    assert.match(missing.replies.join('\n'), /还没找到/);
    assert.ok(drama.id > 0);
  } finally {
    await scene.close();
  }
});

test('QQ02: 状态查询（date 模式综艺 / variety_format 为 NULL）都按「日期（下）」报，不泄漏合成集号', async () => {
  const scene = await createScene({ channels: [] });
  try {
    const now = nowIso();
    getDb()
      .prepare(
        `INSERT INTO dramas (title, status, media_type, variety_format, created_at, updated_at)
         VALUES ('后会友期', 'watching', 'variety', 'date', ?, ?)`,
      )
      .run(now, now);
    const dramaId = Number(
      (getDb().prepare("SELECT id FROM dramas WHERE title = '后会友期'").get() as { id: number }).id,
    );
    // 期号是内部合成 key（`2026-12-03` 下半期 = 202612032），只允许留在库里。
    const episode = ensureEpisode(dramaId, 1, dateEpisodeKey('2026-12-03', 2), '2026-12-03', 2);
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
            archived_at, created_at)
         VALUES (?, ?, NULL, '2160p', ?, 1024, ?, 'verified', ?, ?)`,
      )
      .run(dramaId, episode.id, `media/variety-${dramaId}.mp4`, 'b'.repeat(64), now, now);

    const result = await scene.dispatch('状态 后会友期');
    const text = result.replies.join('\n');
    assert.equal(result.state, 'done', text);
    assert.match(text, /《后会友期》/);
    assert.match(text, /已入库：1 期/);
    assert.match(text, /最近入库：2026年12月3日（下）/);
    assert.ok(!text.includes('202612032'), `不得出现合成集号：${text}`);
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), `不得出现 ISO 日期：${text}`);

    // 残风险 D：网页确认的日期候选只写 `media_type`，`variety_format` 仍是 NULL。
    // 门控不能依赖那一列，否则会退回 `S01E202612032`。
    getDb()
      .prepare(
        `INSERT INTO dramas (title, status, media_type, variety_format, total_episodes,
                            created_at, updated_at)
         VALUES ('D未判定综艺', 'watching', 'variety', NULL, 24, ?, ?)`,
      )
      .run(now, now);
    const undecidedId = Number(
      (getDb().prepare("SELECT id FROM dramas WHERE title = 'D未判定综艺'").get() as { id: number })
        .id,
    );
    const undecidedEpisode = ensureEpisode(
      undecidedId,
      1,
      dateEpisodeKey('2026-12-03', 2),
      '2026-12-03',
      2,
    );
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
            archived_at, created_at)
         VALUES (?, ?, NULL, '2160p', ?, 1024, ?, 'verified', ?, ?)`,
      )
      .run(undecidedId, undecidedEpisode.id, `media/variety-${undecidedId}.mp4`, 'c'.repeat(64), now, now);

    const undecided = await scene.dispatch('状态 D未判定综艺');
    const undecidedText = undecided.replies.join('\n');
    assert.equal(undecided.state, 'done', undecidedText);
    assert.match(undecidedText, /最近入库：2026年12月3日（下）/);
    assert.ok(!undecidedText.includes('202612032'), `不得出现合成集号：${undecidedText}`);
    assert.ok(!/S\d{1,3}E\d{4,}/.test(undecidedText), `不得退化成 SxxEyy：${undecidedText}`);
  } finally {
    await scene.close();
  }
});

test('QQ02: 限流（成员/群每分钟）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    updateSettings({ qqRateLimitPerUserPerMinute: 1, qqRateLimitPerGroupPerMinute: 20 });
    const first = await scene.dispatch('帮助');
    assert.equal(first.kind, 'help');
    const second = await scene.dispatch('帮助');
    assert.equal(second.ignored, 'rate_limited');
    assert.equal(second.state, 'rate_limited');
    assert.match(second.replies.join('\n'), /太快了/);
    const row = getDb()
      .prepare("SELECT state, error FROM qq_commands ORDER BY id DESC LIMIT 1")
      .get() as { state: string; error: string };
    assert.equal(row.state, 'rate_limited');
    assert.equal(row.error, 'rate_limited');
  } finally {
    await scene.close();
  }
});

test('QQ02: 被动回复用尽后回退为主动消息（PASSIVE_REPLY_LIMIT）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const first = await scene.dispatch('想看 测试剧');
    const commandId = first.commandId;
    assert.ok(typeof commandId === 'number', JSON.stringify(first));
    // The command already burned its five passive replies (only one is real:
    // the ack). The next send must go out as one active message instead.
    const insert = getDb().prepare(
      `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
       VALUES (?, ?, 'passive', ?, 1, NULL, ?)`,
    );
    for (let seq = 100; seq < 105; seq += 1) {
      insert.run(commandId, seq, `历史被动回复 ${seq}`, nowIso());
    }
    const passiveBefore = scene.fake.sent.filter((item) => item.kind === 'passive').length;
    const activeBefore = scene.fake.sent.filter((item) => item.kind === 'active').length;
    resetQqWorkflowStateForTests();
    const sent = await sendPassiveReplyForTests(commandId, 'group-main', 'msg-limit', '补充一条');
    assert.equal(sent, true);
    const last = scene.fake.sent.at(-1);
    assert.equal(last?.kind, 'active', JSON.stringify(last));
    assert.equal(last?.text, '补充一条');
    assert.equal(
      scene.fake.sent.filter((item) => item.kind === 'passive').length,
      passiveBefore,
      '上限后不得再走被动通道',
    );
    assert.equal(
      scene.fake.sent.filter((item) => item.kind === 'active').length,
      activeBefore + 1,
    );
  } finally {
    await scene.close();
  }
});

test('QQ02: 入库进展主动消息（单集/全部完成）+ 去重与节流', async () => {
  const scene = await createScene(standardFixtures());
  try {
    startProgressNotifier({ throttleMs: 0 });
    await scene.dispatch('想看 测试剧');
    const drama = listDramas()[0]!;
    getDb().prepare('UPDATE dramas SET total_episodes = 2 WHERE id = ?').run(drama.id);
    // The watch command already produced its own final active reply; progress
    // assertions must start after that baseline.
    const activeBaseline = scene.fake.sent.filter((item) => item.kind === 'active').length;

    await scene.t.client.post('/api/_test/tick');
    await waitFor(async () => scene.fake.sent.some((item) => item.kind === 'active'), {
      timeoutMs: 3000,
      label: 'first progress message',
    });
    const firstActive = scene.fake.sent
      .filter((item) => item.kind === 'active')
      .slice(activeBaseline);
    assert.ok(firstActive.length >= 1);
    // task-26: 卡片式纯文本「✅ 《X》第 N 集已入库」。
    assert.equal(
      firstActive[0]?.text,
      '✅ 《测试剧》第 1 集已入库',
      JSON.stringify(firstActive[0]),
    );
    assert.equal(/https?:\/\//i.test(firstActive[0]?.text ?? ''), false);
    assert.doesNotMatch(firstActive[0]?.text ?? '', /\*\*|```|【P|S\d\dE\d\d/);

    await scene.t.client.post('/api/_test/tick');
    await waitFor(
      async () => scene.fake.sent.some((item) => item.kind === 'active' && item.text.includes('全部完成')),
      { timeoutMs: 3000, label: 'all-complete progress message' },
    );
    const complete = scene.fake.sent.find(
      (item) => item.kind === 'active' && item.text.includes('全部完成'),
    );
    assert.equal(
      complete?.text,
      '✅ 《测试剧》已全部完成\n\n📺 第 1-2 集已入库（共 2 集）',
      JSON.stringify(complete),
    );
    assert.doesNotMatch(complete?.text ?? '', /\*\*|```|【P/);

    // Direct duplicate event: same milestone must not be sent twice.
    const task = getDb()
      .prepare("SELECT id, drama_id, episode_id, state, error_code FROM download_tasks WHERE state = 'completed' ORDER BY id LIMIT 1")
      .get() as any;
    const activeBefore = scene.fake.sent.filter((item) => item.kind === 'active').length;
    const event = {
      id: 0,
      createdAt: nowIso(),
      severity: 'info' as const,
      category: 'task',
      refType: 'task',
      refId: String(task.id),
      message: 'duplicate',
      data: { from: 'archiving', to: 'completed' },
    };
    await processProgressEventForTests(event);
    await processProgressEventForTests(event);
    assert.equal(scene.fake.sent.filter((item) => item.kind === 'active').length, activeBefore);
    assert.ok(
      count("SELECT COUNT(*) AS n FROM qq_replies WHERE kind = 'active'") >= 2,
      'active replies are audited',
    );
  } finally {
    await scene.close();
  }
});

test('QQ02: 失败进展主动消息（下载失败/待核对提示）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    startProgressNotifier({ throttleMs: 0 });
    await scene.dispatch('想看 测试剧');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const faultsDir = path.join(scene.t.dataDir, 'mock', 'telegram');
    await mkdir(faultsDir, { recursive: true });
    await writeFile(
      path.join(faultsDir, 'faults.json'),
      `${JSON.stringify({ unavailableAttachments: ['a-101-att'] })}\n`,
      'utf8',
    );
    // task-14: 附件不可用属于硬失败，按 max_attempts 预算重试后才 failed；
    // 驱动 3 次尝试让任务进入 failed，进度通知才会发「下载失败」。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await scene.t.client.post('/api/_test/tick');
      getDb()
        .prepare("UPDATE download_tasks SET next_retry_at = ? WHERE state = 'retry_scheduled'")
        .run(new Date(Date.now() - 1000).toISOString());
    }
    await waitFor(
      async () =>
        scene.fake.sent.some((item) => item.kind === 'active' && item.text.includes('下载失败')),
      { timeoutMs: 3000, label: 'failure progress message' },
    );
    const failure = scene.fake.sent.find(
      (item) => item.kind === 'active' && item.text.includes('下载失败'),
    );
    // task-26: 卡片式纯文本，不带错误码/技术词。
    assert.equal(
      failure?.text,
      '❌ 《测试剧》第 1 集下载失败\n\n可在网页任务中心重试',
      JSON.stringify(failure),
    );
    assert.doesNotMatch(failure?.text ?? '', /\*\*|```|【P|attachment_unavailable|错误码/);
    assert.equal(/https?:\/\//i.test(failure?.text ?? ''), false);
    assert.ok(
      count("SELECT COUNT(*) AS n FROM qq_replies WHERE kind = 'active' AND ok = 1") >= 1,
      'active failure message must be audited',
    );
  } finally {
    await scene.close();
  }
});

test('QQ02: 帮助文本为纯文本且不含 URL', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('帮助');
    assert.equal(result.kind, 'help');
    const text = result.replies.join('\n');
    assert.match(text, /想看/);
    assert.match(text, /状态/);
    assert.equal(text.includes('http'), false);
    assert.equal(QQ_HELP_TEXT.includes('http'), false);
    assert.ok(sanitizeReplyText('请看 https://example.com/x 和 D:\\data\\app.db').includes('[路径已省略]'));
    assert.equal(sanitizeReplyText('a'.repeat(2000)).length <= 1000, true);
  } finally {
    await scene.close();
  }
});

test('QQ02: runtime 转发链路（fake transport emit → workflow → 回复）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    // Start the real QQ runtime with the injected fake transport.
    const runtime = await import('../src/services/qq/runtime.ts');
    const status = await runtime.startQqRuntime();
    assert.equal(status.enabled, true);
    assert.equal(status.modules.workflow, true);
    assert.equal(status.modules.progress, true);
    try {
      scene.fake.emit(nextMessage('帮助'));
      await waitFor(async () => scene.fake.sent.some((item) => item.text.includes('想看')), {
        timeoutMs: 3000,
        label: 'runtime-forwarded reply',
      });
    } finally {
      await runtime.stopQqRuntime();
    }
  } finally {
    await scene.close();
  }
});

/* ============================ task-8: 元数据自动抓取 + no_match 可解释性 */

test('QQ 建剧后自动抓取元数据（有命中；fire-and-forget，不阻塞 QQ 回复）', async () => {
  await resetMetadataForQqTests();
  const metadata = installFakeMetadataDeps({ autoEnrich: () => true });
  // ADR 0004 positive path: resources exist, so the drama must be created,
  // bound and enriched. The meta queue itself stays fire-and-forget.
  const scene = await createScene(seriesFixtures('尚公主'));
  try {
    const result = await scene.dispatch('想看 尚公主');
    assert.ok(result.replies.length >= 1, JSON.stringify(result));
    assert.match(result.replies[0] ?? '', /收到：想看《尚公主》/);
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /《尚公主》找到了/);

    const drama = listDramas().find((item) => item.title === '尚公主');
    assert.ok(drama, '有命中时 QQ 指令必须创建剧集');
    assert.ok(getSubscriptionForDrama(drama.id), '有命中时必须创建订阅');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);

    await metadataQueueIdle();
    const row = dramaRow(drama.id);
    assert.ok(row);
    assert.equal(row?.total_episodes, 40, 'QQ 新建剧集应自动抓取总集数');
    assert.equal(row?.metadata_provider, 'douban');
    assert.ok(row?.metadata_fetched_at);
    assert.ok(metadata.calls.length > 0, '必须真实调用注入的 fake provider');
    assert.ok(metadataEventCount(drama.id) >= 1, '应有 metadata 审计事件');
  } finally {
    await scene.close();
    await resetMetadataForQqTests();
  }
});

test('QQ 复用已有剧集不重复触发元数据抓取（不覆盖用户数据）', async () => {
  await resetMetadataForQqTests();
  const metadata = installFakeMetadataDeps({ autoEnrich: () => true });
  const scene = await createScene(standardFixtures());
  try {
    const existing = createDrama({
      title: '尚公主',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '用户手动创建',
    });
    const result = await scene.dispatch('想看 尚公主');
    assert.equal(result.state, 'no_match', JSON.stringify(result));
    await metadataQueueIdle();

    assert.equal(metadata.calls.length, 0, '复用已有剧集不得触发元数据抓取');
    const row = dramaRow(existing.id);
    assert.equal(row?.total_episodes, null);
    assert.equal(row?.metadata_provider, null);
    assert.equal(
      listDramas().filter((item) => item.title === '尚公主').length,
      1,
      '不得重复建剧',
    );
  } finally {
    await scene.close();
    await resetMetadataForQqTests();
  }
});

test('QQ watch 0 命中回复「没找到」，不建剧/订阅/任务', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('想看 不存在的剧');
    assert.equal(result.state, 'no_match', JSON.stringify(result));
    const text = result.replies.join('\n');
    // ADR 0004: 0 hits replies "没找到"; it must not claim the drama was saved.
    assert.match(text, /没找到《不存在的剧》。我看了现有的 1 个频道，暂时没找到它/);
    assert.match(text, /可能是频道还没收录/);
    assert.doesNotMatch(text, /已经记下/);
    assert.doesNotMatch(text, /来源：|命中|扫描|候选|error|频道名/);
    assert.equal(listDramas().filter((item) => item.title === '不存在的剧').length, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('QQ watch 0 命中且频道打不开：口语说明原因，不建剧', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const faultsDir = path.join(scene.t.dataDir, 'mock', 'telegram');
    await mkdir(faultsDir, { recursive: true });
    await writeFile(
      path.join(faultsDir, 'faults.json'),
      `${JSON.stringify({ unauthorized: true })}\n`,
      'utf8',
    );

    const result = await scene.dispatch('想看 扫描故障剧');
    assert.equal(result.state, 'no_match', JSON.stringify(result));
    const text = result.replies.join('\n');
    assert.match(text, /没找到《扫描故障剧》/);
    assert.match(text, /看了现有的 1 个频道，暂时没找到它/);
    assert.match(text, /其中 1 个频道暂时打不开，稍后我会再试。/);
    assert.doesNotMatch(text, /unauthorized|Telegram 授权|错误码|已经记下/);
    // ADR 0004: a failed/empty scan is still 0 hits → no business rows.
    assert.equal(listDramas().filter((item) => item.title === '扫描故障剧').length, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('元数据 enqueue 抛错不影响有命中的 watch 建剧/订阅/任务主流程', async () => {
  await resetMetadataForQqTests();
  installFakeMetadataDeps({
    autoEnrich: () => {
      throw new Error('metadata queue boom');
    },
  });
  // Positive path (there ARE resources): metadata enqueue failures must not
  // downgrade the watch into "not found" or skip drama/subscription creation.
  const scene = await createScene(seriesFixtures('抛错测试剧'));
  try {
    const result = await scene.dispatch('想看 抛错测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies[0] ?? '', /收到：想看《抛错测试剧》/);
    assert.match(result.replies.join('\n'), /《抛错测试剧》找到了/);
    const drama = listDramas().find((item) => item.title === '抛错测试剧');
    assert.ok(drama, 'enqueue 抛错不得影响建剧');
    assert.ok(getSubscriptionForDrama(drama.id), 'enqueue 抛错不得影响建订阅');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);
  } finally {
    await scene.close();
    await resetMetadataForQqTests();
  }
});

/* ============ task-11: 媒体类型透传 / 自动识别回填 / 电影资源绑定 ============ */

test('未知媒体类型 + 只有电影整片文件 → 自动识别 movie、回填并建订阅/电影任务', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '空枪');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'movie', '应 CAS 回填 media_type=movie');
    assert.equal(mediaTypeInferenceEvents(drama.id), 1, '应记录一条自动识别审计事件');
    const text = result.replies.join('\n');
    assert.match(text, /《空枪》找到了，已经开始下载（4K 画质）。/);
    assert.doesNotMatch(text, /来源：|命中|回填|下载任务|自动识别|电影文件/);

    const subscription = getSubscriptionForDrama(drama.id);
    assert.ok(subscription, 'movie 识别后应创建订阅');
    assert.equal(subscription.sourceId, scene.sourceIds['channel-movie']);
    assert.equal(subscription.qualityPref, '2160p');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, '电影只建一个下载任务');
    const task = getDb()
      .prepare('SELECT target_path FROM download_tasks LIMIT 1')
      .get() as { target_path: string } | undefined;
    assert.match(task?.target_path ?? '', /\.mp4$/);
  } finally {
    await scene.close();
  }
});

test('未知媒体类型 + 只有带集号电视剧文件 → 自动识别 tv 并回填', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '测试剧');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'tv');
    assert.equal(mediaTypeInferenceEvents(drama.id), 1);
    assert.match(result.replies.join('\n'), /《测试剧》找到了，已经开始下载/);
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-a']);
    assert.equal(subscription?.qualityPref, '2160p');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);
  } finally {
    await scene.close();
  }
});

test('未知媒体类型 + 两类型都有资源 → 优先 tv，不误判电影', async () => {
  const scene = await createScene(mixedFixtures('双类型剧'));
  try {
    const result = await scene.dispatch('想看 双类型剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '双类型剧');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'tv', 'tv 命中优先，回填 tv');
    assert.equal(mediaTypeInferenceEvents(drama.id), 1);
    const text = result.replies.join('\n');
    assert.match(text, /《双类型剧》找到了/);
    assert.doesNotMatch(text, /自动识别|回填/);
    assert.equal(getSubscriptionForDrama(drama.id)?.sourceId, scene.sourceIds['channel-a']);
  } finally {
    await scene.close();
  }
});

test('复用已有剧（media_type=unknown）同样自动识别并回填', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '网页端创建，未设置媒体类型',
    });
    assert.equal(dramaMediaType(drama.id), 'unknown');

    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(dramaMediaType(drama.id), 'movie', 'matched+unknown 也应识别回填');
    assert.equal(mediaTypeInferenceEvents(drama.id), 1);
    assert.match(result.replies.join('\n'), /《空枪》找到了/);
    assert.equal(getSubscriptionForDrama(drama.id)?.sourceId, scene.sourceIds['channel-movie']);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('已是 movie 的剧 + 只有 tv 文件 → 不误绑、不回填、no_match 零副作用', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '用户手动设置 movie',
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);

    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'no_match', JSON.stringify(result));
    assert.equal(dramaMediaType(drama.id), 'movie', '用户设置的 movie 不得被 tv 覆盖');
    assert.equal(mediaTypeInferenceEvents(drama.id), 0);
    assert.doesNotMatch(result.replies.join('\n'), /自动识别|回填/);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('已是 movie 的剧 + 电影文件 → 直接按 movie 绑定，不重复推断', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '用户手动设置 movie',
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);

    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(dramaMediaType(drama.id), 'movie');
    assert.equal(mediaTypeInferenceEvents(drama.id), 0, '用户已设置 movie，不再自动推断/回填');
    assert.doesNotMatch(result.replies.join('\n'), /自动识别|回填/);
    assert.equal(getSubscriptionForDrama(drama.id)?.sourceId, scene.sourceIds['channel-movie']);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('用户已设置 tv 的剧 + 只有电影文件 → 不回填，no_match 给出疑似电影资源提示', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '用户手动设置 tv',
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);

    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'no_match', JSON.stringify(result));
    assert.equal(dramaMediaType(drama.id), 'tv', '不得把用户设置的 tv 改成 movie');
    assert.equal(mediaTypeInferenceEvents(drama.id), 0);
    const text = result.replies.join('\n');
    assert.match(text, /另外发现有 2 个没有集号的电影文件/);
    assert.match(text, /类型改成「电影」/);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('新剧元数据延迟 500ms 识别为 movie → 首次 watch 等待后按 movie 绑定（ack 先于结果）', async () => {
  await resetMetadataForQqTests();
  const restoreEnv = setMetadataWaitEnv(null);
  installFakeMetadataDeps({
    autoEnrich: () => true,
    suggestTitle: '空枪',
    mediaType: 'movie',
    delayMs: 500,
  });
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const startedAt = Date.now();
    const result = await scene.dispatch('想看 空枪');
    const elapsed = Date.now() - startedAt;
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.ok(elapsed >= 400, `首次 watch 应有界等待元数据分类（实际 ${elapsed}ms）`);
    const drama = listDramas().find((item) => item.title === '空枪');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'movie', '元数据应先把新剧分类为 movie');
    assert.equal(mediaTypeInferenceEvents(drama.id), 0, '元数据已给出类型，不应再自动推断');
    assert.match(result.replies[0] ?? '', /收到：想看《空枪》/, 'ack 必须先发');
    const matchIndex = result.replies.findIndex((text) => text.includes('找到了'));
    assert.ok(matchIndex > 0, 'ack 必须排在匹配结果之前');
    assert.doesNotMatch(result.replies.join('\n'), /暂时没找到它/);
    assert.equal(getSubscriptionForDrama(drama.id)?.sourceId, scene.sourceIds['channel-movie']);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
    await resetMetadataForQqTests();
    restoreEnv();
  }
});

test('元数据永不返回（超时上限 50ms）→ 不卡死，回退 tv 后自动识别 movie 并绑定', async () => {
  await resetMetadataForQqTests();
  const restoreEnv = setMetadataWaitEnv(50);
  installFakeMetadataDeps({
    autoEnrich: () => true,
    suggestTitle: '空枪',
    mediaType: 'movie',
    neverResolve: true,
  });
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const startedAt = Date.now();
    const result = await scene.dispatch('想看 空枪');
    const elapsed = Date.now() - startedAt;
    // `dispatch` waits for the whole production queue to drain (scan + bind +
    // download), so this number is a throughput figure, not a latency budget —
    // it reached 4864ms on a loaded machine. What this line guards is "a hung
    // metadata provider cannot block the watch flow forever": the wait must
    // lapse and the flow must continue. The 50ms bound itself is proven by the
    // `neverResolve` fake set up above (the provider promise never settles) and
    // by the 500ms-delay test above; 15s stays far below "permanently stuck".
    assert.ok(elapsed < 15_000, `元数据挂起不得阻塞 watch（实际 ${elapsed}ms）`);
    assert.equal(result.state, 'done', JSON.stringify(result));
    // Load-independent form of the same property: the provider job is still
    // unresolved (the fake never answers) yet dispatch has already returned.
    assert.ok(
      metadataQueueSize() >= 1,
      '元数据任务仍挂起时 watch 必须已经返回',
    );
    const drama = listDramas().find((item) => item.title === '空枪');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'movie');
    assert.equal(mediaTypeInferenceEvents(drama.id), 1);
    assert.match(result.replies.join('\n'), /《空枪》找到了/);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
    await resetMetadataForQqTests();
    restoreEnv();
  }
});

/* ================= task-12: 立即扫描 fromLatest（旧 cursor 不外推） ================= */

test('QQ 新建 movie 剧：立即扫描用 fromLatest，建 1 个任务且不回补历史', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '空枪');
    assert.ok(drama);
    assert.equal(dramaMediaType(drama.id), 'movie');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, '立即扫描必须建 1 个电影任务');
    assert.equal(
      count("SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND verdict = 'matched'", drama.id),
      2,
    );
    const cursor = getDb()
      .prepare(
        `SELECT c.backfill_cursor, c.backfill_pages
           FROM subscription_cursors c JOIN subscriptions s ON s.id = c.subscription_id
          WHERE s.drama_id = ?`,
      )
      .get(drama.id) as { backfill_cursor: string | null; backfill_pages: number } | undefined;
    assert.equal(cursor?.backfill_cursor ?? null, null, 'fromLatest 不得推进回补位');
    assert.equal(cursor?.backfill_pages ?? 0, 0);
    assert.match(result.replies.join('\n'), /《空枪》找到了，已经开始下载/);
  } finally {
    await scene.close();
  }
});

test('QQ 新建 tv 剧：立即扫描用 fromLatest，建 2 个任务且不回补历史', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2, '立即扫描必须建两集任务');
    const drama = listDramas().find((item) => item.title === '测试剧');
    assert.ok(drama);
    const cursor = getDb()
      .prepare(
        `SELECT c.backfill_cursor, c.backfill_pages
           FROM subscription_cursors c JOIN subscriptions s ON s.id = c.subscription_id
          WHERE s.drama_id = ?`,
      )
      .get(drama.id) as { backfill_cursor: string | null; backfill_pages: number } | undefined;
    assert.equal(cursor?.backfill_cursor ?? null, null, 'fromLatest 不得推进回补位');
    assert.equal(cursor?.backfill_pages ?? 0, 0);
    assert.match(result.replies.join('\n'), /《测试剧》找到了，已经开始下载/);
  } finally {
    await scene.close();
  }
});

test('已有订阅重发：立即扫描同样 fromLatest，既有回补位不被覆盖', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '已有订阅',
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    const saved = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-movie'],
      include: ['空枪'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, backfill_cursor, backfill_pages, backfill_done, created_at, updated_at)
         VALUES (?, NULL, '2', 4, 0, ?, ?)`,
      )
      .run(saved.id, stamp, stamp);

    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, '已有订阅重发也必须补建任务');
    const cursor = getDb()
      .prepare('SELECT backfill_cursor FROM subscription_cursors WHERE subscription_id = ?')
      .get(saved.id) as { backfill_cursor: string | null };
    // 游标落库带方言前缀（mock 适配器 = `off:`，见 scan-plan.CURSOR_DIALECT_NAMESPACE）；
    // 位置本身没变，仍是那次播种的 2。
    assert.equal(cursor.backfill_cursor, 'off:2', 'fromLatest 不得覆盖历史回补位');
    const subscription = getDb()
      .prepare('SELECT next_run_at FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { next_run_at: string };
    assert.ok(
      Date.parse(subscription.next_run_at) <= Date.now(),
      '已有订阅复看后必须立即续扫，而不是等 3600s',
    );
    assert.match(result.replies.join('\n'), /《空枪》找到了，已经开始下载/);
  } finally {
    await scene.close();
  }
});

/* ====== 回补修复：QQ 建剧首轮有界回补 + 立即续扫（Task A） ====== */

/** 60 messages (two 50-message pages): episodes 8..5 newest, 4..1 in the older page. */
function multiPageFixtures(title: string): FixtureSpec {
  const messages: Array<{ messageKey: string; text: string; fileName: string; content: Buffer }> = [];
  const episodeMessage = (episode: number) => ({
    messageKey: `${title}-ep${episode}`,
    text: `${title} 第${episode}集 2160p`,
    fileName: `${title}-ep${String(episode).padStart(2, '0')}.mp4`,
    content: video(episode, '2160p'),
  });
  const chatter = (index: number) => ({
    messageKey: `chat-${index}`,
    text: `日常闲聊 ${index}`,
    fileName: `chat-${index}.mp4`,
    content: video(1, 'chat'),
  });
  for (const episode of [8, 7, 6, 5]) messages.push(episodeMessage(episode));
  while (messages.length < 50) messages.push(chatter(messages.length));
  for (const episode of [4, 3, 2, 1]) messages.push(episodeMessage(episode));
  while (messages.length < 60) messages.push(chatter(messages.length));
  return {
    channels: [{ channelKey: 'channel-a', title: '测试频道A', messages }],
  };
}

/**
 * Same layout, but the title appears **only in the file name**: keyword search
 * finds nothing, so bind has to use its 2-page history fallback and the
 * first-creation catch-up stays in charge (search-first miss path).
 */
function multiPageFileNameFixtures(title: string): FixtureSpec {
  const messages: Array<{ messageKey: string; text: string; fileName: string; content: Buffer }> = [];
  const episodeMessage = (episode: number) => ({
    messageKey: `${title}-ep${episode}`,
    text: `更新 第${episode}集 2160p`,
    fileName: `${title}-ep${String(episode).padStart(2, '0')}.mp4`,
    content: video(episode, '2160p'),
  });
  const chatter = (index: number) => ({
    messageKey: `chat-${index}`,
    text: `日常闲聊 ${index}`,
    fileName: `chat-${index}.mp4`,
    content: video(1, 'chat'),
  });
  for (const episode of [8, 7, 6, 5]) messages.push(episodeMessage(episode));
  while (messages.length < 50) messages.push(chatter(messages.length));
  for (const episode of [4, 3, 2, 1]) messages.push(episodeMessage(episode));
  while (messages.length < 60) messages.push(chatter(messages.length));
  return {
    channels: [{ channelKey: 'channel-a', title: '测试频道A', messages }],
  };
}

test('搜索命中：QQ 新建多页剧直接建齐任务，跳过首建回补', async () => {
  const scene = await createScene(multiPageFixtures('多页剧'));
  try {
    const result = await scene.dispatch('想看 多页剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '多页剧');
    assert.ok(drama);

    // Search-first: the 8 episodes are findable by keyword search, so they seed
    // the subscription and every task is queued in this very scan.
    const text = result.replies.join('\n');
    assert.match(text, /《多页剧》找到了，已经开始下载/);
    assert.doesNotMatch(text, /正在回补|回补更早/);
    const episodes = getDb()
      .prepare(
        `SELECT e.episode_number AS ep FROM download_tasks t
           JOIN episodes e ON e.id = t.episode_id
          WHERE t.drama_id = ? ORDER BY ep ASC`,
      )
      .all(drama.id) as Array<{ ep: number }>;
    assert.deepEqual(
      episodes.map((row) => row.ep),
      [1, 2, 3, 4, 5, 6, 7, 8],
      'search hits must be downloadable immediately',
    );

    const subscription = getDb()
      .prepare('SELECT id, next_run_at FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { id: number; next_run_at: string };
    assert.ok(
      Date.parse(subscription.next_run_at) <= Date.now(),
      '建剧后必须让调度器立即续扫，而不是等 3600s',
    );
    const cursor = getDb()
      .prepare(
        'SELECT backfill_cursor, backfill_pages, backfill_done, initial_catchup_remaining FROM subscription_cursors WHERE subscription_id = ?',
      )
      .get(subscription.id) as {
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
      initial_catchup_remaining: number;
    };
    assert.equal(cursor.initial_catchup_remaining, 0, '搜索命中必须跳过 100 页首建回补');

    // The scheduler event records the search-first decision for audit.
    const event = getDb()
      .prepare(
        `SELECT message, data_json FROM events
          WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(subscription.id)) as { message: string; data_json: string };
    assert.match(event.message, /搜索命中 8 条，跳过首建回补/);
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.equal(data.discovery, 'search');
    assert.equal(data.seedMessages, 8);
    assert.equal(data.skippedCatchup, true);

    // The next tick is idempotent: it may sweep older history, never duplicates.
    const tick = await scene.t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 8);
  } finally {
    await scene.close();
  }
});

test('搜索未命中：多页剧仍走首建回补（不建任务），扫完一次性建齐', async () => {
  const scene = await createScene(multiPageFileNameFixtures('回补剧'));
  try {
    const result = await scene.dispatch('想看 回补剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const drama = listDramas().find((item) => item.title === '回补剧');
    assert.ok(drama);

    // Search finds nothing (title only in file names) → the old catch-up stays.
    assert.match(
      result.replies.join('\n'),
      /《回补剧》找到了，正在回补更早的集数，扫完会一次性开始下载。/,
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0, '回补期间不建任务');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND verdict = 'matched'",
        drama.id,
      ),
      4,
      '首扫只确认最新页的 4 集',
    );

    const subscription = getDb()
      .prepare('SELECT id, next_run_at FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { id: number; next_run_at: string };
    assert.ok(
      Date.parse(subscription.next_run_at) <= Date.now(),
      '建剧后必须让调度器立即续扫，而不是等 3600s',
    );
    const pending = getDb()
      .prepare(
        'SELECT initial_catchup_remaining, backfill_pages FROM subscription_cursors WHERE subscription_id = ?',
      )
      .get(subscription.id) as { initial_catchup_remaining: number; backfill_pages: number };
    assert.equal(pending.initial_catchup_remaining, 100, '默认回补预算 100 页');
    assert.equal(pending.backfill_pages, 0, '搜索未命中不得提前锚定回补位');

    // The scheduler sweep reaches the end of the channel and queues all 8 episodes.
    const tick = await scene.t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200);
    const episodes = getDb()
      .prepare(
        `SELECT e.episode_number AS ep FROM download_tasks t
           JOIN episodes e ON e.id = t.episode_id
          WHERE t.drama_id = ? ORDER BY ep ASC`,
      )
      .all(drama.id) as Array<{ ep: number }>;
    assert.deepEqual(
      episodes.map((row) => row.ep),
      [1, 2, 3, 4, 5, 6, 7, 8],
      '回补完成时必须一次性为所有已发现的集建任务',
    );
    const cursor = getDb()
      .prepare(
        'SELECT backfill_pages, backfill_done, initial_catchup_remaining FROM subscription_cursors WHERE subscription_id = ?',
      )
      .get(subscription.id) as {
      backfill_pages: number;
      backfill_done: number;
      initial_catchup_remaining: number;
    };
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.backfill_pages, 1);
    assert.equal(cursor.backfill_done, 1);
  } finally {
    await scene.close();
  }
});

test('首建回补：catching_up 模板与事实校验（不得声称已经开始下载）', () => {
  const facts: QqReplyFacts = {
    title: '测试剧',
    mediaType: 'tv',
    archivedCount: 0,
    totalKnown: true,
    missingTotal: 8,
    quality: '2160p',
    latestTask: null,
    actionTaken: 'catching_up',
  };
  const template = buildQqUserReplyTemplate(facts);
  assert.equal(template, '《测试剧》找到了，正在回补更早的集数，扫完会一次性开始下载。');
  assert.equal(validateComposedReply(template, facts), template, '模板自身必须通过校验');
  assert.equal(
    validateComposedReply('《测试剧》找到了，已经开始下载（4K 画质）。', facts),
    null,
    '回补中不得声称已开始下载',
  );
  assert.equal(validateComposedReply('《测试剧》正在下载，再等等我。', facts), null);
  assert.equal(
    validateComposedReply('《测试剧》找到了，正在回补更早的集数，稍后一次性开始下载。', facts),
    '《测试剧》找到了，正在回补更早的集数，稍后一次性开始下载。',
    '合规措辞应放行',
  );
});

/* ============ task-13: LLM 兜底原因口语化 + 用户可见文案去技术术语 ============ */

test('LLM 兜底（HTTP 500）：回复普通人能懂的原因，不含原始错误/旧「没听懂」句', async () => {
  const scene = await createScene(standardFixtures());
  try {
    installFallbackLlm([{ status: 500 }]);
    const result = await scene.dispatch('随便说点什么');
    assert.equal(result.kind, 'unknown');
    const text = result.replies.join('\n');
    assert.match(text, /AI 助手暂时连不上，请稍后再试。/);
    assert.match(text, /可以发：想看 <剧名> \/ 状态 \[剧名\] \/ 选 N \/ 帮助。/);
    assert.doesNotMatch(text, /HTTP|error|没听懂/i);
    assert.equal(text.includes(FALLBACK_LLM_KEY), false);
    // 技术原因只留在审计 intent 列里（migration 018：intent_error）。
    const audit = getDb()
      .prepare('SELECT intent_source, intent_kind, intent_error FROM qq_commands ORDER BY id DESC LIMIT 1')
      .get() as { intent_source: string; intent_kind: string; intent_error: string | null };
    assert.equal(audit.intent_source, 'fallback');
    assert.equal(audit.intent_kind, 'unknown');
    assert.match(audit.intent_error ?? '', /HTTP 500/);
  } finally {
    await scene.close();
  }
});

test('LLM 兜底（401）：提示重新填写 API Key；已有剧存在也走同一逻辑', async () => {
  const scene = await createScene(standardFixtures());
  try {
    createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    installFallbackLlm([{ status: 401 }]);
    const result = await scene.dispatch('随便说点什么');
    const text = result.replies.join('\n');
    assert.match(text, /AI 助手的登录凭据失效了，请在网页设置里重新填写 API Key。/);
    assert.doesNotMatch(text, /HTTP|401|没听懂/);
    assert.equal(text.includes(FALLBACK_LLM_KEY), false);
  } finally {
    await scene.close();
  }
});

test('LLM 兜底（输出不是合法意图）：自动重试 1 次后仍失败 → 回「没听清楚」，不回显原始输出', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const fake = installFallbackLlm([
      { content: '抱歉，我不知道该怎么分类' },
      { content: 'not json at all' },
    ]);
    const result = await scene.dispatch('随便说点什么');
    const text = result.replies.join('\n');
    assert.match(text, /我刚才没听清楚，请换一种说法或再发一次试试。/);
    assert.doesNotMatch(text, /抱歉|json|输出不是合法意图|没听懂/);
    assert.equal(fake.bodies.length, 2, '非法输出应自动重试一次');
    assert.equal(
      fake.bodies.filter((body) => body.includes('"max_tokens":512')).length,
      2,
      '请求体应使用 max_tokens=512',
    );
  } finally {
    await scene.close();
  }
});

test('watch 0 任务不说「开始下载」：电影已入库时给口语提示', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    preinsertMovieMedia(drama.id);

    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const text = result.replies.join('\n');
    assert.match(text, /《空枪》已经下载好了，不用再下啦。/);
    assert.doesNotMatch(text, /已经开始下载|来源：|命中|下载任务|回填/);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

/* ============ task-19: 已有剧状态感知回复（LLM 措辞）+ 失败任务自动 retry ============ */

interface TaskInsertInput {
  idempotencyKey: string;
  dramaId: number;
  episodeId?: number | null;
  state: string;
  progressBytes?: number;
  totalBytes?: number | null;
  targetQuality?: string | null;
  attempts?: number;
  networkRetries?: number;
  recoveryRetries?: number;
  hardFailures?: number;
  archivePhase?: string | null;
  archiveProgressBytes?: number;
  archiveTotalBytes?: number | null;
}

function insertDownloadTask(input: TaskInsertInput): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO download_tasks
         (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, target_quality,
          state, priority, attempts, max_attempts, lease_owner, lease_expires_at, generation,
          next_retry_at, progress_bytes, total_bytes, error_code, error_message, result_unknown,
          automated, network_retries, recovery_retries, hard_failures,
          archive_phase, archive_progress_bytes, archive_total_bytes, created_at, updated_at)
       VALUES (?, 'download', NULL, ?, ?, ?, ?, ?, 0, ?, 3, NULL, NULL, 0, NULL, ?, ?, NULL, NULL,
               0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.idempotencyKey,
      input.episodeId ?? null,
      input.dramaId,
      `tasks/${input.idempotencyKey.replace(/[^\w.-]+/g, '-')}.mp4`,
      input.targetQuality ?? '2160p',
      input.state,
      input.attempts ?? 1,
      input.progressBytes ?? 0,
      input.totalBytes ?? null,
      input.networkRetries ?? 0,
      input.recoveryRetries ?? 0,
      input.hardFailures ?? 0,
      input.archivePhase ?? null,
      input.archiveProgressBytes ?? 0,
      input.archiveTotalBytes ?? null,
      now,
      now,
    );
  return Number(result.lastInsertRowid);
}

function latestWatchAudit(): { state: string; action: string | null; source: string | null; retriedTaskId: number | null } {
  const row = getDb()
    .prepare("SELECT state, args_json FROM qq_commands WHERE command = 'watch' ORDER BY id DESC LIMIT 1")
    .get() as { state: string; args_json: string | null } | undefined;
  assert.ok(row, 'watch command must exist');
  const args = row.args_json ? (JSON.parse(row.args_json) as Record<string, unknown>) : {};
  return {
    state: row.state,
    action: typeof args.action === 'string' ? args.action : null,
    source: typeof args.source === 'string' ? args.source : null,
    retriedTaskId: typeof args.retriedTaskId === 'number' ? args.retriedTaskId : null,
  };
}

test('task19: 已有 movie 已入库 → LLM 自然措辞回复「已完成」，不新建任务', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-movie']!,
      include: ['空枪'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    preinsertMovieMedia(drama.id);
    const fake = installFallbackLlm([
      { content: '{"intent":"watch","title":"空枪"}' },
      { content: '《空枪》已经下载好了，不用再下啦。' },
    ]);
    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const text = result.replies.join('\n');
    assert.match(text, /《空枪》已经下载好了，不用再下啦。/);
    assert.doesNotMatch(text, /来源：|命中|候选|回填|任务\s*#?\d+|错误码|下载任务/);
    assert.equal(fake.bodies.length, 2, '一次意图分析 + 一次措辞生成');
    const audit = latestWatchAudit();
    assert.equal(audit.action, 'already_done');
    assert.equal(audit.source, 'llm');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files'), 1);
  } finally {
    await scene.close();
  }
});

test('task19: 已完成但 LLM 失败 → 模板仍准确表达「已完成」', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-movie']!,
      include: ['空枪'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    preinsertMovieMedia(drama.id);
    installFallbackLlm([
      { content: '{"intent":"watch","title":"空枪"}' },
      { status: 500 },
    ]);
    const result = await scene.dispatch('想看 空枪');
    assert.match(result.replies.join('\n'), /《空枪》已经下载好了，不用再下啦。/);
    assert.equal(latestWatchAudit().source, 'template');
  } finally {
    await scene.close();
  }
});

test('task19: 存在 downloading 任务（40%）→ 回复带进度且不新建任务', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: ['测试剧'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    const ep1 = ensureEpisode(drama.id, 1, 1);
    const ep2 = ensureEpisode(drama.id, 1, 2);
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x1`, dramaId: drama.id, episodeId: ep1.id,
      state: 'downloading', progressBytes: 400, totalBytes: 1000,
    });
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x2`, dramaId: drama.id, episodeId: ep2.id,
      state: 'downloading', progressBytes: 400, totalBytes: 1000,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"测试剧"}' },
      { content: '《测试剧》正在下载，已经完成 40%，再等等我。' },
    ]);
    const tasksBefore = count('SELECT COUNT(*) AS n FROM download_tasks');
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const text = result.replies.join('\n');
    assert.match(text, /正在下载/);
    assert.match(text, /40%/);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), tasksBefore, '不得新建任务');
    const audit = latestWatchAudit();
    assert.equal(audit.action, 'active');
    assert.equal(audit.source, 'llm');
  } finally {
    await scene.close();
  }
});

test('task19: failed 的 movie 任务占着幂等键 → 自动 retry 复用（不新建、不清零回复）', async () => {
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-movie']!,
      include: ['空枪'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    const failedTaskId = insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:movie`,
      dramaId: drama.id,
      state: 'failed',
      attempts: 3,
      networkRetries: 1,
      recoveryRetries: 1,
      hardFailures: 3,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"空枪"}' },
      { content: '《空枪》上次没下成，我已经重新开始了，请稍等。' },
    ]);
    const result = await scene.dispatch('想看 空枪');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.match(result.replies.join('\n'), /重新开始/);
    const row = getDb()
      .prepare('SELECT state, attempts, network_retries, recovery_retries, hard_failures FROM download_tasks WHERE id = ?')
      .get(failedTaskId) as { state: string; attempts: number; network_retries: number; recovery_retries: number; hard_failures: number };
    assert.equal(row.state, 'queued', JSON.stringify(row));
    assert.equal(row.attempts, 4, 'retry 复用同一任务并递增总尝试次数');
    assert.equal(row.network_retries, 0);
    assert.equal(row.recovery_retries, 0);
    assert.equal(row.hard_failures, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, '不新建 duplicate 任务');
    const audit = latestWatchAudit();
    assert.equal(audit.action, 'retried');
    assert.equal(audit.retriedTaskId, failedTaskId);
  } finally {
    await scene.close();
  }
});

test('task19: 无任务未入库 → 扫描建任务并回复「开始下载」', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);
    saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: ['测试剧'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"测试剧"}' },
      { content: '《测试剧》找到了，已经开始下载（4K 画质）。' },
    ]);
    const result = await scene.dispatch('想看 测试剧');
    assert.match(result.replies.join('\n'), /《测试剧》找到了，已经开始下载/);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);
    const audit = latestWatchAudit();
    assert.equal(audit.action, 'started');
    assert.equal(audit.source, 'llm');
  } finally {
    await scene.close();
  }
});

test('task19: LLM 输出含禁用词/与事实矛盾 → 回退准确模板', async () => {
  // 矛盾：archivedCount=0（failed 待重试）却声称「已经下载好了」；且含「来源」术语。
  const scene = await createScene(movieFixtures('空枪'));
  try {
    const drama = createDrama({
      title: '空枪', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'movie' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-movie']!,
      include: ['空枪'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:movie`,
      dramaId: drama.id,
      state: 'failed',
      attempts: 3,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"空枪"}' },
      { content: '来源已命中，《空枪》已经下载好了，不用再下啦。' },
    ]);
    const result = await scene.dispatch('想看 空枪');
    const text = result.replies.join('\n');
    assert.doesNotMatch(text, /来源|命中/);
    assert.match(text, /重新开始/, '应回退到 retried 模板');
    assert.equal(latestWatchAudit().source, 'template');
  } finally {
    await scene.close();
  }
});

/* ============ task-23: archiving 状态回复口径（正在写入媒体库） ============ */

test('task23: archiving 任务归档 45% → 回复「正在写入媒体库」「45%」，不含「正在下载/100%」', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: ['测试剧'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    const ep1 = ensureEpisode(drama.id, 1, 1);
    const ep2 = ensureEpisode(drama.id, 1, 2);
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x1`,
      dramaId: drama.id,
      episodeId: ep1.id,
      state: 'archiving',
      progressBytes: 1000,
      totalBytes: 1000,
      archivePhase: 'copying',
      archiveProgressBytes: 450,
      archiveTotalBytes: 1000,
    });
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x2`,
      dramaId: drama.id,
      episodeId: ep2.id,
      state: 'archiving',
      progressBytes: 1000,
      totalBytes: 1000,
      archivePhase: 'copying',
      archiveProgressBytes: 450,
      archiveTotalBytes: 1000,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"测试剧"}' },
      { content: '《测试剧》正在写入媒体库，已完成约 45%，再稍等一下。' },
    ]);
    const result = await scene.dispatch('想看 测试剧');
    const text = result.replies.join('\n');
    assert.match(text, /正在写入媒体库/);
    assert.match(text, /45%/);
    assert.doesNotMatch(text, /正在下载|100%/);
    const audit = latestWatchAudit();
    assert.equal(audit.action, 'active');
    assert.equal(audit.source, 'llm');
  } finally {
    await scene.close();
  }
});

test('task23: LLM 在 archiving 下说「正在下载 100%」→ 回退模板仍用媒体库口径', async () => {
  const scene = await createScene(standardFixtures());
  try {
    const drama = createDrama({
      title: '测试剧', aliases: [], year: null, totalEpisodes: null,
      status: 'watching', posterUrl: null, notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: ['测试剧'], exclude: [], qualityPref: '2160p', startEpisode: 1,
      scheduleIntervalSeconds: 3600, timezone: 'Asia/Shanghai', enabled: true,
    });
    const ep1 = ensureEpisode(drama.id, 1, 1);
    const ep2 = ensureEpisode(drama.id, 1, 2);
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x1`,
      dramaId: drama.id,
      episodeId: ep1.id,
      state: 'archiving',
      progressBytes: 1000,
      totalBytes: 1000,
      archivePhase: 'verifying',
      archiveProgressBytes: 450,
      archiveTotalBytes: 1000,
    });
    insertDownloadTask({
      idempotencyKey: `subscription:${sub.id}:episode:1x2`,
      dramaId: drama.id,
      episodeId: ep2.id,
      state: 'archiving',
      progressBytes: 1000,
      totalBytes: 1000,
      archivePhase: 'verifying',
      archiveProgressBytes: 450,
      archiveTotalBytes: 1000,
    });
    installFallbackLlm([
      { content: '{"intent":"watch","title":"测试剧"}' },
      { content: '《测试剧》正在下载，已经完成 100%，再等等我。' },
    ]);
    const result = await scene.dispatch('想看 测试剧');
    const text = result.replies.join('\n');
    assert.doesNotMatch(text, /正在下载|100%/);
    assert.match(text, /正在写入媒体库/);
    assert.match(text, /45%/);
    assert.equal(latestWatchAudit().source, 'template', '口径错误必须回退模板');
  } finally {
    await scene.close();
  }
});





test('QQ02: 状态回复区分缺集与可补（LLM 关闭，模板文案）', async () => {
  const scene = await createScene(standardFixtures());
  try {
    resetQqLlmForTests();
    const drama = createDrama({
      title: '可补状态剧',
      aliases: [],
      year: null,
      totalEpisodes: 8,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const subscription = saveSubscription(drama.id, {
      sourceId: scene.sourceIds['channel-a']!,
      include: [],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    const now = nowIso();
    for (const episode of [7, 8]) {
      getDb()
        .prepare(
          `INSERT INTO candidates (
             subscription_id, source_id, drama_id, message_key, message_link, raw_text,
             quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
             season_number, episode_number, first_seen_at, updated_at
           ) VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, 'matched', '命中', 'auto', 1, ?, ?, ?)`,
        )
        .run(
          subscription.id,
          scene.sourceIds['channel-a']!,
          drama.id,
          `status-${episode}`,
          `可补状态剧 第${episode}集 1080p`,
          `status-att-${episode}`,
          `ep${episode}.mp4`,
          episode,
          now,
          now,
        );
    }

    const result = await scene.dispatch('状态 可补状态剧');
    const text = result.replies.join('\n');
    assert.match(text, /缺集：8 集（可补 2 集）/);
    assert.equal(result.state, 'done');
  } finally {
    await scene.close();
  }
});
