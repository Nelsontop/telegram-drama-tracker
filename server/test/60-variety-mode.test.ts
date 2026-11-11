/**
 * 综艺节目（variety）媒体类型 — slice A（后端核心）。
 *
 * Covers:
 *  - 期号纯函数解析（第N期 / 第N期上下 / 裸 N期 / 期号区间），tv 模式不认「期」；
 *  - matcher：真实来源形态在 variety 上下文可匹配、tv 上下文排除；
 *  - bind：unknown 剧按 tv → variety → movie 顺序识别；显式 variety 只跑本规则集；
 *  - QQ workflow：想看 → 建剧、CAS 回填 variety、订阅、任务、审计事件、二次触发不重复；
 *  - 调度：variety 订阅能按「第N期」建任务；第3期（上/下）按同一期只建 1 个任务；
 *  - API：POST/PATCH/GET 接受并返回 variety；sizeBlocked.mediaType 可为 variety。
 *
 * Run: node --test --test-concurrency=1 server/test/60-variety-mode.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  matchMessage,
  parseEpisode,
  parseVarietyEpisode,
  parseVarietyEpisodeRange,
  type MatchContext,
} from '../src/services/matcher.ts';
import { bindSourceForDrama, type BindInput } from '../src/services/qq/bind.ts';
import { resetQqLlmForTests } from '../src/services/qq/llm.ts';
import { resetTitleTranslationCacheForTests } from '../src/services/qq/translate.ts';
import { drainQqQueueForTests, enqueueIncomingMessage } from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { listDramas, getSubscriptionForDrama, replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { scanSubscriptionNow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import type {
  ScanPage,
  ScanRequest,
  SearchRequest,
  WebAdapter,
  WebMessage,
} from '../src/adapters/types.ts';
import { setAdapterForTests } from '../src/runtime.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

// Tests control the LLM config; environment defaults would leak in.
for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

const TITLE = '后会友期';
const PASSWORD = 'test-password-123';

/* ------------------------------------------------------------------ */
/* 1. pure parsers                                                     */
/* ------------------------------------------------------------------ */

test('parseVarietyEpisode: 期号解析（阿拉伯/中文数字/上下集）', () => {
  const table: [string, number | null][] = [
    ['第12期', 12],
    ['第十二期', 12],
    ['第3期（上）', 3],
    ['第4期下', 4],
    ['12期', 12],
    ['后2026_11_05_第4期（上）_4K_seg1.mp4', 4],
    ['偏爱2026.10.27_第2期上_4K-x.mp4', 2],
    // 裸 N 期必须带非数字左边界：日期戳不能被当成第 105 期。
    ['20261105期', null],
    ['《后会友期》20261105期上 #4K #后会友期 #综艺', null],
    ['后会友期 第1集', null],
    // 点号/横线/下划线/中文日期戳里的 05 也不能被当成裸期号（P3 修正）。
    ['2026.11.05期', null],
    ['2026-11-05期', null],
    ['2026_11_05期', null],
    ['2026年11月05期', null],
    // 日期在前、期号在后：CJK 标记优先，日期戳不影响结果。
    ['2026.11.05_第4期', 4],
    ['2026.11.05 第4期', 4],
    // 正常裸期号保留。
    ['后会友期_12期', 12],
    ['后会友期-12期', 12],
    ['后会友期 12期', 12],
  ];
  for (const [text, expected] of table) {
    assert.equal(parseVarietyEpisode(text), expected, `parseVarietyEpisode(${text})`);
  }
});

test('parseVarietyEpisodeRange: 期号区间/全集包', () => {
  assert.deepEqual(parseVarietyEpisodeRange('第6-12期'), { from: 6, to: 12 });
  assert.deepEqual(parseVarietyEpisodeRange('全12期'), { from: 1, to: 12 });
  assert.equal(parseVarietyEpisodeRange('第12期'), null);
  // 集号区间不是期号区间（variety 仍优先走 parseEpisodeRange 的集号词表）。
  assert.equal(parseVarietyEpisodeRange('第6-12集'), null);
});

test('tv 模式不认「期」：parseEpisode 对期号文本返回 null', () => {
  for (const text of ['第12期', '第十二期', '第3期（上）', '12期', '20261105期']) {
    assert.equal(parseEpisode(text), null, `parseEpisode(${text})`);
  }
});

