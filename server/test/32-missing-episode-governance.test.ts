import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { updateSettings } from '../src/services/settings.ts';
import type { WebAdapter } from '../src/adapters/types.ts';
import {
  maybeRunDailyReconcile,
  promoteWaitingTasks,
} from '../src/services/reconcile.ts';
import { scanSubscriptionNow, tickScheduler } from '../src/services/scheduler.ts';
import {
  REBUILD_BACKOFF_MS,
  REBUILD_HARD_CAP,
} from '../src/services/task-queue.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * Package 1 — missing-episode governance (robustness review §2 包一).
 *
 * Covers:
 *  - per-subscription cursors (risk 1: two subscriptions on one source);
 *  - latest page + one backfill page per tick, monotonic backfill, fromLatest
 *    never touching the backfill position;
 *  - failed-task rebuild backoff and the awaiting_manual hard cap (risk 2);
 *  - daily bounded reconciliation, idempotent task creation;
 *  - waiting_network / waiting_auth timeout;
 *  - task state filtering (including awaiting_manual).
 */

const CHANNEL_KEY = 'governance-channel';
const PASSWORD = 'test-password-123';

interface MessageSpec {
  messageKey: string;
  text: string;
  postedAt?: string;
  attachment?: { key: string; fileName: string; content: Buffer };
}

interface DramaSpec {
  title: string;
  totalEpisodes?: number | null;
  include?: string[];
}

interface Scene {
  t: TestApp;
  sourceId: number;
  cookie: string;
  addDrama(spec: DramaSpec): { dramaId: number; subscriptionId: number };
  setNextRun(subscriptionId: number, at: Date): void;
  tick(now: Date): Promise<void>;
  close(): Promise<void>;
}

function insertSource(channelKey = CHANNEL_KEY): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '治理频道', '@governance', 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, now, now);
  return Number(result.lastInsertRowid);
}

