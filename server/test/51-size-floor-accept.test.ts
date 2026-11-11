/**
 * Slice C — size-floor question + temporary bypass.
 *
 * Contract (docs/implementation/qq-push-autopick-plan.md §4, §4.3 #4/#6):
 *  - the matcher marks size-floor exclusions with `blockedBy: 'size'` (the title
 *    gate already passed), and qq/bind aggregates those hits;
 *  - QQ discovery with *only* below-floor matches asks instead of saying "not
 *    found" and creates NO drama/subscription/task before acceptance;
 *  - 接受 creates the drama + subscription with `allowSmallFiles=true` and
 *    `qualityPref=null`, seeds the discovered messages (a task is queued even
 *    when the post is outside the initial catch-up window) and the scheduler
 *    restores the global floor once the catch-up batch is queued;
 *  - 取消 has no side effects; decline wins over accept prefixes.
 *
 * Run: node --test --test-concurrency=1 server/test/51-size-floor-accept.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { matchMessage, type MatchContext } from '../src/services/matcher.ts';
import { createDrama } from '../src/services/catalog.ts';
import { bindSourceForDrama } from '../src/services/qq/bind.ts';
import { resetQqLlmForTests } from '../src/services/qq/llm.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
} from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { buildMatchContext, type SubscriptionRow } from '../src/services/scheduler.ts';
import { pickBestCandidate, pickMovieCandidate } from '../src/services/queueing.ts';
import type { DramaRow } from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

const TITLE = '破冰行动';
const CHANNEL_KEY = 'ice-channel';
/** Well below the 1 MiB test floor; the synthetic fixture is only a few KB. */
const SMALL_FILE_BYTES = 4096;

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
    groupOpenId: 'group-size',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `size-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
  };
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function insertSource(): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '破冰频道', NULL, 'healthy', NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, now, now).lastInsertRowid,
  );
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

interface SceneOptions {
  /** Total history messages (default: the single below-floor episode). */
  messageCount?: number;
  /** Index of the below-floor episode message in the history array. */
  episodeIndex?: number;
  episodeMessageKey?: string;
  /** Attachment size of the below-floor episode. */
  sizeBytes?: number;
}

function channelMessages(options: SceneOptions = {}): Array<{
  messageKey: string;
  text: string;
  postedAt?: string;
  attachments?: Array<{
    attachmentKey: string;
    fileName: string;
    content: Buffer;
  }>;
}> {
  const messageCount = options.messageCount ?? 1;
  const episodeIndex = options.episodeIndex ?? 0;
  const episodeMessageKey = options.episodeMessageKey ?? 'ice-46';
  const sizeBytes = options.sizeBytes ?? SMALL_FILE_BYTES;
  const messages: Array<{
    messageKey: string;
    text: string;
    postedAt?: string;
    attachments?: Array<{ attachmentKey: string; fileName: string; content: Buffer }>;
  }> = [];
  for (let index = 0; index < messageCount; index += 1) {
    if (index === episodeIndex) {
      messages.push({
        messageKey: episodeMessageKey,
        text: '破冰行动 第46集 1080p',
        postedAt: '2024-02-01T00:00:00.000Z',
        attachments: [
          {
            attachmentKey: `${episodeMessageKey}-att`,
            fileName: '46.mp4',
            content: makeMp4({ episode: 46, paddingBytes: sizeBytes }),
          },
        ],
      });
      continue;
    }
    messages.push({ messageKey: `chat-${index}`, text: `日常闲聊 ${index}` });
  }
  return messages;
}

async function createScene(options: SceneOptions = {}): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  // The synthetic MP4 fixtures are a few KB; a 1 MiB floor makes them "below the
  // floor" while keeping the prompt wording realistic.
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: true,
    qqRateLimitPerUserPerMinute: 50,
    qqRateLimitPerGroupPerMinute: 50,
    minDownloadSizeMb: 1,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '破冰频道', username: `@${CHANNEL_KEY}` }],
    messages: {
      [CHANNEL_KEY]: channelMessages(options),
    },
  });
  const sourceId = insertSource();
  const previousWait = process.env.QQ_METADATA_WAIT_MS;
  // Acceptance creates a drama; never wait for disabled metadata in tests.
  process.env.QQ_METADATA_WAIT_MS = '0';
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
      if (previousWait === undefined) delete process.env.QQ_METADATA_WAIT_MS;
      else process.env.QQ_METADATA_WAIT_MS = previousWait;
      resetQqWorkflowStateForTests();
      resetQqTransportForTests();
      resetQqLlmForTests();
      await t.close();
    },
  };
}

function latestCommand(): Record<string, unknown> {
  return getDb()
    .prepare('SELECT * FROM qq_commands ORDER BY id DESC LIMIT 1')
    .get() as Record<string, unknown>;
}

function pendingSizeCommand(): Record<string, unknown> | undefined {
  return getDb()
    .prepare(
      "SELECT * FROM qq_commands WHERE state = 'awaiting_size_accept' ORDER BY id DESC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
}

/** `args` of a command as `/api/qq/messages` rebuilds it from columns/tables. */
async function apiCommandArgs(
  scene: Scene,
  commandId: number,
): Promise<Record<string, unknown>> {
  if (!scene.t.client.authenticated) {
    const login = await scene.t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));
  }
  const response = await scene.t.client.get('/api/qq/messages?limit=50');
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const body = response.body as {
    commands: Array<{ id: number; args: Record<string, unknown> }>;
  };
  const command = body.commands.find((item) => item.id === commandId);
  assert.ok(command, `command ${commandId} must be listed`);
  return command.args;
}

/* ------------------------------------------------------------------ */
/* matcher: blockedBy                                                 */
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
    mediaType: 'tv',
    minFileSizeBytes: 0,
    ...overrides,
  };
}

function decisionFor(
  text: string,
  fileName: string,
  sizeBytes: number,
  floorBytes = 0,
) {
  return matchMessage(
    matchContext({ minFileSizeBytes: floorBytes }),
    { messageKey: 'm1', link: null, text, attachments: [] },
    { attachmentKey: 'a1', fileName, sizeBytes },
  );
}

test('matcher: size-floor exclusion carries blockedBy=size only after the title gate', () => {
  const blocked = decisionFor('破冰行动 第46集 1080p', '46.mp4', SMALL_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(blocked.verdict, 'excluded');
  assert.equal(blocked.blockedBy, 'size');
  assert.equal(blocked.episodeNumber, 46);
  assert.equal(blocked.quality, '1080p');
  assert.match(blocked.reason, /小于最小下载限制/);

  // Another drama's episode is excluded by the keyword/title gate, never as
  // "below the floor" (the floor only runs after the gates).
  const otherDrama = decisionFor('别的剧 第46集 1080p', '46.mp4', SMALL_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(otherDrama.verdict, 'excluded');
  assert.equal(otherDrama.blockedBy, undefined);
  assert.match(otherDrama.reason, /未命中包含词|未匹配到剧名/);

  const matched = decisionFor('破冰行动 第46集 1080p', '46.mp4', SMALL_FILE_BYTES);
  assert.equal(matched.verdict, 'matched', matched.reason);
  assert.equal(matched.blockedBy, undefined);
});

/* ------------------------------------------------------------------ */
/* discovery: ask, create nothing                                     */
/* ------------------------------------------------------------------ */

test('discovery: only below-floor episodes → bind.sizeBlocked + prompt, no drama', async () => {
  const scene = await createScene();
  try {
    const bind = await bindSourceForDrama({
      dramaTitle: TITLE,
      aliases: [],
      totalEpisodes: null,
      defaultSourceId: null,
      preferredQuality: '2160p',
      mediaType: 'unknown',
    });
    assert.equal(bind.status, 'no_match', JSON.stringify(bind.candidates));
    assert.equal(bind.matchedEpisodes, 0);
    assert.ok(bind.sizeBlocked.length > 0, 'bind.sizeBlocked must be non-empty');
    assert.equal(bind.sizeBlocked[0]?.episode, 46);
    assert.equal(bind.sizeBlocked[0]?.season, 1);
    assert.equal(
      bind.sizeBlockedMessages.length,
      1,
      'bind.sizeBlockedMessages must carry the discovered message for seeding',
    );
    assert.equal(bind.sizeBlockedMessages[0]?.messageKey, 'ice-46');

    const result = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(result.kind, 'watch');
    assert.equal(result.state, 'awaiting_size_accept', JSON.stringify(result));
    const text = result.replies.join('\n');
    assert.match(text, /《破冰行动》找到了 1 集/);
    assert.match(text, /低于当前 1MB 下载下限/);
    assert.match(text, /回复「接受」或「取消」/);
    assert.doesNotMatch(text, /没找到/);

    const pending = pendingSizeCommand();
    assert.ok(pending, 'the watch command must wait for acceptance');
    const args = (await apiCommandArgs(scene, Number(pending.id))) as unknown as {
      kind: string;
      title: string;
      sourceId: number;
      dramaId: number | null;
      episodes: Array<{ season: number; episode: number; fileName: string }>;
      messages: Array<{
        messageKey: string;
        text: string;
        attachments: Array<{ attachmentKey: string; fileName: string; sizeBytes: number | null }>;
      }>;
    };
    assert.equal(args.kind, 'size_accept');
    assert.equal(args.title, TITLE);
    assert.equal(args.sourceId, scene.sourceId);
    assert.equal(args.dramaId, null);
    assert.deepEqual(
      args.episodes.map((episode) => [episode.season, episode.episode, episode.fileName]),
      [[1, 46, '46.mp4']],
    );
    assert.equal(args.messages.length, 1, 'pending args must carry seed messages');
    assert.equal(args.messages[0]?.messageKey, 'ice-46');
    assert.equal(args.messages[0]?.attachments[0]?.fileName, '46.mp4');

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 0, 'no drama before acceptance');
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* accept: temporary bypass, seeded task, reset                       */
/* ------------------------------------------------------------------ */

test('accept: creates drama/subscription(allowSmallFiles), seeds + downloads, then resets', async () => {
  const scene = await createScene();
  try {
    const asked = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(asked.state, 'awaiting_size_accept', JSON.stringify(asked));
    const pendingBefore = pendingSizeCommand();
    assert.ok(pendingBefore);

    // The raw accept reply is handled before normal parsing/LLM.
    const accepted = await scene.dispatch('接受');
    assert.equal(accepted.kind, 'unknown');
    assert.match(accepted.replies.join('\n'), /好的，已接受小文件，正在为你回补\/下载《破冰行动》…/);

    const drama = getDb()
      .prepare('SELECT id, title FROM dramas WHERE title = ?')
      .get(TITLE) as { id: number; title: string } | undefined;
    assert.ok(drama, 'accept must create the drama');
    const subscription = getDb()
      .prepare(
        'SELECT id, quality_pref, allow_small_files, next_run_at FROM subscriptions WHERE drama_id = ?',
      )
      .get(drama.id) as
      | { id: number; quality_pref: string | null; allow_small_files: number; next_run_at: string }
      | undefined;
    assert.ok(subscription, 'accept must create the subscription');
    assert.equal(subscription.allow_small_files, 1);
    assert.equal(subscription.quality_pref, null);
    assert.ok(Date.parse(subscription.next_run_at) <= Date.now(), 'immediate scan requested');

    const pendingAfter = getDb()
      .prepare('SELECT * FROM qq_commands WHERE id = ?')
      .get(Number(pendingBefore.id)) as Record<string, unknown>;
    assert.equal(pendingAfter.state, 'done');
    assert.equal(Number(pendingAfter.drama_id), drama.id);
    assert.equal(Number(pendingAfter.subscription_id), subscription.id);
    const acceptCommand = latestCommand();
    assert.equal(acceptCommand.command, 'accept');
    assert.equal(acceptCommand.state, 'done');

    // Discovery messages are seeded immediately: the task exists before any
    // scheduler tick (the catch-up window would not cover them in general).
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?", drama.id),
      1,
      'accept must queue the discovered episode right away',
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND episode_number = 46 AND verdict = 'matched'",
        drama.id,
      ),
      1,
    );

    // First scheduler scan finishes the initial catch-up for a one-page channel
    // and restores the global floor.
    const tick = await scene.t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200, JSON.stringify(tick.body));
    const after = getDb()
      .prepare('SELECT allow_small_files FROM subscriptions WHERE id = ?')
      .get(subscription.id) as { allow_small_files: number };
    assert.equal(after.allow_small_files, 0, 'bypass resets after the catch-up batch');
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?", drama.id),
      1,
      'the seeded task is not duplicated by the catch-up scan',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* accept: seed works beyond the initial catch-up window              */
/* ------------------------------------------------------------------ */

test('accept seeds deep-history discovery (outside the catch-up window)', async () => {
  const previousCatchupPages = process.env.INITIAL_CATCHUP_PAGES;
  process.env.INITIAL_CATCHUP_PAGES = '1';
  // 120 messages: the 2024 post sits on the third history page (index 110), so a
  // 1-page initial catch-up can never reach it. Only the stored discovery message
  // can produce the task.
  const scene = await createScene({
    messageCount: 120,
    episodeIndex: 110,
    episodeMessageKey: 'ice-old-46',
  });
  try {
    const asked = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(asked.state, 'awaiting_size_accept', JSON.stringify(asked));
    const pending = pendingSizeCommand();
    assert.ok(pending);
    const pendingArgs = (await apiCommandArgs(scene, Number(pending.id))) as unknown as {
      messages: Array<{ messageKey: string }>;
    };
    assert.equal(pendingArgs.messages.length, 1);
    assert.equal(pendingArgs.messages[0]?.messageKey, 'ice-old-46');

    const accepted = await scene.dispatch('接受');
    assert.match(
      accepted.replies.join('\n'),
      /好的，已接受小文件，正在为你回补\/下载《破冰行动》…/,
    );

    const drama = getDb()
      .prepare('SELECT id FROM dramas WHERE title = ?')
      .get(TITLE) as { id: number } | undefined;
    assert.ok(drama, 'accept must create the drama');
    const subscription = getDb()
      .prepare('SELECT id, source_id, allow_small_files FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as
      | { id: number; source_id: number; allow_small_files: number }
      | undefined;
    assert.ok(subscription);
    assert.equal(subscription.source_id, scene.sourceId);
    assert.equal(subscription.allow_small_files, 1);

    const seededTasks = getDb()
      .prepare(
        `SELECT t.id AS task_id, c.message_key, c.attachment_name, c.source_id, c.verdict
           FROM download_tasks t JOIN candidates c ON c.id = t.candidate_id
          WHERE t.drama_id = ?`,
      )
      .all(drama.id) as Array<{
      task_id: number;
      message_key: string;
      attachment_name: string;
      source_id: number;
      verdict: string;
    }>;
    assert.equal(seededTasks.length, 1, 'seed must queue the discovered episode immediately');
    assert.equal(seededTasks[0]?.message_key, 'ice-old-46');
    assert.equal(seededTasks[0]?.attachment_name, '46.mp4');
    assert.equal(seededTasks[0]?.source_id, scene.sourceId);
    assert.equal(seededTasks[0]?.verdict, 'matched');

    // A tick finishes the 1-page catch-up; it must not duplicate the seeded task.
    const tick = await scene.t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200, JSON.stringify(tick.body));
    const tasksAfter = getDb()
      .prepare(
        `SELECT t.id AS task_id, c.message_key
           FROM download_tasks t JOIN candidates c ON c.id = t.candidate_id
          WHERE t.drama_id = ?`,
      )
      .all(drama.id) as Array<{ task_id: number; message_key: string }>;
    assert.equal(tasksAfter.length, 1);
    assert.equal(tasksAfter[0]?.task_id, seededTasks[0]?.task_id);
    assert.equal(tasksAfter[0]?.message_key, 'ice-old-46');
    const after = getDb()
      .prepare('SELECT allow_small_files FROM subscriptions WHERE id = ?')
      .get(subscription.id) as { allow_small_files: number };
    assert.equal(after.allow_small_files, 0, 'catch-up completion still resets the bypass');
  } finally {
    if (previousCatchupPages === undefined) delete process.env.INITIAL_CATCHUP_PAGES;
    else process.env.INITIAL_CATCHUP_PAGES = previousCatchupPages;
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* accept for an existing drama (continueWatch path)                  */
/* ------------------------------------------------------------------ */

test('accept reuses an existing drama instead of creating a duplicate', async () => {
  const scene = await createScene();
  try {
    const drama = createDrama({
      title: TITLE,
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });

    const asked = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(asked.state, 'awaiting_size_accept', JSON.stringify(asked));
    const pending = pendingSizeCommand();
    assert.ok(pending);
    const args = (await apiCommandArgs(scene, Number(pending.id))) as unknown as {
      dramaId: number | null;
    };
    assert.equal(args.dramaId, drama.id, 'the question must remember the existing drama');

    const accepted = await scene.dispatch('接受');
    assert.match(accepted.replies.join('\n'), /好的，已接受小文件/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1, 'no duplicate drama');
    const subscription = getDb()
      .prepare('SELECT id, allow_small_files FROM subscriptions WHERE drama_id = ?')
      .get(drama.id) as { id: number; allow_small_files: number } | undefined;
    assert.ok(subscription);
    assert.equal(subscription.allow_small_files, 1);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', drama.id),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* decline: zero side effects                                         */
/* ------------------------------------------------------------------ */

test('decline: 取消 closes the question with no drama/subscription/task', async () => {
  const scene = await createScene();
  try {
    const asked = await scene.dispatch(`想看 ${TITLE}`);
    assert.equal(asked.state, 'awaiting_size_accept', JSON.stringify(asked));
    const pending = pendingSizeCommand();
    assert.ok(pending);

    const declined = await scene.dispatch('取消');
    assert.equal(declined.kind, 'unknown');
    assert.match(declined.replies.join('\n'), /好的，不下载了。/);
    const pendingAfter = getDb()
      .prepare('SELECT state FROM qq_commands WHERE id = ?')
      .get(Number(pending.id)) as { state: string };
    assert.equal(pendingAfter.state, 'declined');
    const declineCommand = latestCommand();
    assert.equal(declineCommand.command, 'decline');
    assert.equal(declineCommand.state, 'done');

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* accept/decline parser: decline wins, accept is exact-ish           */
/* ------------------------------------------------------------------ */

test('size reply parser: refusal wins and acceptance is exact-ish only', async () => {
  const cases: Array<{ text: string; expected: 'accept' | 'decline' | 'pending' }> = [
    { text: '好的，不下载了', expected: 'decline' },
    { text: '不下载了', expected: 'decline' },
    { text: '取消', expected: 'decline' },
    { text: '好的', expected: 'accept' },
    { text: '接受', expected: 'accept' },
    { text: '好可惜', expected: 'pending' },
  ];
  for (const item of cases) {
    const scene = await createScene();
    try {
      const asked = await scene.dispatch(`想看 ${TITLE}`);
      assert.equal(asked.state, 'awaiting_size_accept', `${item.text}: ${JSON.stringify(asked)}`);
      const pending = pendingSizeCommand();
      assert.ok(pending, `${item.text}: pending question missing`);

      const result = await scene.dispatch(item.text);
      const row = getDb()
        .prepare('SELECT state FROM qq_commands WHERE id = ?')
        .get(Number(pending.id)) as { state: string };
      const dramas = count('SELECT COUNT(*) AS n FROM dramas');
      if (item.expected === 'accept') {
        assert.equal(row.state, 'done', `${item.text} must be accepted`);
        assert.equal(dramas, 1, `${item.text} must create the drama`);
        assert.match(result.replies.join('\n'), /好的，已接受小文件/);
      } else if (item.expected === 'decline') {
        assert.equal(row.state, 'declined', `${item.text} must be declined`);
        assert.equal(dramas, 0, `${item.text} must have no side effects`);
        assert.match(result.replies.join('\n'), /好的，不下载了。/);
      } else {
        assert.equal(
          row.state,
          'awaiting_size_accept',
          `${item.text} must fall through and keep the question open`,
        );
        assert.equal(dramas, 0, `${item.text} must not create a drama`);
      }
    } finally {
      await scene.close();
    }
  }
});

/* ------------------------------------------------------------------ */
/* scheduler flag handling                                            */
/* ------------------------------------------------------------------ */

test('buildMatchContext / pickBestCandidate / pickMovieCandidate honor allow_small_files', async () => {
  const t = await createTestApp({});
  try {
    updateSettings({ minDownloadSizeMb: 1 });
    const now = nowIso();
    const sourceId = Number(
      getDb()
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES ('flag-channel', '标记频道', NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const dramaId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('标记剧', 2026, 100, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const subscriptionId = Number(
      getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, allow_small_files, created_at, updated_at)
           VALUES (?, ?, NULL, 1, 3600, 'Asia/Shanghai', 1, 1, 1, ?, ?)`,
        )
        .run(dramaId, sourceId, now, now).lastInsertRowid,
    );
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            parsed_season, parsed_episode, parsed_quality, parsed_collection,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, 'flag-m1', NULL, '标记剧 第46集', 1, 46, '1080p', 0,
                 '1080p', ?, 'flag-a1', '46.mp4', 'matched', 'test', 'auto',
                 1, 46, ?, ?)`,
      )
      .run(subscriptionId, sourceId, dramaId, SMALL_FILE_BYTES, now, now);
    // A movie candidate has no episode numbers (movie mode); it lives on its own
    // subscription because `pickMovieCandidate` does not filter episode columns.
    const movieSourceId = Number(
      getDb()
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES ('flag-movie-channel', '标记电影频道', NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const movieSubscriptionId = Number(
      getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, allow_small_files, created_at, updated_at)
           VALUES (?, ?, NULL, 1, 3600, 'Asia/Shanghai', 1, 1, 1, ?, ?)`,
        )
        .run(dramaId, movieSourceId, now, now).lastInsertRowid,
    );
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            parsed_season, parsed_episode, parsed_quality, parsed_collection,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, 'flag-movie', NULL, '标记剧 电影', NULL, NULL, '1080p', 0,
                 '1080p', ?, 'flag-movie-att', 'movie.mp4', 'matched', 'test', 'auto',
                 NULL, NULL, ?, ?)`,
      )
      .run(movieSubscriptionId, movieSourceId, dramaId, SMALL_FILE_BYTES, now, now);

    const readSubscription = (): SubscriptionRow =>
      getDb()
        .prepare('SELECT * FROM subscriptions WHERE id = ?')
        .get(subscriptionId) as unknown as SubscriptionRow;
    const drama = getDb()
      .prepare('SELECT * FROM dramas WHERE id = ?')
      .get(dramaId) as unknown as DramaRow;

    assert.equal(buildMatchContext(readSubscription(), drama).minFileSizeBytes, 0);
    assert.equal(pickBestCandidate(subscriptionId, { season: 1, episode: 46 })?.episode_number, 46);
    assert.equal(pickMovieCandidate(movieSubscriptionId)?.message_key, 'flag-movie');

    getDb().prepare('UPDATE subscriptions SET allow_small_files = 0 WHERE id = ?').run(subscriptionId);
    getDb()
      .prepare('UPDATE subscriptions SET allow_small_files = 0 WHERE id = ?')
      .run(movieSubscriptionId);
    assert.equal(
      buildMatchContext(readSubscription(), drama).minFileSizeBytes,
      1 * 1024 * 1024,
      'without the bypass the global floor applies again',
    );
    assert.equal(pickBestCandidate(subscriptionId, { season: 1, episode: 46 }), null);
    assert.equal(pickMovieCandidate(movieSubscriptionId), null);
  } finally {
    await t.close();
  }
});