/* ------------------------------------------------------------------ */
/* 2. matcher                                                          */
/* ------------------------------------------------------------------ */

function matchContext(overrides: Partial<MatchContext> = {}): MatchContext {
  return {
    dramaTitle: TITLE,
    aliases: [],
    rules: {
      include: [TITLE],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      totalEpisodes: null,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType: 'variety',
    minFileSizeBytes: 0,
    ...overrides,
  };
}

/** 生产库实测形态：正文带日期戳，附件带「第1期」。 */
const REAL_TEXT = '《后会友期》20261105期上 #4K #后会友期 #综艺';
const REAL_FILE = '第1期：再见朋友！出发前采_seg1.mp4';

test('matcher：真实综艺形态在 variety 上下文匹配（日期身份，part=上）', () => {
  const decision = matchMessage(
    matchContext(),
    { messageKey: 'v-real', link: null, text: REAL_TEXT, attachments: [] },
    { attachmentKey: 'v-real-a', fileName: REAL_FILE, sizeBytes: 4096 },
  );
  assert.equal(decision.verdict, 'matched', decision.reason);
  // 日期身份优先：20261105 上/下各自独立；附件「第1期」仅作审计。
  assert.equal(decision.episodeNumber, null);
  assert.equal(decision.airDate, '2026-11-05');
  assert.equal(decision.part, 1);
  assert.equal(decision.parsed.episode, 1);
  assert.equal(decision.parsed.airDate, '2026-11-05');
});

test('matcher：同一文本在 tv 上下文被排除（无法解析集数）', () => {
  const decision = matchMessage(
    matchContext({ mediaType: 'tv' }),
    { messageKey: 'v-real', link: null, text: REAL_TEXT, attachments: [] },
    { attachmentKey: 'v-real-a', fileName: REAL_FILE, sizeBytes: 4096 },
  );
  assert.equal(decision.verdict, 'excluded');
  assert.match(decision.reason, /无法解析集数/);
});

test('matcher：正文「第12期」在 variety 匹配、tv 排除', () => {
  const message = { messageKey: 'v-12', link: null, text: '后会友期 第12期 #4K', attachments: [] };
  const attachment = { attachmentKey: 'v-12-a', fileName: 'variety-12.mp4', sizeBytes: 4096 };
  const variety = matchMessage(matchContext(), message, attachment);
  assert.equal(variety.verdict, 'matched');
  assert.equal(variety.episodeNumber, 12);
  assert.equal(matchMessage(matchContext({ mediaType: 'tv' }), message, attachment).verdict, 'excluded');
});

test('matcher：点号日期戳 2026.11.05期 不被当成第 5 期（P3 回归）', () => {
  const decision = matchMessage(
    matchContext(),
    { messageKey: 'v-date', link: null, text: '后会友期 2026.11.05期 2160p', attachments: [] },
    { attachmentKey: 'v-date-a', fileName: 'variety-20261105.mp4', sizeBytes: 4096 },
  );
  // 纯日期是合法的 variety 身份（air_date），但绝不能解析成第 5/105 期。
  assert.equal(decision.verdict, 'matched', decision.reason);
  assert.equal(decision.parsed.episode, null);
  assert.equal(decision.episodeNumber, null);
  assert.notEqual(decision.episodeNumber, 105);
  assert.equal(decision.airDate, '2026-11-05');
});

test('matcher：期号区间 / 全集包 → needs_review（不当单集下载）', () => {
  const table = ['后会友期 第6-12期 #4K', '后会友期 全12期 #4K'];
  for (const text of table) {
    const decision = matchMessage(
      matchContext(),
      { messageKey: 'v-range', link: null, text, attachments: [] },
      { attachmentKey: 'v-range-a', fileName: 'variety-pack.mp4', sizeBytes: 4096 },
    );
    assert.equal(decision.verdict, 'needs_review', `${text}: ${decision.reason}`);
    assert.notEqual(decision.parsed.episodeRange, null, text);
    assert.equal(decision.parsed.collection, true, text);
  }
});

/* ------------------------------------------------------------------ */
/* 3. bind: unknown auto-detection order tv → variety → movie          */
/* ------------------------------------------------------------------ */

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

function message(
  messageKey: string,
  text: string,
  fileName: string,
  sizeBytes = 4096,
): WebMessage {
  return {
    messageKey,
    link: `https://t.me/channel-v/${messageKey}`,
    text,
    postedAt: '2026-11-05T12:00:00.000Z',
    attachments: [{ attachmentKey: `${messageKey}-att`, fileName, sizeBytes, mimeType: 'video/mp4' }],
  };
}

function page(messages: WebMessage[]): ScanPage {
  return { messages, nextCursor: null, end: true, buildFingerprint: null };
}

interface FakeAdapter extends WebAdapter {
  searches: SearchRequest[];
  scans: ScanRequest[];
}

function createFakeAdapter(hits: WebMessage[]): FakeAdapter {
  const searches: SearchRequest[] = [];
  const scans: ScanRequest[] = [];
  return {
    mode: 'mock',
    searches,
    scans,
    async connect() {
      throw new Error('not used');
    },
    async disconnect() {
      throw new Error('not used');
    },
    async status() {
      throw new Error('not used');
    },
    async getQr() {
      throw new Error('not used');
    },
    async submitPassword() {
      throw new Error('not used');
    },
    async listChannels() {
      throw new Error('not used');
    },
    async resolveChannel() {
      throw new Error('not used');
    },
    async search(request: SearchRequest) {
      searches.push(request);
      return page(hits);
    },
    async scan(request: ScanRequest) {
      scans.push(request);
      return page([]);
    },
    async download() {
      throw new Error('not used');
    },
    async probe() {
      throw new Error('not used');
    },
    async shutdown() {
      throw new Error('not used');
    },
  };
}

interface BindScene {
  t: TestApp;
  sourceId: number;
  close(): Promise<void>;
}

async function createBindScene(): Promise<BindScene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    minDownloadSizeMb: 0,
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqLlmEnabled: false,
  });
  const sourceId = insertSource('channel-v', '综艺频道');
  return {
    t,
    sourceId,
    async close() {
      resetQqLlmForTests();
      resetTitleTranslationCacheForTests();
      await t.close();
    },
  };
}