async function createScene(messages: MessageSpec[], channelKey = CHANNEL_KEY): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate as "too small" before the download path runs.
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  await seedTelegramFixtures(t.dataDir, {
    channels: [
      { channelKey, title: '治理频道', username: '@governance', accessible: true },
    ],
    messages: {
      [channelKey]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        ...(message.postedAt ? { postedAt: message.postedAt } : {}),
        attachments: message.attachment
          ? [
              {
                attachmentKey: message.attachment.key,
                fileName: message.attachment.fileName,
                content: message.attachment.content,
              },
            ]
          : [],
      })),
    },
  });
  const sourceId = insertSource(channelKey);
  return {
    t,
    sourceId,
    cookie,
    addDrama: (spec) => {
      const now = nowIso();
      const dramaResult = getDb()
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
           VALUES (?, 2026, ?, 'watching', ?, ?)`,
        )
        .run(spec.title, spec.totalEpisodes ?? null, now, now);
      const dramaId = Number(dramaResult.lastInsertRowid);
      const subscriptionResult = getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode,
              schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
              created_at, updated_at)
           VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
        )
        .run(dramaId, sourceId, now, now);
      const subscriptionId = Number(subscriptionResult.lastInsertRowid);
      replaceSubscriptionKeywords(subscriptionId, 'include', spec.include ?? []);
      return { dramaId, subscriptionId };
    },
    setNextRun: (subscriptionId, at) => {
      getDb()
        .prepare('UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?')
        .run(at.toISOString(), nowIso(), subscriptionId);
    },
    tick: async (now) => {
      await tickScheduler({ now: () => now });
    },
    close: () => t.close(),
  };
}

function episodeMessage(key: string, title: string, episode: number): MessageSpec {
  return {
    messageKey: key,
    text: `${title} 第${episode}集 1080p`,
    attachment: {
      key: `att-${key}`,
      fileName: `${key}.mp4`,
      content: makeMp4({ episode, paddingBytes: 256 }),
    },
  };
}

function fillerMessage(key: string): MessageSpec {
  return { messageKey: key, text: `无关消息 ${key}` };
}

function row<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const result = row<{ n: number }>(sql, ...params);
  return Number(result?.n ?? 0);
}

function eventRows(category: string): { data_json: string | null; message: string }[] {
  return getDb()
    .prepare('SELECT data_json, message FROM events WHERE category = ? ORDER BY id ASC')
    .all(category) as { data_json: string | null; message: string }[];
}

/* ------------------------------------------------------------ cursors */

test('包一/风险1: 同源两个订阅交替扫描，各自都能看到全部集', async () => {
  // Newest page: B episodes (0-49). Page 2: fillers (50-99). Page 3: A episodes
  // (100-104). The old shared cursor let A advance past page 2, so B started at
  // page 3 and permanently missed its newest episodes.
  const messages: MessageSpec[] = [];
  for (let episode = 1; episode <= 10; episode += 1) {
    messages.push(episodeMessage(`b-${episode}`, '剧B', episode));
  }
  for (let index = 0; index < 40; index += 1) messages.push(fillerMessage(`f1-${index}`));
  for (let index = 0; index < 50; index += 1) messages.push(fillerMessage(`f2-${index}`));
  for (let episode = 1; episode <= 5; episode += 1) {
    messages.push(episodeMessage(`a-${episode}`, '剧A', episode));
  }
  assert.equal(messages.length, 105);

  const scene = await createScene(messages);
  try {
    const dramaA = scene.addDrama({ title: '剧A', totalEpisodes: 5, include: ['剧A'] });
    const dramaB = scene.addDrama({ title: '剧B', totalEpisodes: 10, include: ['剧B'] });
    // Pre-migration cursor rows (no first-creation catch-up budget): this test
    // isolates the per-subscription *one-page-per-tick* backfill model, not the
    // initial 5-page sweep that would read page 3 on the very first tick.
    const stamp = nowIso();
    for (const subscriptionId of [dramaA.subscriptionId, dramaB.subscriptionId]) {
      getDb()
        .prepare(
          `INSERT INTO subscription_cursors
             (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
              backfill_scanned_at, backfill_done, backfill_pages,
              initial_catchup_remaining, created_at, updated_at)
           VALUES (?, NULL, NULL, NULL, NULL, 0, 0, 0, ?, ?)`,
        )
        .run(subscriptionId, stamp, stamp);
    }
    const now = new Date();
    const future = new Date(now.getTime() + 3600_000);
    const past = new Date(now.getTime() - 60_000);

    // A scans first. Its newest page has no A episode; its first backfill page
    // (50-99) has none either, so A only advances its own cursor.
    scene.setNextRun(dramaA.subscriptionId, past);
    scene.setNextRun(dramaB.subscriptionId, future);
    await scene.tick(now);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaA.dramaId),
      0,
      'A episodes live deeper than the first backfill page',
    );

    // B scans next: the newest page must still be visible to B even though A
    // already advanced its own backfill cursor.
    scene.setNextRun(dramaA.subscriptionId, future);
    scene.setNextRun(dramaB.subscriptionId, past);
    await scene.tick(now);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaB.dramaId),
      10,
      'B must see all 10 episodes on the newest page',
    );

    // A advances one more backfill page and finds its 5 episodes.
    scene.setNextRun(dramaA.subscriptionId, past);
    scene.setNextRun(dramaB.subscriptionId, future);
    await scene.tick(new Date(now.getTime() + 1000));
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaA.dramaId),
      5,
      'A must eventually see all 5 backfill episodes',
    );

    const cursors = getDb()
      .prepare(
        `SELECT c.subscription_id, c.latest_cursor, c.backfill_cursor, c.backfill_done
           FROM subscription_cursors c ORDER BY c.subscription_id ASC`,
      )
      .all() as {
      subscription_id: number;
      latest_cursor: string | null;
      backfill_cursor: string | null;
      backfill_done: number;
    }[];
    assert.equal(cursors.length, 2, 'each subscription owns a cursor row');
    assert.equal(cursors[0]?.latest_cursor, '50');
    assert.equal(cursors[1]?.latest_cursor, '50');
  } finally {
    await scene.close();
  }
});

test('包一: 回补位每 tick 单向前进一页，最新位不覆盖回补位', async () => {
  const messages: MessageSpec[] = [];
  for (let index = 0; index < 150; index += 1) messages.push(fillerMessage(`m-${index}`));
  const scene = await createScene(messages);
  try {
    const { subscriptionId } = scene.addDrama({ title: '无剧集', totalEpisodes: null });
    // Pre-migration subscription (no first-creation catch-up budget): this test
    // covers the regular one-page-per-tick backfill.
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages,
            initial_catchup_remaining, created_at, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, 0, 0, 0, ?, ?)`,
      )
      .run(subscriptionId, stamp, stamp);
    const now = new Date();
    scene.setNextRun(subscriptionId, new Date(now.getTime() - 60_000));

    await scene.tick(now);
    let cursor = row<{
      latest_cursor: string | null;
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
    }>('SELECT * FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
    assert.equal(cursor?.latest_cursor, '50', 'newest page boundary');
    assert.equal(cursor?.backfill_cursor, '100', 'backfill advanced exactly one page');
    assert.equal(cursor?.backfill_pages, 1);
    assert.equal(cursor?.backfill_done, 0);

    const second = new Date(now.getTime() + 1000);
    scene.setNextRun(subscriptionId, new Date(second.getTime() - 60_000));
    await scene.tick(second);
    cursor = row<{
      latest_cursor: string | null;
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
    }>('SELECT * FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
    assert.equal(cursor?.latest_cursor, '50', 'latest position stays at the newest page');
    assert.equal(cursor?.backfill_cursor, '100', 'backfill keeps its deepest position');
    assert.equal(cursor?.backfill_pages, 2);
    assert.equal(cursor?.backfill_done, 1, 'history exhausted after the second page');
  } finally {
    await scene.close();
  }
});

