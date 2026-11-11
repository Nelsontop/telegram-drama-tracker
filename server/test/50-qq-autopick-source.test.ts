/**
 * Slice B — multi-source hits are auto-picked, never asked.
 *
 * Contract (docs/implementation/qq-push-autopick-plan.md §3, §4.3):
 *  1. 3 vs 2 matched episodes → `done`, subscription on the 3-episode channel,
 *     no 「选 1」/`awaiting_source_choice`;
 *  2. same coverage → the higher quality wins (2160p over 1080p);
 *  3. a legacy `awaiting_source_choice` command still works through 「选 N」;
 *  5. a matched candidate always wins over below-floor hits: the source is
 *     auto-picked and no size-floor question is asked (interaction with C).
 *
 * Everything runs against the mock Telegram adapter + fake QQ transport.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createDrama, getSubscriptionForDrama, listDramas } from '../src/services/catalog.ts';
import { resetQqLlmForTests } from '../src/services/qq/llm.ts';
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
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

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
  const handlers = new Set<QqMessageHandler>();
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

let messageCounter = 0;

function nextMessage(text: string): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-autopick',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `autopick-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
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

interface EpisodeSpec {
  channelKey: string;
  channelTitle: string;
  episodes: Array<{ episode: number; quality: string; sizeBytes?: number }>;
}

function buildFixtures(specs: EpisodeSpec[]) {
  const messages: Record<
    string,
    Array<{
      messageKey: string;
      text: string;
      attachments: Array<{ attachmentKey: string; fileName: string; content: Buffer }>;
    }>
  > = {};
  for (const spec of specs) {
    messages[spec.channelKey] = spec.episodes.map((episode) => ({
      messageKey: `${spec.channelKey}-${episode.episode}`,
      text: `测试剧 第${episode.episode}集 ${episode.quality}`,
      attachments: [
        {
          attachmentKey: `${spec.channelKey}-${episode.episode}-att`,
          fileName: `${spec.channelKey}-${episode.episode}.mp4`,
          content: makeMp4({
            episode: episode.episode,
            paddingBytes: episode.sizeBytes ?? 4096 + episode.episode * 16,
          }),
        },
      ],
    }));
  }
  return {
    channels: specs.map((spec) => ({
      channelKey: spec.channelKey,
      title: spec.channelTitle,
      username: `@${spec.channelKey}`,
      accessible: true,
    })),
    messages,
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

async function createScene(
  specs: EpisodeSpec[],
  options: { minDownloadSizeMb?: number } = {},
): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: true,
    qqRateLimitPerUserPerMinute: 50,
    qqRateLimitPerGroupPerMinute: 50,
    // Synthetic fixtures are a few KB; keep the floor disabled unless the test
    // explicitly exercises the size-floor path.
    minDownloadSizeMb: options.minDownloadSizeMb ?? 0,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, buildFixtures(specs));
  const sourceIds: Record<string, number> = {};
  for (const spec of specs) {
    sourceIds[spec.channelKey] = insertSource(spec.channelKey, spec.channelTitle);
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
    sourceIds,
    dispatch: (text) => dispatchMessage(nextMessage(text)),
    async close() {
      resetQqTransportForTests();
      resetQqLlmForTests();
      await t.close();
    },
  };
}

function latestWatchArgs(): Record<string, unknown> {
  const row = getDb()
    .prepare("SELECT args_json FROM qq_commands WHERE command = 'watch' ORDER BY id DESC LIMIT 1")
    .get() as { args_json: string } | undefined;
  return row ? (JSON.parse(row.args_json) as Record<string, unknown>) : {};
}

/* ------------------------------------------------------------------ */
/* 1. 3 vs 2 → coverage wins, no question                             */
/* ------------------------------------------------------------------ */

test('autopick: 3 vs 2 matched episodes → 3-episode channel, no 选 N', async () => {
  const scene = await createScene([
    {
      channelKey: 'channel-a',
      channelTitle: '频道A',
      episodes: [
        { episode: 1, quality: '2160p' },
        { episode: 2, quality: '2160p' },
        { episode: 3, quality: '2160p' },
      ],
    },
    {
      channelKey: 'channel-b',
      channelTitle: '频道B',
      episodes: [
        { episode: 1, quality: '2160p' },
        { episode: 2, quality: '2160p' },
      ],
    },
  ]);
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const replyText = result.replies.join('\n');
    assert.match(replyText, /《测试剧》找到了/);
    assert.doesNotMatch(replyText, /有多个频道都有|回复：选 1/);
    // User-visible wording stays plain (no channel names / hit counts).
    assert.doesNotMatch(replyText, /频道A|频道B|命中/);

    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-a']);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM qq_commands WHERE state = 'awaiting_source_choice'"),
      0,
    );
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?", drama.id),
      3,
    );

    const args = latestWatchArgs();
    assert.equal(args.autoPickedSource, true);
    assert.equal(args.consideredSources, 2);
    assert.equal(args.sourceId, scene.sourceIds['channel-a']);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. same coverage → quality decides                                 */