function bindInput(overrides: Partial<BindInput> = {}): BindInput {
  return {
    dramaTitle: TITLE,
    aliases: [],
    totalEpisodes: null,
    defaultSourceId: null,
    preferredQuality: '2160p',
    otherDramaTitles: [],
    mediaType: 'unknown',
    ...overrides,
  };
}

/**
 * 日期身份资源：每个期号换成不同日期（同日上/下会被识别为同一日期的两个单元，
 * 不能让多条消息共用 REAL_TEXT 的 2026-11-05）。
 */
function varietyResource(messageKey: string, episode: number): WebMessage {
  const day = String(episode).padStart(2, '0');
  return message(
    messageKey,
    `《后会友期》202610${day}期上 #4K #后会友期 #综艺`,
    `第${episode}期：再见朋友！出发前采_seg1.mp4`,
  );
}

test('bind：unknown 剧 + 只有综艺资源 → inferredMediaType=variety', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(createFakeAdapter([varietyResource('v-1', 1), varietyResource('v-3', 3)]));
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.inferredMediaType, 'variety');
    assert.equal(result.matchedEpisodes, 2);
    assert.deepEqual(
      result.matched.map((item) => [item.episode, item.airDate, item.part]),
      [
        [202610011, '2026-10-01', 1],
        [202610031, '2026-10-03', 1],
      ],
    );
    assert.equal(result.sourceId, scene.sourceId);
  } finally {
    await scene.close();
  }
});

test('bind：unknown 剧 + tv 与综艺并存 → 优先 tv', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([
        message('v-tv', '后会友期 第1集 2160p', 'ep01.mp4'),
        varietyResource('v-variety', 2),
      ]),
    );
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.inferredMediaType, 'tv', 'tv 命中优先，不误判综艺');
    assert.deepEqual(result.matched.map((item) => item.episode), [1]);
    assert.deepEqual(
      result.matchedMessages.map((item) => item.messageKey),
      ['v-tv'],
    );
  } finally {
    await scene.close();
  }
});

test('bind：unknown 剧 + 只有电影整片 → 仍识别 movie（回归）', async () => {
  const scene = await createBindScene();
  try {
    setAdapterForTests(
      createFakeAdapter([message('v-movie', '后会友期 2160p', '后会友期.mp4')]),
    );
    const result = await bindSourceForDrama(bindInput());
    assert.equal(result.status, 'bound');
    assert.equal(result.inferredMediaType, 'movie');
    assert.equal(result.matchedEpisodes, 1);
    assert.equal(result.movieHints.length, 1);
  } finally {
    await scene.close();
  }
});

