/**
 * Search-seed gap regression (QQ new-subscription / resume search seed).
 *
 * Root cause: anchoring `backfill_cursor` at the oldest search hit skipped the
 * messages between the newest page and that hit (e.g. empty-text variety
 * seg2/seg3). Search hits still queue their own tasks immediately; a bounded
 * catch-up from the next backfill position sweeps the gap instead.
 *
 * Covers:
 *  a) pure `estimateSeedGapPages` arithmetic (frontier/oldest/cap/non-numeric);
 *  b) end-to-end QQ mock fixture: seeded scan queues seg1 only, no backfill
 *     anchor is written, the next scheduler tick sweeps the gap and queues
 *     seg1/seg2/seg3 with matched candidates and the expected target paths;
 *  c) a numeric message-id space seeded scan with `gapPages > 0` still creates
 *     the search-hit task in that scan and persists the gap as background
 *     catch-up (event stays `scan`; next tick continues the batch sweep).
 *
 * Run: node --test --test-concurrency=1 server/test/155-seed-gap-fix.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import type { ScanPage, ScanRequest, SearchRequest, WebAdapter, WebMessage } from '../src/adapters/types.ts';
import { getAdapter, setAdapterForTests } from '../src/runtime.ts';
import { createDrama, listDramas, saveSubscription } from '../src/services/catalog.ts';
import { estimateSeedGapPages, type SeedGapInput } from '../src/services/scan-run.ts';
import { decideWatchStep, type WatchScanFacts } from '../src/services/qq/watch-plan.ts';
import { scanSubscriptionNow, tickScheduler } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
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
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ */
/* a) pure gap estimate                                               */
/* ------------------------------------------------------------------ */

function gapInput(patch: Partial<SeedGapInput> = {}): SeedGapInput {
  return {
    dialect: 'message_id',
    seeded: true,
    catchUpActive: false,
    queueMissing: true,
    backfillDone: false,
    backfillPagesScanned: 0,
    backfillRestartsAtHead: true,
    latestNextCursor: '1950',
    backfillCursor: null,
    lastBackfillNextCursor: null,
    seedMessages: [{ messageKey: '1899' }],
    seedCatchUpPages: 100,
    ...patch,
  };
}

test('estimateSeedGapPages：numeric frontier/oldest 计算页数、至少 1 页并受种子预算封顶', () => {
  // 1950 - 900 = 1050 → 21 pages at 50 messages/page.
  assert.equal(estimateSeedGapPages(gapInput({ seedMessages: [{ messageKey: '900' }] })), 21);
  // 1-message gap still asks for at least one page.
  assert.equal(
    estimateSeedGapPages(gapInput({ latestNextCursor: '900', seedMessages: [{ messageKey: '899' }] })),
    1,
  );
  // Exact page multiples do not round up.
  assert.equal(
    estimateSeedGapPages(gapInput({ latestNextCursor: '1000', seedMessages: [{ messageKey: '900' }] })),
    2,
  );
  // The cap is the plan's initial catch-up budget (env override included).
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        latestNextCursor: '5000',
        seedMessages: [{ messageKey: '100' }],
        seedCatchUpPages: 20,
      }),
    ),
    20,
  );
  // Oldest numeric hit wins over newer numeric hits / non-numeric keys.
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        latestNextCursor: '1000',
        seedMessages: [
          { messageKey: 'chat-1' },
          { messageKey: '950' },
          { messageKey: '800' },
          { messageKey: '99999999999999999999' },
        ],
      }),
    ),
    4,
  );
});

test('estimateSeedGapPages：非数字 / seed 不更老 / 已完成 / 关闭条件返回 0', () => {
  assert.equal(
    estimateSeedGapPages(gapInput({ dialect: 'offset', seedMessages: [{ messageKey: '900' }] })),
    0,
    'offset dialect never estimates a mid gap',
  );
  assert.equal(
    estimateSeedGapPages(gapInput({ dialect: null, seedMessages: [{ messageKey: '900' }] })),
    0,
    'unknown dialect never estimates a mid gap',
  );
  assert.equal(
    estimateSeedGapPages(gapInput({ seedMessages: [{ messageKey: 'chat-1' }] })),
    0,
    'non-numeric seed mid has no numeric gap',
  );
  assert.equal(
    estimateSeedGapPages(gapInput({ latestNextCursor: 'off:50', seedMessages: [{ messageKey: '900' }] })),
    0,
    'non-numeric frontier (mock offset / prefixed) has no numeric gap',
  );
  assert.equal(
    estimateSeedGapPages(gapInput({ latestNextCursor: '900', seedMessages: [{ messageKey: '900' }] })),
    0,
    'frontier not newer than the oldest hit → no gap',
  );
  assert.equal(
    estimateSeedGapPages(gapInput({ latestNextCursor: '50', seedMessages: [{ messageKey: '1101' }] })),
    0,
    'mock offset frontier older than a numeric fixture key → no gap',
  );
  assert.equal(estimateSeedGapPages(gapInput({ seeded: false })), 0);
  assert.equal(estimateSeedGapPages(gapInput({ catchUpActive: true })), 0);
  assert.equal(estimateSeedGapPages(gapInput({ queueMissing: false })), 0);
  assert.equal(estimateSeedGapPages(gapInput({ backfillDone: true })), 0);
  assert.equal(
    estimateSeedGapPages(gapInput({ seedCatchUpPages: 0, seedMessages: [{ messageKey: '900' }] })),
    0,
  );
});

