/**
 * First-creation automatic initial catch-up (docs/implementation/initial-catchup-plan.md).
 *
 * Covers:
 *  - migration default: existing cursor rows keep `initial_catchup_remaining = 0`,
 *    a cursor row created by a first scan gets `INITIAL_CATCHUP_PAGES`;
 *  - multi-page channel: intermediate ticks only discover (0 tasks) and keep the
 *    sweep moving (`next_run_at = now + INITIAL_CATCHUP_CONTINUE_MS`); the
 *    finishing tick creates every task in one batch (0 -> N);
 *  - page cap: `INITIAL_CATCHUP_PAGES` is honored, tasks are created for the
 *    discovered episodes only and the hourly backfill keeps going;
 *  - existing subscription (`remaining = 0`): behavior is unchanged.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  getInitialCatchupRemaining,
  scanSubscriptionNow,
  tickScheduler,
} from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

const CHANNEL_KEY = 'catchup-channel';

interface Scene {
  t: TestApp;
  sourceId: number;
  cookie: string;
  addDrama(spec: { title: string; totalEpisodes: number | null }): {
    dramaId: number;
    subscriptionId: number;
  };
  close(): Promise<void>;
}

/**
 * `pages` pages of 50 messages, newest first. Page `p` (0-based) carries one
 * episode `pages - p`, so the head page holds the newest episode and the sweep
 * has to walk towards episode 1.
 */
function channelMessages(pages: number): Array<{
  messageKey: string;
  text: string;
  attachments: Array<{ attachmentKey: string; fileName: string; content: Buffer }>;
}> {
  const messages: Array<{
    messageKey: string;
    text: string;
    attachments: Array<{ attachmentKey: string; fileName: string; content: Buffer }>;
  }> = [];
  for (let page = 0; page < pages; page += 1) {
    const episode = pages - page;
    for (let index = 0; index < 50; index += 1) {
      const messageKey = `p${page}-m${index}`;
      if (index === 7) {
        messages.push({
          messageKey,
          text: `回补测试剧 第${episode}集 1080p`,
          attachments: [
            {
              attachmentKey: `${messageKey}-att`,
              fileName: `ep${String(episode).padStart(2, '0')}.mp4`,
              content: makeMp4({ episode, paddingBytes: 2048 }),
            },
          ],
        });
      } else {
        messages.push({ messageKey, text: `日常闲聊 ${page}-${index}`, attachments: [] });
      }
    }
  }
  return messages;
}

async function createScene(pages: number): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', 'test-password-123');
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  await seedTelegramFixtures(t.dataDir, {
    channels: [
      { channelKey: CHANNEL_KEY, title: '回补测试频道', username: '@catchup', accessible: true },
    ],
    messages: { [CHANNEL_KEY]: channelMessages(pages) },
  });
  const stamp = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, created_at, updated_at)
         VALUES (?, '回补测试频道', '@catchup', 'healthy', NULL, NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, stamp, stamp).lastInsertRowid,
  );
  return {
    t,
    sourceId,
    cookie,
    addDrama: (spec) => {
      const now = nowIso();
      const dramaId = Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, aliases_json, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, '[]', ?, 'watching', 'tv', ?, ?)`,
          )
          .run(spec.title, spec.totalEpisodes, now, now).lastInsertRowid,
      );
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, include_json, exclude_json, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                missing_json, created_at, updated_at)
             VALUES (?, ?, ?, '[]', NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, '[]', ?, ?)`,
          )
          .run(dramaId, sourceId, JSON.stringify([spec.title]), now, now).lastInsertRowid,
      );
      return { dramaId, subscriptionId };
    },
    close: () => t.close(),
  };
}

interface CursorRow {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_done: number;
  backfill_pages: number;
  initial_catchup_remaining: number;
}

function cursorRow(subscriptionId: number): CursorRow {
  const row = getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as CursorRow | undefined;
  assert.ok(row, 'subscription cursor row must exist');
  return row;
}

function subscriptionRow(subscriptionId: number): { next_run_at: string; missing_json: string } {
  return getDb()
    .prepare('SELECT next_run_at, missing_json FROM subscriptions WHERE id = ?')
    .get(subscriptionId) as { next_run_at: string; missing_json: string };
}

function lastSchedulerEvent(subscriptionId: number): { message: string; data_json: string | null } {
  const row = getDb()
    .prepare(
      `SELECT message, data_json FROM events
        WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(String(subscriptionId)) as { message: string; data_json: string | null } | undefined;
  assert.ok(row, 'a scheduler event must exist');
  return row;
}

function taskEpisodes(dramaId: number): number[] {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT e.episode_number AS ep FROM download_tasks t
         JOIN episodes e ON e.id = t.episode_id
        WHERE t.drama_id = ? ORDER BY ep ASC`,
    )
    .all(dramaId) as Array<{ ep: number }>;
  return rows.map((row) => Number(row.ep));
}

function taskCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM download_tasks').get() as { n: number };
  return Number(row.n);
}

/** Set env vars for one test and restore them afterwards. */
function withEnv(values: Record<string, string>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

const DEFAULT_CATCHUP_ENV = {
  INITIAL_CATCHUP_PAGES: '100',
  INITIAL_CATCHUP_BATCH_PAGES: '5',
  INITIAL_CATCHUP_CONTINUE_MS: '2000',
};

test('迁移：存量游标行 remaining=0；新游标行写入 INITIAL_CATCHUP_PAGES', async () => {
  const restoreEnv = withEnv({ ...DEFAULT_CATCHUP_ENV, INITIAL_CATCHUP_PAGES: '7' });
  const scene = await createScene(12);
  try {
    // Existing row: the migration default applies (0, no retroactive sweep).
    const { subscriptionId: legacyId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: null });
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, 0, 0, ?, ?)`,
      )
      .run(legacyId, stamp, stamp);
    assert.equal(cursorRow(legacyId).initial_catchup_remaining, 0);
    assert.equal(getInitialCatchupRemaining(legacyId), 0);

    // New cursor row: seeded from the env, read at call time.
    const { subscriptionId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: null });
    assert.equal(getInitialCatchupRemaining(subscriptionId), 0, 'no row yet: no catch-up started');
    const scan = await scanSubscriptionNow(subscriptionId, {
      queueMissing: false,
      fromLatest: true,
      backfillPages: 0,
    });
    assert.equal(scan.initialCatchupRemaining, 7, 'a fromLatest scan does not advance the sweep');
    assert.equal(cursorRow(subscriptionId).initial_catchup_remaining, 7);
    assert.equal(cursorRow(subscriptionId).backfill_pages, 0, 'fromLatest must not touch the backfill');
  } finally {
    await scene.close();
    restoreEnv();
  }
});

test('多页频道：回补期间 0 任务，完成 tick 一次性建齐所有任务', async () => {
  const restoreEnv = withEnv(DEFAULT_CATCHUP_ENV);
  const scene = await createScene(12);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: 12 });
    const start = new Date('2026-10-29T00:00:00.000Z');

    // Tick 1: newest page + 5 older pages. Nothing may be queued yet.
    const first = await tickScheduler({ now: () => start });
    assert.equal(first.tasksCreated, 0);
    assert.equal(taskCount(), 0, 'intermediate catch-up ticks must not create tasks');
    let cursor = cursorRow(subscriptionId);
    assert.equal(cursor.initial_catchup_remaining, 95, '100 - 5 backfill pages');
    assert.equal(cursor.backfill_pages, 5);
    assert.equal(cursor.backfill_done, 0);
    assert.equal(
      subscriptionRow(subscriptionId).next_run_at,
      new Date(start.getTime() + 2000).toISOString(),
      'the next catch-up tick runs INITIAL_CATCHUP_CONTINUE_MS later',
    );
    let event = lastSchedulerEvent(subscriptionId);
    assert.match(event.message, /初始回补中：本轮 6 页，累计 5 页，剩余 95 页，暂不建任务/);
    assert.equal(JSON.parse(event.data_json ?? '{}').initialCatchupRemaining, 95);
    assert.equal(JSON.parse(event.data_json ?? '{}').initialCatchupFinished, false);

    // Tick 2: five more pages, still nothing queued.
    const second = await tickScheduler({ now: () => new Date(start.getTime() + 2000) });
    assert.equal(second.tasksCreated, 0);
    assert.equal(taskCount(), 0);
    cursor = cursorRow(subscriptionId);
    assert.equal(cursor.initial_catchup_remaining, 90);
    assert.equal(cursor.backfill_pages, 10);

    // Tick 3 reaches the end of the channel: every discovered gap is queued at once.
    const third = await tickScheduler({ now: () => new Date(start.getTime() + 4000) });
    assert.equal(third.tasksCreated, 12, 'the finishing tick creates every task in one batch');
    assert.deepEqual(taskEpisodes(dramaId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    cursor = cursorRow(subscriptionId);
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.backfill_done, 1);
    assert.equal(cursor.backfill_pages, 11);
    event = lastSchedulerEvent(subscriptionId);
    assert.match(event.message, /初始回补完成：累计 11 页，匹配候选 12 个，一次性创建 12 个任务/);
    assert.doesNotMatch(event.message, /继续回补/);
    const eventData = JSON.parse(event.data_json ?? '{}');
    assert.equal(eventData.initialCatchupFinished, true);
    assert.equal(eventData.initialCatchupRemaining, 0);
    assert.equal(eventData.initialCatchupPages, 11);
    assert.equal(
      subscriptionRow(subscriptionId).next_run_at,
      new Date(start.getTime() + 4000 + 3600_000).toISOString(),
      'a finished sweep returns to the regular interval',
    );

    // The normal hourly tick is back: one page, idempotent (no new tasks).
    await tickScheduler({ now: () => new Date(start.getTime() + 4000 + 3600_000) });
    assert.equal(taskCount(), 12);
  } finally {
    await scene.close();
    restoreEnv();
  }
});

test('页数上限：INITIAL_CATCHUP_PAGES=2 只扫 2 页，任务只覆盖已发现集，小时回补继续', async () => {
  const restoreEnv = withEnv({ ...DEFAULT_CATCHUP_ENV, INITIAL_CATCHUP_PAGES: '2' });
  const scene = await createScene(10);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: 10 });
    const start = new Date('2026-10-29T00:00:00.000Z');

    const first = await tickScheduler({ now: () => start });
    assert.equal(first.tasksCreated, 3, 'only the episodes found in the 2 swept pages');
    assert.deepEqual(taskEpisodes(dramaId), [8, 9, 10]);
    const cursor = cursorRow(subscriptionId);
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.backfill_done, 0, 'the channel is not swept to the start');
    assert.equal(cursor.backfill_pages, 2);
    const event = lastSchedulerEvent(subscriptionId);
    assert.match(event.message, /初始回补完成：累计 2 页，匹配候选 3 个，一次性创建 3 个任务/);
    assert.match(event.message, /更早历史按小时继续回补/);
    assert.equal(
      subscriptionRow(subscriptionId).next_run_at,
      new Date(start.getTime() + 3600_000).toISOString(),
    );

    // The hourly backfill keeps advancing one page per tick.
    await tickScheduler({ now: () => new Date(start.getTime() + 3600_000) });
    assert.equal(cursorRow(subscriptionId).backfill_pages, 3);
    assert.equal(cursorRow(subscriptionId).initial_catchup_remaining, 0);
  } finally {
    await scene.close();
    restoreEnv();
  }
});

test('存量订阅（remaining=0）：行为不变，1 页/tick 且边发现边建任务', async () => {
  const restoreEnv = withEnv(DEFAULT_CATCHUP_ENV);
  const scene = await createScene(2);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: 2 });
    const stamp = nowIso();
    // Production shape of a pre-migration subscription.
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, initial_catchup_remaining,
            created_at, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, 0, 0, 0, ?, ?)`,
      )
      .run(subscriptionId, stamp, stamp);

    const start = new Date('2026-10-29T00:00:00.000Z');
    const tick = await tickScheduler({ now: () => start });
    assert.equal(tick.tasksCreated, 2, 'tasks are created as episodes are found');
    assert.deepEqual(taskEpisodes(dramaId), [1, 2]);
    const cursor = cursorRow(subscriptionId);
    assert.equal(cursor.initial_catchup_remaining, 0);
    assert.equal(cursor.backfill_pages, 1, 'the regular sweep still advances one page per tick');
    assert.equal(
      subscriptionRow(subscriptionId).next_run_at,
      new Date(start.getTime() + 3600_000).toISOString(),
    );
  } finally {
    await scene.close();
    restoreEnv();
  }
});

test('详情 API：订阅带 backfillDone / backfillPages / initialCatchupRemaining', async () => {
  const restoreEnv = withEnv(DEFAULT_CATCHUP_ENV);
  const scene = await createScene(12);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '回补测试剧', totalEpisodes: 12 });
    await tickScheduler({ now: () => new Date('2026-10-29T00:00:00.000Z') });
    assert.equal(cursorRow(subscriptionId).initial_catchup_remaining, 95);

    const response = await scene.t.client.get(`/api/dramas/${dramaId}`, { cookie: scene.cookie });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as {
      subscription: {
        backfillDone?: boolean;
        backfillPages?: number;
        initialCatchupRemaining?: number;
      } | null;
    };
    assert.ok(body.subscription, 'detail must expose the subscription');
    assert.equal(body.subscription.backfillDone, false);
    assert.equal(body.subscription.backfillPages, 5);
    assert.equal(body.subscription.initialCatchupRemaining, 95);
  } finally {
    await scene.close();
    restoreEnv();
  }
});