test('bind：显式 variety 剧只跑 variety 规则，不回落 movie', async () => {
  const scene = await createBindScene();
  try {
    // 电影整片没有集号/期号：unknown 会自动回落到 movie，显式 variety 不允许。
    setAdapterForTests(
      createFakeAdapter([message('v-movie', '后会友期 2160p', '后会友期.mp4')]),
    );
    const result = await bindSourceForDrama(bindInput({ mediaType: 'variety' }));
    assert.equal(result.status, 'no_match');
    assert.equal(result.inferredMediaType, null);
    assert.equal(result.movieHints.length, 0, '显式 variety 不跑 movie 规则');

    // variety 规则集本身同时接受集号与期号，但已有类型不会被“推断”覆盖。
    setAdapterForTests(createFakeAdapter([varietyResource('v-variety', 2)]));
    const bound = await bindSourceForDrama(bindInput({ mediaType: 'variety' }));
    assert.equal(bound.status, 'bound');
    assert.equal(bound.inferredMediaType, null);
    assert.deepEqual(
      bound.matched.map((item) => [item.episode, item.airDate, item.part]),
      [[202610021, '2026-10-02', 1]],
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. QQ workflow E2E (fake QQ transport + mock Telegram adapter)      */
/* ------------------------------------------------------------------ */

interface SentMessage {
  kind: 'passive' | 'active';
  groupOpenId: string;
  messageId?: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
}

function createFakeTransport(): FakeTransport {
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
    async start() {
      /* fake */
    },
    async stop() {
      /* fake */
    },
    status() {
      return status;
    },
    onMessage(_handler: QqMessageHandler) {
      return () => undefined;
    },
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', groupOpenId: target.groupOpenId, messageId: target.messageId, text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface DispatchResult {
  kind: string;
  commandId: number | null;
  ignored?: string;
  state: string | null;
  replies: string[];
}

interface Scene {
  t: TestApp;
  fake: FakeTransport;
  sourceIds: Record<string, number>;
  dispatch(text: string): Promise<DispatchResult>;
  close(): Promise<void>;
}

interface FixtureSpec {
  channelKey: string;
  messages: Array<{ messageKey: string; text: string; fileName: string; content: Buffer }>;
}

async function createScene(spec: FixtureSpec): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqRateLimitPerUserPerMinute: 20,
    qqRateLimitPerGroupPerMinute: 50,
    qqLlmEnabled: false,
    // Synthetic MP4 fixtures are a few KB; the production floor would skip them.
    minDownloadSizeMb: 0,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: spec.channelKey, title: '综艺频道', username: `@${spec.channelKey}` }],
    messages: {
      [spec.channelKey]: spec.messages.map((item) => ({
        messageKey: item.messageKey,
        text: item.text,
        attachments: [
          { attachmentKey: `${item.messageKey}-att`, fileName: item.fileName, content: item.content },
        ],
      })),
    },
  });
  const sourceIds = { [spec.channelKey]: insertSource(spec.channelKey, '综艺频道') };
  let counter = 0;
  async function dispatchMessage(message: QqIncomingMessage): Promise<DispatchResult> {
    const before = fake.sent.length;
    const dispatched = await enqueueIncomingMessage(message);
    const immediate = fake.sent.slice(before).map((item) => item.text);
    await drainQqQueueForTests();
    const row =
      dispatched.commandId === null
        ? null
        : get<{ state: string | null; intent_kind: string | null; final_reply_text: string | null }>(
            'SELECT state, intent_kind, final_reply_text FROM qq_commands WHERE id = ?',
            dispatched.commandId,
          );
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
    dispatch: (text) => {
      counter += 1;
      const incoming: QqIncomingMessage = {
        provider: 'official',
        groupOpenId: 'group-variety',
        memberOpenId: 'member-1',
        memberRole: 'member',
        messageId: `vmsg-${counter}`,
        text,
        receivedAt: nowIso(),
        raw: {},
      };
      return dispatchMessage(incoming);
    },
    async close() {
      resetQqTransportForTests();
      resetQqLlmForTests();
      await t.close();
    },
  };
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function dramaMediaType(dramaId: number): string | null {
  const row = get<{ media_type: string | null }>(
    'SELECT media_type FROM dramas WHERE id = ?',
    dramaId,
  );
  return row?.media_type ?? null;
}