test('包一: 回补位落后 3 页（4 个真实分页）时每 tick 只前进一页，3 次覆盖全部应命中集', async () => {
  // 200 messages = 4 real adapter pages of 50 (the scheduler scans with limit 50):
  //   page A 0-49   → episodes 1-5   (latest page, scanned every tick)
  //   page B 50-99  → episodes 6-10  (backfill tick 1)
  //   page C 100-149→ episodes 11-15 (backfill tick 2)
  //   page D 150-199→ episodes 16-20 (backfill tick 3, reaches history end)
  // The subscription starts with backfill_cursor at the page-B boundary, i.e. the
  // backfill is 3 pages behind the complete history it still has to cover.
  const messages: MessageSpec[] = [];
  const ranges: Array<[number, number]> = [
    [1, 5],
    [6, 10],
    [11, 15],
    [16, 20],
  ];
  for (const [first, last] of ranges) {
    for (let episode = first; episode <= last; episode += 1) {
      messages.push(episodeMessage(`p-${episode}`, '长剧', episode));
    }
    for (let index = 0; index < 45; index += 1) {
      messages.push(fillerMessage(`page-${first}-${index}`));
    }
  }
  assert.equal(messages.length, 200);

  const scene = await createScene(messages);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({
      title: '长剧',
      totalEpisodes: 20,
      include: ['长剧'],
    });
    // Initialize the backfill exactly at the second page boundary (offset 50).
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
         VALUES (?, NULL, NULL, '50', NULL, 0, 0, ?, ?)`,
      )
      .run(subscriptionId, nowIso(), nowIso());

    const base = new Date('2026-10-27T00:00:00.000Z');
    const observedCursors: string[] = [];
    const expectedTasksAfterTick = [10, 15, 20];
    for (let tickIndex = 0; tickIndex < 3; tickIndex += 1) {
      const now = new Date(base.getTime() + tickIndex * 60_000);
      scene.setNextRun(subscriptionId, new Date(now.getTime() - 60_000));
      await scene.tick(now);

      const cursor = row<{
        latest_cursor: string | null;
        backfill_cursor: string | null;
        backfill_pages: number;
        backfill_done: number;
      }>('SELECT * FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
      assert.ok(cursor);
      assert.equal(
        cursor?.backfill_pages,
        tickIndex + 1,
        `tick ${tickIndex + 1}: backfill advances exactly one page`,
      );
      // The newest page always ends at offset 50 and must never move the
      // backfill position.
      assert.equal(cursor?.latest_cursor, '50', 'latest scan does not touch backfill');
      observedCursors.push(cursor!.backfill_cursor ?? '');
      assert.equal(
        count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId),
        expectedTasksAfterTick[tickIndex],
        `tick ${tickIndex + 1}: episodes from the latest page + the backfilled pages`,
      );
    }

    // Cursor moves monotonically towards older history: 50 (initial) → 100 → 150;
    // on the last tick the history end is reached and the position is kept.
    assert.deepEqual(observedCursors, ['100', '150', '150']);
    const offsets = [50, ...observedCursors.map((value) => Number.parseInt(value, 10))];
    for (let index = 1; index < offsets.length; index += 1) {
      assert.ok(
        offsets[index]! >= offsets[index - 1]!,
        `backfill cursor must be monotonic: ${offsets.join(' → ')}`,
      );
    }
    const finalCursor = row<{ backfill_done: number }>(
      'SELECT backfill_done FROM subscription_cursors WHERE subscription_id = ?',
      subscriptionId,
    );
    assert.equal(finalCursor?.backfill_done, 1);

    // All 20 episodes — latest page plus all three historical pages — are owned
    // by idempotent tasks.
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 20);
    assert.equal(
      count(
        `SELECT COUNT(DISTINCT e.episode_number) AS n
           FROM download_tasks t JOIN episodes e ON e.id = t.episode_id
          WHERE t.drama_id = ?`,
        dramaId,
      ),
      20,
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched'",
        subscriptionId,
      ),
      20,
    );
  } finally {
    await scene.close();
  }
});

test('包一: fromLatest 扫描不推进回补位（source 级 cursor 已删除）', async () => {
  const messages: MessageSpec[] = [];
  for (let index = 0; index < 150; index += 1) messages.push(fillerMessage(`m-${index}`));
  const scene = await createScene(messages);
  try {
    const { subscriptionId } = scene.addDrama({ title: '无剧集', totalEpisodes: null });
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
         VALUES (?, NULL, NULL, '123', NULL, 0, 4, ?, ?)
         ON CONFLICT(subscription_id) DO UPDATE SET
           backfill_cursor = '123', backfill_pages = 4, backfill_done = 0`,
      )
      .run(subscriptionId, nowIso(), nowIso());

    await scanSubscriptionNow(subscriptionId, { queueMissing: false, fromLatest: true });

    const cursor = row<{
      latest_cursor: string | null;
      backfill_cursor: string | null;
      backfill_pages: number;
      backfill_done: number;
    }>('SELECT * FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
    assert.equal(cursor?.backfill_cursor, '123', 'fromLatest must not advance the backfill');
    assert.equal(cursor?.backfill_pages, 4);
    assert.equal(cursor?.backfill_done, 0);
    assert.equal(cursor?.latest_cursor, '50', 'latest position may still be recorded');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- failed rebuild */

test('包一/风险2: failed 任务按 10m→1h→6h 退避重建，超限转 awaiting_manual', async () => {
  const scene = await createScene([episodeMessage('e1', '重建剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '重建剧', totalEpisodes: 1 });
    const base = new Date('2026-10-27T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = row<{ id: number; state: string; generation: number }>(
      'SELECT id, state, generation FROM download_tasks WHERE drama_id = ?',
      dramaId,
    );
    assert.ok(task);
    assert.equal(task?.state, 'queued');

    const failTask = (): void => {
      getDb()
        .prepare(
          `UPDATE download_tasks
              SET state = 'failed', hard_failures = max_attempts, next_retry_at = NULL,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(nowIso(), task!.id);
    };

    let expectedNow = base;
    for (let index = 0; index < REBUILD_HARD_CAP; index += 1) {
      failTask();
      expectedNow = new Date(expectedNow.getTime() + 60_000);
      scene.setNextRun(subscriptionId, new Date(expectedNow.getTime() - 60_000));
      await scene.tick(expectedNow);
      const rebuilt:
        | {
            state: string;
            scheduler_rebuilds: number;
            next_retry_at: string | null;
            hard_failures: number;
          }
        | undefined = row<{
        state: string;
        scheduler_rebuilds: number;
        next_retry_at: string | null;
        hard_failures: number;
      }>('SELECT * FROM download_tasks WHERE id = ?', task!.id);
      assert.equal(rebuilt?.state, 'retry_scheduled', `rebuild #${index + 1}`);
      assert.equal(rebuilt?.scheduler_rebuilds, index + 1);
      assert.equal(rebuilt?.hard_failures, 0, 'rebuild gets a fresh failure budget');
      assert.equal(
        rebuilt?.next_retry_at,
        new Date(expectedNow.getTime() + REBUILD_BACKOFF_MS[index]!).toISOString(),
        `backoff #${index + 1}`,
      );
    }

    // One more failure exhausts the rebuild budget. The candidate is confirmed
    // by the operator first: a human decision keeps the awaiting_manual path
    // (auto candidates are retired instead — see 39-task-retirement.test.ts).
    getDb()
      .prepare("UPDATE candidates SET review_state = 'confirmed' WHERE subscription_id = ?")
      .run(subscriptionId);
    failTask();
    const finalNow = new Date(expectedNow.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(finalNow.getTime() - 60_000));
    await scene.tick(finalNow);

    const manual = row<{ state: string; scheduler_rebuilds: number }>(
      'SELECT * FROM download_tasks WHERE id = ?',
      task!.id,
    );
    assert.equal(manual?.state, 'awaiting_manual');
    assert.equal(manual?.scheduler_rebuilds, REBUILD_HARD_CAP);

    const events = eventRows('task.awaiting_manual');
    assert.equal(events.length, 1, 'exactly one awaiting_manual event');
    const data = JSON.parse(events[0]!.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.dramaId, dramaId);
    assert.equal(data.episode, 1);
    assert.equal(typeof data.attempts, 'number');
    for (const forbidden of ['targetPath', 'target_path', 'rawText', 'messageText', 'path']) {
      assert.equal(forbidden in data, false, `event data must not contain ${forbidden}`);
    }

    // Awaiting-manual tasks are not rebuilt again on later scans.
    scene.setNextRun(subscriptionId, new Date(finalNow.getTime() + 120_000));
    await scene.tick(new Date(finalNow.getTime() + 120_000));
    assert.equal(
      count("SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'awaiting_manual'"),
      1,
    );
    assert.equal(count("SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'retry_scheduled'"), 0);
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------- daily reconcile */

test('包一: 每日对账在有界窗口内发现缺口并建任务，重复对账不重复建', async () => {
  const now = new Date('2026-10-27T12:00:00.000Z');
  const within = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const outside = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString();
  const scene = await createScene([
    { ...episodeMessage('r1', '对账剧', 1), postedAt: within },
    { ...episodeMessage('r2', '对账剧', 2), postedAt: outside },
  ]);
  try {
    const { dramaId } = scene.addDrama({ title: '对账剧', totalEpisodes: 2 });

    const first = await maybeRunDailyReconcile({ now, lookbackDays: 7, force: true });
    assert.equal(first.skipped, false);
    assert.equal(first.gaps, 1, 'only the in-window episode is a gap');
    assert.equal(first.tasksCreated, 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 1);
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ? AND idempotency_key LIKE '%:1x1'",
        dramaId,
      ),
      1,
      'gap episode 1 gets a task',
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ? AND idempotency_key LIKE '%:1x2'",
        dramaId,
      ),
      0,
      'episode 2 is outside the bounded lookback window',
    );
    assert.equal(eventRows('reconcile.gap_found').length, 1);

    const second = await maybeRunDailyReconcile({ now, lookbackDays: 7, force: true });
    assert.equal(second.tasksCreated, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 1);
  } finally {
    await scene.close();
  }
});

test('包一: 每日对账默认每日只跑一次，新装订阅首日跳过', async () => {
  const scene = await createScene([episodeMessage('g1', '日跑剧', 1)]);
  try {
    scene.addDrama({ title: '日跑剧', totalEpisodes: 1 });
    const now = new Date();
    const fresh = await maybeRunDailyReconcile({ now });
    assert.equal(fresh.skipped, true);
    assert.equal(fresh.reason, 'subscription_too_new');

    // Old subscription, forced run records the daily marker; a second automatic
    // call within 24h is skipped.
    getDb()
      .prepare('UPDATE subscriptions SET created_at = ?')
      .run(new Date(now.getTime() - 2 * 24 * 3600_000).toISOString());
    const forced = await maybeRunDailyReconcile({ now, force: true });
    assert.equal(forced.skipped, false);
    const again = await maybeRunDailyReconcile({ now: new Date(now.getTime() + 3600_000) });
    assert.equal(again.skipped, true);
    assert.equal(again.reason, 'already_ran_today');
  } finally {
    await scene.close();
  }
});

test('包一: adapter 离线时每日对账写 deferred、不消耗当日额度，30 分钟后重试', async () => {
  const scene = await createScene([episodeMessage('off1', '离线剧', 1)]);
  try {
    scene.addDrama({ title: '离线剧', totalEpisodes: 1 });
    const now = new Date('2026-12-05T12:00:00.000Z');
    getDb()
      .prepare('UPDATE subscriptions SET created_at = ?')
      .run(new Date(now.getTime() - 2 * 24 * 3600_000).toISOString());

    const offline = {
      status: async () => ({
        state: 'error',
        mode: 'mock',
        accountLabel: null,
        accountId: null,
        lastError: '浏览器会话已关闭',
        lastStateAt: new Date().toISOString(),
        buildFingerprint: null,
        capabilities: { qrLogin: true, scan: true, download: true, linkProbe: true },
      }),
      scan: async () => {
        throw new Error('should not scan');
      },
    } as unknown as WebAdapter;

    const runs = () => count('SELECT COUNT(*) AS n FROM reconcile_runs');
    const latest = () =>
      row<{ status: string; errors: number; error_message: string | null }>(
        'SELECT status, errors, error_message FROM reconcile_runs ORDER BY id DESC LIMIT 1',
      );

    const first = await maybeRunDailyReconcile({ now, adapter: offline });
    assert.equal(first.reason, 'adapter_offline');
    assert.equal(first.skipped, true);
    assert.equal(first.errors, 0, '基础设施失败不算错误，也不消耗当日额度');
    assert.equal(first.tasksCreated, 0);
    const firstRow = latest();
    assert.equal(firstRow?.status, 'deferred');
    assert.equal(firstRow?.errors, 0);
    assert.match(firstRow?.error_message ?? '', /尚未授权/);
    const deferredEvents = eventRows('reconcile').filter((event) => event.message.includes('延后'));
    assert.equal(deferredEvents.length, 1);
    const baseline = runs();
    assert.equal(baseline, 1);

    // 10 分钟后：仍在 30 分钟退避窗口内，不写新行（不重复打 adapter）。
    const again = await maybeRunDailyReconcile({ now: new Date(now.getTime() + 10 * 60_000), adapter: offline });
    assert.equal(again.reason, 'adapter_offline');
    assert.equal(again.skipped, true);
    assert.equal(runs(), baseline, '节流窗口内不新增 reconcile_runs 行');

    // 31 分钟后：窗口已过，重新尝试一次 → 又写一条 deferred（而不是 failed）。
    const retried = await maybeRunDailyReconcile({
      now: new Date(now.getTime() + 31 * 60_000),
      adapter: offline,
    });
    assert.equal(retried.reason, 'adapter_offline');
    assert.equal(runs(), baseline + 1);
    assert.equal(latest()?.status, 'deferred');
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------- waiting timeout */

test('包一: waiting_network 超过 3 天转 awaiting_manual 并写事件', async () => {
  const scene = await createScene([episodeMessage('w1', '等待剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '等待剧', totalEpisodes: 1 });
    const now = new Date('2026-10-27T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(now.getTime() - 60_000));
    await scene.tick(now);
    const task = row<{ id: number }>(
      'SELECT id FROM download_tasks WHERE drama_id = ?',
      dramaId,
    );
    assert.ok(task);

    const stale = new Date(now.getTime() - 3 * 24 * 3600_000 - 60_000).toISOString();
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'waiting_network', next_retry_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(stale, task!.id);

    const summary = await promoteWaitingTasks({ owner: 'test-worker', now });
    assert.equal(summary.awaitingManual, 1);
    const rowAfter = row<{ state: string }>(
      'SELECT state FROM download_tasks WHERE id = ?',
      task!.id,
    );
    assert.equal(rowAfter?.state, 'awaiting_manual');

    const events = eventRows('task.awaiting_manual');
    assert.equal(events.length, 1);
    const data = JSON.parse(events[0]!.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.from, 'waiting_network');
    assert.equal(data.dramaId, dramaId);
    assert.equal(data.episode, 1);
  } finally {
    await scene.close();
  }
});

test('包一: waiting_auth 同样在 3 天后转 awaiting_manual', async () => {
  const scene = await createScene([episodeMessage('wa1', '授权剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '授权剧', totalEpisodes: 1 });
    const now = new Date('2026-10-27T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(now.getTime() - 60_000));
    await scene.tick(now);
    const task = row<{ id: number }>(
      'SELECT id FROM download_tasks WHERE drama_id = ?',
      dramaId,
    );
    getDb()
      .prepare(
        `UPDATE download_tasks SET state = 'waiting_auth', next_retry_at = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(new Date(now.getTime() - 4 * 24 * 3600_000).toISOString(), task!.id);

    const summary = await promoteWaitingTasks({ owner: 'test-worker', now });
    assert.equal(summary.awaitingManual, 1);
    assert.equal(
      row<{ state: string }>('SELECT state FROM download_tasks WHERE id = ?', task!.id)?.state,
      'awaiting_manual',
    );
    assert.equal(eventRows('task.awaiting_manual').length, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ task filtering */

test('包一: 任务状态筛选支持 awaiting_manual 且不影响既有状态', async () => {
  const scene = await createScene([]);
  try {
    const now = nowIso();
    const states = ['queued', 'waiting_network', 'failed', 'needs_review', 'awaiting_manual', 'completed'];
    const insert = getDb().prepare(
      `INSERT INTO download_tasks
         (idempotency_key, kind, target_path, state, attempts, max_attempts, created_at, updated_at)
       VALUES (?, 'download', ?, ?, 0, 3, ?, ?)`,
    );
    for (const state of states) {
      insert.run(`filter:${state}`, path.posix.join('filter', `${state}.mp4`), state, now, now);
    }

    const statesToCheck = ['failed', 'needs_review', 'waiting_network', 'queued', 'completed'];
    for (const state of statesToCheck) {
      const result = await scene.t.client.get(`/api/tasks?state=${state}`, {
        cookie: scene.cookie,
      });
      assert.equal(result.status, 200, state);
      const tasks = (result.body as { tasks: { state: string }[] }).tasks;
      assert.ok(tasks.length > 0, `${state} rows must remain visible`);
      assert.deepEqual(
        [...new Set(tasks.map((task) => task.state))],
        [state],
        `${state} filter must not leak other states`,
      );
    }

    const manual = await scene.t.client.get('/api/tasks?state=awaiting_manual', {
      cookie: scene.cookie,
    });
    assert.equal(manual.status, 200);
    const manualTasks = (manual.body as { tasks: { state: string }[] }).tasks;
    assert.deepEqual(manualTasks.map((task) => task.state), ['awaiting_manual']);

    const all = await scene.t.client.get('/api/tasks?limit=50', { cookie: scene.cookie });
    assert.equal(all.status, 200);
    assert.equal((all.body as { tasks: unknown[] }).tasks.length, states.length);

    const invalid = await scene.t.client.get('/api/tasks?state=nope', { cookie: scene.cookie });
    assert.equal(invalid.status, 400);
  } finally {
    await scene.close();
  }
});