test('estimateSeedGapPages：frontier 优先级（本次回补页 → 从头续扫 → 已存位置）', () => {
  // This scan read a backfill page and is not done: use its nextCursor.
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        backfillPagesScanned: 1,
        backfillRestartsAtHead: true,
        latestNextCursor: '500',
        lastBackfillNextCursor: '1900',
        seedMessages: [{ messageKey: '900' }],
      }),
    ),
    20,
  );
  // No backfill page read and the stored position is authoritative.
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        backfillRestartsAtHead: false,
        latestNextCursor: '1900',
        backfillCursor: '1400',
        seedMessages: [{ messageKey: '900' }],
      }),
    ),
    10,
  );
  // Stored position missing / done leaves no continuation frontier.
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        backfillRestartsAtHead: false,
        backfillCursor: null,
        seedMessages: [{ messageKey: '900' }],
      }),
    ),
    0,
  );
  assert.equal(
    estimateSeedGapPages(
      gapInput({
        backfillDone: true,
        backfillPagesScanned: 1,
        lastBackfillNextCursor: '1900',
        seedMessages: [{ messageKey: '900' }],
      }),
    ),
    0,
  );
});

/* ------------------------------------------------------------------ */
/* b) end-to-end QQ mock fixture                                      */
/* ------------------------------------------------------------------ */

const CHANNEL_KEY = 'variety-gap-channel';
const TITLE = '出发吧';
const SEG_TEXT = `《${TITLE}》20261204期 #4K #${TITLE} #综艺`;
const SEG_FILES = {
  1: '2026.12.04_第1期_4K-00.00.00.000-00.30.45.508-seg1.mp4',
  2: '2026.12.04_第1期_4K-00.30.45.508-01.01.15.800-seg2.mp4',
  3: '2026.12.04_第1期_4K-01.01.15.800-01.32.50.000-seg3.mp4',
} as const;

interface FixtureMessage {
  messageKey: string;
  text: string;
  fileName: string;
  content: Buffer;
}

function video(seed: number): Buffer {
  return makeMp4({ episode: seed, paddingBytes: 4096 + seed * 16 });
}

/**
 * Newest page (50 rows) is pure chatter so keyword search cannot find it. The
 * three segments live on the next page; seg1 carries the post text (search
 * hit) and a numeric mid (`900`) so the old anchor pointed at mock offset 900
 * (out of range → empty page → permanent skip of seg2/seg3).
 */
function gapFixtures(): { messages: FixtureMessage[]; total: number } {
  const messages: FixtureMessage[] = [];
  for (let index = 0; index < 50; index += 1) {
    messages.push({
      messageKey: `latest-chat-${index}`,
      text: `日常闲聊 ${index}`,
      fileName: `chat-latest-${index}.mp4`,
      content: video(1),
    });
  }
  messages.push({
    messageKey: 'seg3-msg',
    text: '',
    fileName: SEG_FILES[3],
    content: video(1),
  });
  messages.push({
    messageKey: 'seg2-msg',
    text: '',
    fileName: SEG_FILES[2],
    content: video(1),
  });
  messages.push({
    messageKey: '900',
    text: SEG_TEXT,
    fileName: SEG_FILES[1],
    content: video(1),
  });
  for (let index = 0; index < 60; index += 1) {
    messages.push({
      messageKey: `older-chat-${index}`,
      text: `更早闲聊 ${index}`,
      fileName: `chat-older-${index}.mp4`,
      content: video(1),
    });
  }
  return { messages, total: messages.length };
}