/* ------------------------------------------------------------------ */

test('autopick: equal coverage → 2160p channel beats 1080p', async () => {
  const scene = await createScene([
    {
      channelKey: 'channel-hd',
      channelTitle: '高清频道',
      episodes: [
        { episode: 1, quality: '1080p' },
        { episode: 2, quality: '1080p' },
      ],
    },
    {
      channelKey: 'channel-uhd',
      channelTitle: '超清频道',
      episodes: [
        { episode: 1, quality: '2160p' },
        { episode: 2, quality: '2160p' },
      ],
    },
  ]);
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    assert.doesNotMatch(result.replies.join('\n'), /有多个频道都有|回复：选 1/);
    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-uhd']);
    const args = latestWatchArgs();
    assert.equal(args.autoPickedSource, true);
    assert.equal(args.consideredSources, 2);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. legacy pending awaiting_source_choice still works               */
/* ------------------------------------------------------------------ */

test('compat: a legacy awaiting_source_choice command completes through 选 N', async () => {
  const scene = await createScene([
    {
      channelKey: 'channel-a',
      channelTitle: '频道A',
      episodes: [{ episode: 1, quality: '2160p' }],
    },
    {
      channelKey: 'channel-b',
      channelTitle: '频道B',
      episodes: [
        { episode: 1, quality: '2160p' },
        { episode: 2, quality: '2160p' },
      ],
    },
  ]);
  try {
    const drama = createDrama({
      title: '测试剧',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    // Historical row: the old flow asked before creating the subscription, so the
    // drama exists but nothing else does.
    const now = nowIso();
    const inserted = getDb()
      .prepare(
        `INSERT INTO qq_commands
           (provider, group_openid, message_id, member_openid, member_role, raw_text,
            command, pending_kind, state, drama_id, reply_count, created_at, updated_at)
         VALUES ('official', 'group-autopick', 'legacy-source-choice', 'member-1', 'member',
                 '想看 测试剧', 'watch', 'source', 'awaiting_source_choice', ?, 1, ?, ?)`,
      )
      .run(drama.id, now, now);
    const pendingCommandId = Number(inserted.lastInsertRowid);
    const insertChoice = getDb().prepare(
      `INSERT INTO qq_command_choices
         (command_id, sort_order, kind, drama_id, title, source_id, matched_episodes,
          best_quality, quality_fallback)
       VALUES (?, ?, 'source', NULL, ?, ?, ?, '2160p', 0)`,
    );
    insertChoice.run(pendingCommandId, 0, '频道A', scene.sourceIds['channel-a'], 1);
    insertChoice.run(pendingCommandId, 1, '频道B', scene.sourceIds['channel-b'], 2);

    const chosen = await scene.dispatch('选 2');
    assert.equal(chosen.state, 'done', JSON.stringify(chosen));
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-b']);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?", drama.id),
      2,
    );
    const pending = getDb()
      .prepare("SELECT state FROM qq_commands WHERE message_id = 'legacy-source-choice'")
      .get() as { state: string };
    assert.equal(pending.state, 'chosen');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. matched + below-floor hits → no size question                   */
/* ------------------------------------------------------------------ */

test('interaction: matched candidate wins over size-blocked hits, no question', async () => {
  const scene = await createScene(
    [
      {
        channelKey: 'channel-big',
        channelTitle: '大文件频道',
        episodes: [{ episode: 1, quality: '2160p', sizeBytes: 2 * 1024 * 1024 }],
      },
      {
        channelKey: 'channel-small',
        channelTitle: '小文件频道',
        episodes: [
          { episode: 1, quality: '2160p', sizeBytes: 4096 },
          { episode: 2, quality: '2160p', sizeBytes: 4096 },
        ],
      },
    ],
    { minDownloadSizeMb: 1 },
  );
  try {
    const result = await scene.dispatch('想看 测试剧');
    assert.equal(result.state, 'done', JSON.stringify(result));
    const replyText = result.replies.join('\n');
    assert.doesNotMatch(replyText, /回复「接受」或「取消」/);
    assert.doesNotMatch(replyText, /低于当前/);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM qq_commands WHERE state = 'awaiting_size_accept'"),
      0,
    );

    const drama = listDramas()[0]!;
    const subscription = getSubscriptionForDrama(drama.id);
    assert.equal(subscription?.sourceId, scene.sourceIds['channel-big']);
    assert.equal(subscription?.allowSmallFiles, false);
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?", drama.id),
      1,
    );
  } finally {
    await scene.close();
  }
});
