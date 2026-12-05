/**
 * Slice 4 — search-first seeds the subscription (docs/implementation/search-first-bind-plan.md).
 *
 * Covers:
 *  - deep-history drama: the episodes are only findable by keyword search (the
 *    latest pages do not contain them); the QQ watch queues every task right
 *    away and skips the 100-page first-creation catch-up;
 *  - `seedSubscriptionBackfill` anchors the hourly backfill at the oldest numeric
 *    search hit (and ignores non-numeric keys);
 *  - the scheduler accepts a direct `seedMessages` seed: candidates + tasks in
 *    the same scan, `initialCatchupRemaining = 0`, `skippedCatchup = true`, and
 *    the scheduler event carries `discovery: 'search'`.
 *
 * Everything runs against the mock Telegram adapter + a fake QQ transport; no
 * real Telegram/QQ/LLM access.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  createDrama,
  getSubscriptionForDrama,
  listDramas,
  saveSubscription,
} from '../src/services/catalog.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFetch,
} from '../src/services/qq/llm.ts';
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
import { scanSubscriptionNow, seedSubscriptionBackfill } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';
import type { WebMessage } from '../src/adapters/types.ts';

const CHANNEL_KEY = 'deep-channel';

interface SentMessage {
  kind: 'passive' | 'active';
  groupOpenId: string;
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
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', groupOpenId: target.groupOpenId, text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface FixtureMessage {
  messageKey: string;
  text: string;
  fileName: string;
  content: Buffer;
}

interface FixtureSpec {
  messages: FixtureMessage[];
}

function video(episode: number): Buffer {
  return makeMp4({ episode, paddingBytes: 4096 + episode * 16 });
}

/**
 * Three pages (50 messages each, newest first). The latest two pages are pure
 * chatter: the only way to find the 6 old episodes is the keyword search.
 * The search-hit message ids are numeric so the backfill can be anchored:
 * 1101 (oldest, episode 1) … 1106 (newest hit, episode 6).
 */
function deepHistoryFixtures(title: string): FixtureSpec {
  const messages: FixtureMessage[] = [];
  for (let index = 0; index < 100; index += 1) {
    messages.push({
      messageKey: `chatter-${index}`,
      text: `日常闲聊 ${index}`,
      fileName: `chat-${index}.mp4`,
      content: video(1),
    });
  }
  for (const episode of [6, 5, 4, 3, 2, 1]) {
    messages.push({
      messageKey: String(1100 + episode),
      text: `${title} 第${episode}集 2160p`,
      fileName: `old-ep${String(episode).padStart(2, '0')}.mp4`,
      content: video(episode),
    });
  }
  return { messages };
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
  sourceId: number;
  dispatch(text: string): Promise<DispatchResult>;
  close(): Promise<void>;
}

let messageCounter = 0;

function nextMessage(text: string): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-main',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `seed-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
  };
}

function insertSource(): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '深历史频道', NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, now, now);
  return Number(result.lastInsertRowid);
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