interface SentMessage {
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
  const handlers = new Set<QqMessageHandler>();
  return {
    sent,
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
    async reply(_target, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface DispatchResult {
  state: string | null;
  replies: string[];
}

interface Scene {
  t: TestApp;
  sourceId: number;
  dispatch(text: string): Promise<DispatchResult>;
  close(): Promise<void>;
}

let incomingCounter = 0;

function insertSource(): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '综艺分段频道', '@variety-gap', 'healthy', NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, now, now);
  return Number(result.lastInsertRowid);
}

async function createScene(fixtures: { messages: FixtureMessage[] }): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqLlmEnabled: false,
    qqRateLimitPerUserPerMinute: 5,
    qqRateLimitPerGroupPerMinute: 20,
    minDownloadSizeMb: 0,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, {
    channels: [
      {
        channelKey: CHANNEL_KEY,
        title: '综艺分段频道',
        username: '@variety-gap',
        accessible: true,
      },
    ],
    messages: {
      [CHANNEL_KEY]: fixtures.messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: [
          {
            attachmentKey: `${message.messageKey}-att`,
            fileName: message.fileName,
            content: message.content,
          },
        ],
      })),
    },
  });
  const sourceId = insertSource();
  async function dispatch(text: string): Promise<DispatchResult> {
    incomingCounter += 1;
    const incoming: QqIncomingMessage = {
      provider: 'official',
      groupOpenId: 'group-gap',
      memberOpenId: 'member-1',
      memberRole: 'member',
      messageId: `gap-msg-${incomingCounter}`,
      text,
      receivedAt: nowIso(),
      raw: {},
    };
    const dispatched = await enqueueIncomingMessage(incoming);
    await drainQqQueueForTests();
    const row =
      dispatched.commandId === null
        ? null
        : (getDb()
            .prepare('SELECT state, final_reply_text FROM qq_commands WHERE id = ?')
            .get(dispatched.commandId) as
            { state: string | null; final_reply_text: string | null } | undefined);
    const reply = row?.final_reply_text ?? '';
    return { state: row?.state ?? null, replies: reply === '' ? [] : [reply] };
  }
  return {
    t,
    sourceId,
    dispatch,
    async close() {
      resetQqTransportForTests();
      resetQqLlmForTests();
      resetTitleTranslationCacheForTests();
      await t.close();
    },
  };
}

interface CursorRow {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_done: number;
  backfill_pages: number;
  initial_catchup_remaining: number;
}

function cursorRow(subscriptionId: number): CursorRow | undefined {
  return getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as CursorRow | undefined;
}

interface CandidateSegmentRow {
  message_key: string;
  segment_index: number | null;
  verdict: string;
}

function matchedSegments(dramaId: number): CandidateSegmentRow[] {
  return getDb()
    .prepare(
      `SELECT message_key, segment_index, verdict
         FROM candidates
        WHERE drama_id = ? AND verdict = 'matched'
        ORDER BY segment_index ASC, id ASC`,
    )
    .all(dramaId) as unknown as CandidateSegmentRow[];
}

interface TaskPathRow {
  segment_index: number | null;
  target_path: string;
}

function taskPaths(dramaId: number): TaskPathRow[] {
  const rows = getDb()
    .prepare(
      `SELECT segment_index, target_path
         FROM download_tasks
        WHERE drama_id = ?
        ORDER BY segment_index ASC, id ASC`,
    )
    .all(dramaId) as unknown as TaskPathRow[];
  return rows.map((row) => ({ segment_index: row.segment_index, target_path: row.target_path }));
}

function allowSmallFiles(subscriptionId: number): number {
  const row = getDb()
    .prepare('SELECT allow_small_files AS value FROM subscriptions WHERE id = ?')
    .get(subscriptionId) as { value: number };
  return Number(row.value);
}