function varietyInferenceEvents(dramaId: number): number {
  return count(
    "SELECT COUNT(*) AS n FROM events WHERE category = 'metadata' AND ref_id = ? AND message = '根据来源资源自动识别媒体类型：综艺节目'",
    String(dramaId),
  );
}

test('QQ workflow：想看综艺 → 建剧、CAS 回填 variety、订阅、任务、审计事件（二次触发不重复）', async () => {
  const scene = await createScene({
    channelKey: 'channel-v',
    messages: [
      {
        // 本用例验证 QQ 建剧/类型回填/订阅/任务主链路；日期任务建单属 D2，
        // 这里使用期号资源以避免依赖尚未实现的日期调度。
        messageKey: 'v-1',
        text: '《后会友期》第1期上 #4K #后会友期 #综艺',
        fileName: '第1期：再见朋友！出发前采_seg1.mp4',
        content: makeMp4({ episode: 1, paddingBytes: 4096 }),
      },
      {
        messageKey: 'v-2',
        text: '《后会友期》第2期上 #4K #后会友期 #综艺',
        fileName: '第2期：再见朋友！出发前采_seg1.mp4',
        content: makeMp4({ episode: 2, paddingBytes: 4096 }),
      },
    ],
  });
  try {
    const first = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(first.state, 'done', JSON.stringify(first));
    const drama = listDramas().find((item) => item.title === TITLE);
    assert.ok(drama, '应创建剧集');
    assert.equal(dramaMediaType(drama.id), 'variety', '应 CAS 回填 media_type=variety');
    assert.equal(varietyInferenceEvents(drama.id), 1, '应记录一条综艺自动识别审计事件');

    const subscription = getSubscriptionForDrama(drama.id);
    assert.ok(subscription, '应创建订阅');
    assert.equal(subscription.sourceId, scene.sourceIds['channel-v']);
    assert.ok(count('SELECT COUNT(*) AS n FROM download_tasks') >= 1, '应至少创建 1 个下载任务');

    const text = first.replies.join('\n');
    assert.match(text, /《后会友期》找到了/);
    assert.match(text, /已自动识别为综艺节目/);
    assert.doesNotMatch(text, /来源：|命中|回填|media_type/);

    // 二次触发：类型已确定，不再回填、不写第二个审计事件。
    const second = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(second.state, 'done', JSON.stringify(second));
    assert.equal(varietyInferenceEvents(drama.id), 1, '二次触发不得重复回填');
    assert.equal(dramaMediaType(drama.id), 'variety');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. scheduler: variety subscription scans 期号 resources              */
/* ------------------------------------------------------------------ */

interface SchedulerScene {
  t: TestApp;
  addVarietyDrama(): { dramaId: number; subscriptionId: number };
  close(): Promise<void>;
}

async function createSchedulerScene(
  messages: Array<{ messageKey: string; text: string; fileName: string }>,
): Promise<SchedulerScene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: 'schedule-v', title: '综艺调度频道', username: '@schedule-v' }],
    messages: {
      'schedule-v': messages.map((item) => ({
        messageKey: item.messageKey,
        text: item.text,
        attachments: [
          {
            attachmentKey: `${item.messageKey}-att`,
            fileName: item.fileName,
            content: makeMp4({ episode: 1, paddingBytes: 4096 }),
          },
        ],
      })),
    },
  });
  const sourceId = insertSource('schedule-v', '综艺调度频道');
  return {
    t,
    addVarietyDrama: () => {
      const now = nowIso();
      const dramaId = Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, NULL, 'watching', 'variety', ?, ?)`,
          )
          .run(TITLE, now, now).lastInsertRowid,
      );
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                created_at, updated_at)
             VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
          )
          .run(dramaId, sourceId, now, now).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', [TITLE]);
      return { dramaId, subscriptionId };
    },
    close: () => t.close(),
  };
}

/** 新建订阅默认有 100 页首轮回补；关掉它让本次扫描直接建任务。 */
async function withoutInitialCatchup<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.INITIAL_CATCHUP_PAGES;
  process.env.INITIAL_CATCHUP_PAGES = '0';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.INITIAL_CATCHUP_PAGES;
    else process.env.INITIAL_CATCHUP_PAGES = previous;
  }
}

test('调度：variety 订阅扫描「第N期」资源能建任务', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 's-1', text: '后会友期 第1期 1080p', fileName: '第1期.mp4' },
    { messageKey: 's-2', text: '后会友期 第2期 1080p', fileName: '第2期.mp4' },
  ]);
  try {
    const { subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.mediaType, 'variety', 'variety 走分集路径并回传自身类型');
    assert.equal(outcome.tasksCreated, 2);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM candidates WHERE verdict = 'matched'"),
      2,
    );
  } finally {
    await scene.close();
  }
});

test('调度：第3期（上/下）解析为同一期 → 只建 1 个任务（已知限制）', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 's-3a', text: '后会友期 第3期（上） 1080p', fileName: '第3期（上）.mp4' },
    { messageKey: 's-3b', text: '后会友期 第3期（下） 1080p', fileName: '第3期（下）.mp4' },
  ]);
  try {
    const { subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    // 多部分/切片合并需要独立数据模型（plan §3.1 已知限制）：同一期只下载一份。
    assert.equal(outcome.tasksCreated, 1, '同一期只建 1 个任务');
    assert.equal(
      count(
        `SELECT COUNT(*) AS n FROM download_tasks t
           JOIN episodes e ON e.id = t.episode_id
          WHERE e.episode_number = 3`,
      ),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. API: mediaType=variety                                           */
/* ------------------------------------------------------------------ */

test('API：POST/PATCH mediaType=variety 并读回；GET 返回 variety；非法值 400', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const created = await t.client.post('/api/dramas', {
      title: TITLE,
      year: 2026,
      mediaType: 'variety',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const drama = (created.body as { drama: { id: number; mediaType: string } }).drama;
    assert.equal(drama.mediaType, 'variety');
    assert.equal(dramaMediaType(drama.id), 'variety');

    const list = await t.client.get('/api/dramas');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const listed = (list.body as { dramas: Array<{ id: number; mediaType: string }> }).dramas.find(
      (item) => item.id === drama.id,
    );
    assert.equal(listed?.mediaType, 'variety');

    const detail = await t.client.get(`/api/dramas/${drama.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal((detail.body as { mediaType: string }).mediaType, 'variety');

    const patched = await t.client.patch(`/api/dramas/${drama.id}`, { mediaType: 'variety' });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((patched.body as { drama: { mediaType: string } }).drama.mediaType, 'variety');
    assert.equal(dramaMediaType(drama.id), 'variety');

    const invalid = await t.client.post('/api/dramas', {
      title: '非法类型剧',
      mediaType: 'anime',
    });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  } finally {
    await t.close();
  }
});