async function createScene(fixtures: FixtureSpec): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqLlmEnabled: false,
    qqRateLimitPerUserPerMinute: 5,
    qqRateLimitPerGroupPerMinute: 20,
    // Synthetic MP4 fixtures are a few KB; the production floor would reject them.
    minDownloadSizeMb: 0,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, {
    channels: [
      { channelKey: CHANNEL_KEY, title: '深历史频道', username: '@deep', accessible: true },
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
              'SELECT state, intent_kind, final_reply_text FROM qq_commands WHERE id = ?',
            )
            .get(dispatched.commandId) as
            | { state: string | null; intent_kind: string | null; final_reply_text: string | null }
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
    sourceId,
    dispatch: (text) => dispatchMessage(nextMessage(text)),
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

function taskEpisodes(dramaId: number): number[] {
  const rows = getDb()
    .prepare(
      `SELECT e.episode_number AS ep FROM download_tasks t
         JOIN episodes e ON e.id = t.episode_id
        WHERE t.drama_id = ? ORDER BY ep ASC`,
    )
    .all(dramaId) as Array<{ ep: number }>;
  return rows.map((row) => Number(row.ep));
}

function lastSchedulerEvent(subscriptionId: number): { message: string; data_json: string } {
  const row = getDb()
    .prepare(
      `SELECT message, data_json FROM events
        WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(String(subscriptionId)) as { message: string; data_json: string } | undefined;
  assert.ok(row, 'a scheduler event must exist');
  return row;
}

/* ------------------------------------------------- deep-history QQ watch */

test('深历史老剧：搜索命中直接下载，跳过 100 页首建回补，回补位锚定最老命中', async () => {
  const scene = await createScene(deepHistoryFixtures('老剧'));
  try {
    const result = await scene.dispatch('想看 老剧');
    assert.equal(result.state, 'done', JSON.stringify(result));

    const drama = listDramas().find((item) => item.title === '老剧');
    assert.ok(drama, 'search hit must create the drama');
    assert.equal(
      count('SELECT COUNT(*) AS n FROM subscriptions WHERE drama_id = ?', drama.id),
      1,
      'search hit must create the subscription',
    );
    const text = result.replies.join('\n');
    assert.match(text, /《老剧》找到了，已经开始下载/);
    assert.doesNotMatch(text, /正在回补|回补更早/);

    assert.deepEqual(taskEpisodes(drama.id), [1, 2, 3, 4, 5, 6], 'all search hits must be queued');
    assert.ok(
      count('SELECT COUNT(*) AS n FROM download_tasks') >= 6,
      'at least one task per found episode',
    );

    const subscription = getDb()
      .prepare('SELECT id FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { id: number };
    const cursor = cursorRow(subscription.id);
    assert.ok(cursor, 'cursor row must exist');
    assert.equal(cursor.initial_catchup_remaining, 0, 'search hit skips the 100-page catch-up');

    // Backfill anchored at the oldest numeric hit (episode 1 = 1101).
    assert.equal(cursor.backfill_pages, 1);
    // 游标值带方言前缀（mock = `off:`），位置本身仍是那一页的起点。
    assert.equal(cursor.backfill_cursor, 'off:1101');
    assert.equal(cursor.backfill_done, 0, 'older history is still swept hourly');

    const event = lastSchedulerEvent(subscription.id);
    assert.match(event.message, /搜索命中 6 条，跳过首建回补/);
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.equal(data.discovery, 'search');
    assert.equal(data.seedMessages, 6);
    assert.equal(data.skippedCatchup, true);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- backfill seed helper */

test('seedSubscriptionBackfill：只接受数字 mid，写入 backfill_pages=1 / backfill_done=0', async () => {
  const scene = await createScene({ messages: [] });
  try {
    const now = nowIso();
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('锚定剧', 2026, NULL, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const sub = saveSubscription(dramaId, {
      sourceId: scene.sourceId,
      include: ['锚定剧'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });

    // Nothing to anchor: no row is created for a missing/non-numeric cursor.
    seedSubscriptionBackfill(sub.id, null);
    seedSubscriptionBackfill(sub.id, 'not-a-mid');
    assert.equal(cursorRow(sub.id), undefined, 'non-numeric cursor must not create a row');

    seedSubscriptionBackfill(sub.id, '1101');
    let cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.backfill_cursor, 'off:1101');
    assert.equal(cursor.backfill_pages, 1);
    assert.equal(cursor.backfill_done, 0);
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.latest_cursor, null);

    // Re-seeding replaces the anchor (trimmed numeric value).
    seedSubscriptionBackfill(sub.id, ' 900 ');
    cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.backfill_cursor, 'off:900');
    assert.equal(cursor.backfill_pages, 1);
    assert.equal(cursor.backfill_done, 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- scheduler direct seed */

function seededMessage(episode: number, title: string): WebMessage {
  return {
    messageKey: String(5000 + episode),
    link: `https://t.me/${CHANNEL_KEY}/${5000 + episode}`,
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

test('调度器直连 seed：同轮建候选+任务，remaining=0、skippedCatchup=true、事件 discovery=search', async () => {
  const scene = await createScene(deepHistoryFixtures('新剧'));
  try {
    const now = nowIso();
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('新剧', 2026, NULL, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const sub = saveSubscription(dramaId, {
      sourceId: scene.sourceId,
      include: ['新剧'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    const seed = [seededMessage(1, '新剧'), seededMessage(2, '新剧')];

    const scan = await scanSubscriptionNow(sub.id, {
      queueMissing: true,
      fromLatest: true,
      backfillPages: 0,
      seedMessages: seed,
    });
    assert.equal(scan.seedMessages, 2);
    assert.equal(scan.skippedCatchup, true);
    assert.equal(scan.initialCatchupRemaining, 0, 'the 100-page catch-up is skipped');
    assert.equal(scan.tasksCreated, 2);
    assert.deepEqual(taskEpisodes(dramaId), [1, 2]);
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched'",
        sub.id,
      ),
      2,
      'seed messages are ingested with the existing matcher',
    );

    const cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.initial_catchup_remaining, 0);
    // The direct caller seeds through `seedSubscriptionBackfill`; without it the
    // cursor row is a plain first scan (no forced backfill anchor).
    assert.equal(cursor.backfill_pages, 0);

    const event = lastSchedulerEvent(sub.id);
    assert.match(event.message, /搜索命中 2 条，跳过首建回补/);
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.equal(data.discovery, 'search');
    assert.equal(data.seedMessages, 2);
    assert.equal(data.skippedCatchup, true);
    assert.equal(data.initialCatchupFinished, true);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------- translation-only search hit */

/**
 * Fake QQ LLM that answers by *role*: intent classification, title translation
 * and reply composition share one fetch but use different system prompts. The
 * reply call returns an empty body so the deterministic template is used.
 */
function installScriptedLlm(translationKeyword: string): { calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: QqLlmFetch = async (_url, init) => {
    let system = '';
    try {
      const body = JSON.parse(init.body) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      system = body.messages?.find((message) => message.role === 'system')?.content ?? '';
    } catch {
      /* the fake only needs the system prompt */
    }
    calls.push(system.slice(0, 16));
    let content = '';
    if (system.includes('指令分类器')) {
      content = JSON.stringify({ intent: 'watch', title: '中文剧名' });
    } else if (system.includes('片名检索助手')) {
      content = JSON.stringify({ keywords: [translationKeyword] });
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
    };
  };
  setQqLlmFetchForTests(fetchImpl);
  return { calls };
}

test('翻译命中：译名写入剧集别名与订阅包含词，seed 立即可下载（标题门禁通过）', async () => {
  // Only the translated/original title identifies the post: the Chinese title
  // appears nowhere in the message, so the scheduler's title gate needs the
  // persisted alias to accept the seed.
  const scene = await createScene({
    messages: [
      {
        messageKey: '7001',
        text: 'Old Drama 第1集 2160p',
        fileName: 'old-1.mp4',
        content: video(1),
      },
    ],
  });
  try {
    updateSettings({
      qqLlmEnabled: true,
      qqLlmBaseUrl: 'https://api.deepseek.com/v1',
      qqLlmModel: 'deepseek-chat',
      qqLlmTimeoutMs: 6000,
    });
    saveQqLlmApiKey('test-key');
    const llm = installScriptedLlm('Old Drama');
    resetTitleTranslationCacheForTests();

    const result = await scene.dispatch('想看 中文剧名');
    assert.equal(result.state, 'done', JSON.stringify(result));

    const drama = listDramas().find((item) => item.title === '中文剧名');
    assert.ok(drama, 'the translated hit must create the drama');
    const aliases = (
      getDb()
        .prepare('SELECT alias FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order')
        .all(drama.id) as { alias: string }[]
    ).map((row) => row.alias);
    assert.ok(aliases.includes('Old Drama'), `aliases must contain the translation: ${JSON.stringify(aliases)}`);

    const aliasEvent = getDb()
      .prepare(
        `SELECT message, data_json FROM events
          WHERE category = 'qq' AND ref_type = 'drama' AND ref_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(drama.id)) as { message: string; data_json: string } | undefined;
    assert.ok(aliasEvent, 'alias persistence must be audited');
    assert.equal(aliasEvent.message, '已补充剧集搜索别名');
    assert.deepEqual(JSON.parse(aliasEvent.data_json).aliases, ['Old Drama']);

    const subscription = getSubscriptionForDrama(drama.id);
    assert.ok(subscription, 'subscription must exist');
    assert.ok(
      subscription.include.includes('Old Drama'),
      `include must carry the matched keyword: ${JSON.stringify(subscription.include)}`,
    );

    // The seed passed the title gate: matched candidate + one task, no catch-up.
    assert.ok(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND verdict = 'matched'",
        drama.id,
      ) >= 1,
      'seed must be ingested as a matched candidate',
    );
    assert.deepEqual(taskEpisodes(drama.id), [1]);
    const text = result.replies.join('\n');
    assert.match(text, /《中文剧名》找到了，已经开始下载/);
    assert.doesNotMatch(text, /正在回补|回补更早/);
    assert.ok(
      llm.calls.some((call) => call.includes('片名检索助手')),
      'the translation call must have happened',
    );
  } finally {
    await scene.close();
  }
});

test('已有订阅回补中：译名搜索重绑同样写入别名/包含词并立即建任务', async () => {
  const scene = await createScene({
    messages: [
      {
        messageKey: '7101',
        text: 'Old Drama 第1集 2160p',
        fileName: 'old-1.mp4',
        content: video(1),
      },
    ],
  });
  try {
    updateSettings({
      qqLlmEnabled: true,
      qqLlmBaseUrl: 'https://api.deepseek.com/v1',
      qqLlmModel: 'deepseek-chat',
      qqLlmTimeoutMs: 6000,
    });
    saveQqLlmApiKey('test-key');
    installScriptedLlm('Old Drama');
    resetTitleTranslationCacheForTests();

    // Existing subscription whose 100-page catch-up is still pending and whose
    // drama only knows the Chinese title.
    const drama = createDrama({
      title: '中文剧名',
      aliases: ['中文剧名'],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const sub = saveSubscription(drama.id, {
      sourceId: scene.sourceId,
      include: ['中文剧名'],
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
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, initial_catchup_remaining,
            created_at, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, 0, 0, 100, ?, ?)`,
      )
      .run(sub.id, stamp, stamp);

    const result = await scene.dispatch('想看 中文剧名');
    assert.equal(result.state, 'done', JSON.stringify(result));

    const aliases = (
      getDb()
        .prepare('SELECT alias FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order')
        .all(drama.id) as { alias: string }[]
    ).map((row) => row.alias);
    assert.ok(
      aliases.includes('Old Drama'),
      `aliases must contain the translation: ${JSON.stringify(aliases)}`,
    );
    const updated = getSubscriptionForDrama(drama.id);
    assert.ok(updated);
    assert.ok(
      updated.include.includes('Old Drama'),
      `include must merge the matched keyword: ${JSON.stringify(updated.include)}`,
    );
    assert.deepEqual(taskEpisodes(drama.id), [1]);
    const cursor = cursorRow(sub.id);
    assert.ok(cursor);
    assert.equal(cursor.initial_catchup_remaining, 0, 'the search hit skips the pending catch-up');
    assert.equal(cursor.backfill_cursor, 'off:7101');
    const text = result.replies.join('\n');
    assert.match(text, /《中文剧名》找到了，已经开始下载/);
    assert.doesNotMatch(text, /正在回补|回补更早/);
  } finally {
    await scene.close();
  }
});
