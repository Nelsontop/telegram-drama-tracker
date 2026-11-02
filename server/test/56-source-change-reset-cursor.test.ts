/**
 * Manual source change must reset the subscription scan cursor.
 *
 * Diagnosis: artifacts/diagnosis/xiaocheng-ep11/20261101T142122Z/ — a manual
 * source change rewrote `source_id` but kept `subscription_cursors`, so the new
 * channel resumed the old channel's position and permanently skipped every
 * message that was newer than it (小城良方 E11). The automatic switch already
 * drops the row (`scheduler.ts`, `autoSwitchLaggingSource`); this file pins the
 * manual path to the same behaviour.
 *
 * Covered here:
 *  1. manual A → B drops the cursor row (latest/backfill/backfill_pages reset to
 *     "never scanned"), rewrites `source_id` and restarts `auto_switch_probe_at`
 *     / `auto_switch_seen_max` / `auto_switch_probe_outcome` while keeping
 *     `auto_switch_at/count` history;
 *  2. saving the same source again must not touch the cursor (no over-delete);
 *  3. the change still keeps human decisions on old candidates and drops only
 *     machine verdicts (existing behaviour, not a side effect of the fix);
 *  4. a second change (B → A) resets the cursor again.
 *
 * Run: node --test server/test/56-source-change-reset-cursor.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { saveSubscription, type SubscriptionDTO } from '../src/services/catalog.ts';
import { getBackfillPages } from '../src/services/scheduler.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ helpers */

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, ?, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, `@${channelKey}`, now, now);
  return Number(result.lastInsertRowid);
}