test('API：sizeBlocked.mediaType 可为 variety', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    // 1 MiB floor: the synthetic few-KB fixture is "below floor".
    updateSettings({ minDownloadSizeMb: 1 });
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: 'api-v', title: '综艺体积频道', username: '@api-v' }],
      messages: {
        'api-v': [
          {
            messageKey: 'b-1',
            text: '后会友期 第1期 1080p',
            attachments: [{ attachmentKey: 'b-1-att', fileName: '第1期.mp4', sizeBytes: 4096 }],
          },
        ],
      },
    });
    const login = await t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const source = await t.client.post('/api/sources', { channel: '@api-v' });
    assert.equal(source.status, 201, JSON.stringify(source.body));
    const sourceId = (source.body as { source: { id: number } }).source.id;

    const created = await t.client.post('/api/dramas', { title: TITLE, mediaType: 'variety' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: { id: number } }).drama.id;
    const rules = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: [TITLE],
      exclude: [],
      qualityPref: '1080p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: false,
    });
    assert.equal(rules.status, 200, JSON.stringify(rules.body));

    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as {
      scan: { mediaType: string; tasksCreated: number };
      sizeBlocked: Array<{ mediaType: string; episode: number | null }>;
    };
    assert.equal(body.scan.mediaType, 'variety');
    assert.equal(body.scan.tasksCreated, 0, '低于体积下限不建任务');
    assert.equal(body.sizeBlocked.length, 1, JSON.stringify(body.sizeBlocked));
    assert.equal(body.sizeBlocked[0]?.mediaType, 'variety');
    assert.equal(body.sizeBlocked[0]?.episode, 1);
  } finally {
    await t.close();
  }
});
