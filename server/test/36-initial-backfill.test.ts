import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { requestImmediateScan, scanSubscriptionNow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

/**
 * Initial-backfill cursor contract (QQ backfill fix, Task A).
 *
 * Covers:
 *  - a new subscription's `backfill_cursor` starts NULL (no legacy inheritance);
 *  - the first sweep starts right after the newest page, so a stale seeded
 *    cursor (migration 010 / `sources.cursor_json`) no longer skips the gap
 *    between the end of the latest page and the old seed (real ep6 blind spot);
 *  - `requestImmediateScan` makes the next scheduler tick due immediately.
 */

const CHANNEL_KEY = 'backfill-channel';

interface MessageSpec {
  messageKey: string;
  text: string;
  attachment?: { key: string; fileName: string; content: Buffer };
}

interface Scene {
  t: TestApp;
  sourceId: number;
  addDrama(spec: { title: string; totalEpisodes?: number | null }): {
    dramaId: number;
    subscriptionId: number;
  };
  close(): Promise<void>;
}

function insertSource(): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, created_at, updated_at)
       VALUES (?, '回补频道', '@backfill', 'healthy', ?, NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, JSON.stringify(null), now, now);
  return Number(result.lastInsertRowid);
}

async function createScene(messages: MessageSpec[]): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; disable the 500 MiB production floor.
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '回补频道', username: '@backfill', accessible: true }],
    messages: {
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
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
  const sourceId = insertSource();
  return {
    t,
    sourceId,
    addDrama: (spec) => {
      const now = nowIso();
      const dramaResult = getDb()
        .prepare(
          `INSERT INTO dramas (title, year, aliases_json, total_episodes, status, created_at, updated_at)
           VALUES (?, 2026, '[]', ?, 'watching', ?, ?)`,
        )
        .run(spec.title, spec.totalEpisodes ?? null, now, now);
      const dramaId = Number(dramaResult.lastInsertRowid);
      const subscriptionResult = getDb()
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, include_json, exclude_json, quality_pref, start_episode,
              schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
              missing_json, created_at, updated_at)
           VALUES (?, ?, ?, '[]', NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, '[]', ?, ?)`,
        )
        .run(dramaId, sourceId, JSON.stringify([spec.title]), now, now);
      return { dramaId, subscriptionId: Number(subscriptionResult.lastInsertRowid) };
    },
    close: () => t.close(),
  };
}

function cursorRow(subscriptionId: number): {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_scanned_at: string | null;
  backfill_done: number;
  backfill_pages: number;
} {
  const row = getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as
    | {
        latest_cursor: string | null;
        backfill_cursor: string | null;
        backfill_scanned_at: string | null;
        backfill_done: number;
        backfill_pages: number;
      }
    | undefined;
  assert.ok(row, 'subscription cursor row must exist');
  return row;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

test('新订阅回补位初始为 NULL：不继承 sources.cursor_json', async () => {
  const scene = await createScene([
    {
      messageKey: 'seed-1',
      text: '回补剧 第1集 1080p',
      attachment: { key: 'seed-a', fileName: 'seed-ep01.mp4', content: makeMp4({ episode: 1 }) },
    },
  ]);
  try {
    const { subscriptionId } = scene.addDrama({ title: '回补剧' });
    // Legacy shared cursor points at an existing position; it must not seed the
    // per-subscription backfill position anymore.
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify('7'), scene.sourceId);

    await scanSubscriptionNow(subscriptionId, { queueMissing: false, fromLatest: true });

    const cursor = cursorRow(subscriptionId);
    assert.equal(cursor.backfill_cursor, null, 'backfill_cursor must start NULL');
    assert.equal(cursor.backfill_pages, 0);
    assert.equal(cursor.backfill_done, 0);
    assert.equal(cursor.backfill_scanned_at, null, 'fromLatest must not touch the backfill side');
  } finally {
    await scene.close();
  }
});

test('回归 ep6 盲区：首次回补从最新页末尾连续向老翻，忽略陈旧种子 cursor', async () => {
  // Newest-first channel: the latest page (50 messages) contains only chatter;
  // episode 6 is in the *next* page. The stale seed (index 60) is older than the
  // latest page's next cursor (50), so the old code skipped indices 50..59.
  const messages: MessageSpec[] = [];
  for (let index = 0; index < 50; index += 1) {
    messages.push({ messageKey: `m-${index}`, text: `日常闲聊 ${index}` });
  }
  for (let index = 50; index < 100; index += 1) {
    if (index === 55) {
      messages.push({
        messageKey: 'blind-ep6',
        text: '盲区剧 第6集 1080p',
        attachment: { key: 'blind-6', fileName: 'blind-ep06.mp4', content: makeMp4({ episode: 6 }) },
      });
    } else {
      messages.push({ messageKey: `m-${index}`, text: `日常闲聊 ${index}` });
    }
  }

  const scene = await createScene(messages);
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '盲区剧', totalEpisodes: 6 });
    // Subscription #6 production shape: a stale seed inherited from the shared
    // source cursor, `backfill_pages = 0`, nothing scanned yet.
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO subscription_cursors
           (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
            backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
         VALUES (?, NULL, NULL, '60', NULL, 0, 0, ?, ?)`,
      )
      .run(subscriptionId, stamp, stamp);
    getDb()
      .prepare('UPDATE sources SET cursor_json = ? WHERE id = ?')
      .run(JSON.stringify('60'), scene.sourceId);

    await scanSubscriptionNow(subscriptionId, { queueMissing: true });

    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND message_key = 'blind-ep6'",
        subscriptionId,
      ),
      1,
      'the gap message between the latest page and the stale seed must be ingested',
    );
    assert.equal(
      count(
        `SELECT COUNT(*) AS n FROM download_tasks t
           JOIN episodes e ON e.id = t.episode_id
          WHERE t.drama_id = ? AND e.episode_number = 6`,
        dramaId,
      ),
      1,
      'episode 6 must get its task on the first sweep',
    );

    const cursor = cursorRow(subscriptionId);
    assert.equal(cursor.latest_cursor, '50', 'latest page ends at index 50');
    assert.equal(cursor.backfill_cursor, '50', 'backfill started at the latest page end, not at 60');
    assert.equal(cursor.backfill_pages, 1);
    assert.equal(cursor.backfill_done, 1);
    assert.ok(cursor.backfill_scanned_at, 'backfill position must be persisted');

    const source = getDb()
      .prepare('SELECT cursor_json FROM sources WHERE id = ?')
      .get(scene.sourceId) as { cursor_json: string };
    assert.equal(source.cursor_json, JSON.stringify('60'), 'legacy column is never written by the scheduler');
  } finally {
    await scene.close();
  }
});

test('requestImmediateScan 把订阅的 next_run_at 设为当前时间', async () => {
  const scene = await createScene([]);
  try {
    const { subscriptionId } = scene.addDrama({ title: '立即回补剧' });
    const future = new Date(Date.now() + 3600_000).toISOString();
    getDb()
      .prepare('UPDATE subscriptions SET next_run_at = ? WHERE id = ?')
      .run(future, subscriptionId);

    const now = new Date();
    requestImmediateScan(subscriptionId, now);

    const row = getDb()
      .prepare('SELECT next_run_at, updated_at FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as { next_run_at: string; updated_at: string };
    assert.equal(row.next_run_at, now.toISOString());
    assert.ok(Date.parse(row.next_run_at) <= Date.now(), 'next tick must be due');
  } finally {
    await scene.close();
  }
});