test('QQ 搜索种子：首轮只建 seg1，不写回填锚点；下一拍回补扫出 seg2/seg3 并建齐 3 段任务', async () => {
  const fixtures = gapFixtures();
  assert.ok(fixtures.total < 900, 'fixture keeps the old numeric anchor out of mock range');
  const scene = await createScene(fixtures);
  try {
    const result = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(result.state, 'done', JSON.stringify(result));
    const reply = result.replies.join('\n');
    assert.match(reply, /《出发吧》找到了，已经开始下载/);
    assert.doesNotMatch(reply, /正在回补|回补更早/);

    const drama = listDramas().find((item) => item.title === TITLE);
    assert.ok(drama, 'search hit must create the drama');
    const subscription = getDb()
      .prepare('SELECT id, source_id FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { id: number; source_id: number };
    assert.equal(subscription.source_id, scene.sourceId);
    const dramaRow = getDb()
      .prepare('SELECT media_type, variety_format FROM dramas WHERE id = ?')
      .get(drama.id) as { media_type: string | null; variety_format: string | null };
    assert.equal(dramaRow.media_type, 'variety', 'QQ 必须识别为综艺');
    assert.equal(dramaRow.variety_format, 'date', '首个命中写 variety_format=date');

    // First seeded scan: only seg1 is known/queued, and no anchor is written.
    assert.deepEqual(
      matchedSegments(drama.id).map((row) => [row.segment_index, row.verdict]),
      [[1, 'matched']],
      '首轮搜索命中只有 seg1 候选',
    );
    assert.deepEqual(taskPaths(drama.id), [
      { segment_index: 1, target_path: '出发吧/Season 01/2026-12-04 - 2160p.mp4' },
    ]);
    const cursor = cursorRow(subscription.id);
    assert.ok(cursor);
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.backfill_cursor, null, '不得把回补位锚定在最老命中（旧 off:900）');
    assert.equal(cursor.backfill_pages, 0);
    assert.equal(cursor.backfill_done, 0);

    // Next scheduler tick: default backfill restarts after the head page and
    // ingests seg3/seg2/seg1 together; seg2/seg3 become matched and get tasks.
    const tick = await tickScheduler({ now: () => new Date(Date.now() + 60_000) });
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    assert.equal(tick.tasksCreated, 2, JSON.stringify(tick));
    assert.deepEqual(
      matchedSegments(drama.id).map((row) => [row.segment_index, row.verdict]),
      [
        [1, 'matched'],
        [2, 'matched'],
        [3, 'matched'],
      ],
      '回补后 3 段候选全部 matched',
    );
    assert.deepEqual(taskPaths(drama.id), [
      { segment_index: 1, target_path: '出发吧/Season 01/2026-12-04 - 2160p.mp4' },
      { segment_index: 2, target_path: '出发吧/Season 01/2026-12-04 - 2160p - seg2.mp4' },
      { segment_index: 3, target_path: '出发吧/Season 01/2026-12-04 - 2160p - seg3.mp4' },
    ]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* c) gap budget in numeric mid space: immediate task + background    */
/* ------------------------------------------------------------------ */

function seededMessage(episode: number, title: string): WebMessage {
  return {
    messageKey: '900',
    link: `https://t.me/${CHANNEL_KEY}/900`,
    text: `${title} 第${episode}集 2160p`,
    postedAt: '2026-10-20T12:00:00.000Z',
    attachments: [
      {
        attachmentKey: `seed-${episode}-att`,
        fileName: `${title}-ep${String(episode).padStart(2, '0')}.mp4`,
        sizeBytes: 8192,
        mimeType: 'video/mp4',
      },
    ],
  };
}

/** Delegate everything except `scan` to the real mock adapter. */
function withScan(scan: (request: ScanRequest) => Promise<ScanPage>): WebAdapter {
  const original = getAdapter();
  return {
    // Scenario c deliberately simulates a Telegram message-id space.
    mode: 'playwright',
    connect: () => original.connect(),
    disconnect: () => original.disconnect(),
    status: () => original.status(),
    getQr: () => original.getQr(),
    submitPassword: (password) => original.submitPassword(password),
    listChannels: () => original.listChannels(),
    resolveChannel: (query) => original.resolveChannel(query),
    scan: (request) => scan(request),
    search: (request: SearchRequest) => original.search(request),
    download: (request) => original.download(request),
    probe: () => original.probe(),
    shutdown: () => original.shutdown(),
  };
}

function headPage(nextCursor: string | null): ScanPage {
  return {
    messages: [
      {
        messageKey: '2000',
        link: 'https://t.me/gap/2000',
        text: '日常闲聊',
        postedAt: '2026-10-20T12:00:00.000Z',
        attachments: [],
      },
    ],
    nextCursor,
    end: nextCursor === null,
    buildFingerprint: null,
  };
}

test('种子缺口预算：numeric 空间 gap>0 时首扫仍立即建任务，事件保持 scan，下一拍进入回补批量', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const originalAdapter = getAdapter();
  try {
    updateSettings({ minDownloadSizeMb: 0 });
    const sourceId = insertSource();
    const drama = createDrama({
      title: '缺口剧',
      aliases: ['缺口剧'],
      year: 2026,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    getDb().prepare("UPDATE dramas SET media_type = 'tv' WHERE id = ?").run(drama.id);
    const sub = saveSubscription(drama.id, {
      sourceId,
      include: ['缺口剧'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
      allowSmallFiles: true,
    });

    let scanCalls = 0;
    setAdapterForTests(
      withScan(async (request) => {
        scanCalls += 1;
        if (request.cursor === null) return headPage('1950');
        const value = Number.parseInt(request.cursor, 10);
        assert.ok(Number.isSafeInteger(value), `unexpected cursor ${request.cursor}`);
        const next = value > 900 ? String(value - 50) : null;
        return { messages: [], nextCursor: next, end: next === null, buildFingerprint: null };
      }),
    );

    const seed = [seededMessage(2, '缺口剧')];
    const scan = await scanSubscriptionNow(sub.id, {
      queueMissing: true,
      fromLatest: true,
      backfillPages: 0,
      seedMessages: seed,
    });
    // 1950 - 900 = 1050 → 21 pages of gap budget, while the seeded scan still
    // queues the hit immediately and records a plain `scan` event.
    assert.equal(scan.seedMessages, 1);
    assert.equal(scan.skippedCatchup, true);
    assert.equal(scan.tasksCreated, 1, '搜索命中本轮立即建任务');
    assert.equal(scan.initialCatchupRemaining, 21, '缺口预算作为背景 catch-up');
    assert.equal(scan.initialCatchupFinished, false);
    // Seeded scan created tasks AND left a gap budget: resume decision must be
    // `started` (not `catching_up`), matching the user-visible "已经开始下载".
    const resumeFacts: WatchScanFacts = {
      mediaType: 'tv',
      varietyFormat: null,
      coverage: {
        have: 0,
        totalKnown: false,
        missingTotal: 1,
        downloadableMissingCount: 1,
        mode: 'episode',
        missingDates: [],
        archivedDates: [],
      },
      archivedCount: 0,
      latestTask: null,
      candidateStats: { matched: 1, needsReview: 0 },
    };
    assert.deepEqual(
      decideWatchStep({
        phase: 'resume',
        facts: resumeFacts,
        scanError: null,
        tasksCreated: scan.tasksCreated,
        catchupRemaining: scan.initialCatchupRemaining,
        retry: null,
      }),
      { kind: 'resume', action: 'started', retryTaskId: null },
    );
    assert.equal(allowSmallFiles(sub.id), 1, '缺口预算未结束前不清临时小文件豁免');
    assert.deepEqual(
      taskPaths(drama.id).map((row) => row.target_path),
      ['缺口剧 (2026)/Season 01/S01E02 - 2160p.mp4'],
    );
    let cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.latest_cursor, 'mid:1950');
    assert.equal(cursor.initial_catchup_remaining, 21);
    assert.equal(cursor.backfill_cursor, null);
    assert.equal(cursor.backfill_pages, 0);
    const firstEvent = getDb()
      .prepare(
        `SELECT message, data_json FROM events
          WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(sub.id)) as { message: string; data_json: string };
    assert.match(firstEvent.message, /搜索命中 1 条，跳过首建回补/);
    assert.doesNotMatch(firstEvent.message, /初始回补中|初始回补完成/);
    assert.equal(JSON.parse(firstEvent.data_json).discovery, 'search');

    // The next scheduler tick enters the bounded catch-up batch (5 pages),
    // suppresses new tasks while sweeping, and advances the budget.
    const beforeTickTasks = taskPaths(drama.id).length;
    const tick = await tickScheduler({ now: () => new Date(Date.now() + 10_000) });
    assert.equal(tick.errors, 0, JSON.stringify(tick));
    assert.equal(tick.tasksCreated, 0, '回补批量期间暂不建任务');
    cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.initial_catchup_remaining, 16, '21 - 5 pages');
    assert.equal(cursor.backfill_pages, 5);
    assert.equal(cursor.backfill_cursor, 'mid:1700');
    assert.equal(allowSmallFiles(sub.id), 1, '回补批量进行中仍保留临时小文件豁免');
    assert.equal(taskPaths(drama.id).length, beforeTickTasks);
    const catchUpEvent = getDb()
      .prepare(
        `SELECT message FROM events
          WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(sub.id)) as { message: string };
    assert.match(catchUpEvent.message, /初始回补中/);
    assert.ok(scanCalls >= 7, 'head + 5 backfill pages + next tick head');
  } finally {
    setAdapterForTests(originalAdapter);
    await t.close();
  }
});