function insertDrama(title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO dramas
         (title, year, total_episodes, aired_episodes, status, media_type, created_at, updated_at)
       VALUES (?, 2026, 12, 11, 'watching', 'tv', ?, ?)`,
    )
    .run(title, now, now);
  return Number(result.lastInsertRowid);
}

function subscribe(dramaId: number, sourceId: number, title: string): SubscriptionDTO {
  return saveSubscription(dramaId, {
    sourceId,
    include: [title],
    exclude: [],
    qualityPref: '2160p',
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
  });
}

interface CursorDbRow {
  latest_cursor: string | null;
  latest_scanned_at: string | null;
  backfill_cursor: string | null;
  backfill_done: number;
  backfill_pages: number;
  initial_catchup_remaining: number;
}

function cursorRow(subscriptionId: number): CursorDbRow | undefined {
  return getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as CursorDbRow | undefined;
}

/** Positions already reached on the *old* source: latest E11, backfill E6, done. */
function seedOldSourceCursor(subscriptionId: number): void {
  const stamp = nowIso();
  getDb()
    .prepare(
      `INSERT INTO subscription_cursors
         (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
          backfill_scanned_at, backfill_done, backfill_pages, initial_catchup_remaining,
          created_at, updated_at)
       VALUES (?, '7777', ?, '6000', ?, 1, 3, 0, ?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET
         latest_cursor = excluded.latest_cursor,
         latest_scanned_at = excluded.latest_scanned_at,
         backfill_cursor = excluded.backfill_cursor,
         backfill_scanned_at = excluded.backfill_scanned_at,
         backfill_done = excluded.backfill_done,
         backfill_pages = excluded.backfill_pages,
         initial_catchup_remaining = excluded.initial_catchup_remaining,
         updated_at = excluded.updated_at`,
    )
    .run(subscriptionId, stamp, stamp, stamp, stamp);
}

function seedAutoSwitchBookkeeping(
  subscriptionId: number,
  values: {
    probeAt: string;
    seenMax: number;
    at: string;
    count: number;
    outcome?: string | null;
  },
): void {
  getDb()
    .prepare(
      `UPDATE subscriptions
          SET auto_switch_probe_at = ?, auto_switch_seen_max = ?,
              auto_switch_at = ?, auto_switch_count = ?, auto_switch_probe_outcome = ?
        WHERE id = ?`,
    )
    .run(
      values.probeAt,
      values.seenMax,
      values.at,
      values.count,
      values.outcome === undefined ? 'no_better_source' : values.outcome,
      subscriptionId,
    );
}

function subscriptionRow(subscriptionId: number): {
  source_id: number;
  auto_switch_probe_at: string | null;
  auto_switch_seen_max: number;
  auto_switch_probe_outcome: string | null;
  auto_switch_at: string | null;
  auto_switch_count: number;
} {
  const row = getDb()
    .prepare(
      `SELECT source_id, auto_switch_probe_at, auto_switch_seen_max,
              auto_switch_probe_outcome, auto_switch_at, auto_switch_count
         FROM subscriptions WHERE id = ?`,
    )
    .get(subscriptionId) as
    | {
        source_id: number;
        auto_switch_probe_at: string | null;
        auto_switch_seen_max: number;
        auto_switch_probe_outcome: string | null;
        auto_switch_at: string | null;
        auto_switch_count: number;
      }
    | undefined;
  assert.ok(row, `subscription #${subscriptionId} must exist`);
  return row;
}

function insertCandidate(
  subscriptionId: number,
  sourceId: number,
  dramaId: number,
  episode: number,
  reviewState: string,
): void {
  const stamp = nowIso();
  getDb()
    .prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, raw_text,
          quality, attachment_key, verdict, reason, review_state, episode_number,
          first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '2160p', ?, 'matched', 'test', ?, ?, ?, ?)`,
    )
    .run(
      subscriptionId,
      sourceId,
      dramaId,
      `msg-${reviewState}`,
      `候选 ${episode}`,
      `att-${reviewState}`,
      reviewState,
      episode,
      stamp,
      stamp,
    );
}

function candidateReviewStates(subscriptionId: number): string[] {
  const rows = getDb()
    .prepare('SELECT review_state FROM candidates WHERE subscription_id = ? ORDER BY id ASC')
    .all(subscriptionId) as Array<{ review_state: string }>;
  return rows.map((row) => row.review_state);
}

interface Scene {
  t: TestApp;
  sourceA: number;
  sourceB: number;
  dramaId: number;
  close(): Promise<void>;
}

async function createScene(title: string): Promise<Scene> {
  const t = await createTestApp();
  return {
    t,
    sourceA: insertSource('manual-src-a', '源A'),
    sourceB: insertSource('manual-src-b', '源B'),
    dramaId: insertDrama(title),
    close: () => t.close(),
  };
}

/* -------------------------------------- 1. A → B resets the old-source cursor */

test('手动换源 A→B：删除旧来源游标，重置 probe_at/seen_max，保留 auto_switch 历史', async () => {
  const scene = await createScene('换源游标剧');
  try {
    const subscription = subscribe(scene.dramaId, scene.sourceA, '换源游标剧');
    const historyAt = '2026-10-30T00:00:00.000Z';
    seedAutoSwitchBookkeeping(subscription.id, {
      probeAt: '2026-10-31T12:00:00.000Z',
      seenMax: 8,
      at: historyAt,
      count: 2,
    });
    seedOldSourceCursor(subscription.id);
    assert.equal(cursorRow(subscription.id)?.backfill_pages, 3, 'precondition: old cursor exists');

    const saved = subscribe(scene.dramaId, scene.sourceB, '换源游标剧');

    assert.equal(saved.id, subscription.id, 'the same primary row is rewritten');
    const row = subscriptionRow(subscription.id);
    assert.equal(row.source_id, scene.sourceB, 'source_id now points at the new channel');
    assert.equal(cursorRow(subscription.id), undefined, 'old-channel cursor row is dropped');
    assert.equal(getBackfillPages(subscription.id), 0, 'next scan re-backfills from the head');
    assert.equal(row.auto_switch_probe_at, null, 'manual change restarts the probe cooldown');
    assert.equal(row.auto_switch_seen_max, 0);
    assert.equal(
      row.auto_switch_probe_outcome,
      null,
      'the last probe outcome belongs to the old source and is cleared',
    );
    assert.equal(row.auto_switch_at, historyAt, 'switch history is kept');
    assert.equal(row.auto_switch_count, 2);
  } finally {
    await scene.close();
  }
});

/* --------------------------------- 2. keeping the source must keep the cursor */

test('同来源重新保存：不动游标（防误删）', async () => {
  const scene = await createScene('同源保存剧');
  try {
    const subscription = subscribe(scene.dramaId, scene.sourceA, '同源保存剧');
    seedOldSourceCursor(subscription.id);
    seedAutoSwitchBookkeeping(subscription.id, {
      probeAt: '2026-10-31T12:00:00.000Z',
      seenMax: 8,
      at: '2026-10-30T00:00:00.000Z',
      count: 2,
    });
    const before = cursorRow(subscription.id);
    assert.ok(before, 'precondition: cursor exists');

    const saved = saveSubscription(scene.dramaId, {
      sourceId: scene.sourceA,
      include: ['同源保存剧', '第二季'],
      exclude: [],
      qualityPref: '1080p',
      startEpisode: 1,
      scheduleIntervalSeconds: 1800,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });

    assert.equal(saved.id, subscription.id);
    assert.equal(subscriptionRow(subscription.id).source_id, scene.sourceA);
    assert.deepEqual(cursorRow(subscription.id), before, 'cursor row is untouched');
    const row = subscriptionRow(subscription.id);
    assert.equal(row.auto_switch_probe_at, '2026-10-31T12:00:00.000Z', 'no reset without a source change');
    assert.equal(row.auto_switch_seen_max, 8);
    assert.equal(
      row.auto_switch_probe_outcome,
      'no_better_source',
      'keeping the source keeps the last outcome as well',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------- 3. candidate cleanup on a source change unchanged */

test('手动换源：保留人工确认候选，只删除机器判定候选', async () => {
  const scene = await createScene('候选清理剧');
  try {
    const subscription = subscribe(scene.dramaId, scene.sourceA, '候选清理剧');
    insertCandidate(subscription.id, scene.sourceA, scene.dramaId, 1, 'confirmed');
    insertCandidate(subscription.id, scene.sourceA, scene.dramaId, 2, 'rejected');
    insertCandidate(subscription.id, scene.sourceA, scene.dramaId, 3, 'auto');
    insertCandidate(subscription.id, scene.sourceA, scene.dramaId, 4, 'needs_review');

    subscribe(scene.dramaId, scene.sourceB, '候选清理剧');

    assert.deepEqual(
      candidateReviewStates(subscription.id),
      ['confirmed', 'rejected'],
      'human decisions survive, machine verdicts are dropped',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 4. the second change (B → A) resets too */

test('再次换源 B→A：同样删除新来源留存的游标', async () => {
  const scene = await createScene('二次换源剧');
  try {
    const subscription = subscribe(scene.dramaId, scene.sourceA, '二次换源剧');
    seedOldSourceCursor(subscription.id);
    seedAutoSwitchBookkeeping(subscription.id, {
      probeAt: '2026-10-31T12:00:00.000Z',
      seenMax: 8,
      at: '2026-10-30T00:00:00.000Z',
      count: 2,
      outcome: 'switched',
    });

    subscribe(scene.dramaId, scene.sourceB, '二次换源剧');
    assert.equal(cursorRow(subscription.id), undefined, 'first change drops the A cursor');
    assert.equal(subscriptionRow(subscription.id).auto_switch_probe_outcome, null);
    seedOldSourceCursor(subscription.id);
    assert.equal(
      cursorRow(subscription.id)?.latest_cursor,
      '7777',
      'precondition: a cursor built on B exists again',
    );

    subscribe(scene.dramaId, scene.sourceA, '二次换源剧');

    const row = subscriptionRow(subscription.id);
    assert.equal(row.source_id, scene.sourceA, 'back on A');
    assert.equal(cursorRow(subscription.id), undefined, 'B cursor is dropped as well');
    assert.equal(getBackfillPages(subscription.id), 0);
    assert.equal(row.auto_switch_probe_at, null);
    assert.equal(row.auto_switch_seen_max, 0);
    assert.equal(row.auto_switch_probe_outcome, null);
  } finally {
    await scene.close();
  }
});
