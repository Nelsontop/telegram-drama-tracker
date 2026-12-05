/**
 * Slice arch-02 — the queueing seam.
 *
 * The module under test answers "may this unit become a task, and if not why"
 * for every path (scheduler scan, manual click, daily reconcile). These tests
 * drive it directly (no HTTP) and pin the interface the call sites rely on:
 *
 *  - `missingUnits` is read-only (no task rows, no retry/retire side effects);
 *  - blocked reasons cover every refusal (no_candidate / size_floor / not_aired /
 *    live_task / candidate_missing / already_archived / rejected_candidate /
 *    candidate_excluded / candidate_needs_confirmation);
 *  - idempotency: asking twice never creates a second row;
 *  - `queueUnit` (the one decision) behaves the same through `scheduled`,
 *    `manual` and `forced`: same task rows as the migrated routes (automated
 *    flag, idempotency key, revive semantics), one liveness rule, one floor;
 *  - retry/retire side effects are visible in the outcome;
 *  - retirement is gated by the retry policy: `retry: 'none'` (daily reconcile)
 *    never deletes a task or tombstones its candidate.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { all, get, getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode, type DramaRow } from '../src/services/download.ts';
import {
  missingUnits,
  pickBestCandidate,
  pickMovieCandidate,
  queueUnit,
  requestMovie,
  requestUnits,
  unitTaskIdempotencyKey,
} from '../src/services/queueing.ts';
import type { SubscriptionRow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { listSizeBlockedResources } from '../src/services/size-blocked.ts';
import {
  REBUILD_BACKOFF_MS,
  REBUILD_HARD_CAP,
  RETIRED_CANDIDATE_REASON,
  createTask,
  rebuildOrEscalate,
  retireExhausted,
  type TaskRow,
} from '../src/services/task-queue.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

const SMALL_BYTES = 4096;
const BIG_BYTES = 2 * 1024 * 1024;

interface Scene {
  t: TestApp;
  close(): Promise<void>;
  addDrama(options?: {
    title?: string;
    mediaType?: string;
    totalEpisodes?: number | null;
    kind?: string;
    startEpisode?: number | null;
  }): { dramaId: number; subscriptionId: number; sourceId: number };
  addCandidate(options: {
    subscriptionId: number;
    sourceId: number;
    dramaId: number;
    episode: number;
    segment?: number | null;
    sizeBytes?: number | null;
    verdict?: string;
    reviewState?: string;
    airDate?: string | null;
    part?: number | null;
  }): number;
  subscription(id: number): SubscriptionRow;
  drama(id: number): DramaRow;
}

let sceneSeq = 0;

async function createScene(): Promise<Scene> {
  const t = await createTestApp();
  updateSettings({ minDownloadSizeMb: 0 });
  const db = getDb();
  sceneSeq += 1;
  const sceneTag = `queue-${sceneSeq}`;

  const addDrama: Scene['addDrama'] = (options = {}) => {
    const stamp = nowIso();
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(`${sceneTag}-src-${Math.random()}`, '队列测试频道', stamp, stamp).lastInsertRowid,
    );
    const dramaId = Number(
      db
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES (?, 2026, ?, 'watching', ?, ?, ?)`,
        )
        .run(
          options.title ?? '队列测试剧',
          options.totalEpisodes ?? null,
          options.mediaType ?? 'tv',
          stamp,
          stamp,
        ).lastInsertRowid,
    );
    const subscriptionId = Number(
      db
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, last_scan_at, next_run_at, kind, created_at, updated_at)
           VALUES (?, ?, NULL, ?, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          dramaId,
          sourceId,
          options.startEpisode ?? null,
          options.kind ?? 'primary',
          stamp,
          stamp,
        ).lastInsertRowid,
    );
    return { dramaId, subscriptionId, sourceId };
  };

  const addCandidate: Scene['addCandidate'] = (options) => {
    const stamp = nowIso();
    const key = `${sceneTag}-${Math.random()}`;
    return Number(
      db
        .prepare(
          `INSERT INTO candidates
             (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
              quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
              season_number, episode_number, air_date, part, segment_index, first_seen_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, '队列测试', '1080p', ?, ?, 'ep.mp4', ?, '测试候选', ?,
                   1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          options.subscriptionId,
          options.sourceId,
          options.dramaId,
          key,
          options.sizeBytes === undefined ? BIG_BYTES : options.sizeBytes,
          `att-${key}`,
          options.verdict ?? 'matched',
          options.reviewState ?? 'auto',
          options.episode,
          options.airDate ?? null,
          options.part ?? null,
          options.segment ?? null,
          stamp,
          stamp,
        ).lastInsertRowid,
    );
  };

  return {
    t,
    addDrama,
    addCandidate,
    subscription(id) {
      const row = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as
        | SubscriptionRow
        | undefined;
      assert.ok(row, 'subscription row');
      return row;
    },
    drama(id) {
      const row = db.prepare('SELECT * FROM dramas WHERE id = ?').get(id) as DramaRow | undefined;
      assert.ok(row, 'drama row');
      return row;
    },
    async close() {
      await t.close();
    },
  };
}

function taskRows(subscriptionId: number): TaskRow[] {
  return all<TaskRow>(
    `SELECT t.* FROM download_tasks t
       JOIN candidates c ON c.id = t.candidate_id
      WHERE c.subscription_id = ?
      ORDER BY t.id ASC`,
    subscriptionId,
  );
}

function taskByKey(idempotencyKey: string): TaskRow | undefined {
  return get<TaskRow>('SELECT * FROM download_tasks WHERE idempotency_key = ?', idempotencyKey);
}

/* --------------------------------------------------- 1. missingUnits (read) */

test('81: missingUnits 只读——观测到的分段成为缺集，不写任务', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 6 });
    for (const segment of [1, 2, 3]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 4, segment });
    }
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 7 });

    const before = getDb().prepare('SELECT COUNT(*) AS n FROM download_tasks').get() as {
      n: number;
    };
    const missing = missingUnits(scene.subscription(subscriptionId), scene.drama(dramaId), 5);

    assert.deepEqual(
      missing.map((unit) => [unit.episode, unit.segment ?? 1]),
      [
        [4, 1],
        [4, 2],
        [4, 3],
      ],
      'episode 7 is beyond the aired boundary (5)',
    );
    const after = getDb().prepare('SELECT COUNT(*) AS n FROM download_tasks').get() as { n: number };
    assert.equal(after.n, before.n, 'the read half must never create tasks');
  } finally {
    await scene.close();
  }
});

test('81: missingUnits 沿用 fallback 订阅的显式目标集限制', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ kind: 'fallback' });
    for (const episode of [1, 2, 3]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode });
    }
    getDb()
      .prepare(
        'INSERT INTO subscription_fallback_episodes (subscription_id, season, episode) VALUES (?, 1, 2)',
      )
      .run(subscriptionId);

    const missing = missingUnits(scene.subscription(subscriptionId), scene.drama(dramaId), 3);
    assert.deepEqual(
      missing.map((unit) => unit.episode),
      [2],
      'a fallback only queues the episodes recorded on it',
    );
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------- 2. idempotency */

test('81: 同一 unit 两次请求只建一个任务（scheduled: 第二次是 live_task）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });

    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);
    const unit = { season: 1, episode: 1 };

    const first = requestUnits(subscription, drama, [unit], { mode: 'scheduled', automated: true });
    assert.equal(first.created, 1);
    assert.equal(first.units[0]?.status, 'created');
    const taskId = first.taskIds[0];
    assert.ok(taskId);

    const second = requestUnits(subscription, drama, [unit], { mode: 'scheduled', automated: true });
    assert.equal(second.created, 0);
    assert.deepEqual(second.blocked, [
      { season: 1, episode: 1, segment: 1, reason: 'live_task' },
    ]);
    assert.equal(taskRows(subscriptionId).length, 1, 'no second row');

    // Manual asks twice: the second answer is the existing row (duplicate), the
    // manual route maps that to 200 with the same task.
    const manual = requestUnits(subscription, drama, [unit], { mode: 'manual' });
    assert.equal(manual.created, 0);
    assert.equal(manual.units[0]?.status, 'duplicate');
    assert.equal(manual.units[0]?.taskId, taskId);
    assert.equal(taskRows(subscriptionId).length, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ 3. blocked reasons */

test('81: blocked 原因覆盖 体积下限/未播出/无候选/已入库/无候选行/已退休', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 10 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    // size_floor: a below-floor candidate exists but there is no rescue path yet.
    updateSettings({ minDownloadSizeMb: 1 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1, sizeBytes: SMALL_BYTES });
    const sizeFloor = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], {
      mode: 'scheduled',
      airedBoundary: 10,
    });
    assert.deepEqual(sizeFloor.blocked.map((blocked) => blocked.reason), ['size_floor']);
    assert.equal(sizeFloor.created, 0);
    updateSettings({ minDownloadSizeMb: 0 });

    // not_aired: boundary still excludes episode 5.
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 5 });
    const notAired = requestUnits(subscription, drama, [{ season: 1, episode: 5 }], {
      mode: 'scheduled',
      airedBoundary: 3,
    });
    assert.deepEqual(notAired.blocked.map((blocked) => blocked.reason), ['not_aired']);

    // no_candidate: nothing observed for episode 4.
    const noCandidate = requestUnits(subscription, drama, [{ season: 1, episode: 4 }], {
      mode: 'scheduled',
      airedBoundary: 10,
    });
    assert.deepEqual(noCandidate.blocked.map((blocked) => blocked.reason), ['no_candidate']);

    // already_archived: a usable media row for episode 5.
    const episodeRow = ensureEpisode(dramaId, 1, 5);
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
         VALUES (?, ?, '1080p', '测试剧/测试剧 - S01E05.mp4', 10, 'abc', 'verified', ?, ?)`,
      )
      .run(dramaId, episodeRow.id, nowIso(), nowIso());
    const archived = requestUnits(subscription, drama, [{ season: 1, episode: 5 }], {
      mode: 'scheduled',
      airedBoundary: 10,
    });
    assert.deepEqual(archived.blocked.map((blocked) => blocked.reason), ['already_archived']);

    // candidate_missing: the caller pinned a candidate row that does not exist.
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 7 });
    const missingCandidate = requestUnits(
      subscription,
      drama,
      [{ season: 1, episode: 7, candidateId: 999_999 }],
      { mode: 'scheduled', airedBoundary: 10 },
    );
    assert.deepEqual(missingCandidate.blocked.map((blocked) => blocked.reason), [
      'candidate_missing',
    ]);

    // rejected_candidate: a subscription scan honours the retirement tombstone.
    const retiredCandidate = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 6,
      verdict: 'excluded',
      reviewState: 'rejected',
    });
    const rejected = requestUnits(
      subscription,
      drama,
      [{ season: 1, episode: 6, candidateId: retiredCandidate }],
      { mode: 'scheduled', airedBoundary: 10 },
    );
    assert.deepEqual(rejected.blocked.map((blocked) => blocked.reason), ['rejected_candidate']);
    assert.equal(rejected.created, 0);
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await scene.close();
  }
});

/* ------------------------------------------- 4. scheduled / manual / forced */

test('81: scheduled 建自动任务，manual 建手动任务，forced 走 candidate 幂等键', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const scheduled = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], {
      mode: 'scheduled',
      automated: true,
    });
    assert.equal(scheduled.created, 1);
    const scheduledTask = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 1 }));
    assert.equal(scheduledTask?.automated, 1);
    assert.equal(scheduledTask?.state, 'queued');

    const manual = requestUnits(subscription, drama, [{ season: 1, episode: 2 }], { mode: 'manual' });
    assert.equal(manual.created, 1);
    const manualTask = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 2 }));
    assert.equal(manualTask?.automated, 0);

    // forced: only a below-floor candidate exists, the key is candidate-scoped.
    updateSettings({ minDownloadSizeMb: 1 });
    const smallCandidate = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 3,
      sizeBytes: SMALL_BYTES,
    });
    const normal = requestUnits(subscription, drama, [{ season: 1, episode: 3 }], {
      mode: 'manual',
    });
    assert.deepEqual(normal.blocked.map((blocked) => blocked.reason), ['size_floor']);

    const forced = requestUnits(
      subscription,
      drama,
      [{ season: 1, episode: 3, candidateId: smallCandidate }],
      { mode: 'forced' },
    );
    assert.equal(forced.created, 1);
    const forcedTask = get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', forced.taskIds[0]);
    assert.ok(forcedTask);
    assert.equal(forcedTask.candidate_id, smallCandidate);
    assert.equal(forcedTask.automated, 0);
    assert.match(forcedTask.idempotency_key, new RegExp(`^candidate:${smallCandidate}:`));
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await scene.close();
  }
});

test('81: manual 就地复活终态任务（failed），scheduled 走退避重建', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 4 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    requestUnits(subscription, drama, [{ season: 1, episode: 1 }], { mode: 'scheduled' });
    requestUnits(subscription, drama, [{ season: 1, episode: 2 }], { mode: 'scheduled' });
    const failedTask = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 1 }));
    const retryTaskRow = taskByKey(
      unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 2 }),
    );
    assert.ok(failedTask && retryTaskRow);
    getDb()
      .prepare("UPDATE download_tasks SET state = 'failed', error_code = 'attempts_exhausted' WHERE id = ?")
      .run(failedTask.id);
    getDb()
      .prepare("UPDATE download_tasks SET state = 'failed', error_code = 'attempts_exhausted' WHERE id = ?")
      .run(retryTaskRow.id);

    const manual = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], { mode: 'manual' });
    assert.equal(manual.created, 1);
    assert.equal(manual.units[0]?.taskId, failedTask.id, 'revived in place, same row');
    const revived = get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', failedTask.id);
    assert.ok(revived);
    assert.equal(revived.state, 'queued');
    assert.equal(revived.error_code, null);

    const scheduled = requestUnits(subscription, drama, [{ season: 1, episode: 2 }], {
      mode: 'scheduled',
    });
    assert.deepEqual(scheduled.retried, [retryTaskRow.id]);
    assert.equal(scheduled.units[0]?.status, 'retried');
    const rebuilt = get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', retryTaskRow.id);
    assert.ok(rebuilt);
    assert.equal(rebuilt.state, 'retry_scheduled');
    assert.equal(rebuilt.scheduler_rebuilds, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------ 5. retry / retire in the outcome */

test('81: retry(immediate) 与 retire 在 outcome 中可见', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 4 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const retiredCandidate = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    requestUnits(subscription, drama, [{ season: 1, episode: 1 }], { mode: 'scheduled' });
    requestUnits(subscription, drama, [{ season: 1, episode: 2 }], { mode: 'scheduled' });
    const retryable = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 1 }));
    const exhausted = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 2 }));
    assert.ok(retryable && exhausted);
    getDb()
      .prepare("UPDATE download_tasks SET state = 'needs_review', error_code = 'media_invalid' WHERE id = ?")
      .run(retryable.id);
    getDb()
      .prepare(
        "UPDATE download_tasks SET state = 'awaiting_manual', scheduler_rebuilds = ? WHERE id = ?",
      )
      .run(REBUILD_HARD_CAP, exhausted.id);

    const retriedIds: number[] = [];
    const retried = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], {
      mode: 'scheduled',
      retry: 'immediate',
      onRetried: (taskId) => retriedIds.push(taskId),
    });
    assert.deepEqual(retried.retried, [retryable.id]);
    assert.deepEqual(retriedIds, [retryable.id]);
    assert.equal(retried.units[0]?.status, 'retried');
    assert.equal(
      (getDb().prepare('SELECT state FROM download_tasks WHERE id = ?').get(retryable.id) as { state: string })
        .state,
      'queued',
    );

    const retired = requestUnits(subscription, drama, [{ season: 1, episode: 2 }], {
      mode: 'scheduled',
    });
    assert.deepEqual(retired.retired, [exhausted.id]);
    assert.equal(retired.units[0]?.status, 'retired');
    const gone = getDb()
      .prepare('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?')
      .get(exhausted.id) as { n: number };
    assert.equal(gone.n, 0, 'the exhausted auto task is deleted');
    const tombstone = getDb()
      .prepare('SELECT review_state, verdict, reason FROM candidates WHERE id = ?')
      .get(retiredCandidate) as { review_state: string; verdict: string; reason: string };
    assert.equal(tombstone.review_state, 'rejected');
    assert.equal(tombstone.verdict, 'excluded');
    assert.equal(tombstone.reason, RETIRED_CANDIDATE_REASON);
  } finally {
    await scene.close();
  }
});

test('81: retry:none（对账）不退休耗尽 awaiting_manual 任务，scheduled 策略仍退休', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 2 });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    requestUnits(subscription, drama, [{ season: 1, episode: 1 }], { mode: 'scheduled' });
    const task = taskByKey(unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 1 }));
    assert.ok(task);
    getDb()
      .prepare(
        "UPDATE download_tasks SET state = 'awaiting_manual', scheduler_rebuilds = ?, next_retry_at = NULL WHERE id = ?",
      )
      .run(REBUILD_HARD_CAP, task.id);

    // Daily reconcile: `retry: 'none'` resolves the row as live/manual and must
    // never delete it or tombstone its candidate.
    const reconcilePolicy = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], {
      mode: 'scheduled',
      retry: 'none',
    });
    assert.deepEqual(reconcilePolicy.retired, [], 'retry:none must not retire');
    assert.equal(reconcilePolicy.units[0]?.status, 'blocked');
    assert.equal(reconcilePolicy.units[0]?.reason, 'live_task');
    const still = get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', task.id);
    assert.ok(still, 'retry:none must not delete the exhausted row');
    assert.equal(still.state, 'awaiting_manual');
    assert.equal(still.scheduler_rebuilds, REBUILD_HARD_CAP);
    const untouchedCandidate = get<{ review_state: string; verdict: string }>(
      'SELECT review_state, verdict FROM candidates WHERE id = ?',
      candidateId,
    );
    assert.equal(untouchedCandidate?.review_state, 'auto', 'no candidate tombstone for reconcile');
    assert.equal(untouchedCandidate?.verdict, 'matched');

    // The scan policy still retires the same legacy row.
    const scanPolicy = requestUnits(subscription, drama, [{ season: 1, episode: 1 }], {
      mode: 'scheduled',
    });
    assert.deepEqual(scanPolicy.retired, [task.id]);
    assert.equal(scanPolicy.units[0]?.status, 'retired');
    assert.equal(
      get<{ n: number }>('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', task.id)?.n,
      0,
    );
    assert.equal(
      get<{ review_state: string }>('SELECT review_state FROM candidates WHERE id = ?', candidateId)
        ?.review_state,
      'rejected',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------- 6. movies */

test('81: requestMovie 幂等、live_task、已入库', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ mediaType: 'movie' });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const first = requestMovie(subscription, drama, { mode: 'scheduled', automated: true });
    assert.equal(first.created, 1);
    const task = taskByKey(`subscription:${subscriptionId}:movie`);
    assert.equal(task?.automated, 1);
    assert.equal(task?.candidate_id, candidateId);

    const second = requestMovie(subscription, drama, { mode: 'scheduled', automated: true });
    assert.equal(second.created, 0);
    assert.deepEqual(second.blocked.map((blocked) => blocked.reason), ['live_task']);
    assert.equal(second.units[0]?.existingTaskId, task?.id);

    // Manual movie click revives/knows the same liveness rule.
    const manual = requestMovie(subscription, drama, { mode: 'manual', automated: false });
    assert.equal(manual.created, 0);
    assert.deepEqual(manual.blocked.map((blocked) => blocked.reason), ['live_task']);

    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
         VALUES (?, ?, '1080p', '电影.mp4', 10, 'abc', 'verified', ?, ?)`,
      )
      .run(dramaId, ensureEpisode(dramaId, 1, 1).id, nowIso(), nowIso());
    const archived = requestMovie(subscription, drama, { mode: 'scheduled', automated: true });
    assert.deepEqual(archived.blocked.map((blocked) => blocked.reason), ['already_archived']);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 7. ADR 0007 at the queueing seam */

/** One `media_files` row for the movie anchor (episode 1×1). */
function addMovieMedia(dramaId: number, verifyState: string): void {
  getDb()
    .prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, '1080p', ?, 10, 'abc', ?, ?, ?)`,
    )
    .run(
      dramaId,
      ensureEpisode(dramaId, 1, 1).id,
      `电影-${verifyState}.mp4`,
      verifyState,
      nowIso(),
      nowIso(),
    );
}

test('81: 电影仅剩 missing 行时重新建任务，有可用行时仍是 already_archived', async () => {
  // (a) The file disappeared: the single media row is `missing`. ADR 0007 says
  // that is audit evidence, not availability, so the scan must rebuild a task.
  const lost = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = lost.addDrama({ mediaType: 'movie' });
    const candidateId = lost.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    addMovieMedia(dramaId, 'missing');

    const outcome = requestMovie(lost.subscription(subscriptionId), lost.drama(dramaId), {
      mode: 'scheduled',
      automated: true,
    });
    assert.equal(outcome.created, 1, 'a missing-only movie must be downloadable again');
    assert.deepEqual(outcome.blocked, []);
    const task = taskByKey(`subscription:${subscriptionId}:movie`);
    assert.equal(task?.candidate_id, candidateId);
    assert.equal(task?.state, 'queued');
  } finally {
    await lost.close();
  }

  // (b) The reverse: a usable row still answers already_archived (unchanged).
  const usable = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = usable.addDrama({ mediaType: 'movie' });
    usable.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    addMovieMedia(dramaId, 'verified');

    const outcome = requestMovie(usable.subscription(subscriptionId), usable.drama(dramaId), {
      mode: 'scheduled',
      automated: true,
    });
    assert.equal(outcome.created, 0);
    assert.deepEqual(outcome.blocked.map((blocked) => blocked.reason), ['already_archived']);
    assert.equal(taskByKey(`subscription:${subscriptionId}:movie`), undefined);
  } finally {
    await usable.close();
  }
});

test('81: requestMovie 遵守 create:false——扫描不排队时电影也不建任务', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ mediaType: 'movie' });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);
    const key = `subscription:${subscriptionId}:movie`;

    // The read half of the seam (`scanSubscriptionNow({queueMissing:false})`):
    // every mode reports the gap and writes nothing. Before this, `requestMovie`
    // ignored `create` and the scan had to short-circuit the call itself.
    for (const mode of ['scheduled', 'manual', 'forced'] as const) {
      const readOnly = requestMovie(subscription, drama, {
        mode,
        automated: mode === 'scheduled',
        create: false,
      });
      assert.equal(readOnly.created, 0, `${mode}: create:false 不建任务`);
      assert.deepEqual(readOnly.taskIds, [], `${mode}: 没有任务 id`);
      assert.deepEqual(readOnly.blocked, [], `${mode}: 可下载的缺口不是拒绝`);
      assert.equal(readOnly.units[0]?.status, 'skipped', `${mode}: 报告为 skipped`);
      assert.equal(readOnly.units[0]?.taskId, null);
    }
    assert.equal(taskByKey(key), undefined, '只读请求绝不写电影任务');

    // The write half is unchanged, and a live task still answers read-only.
    const created = requestMovie(subscription, drama, { mode: 'scheduled', automated: true });
    assert.equal(created.created, 1);
    const live = requestMovie(subscription, drama, {
      mode: 'scheduled',
      automated: true,
      create: false,
    });
    assert.equal(live.created, 0);
    assert.deepEqual(live.blocked.map((blocked) => blocked.reason), ['live_task']);
    assert.equal(taskRows(subscriptionId).length, 1, '仍然只有一个电影任务');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------ 8. queueUnit: one decision */

/** One `media_files` row for a tv episode (`verifyState` decides availability). */
function addEpisodeMedia(
  dramaId: number,
  season: number,
  episode: number,
  verifyState: string,
  path: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, '1080p', ?, 10, 'abc', ?, ?, ?)`,
    )
    .run(dramaId, ensureEpisode(dramaId, season, episode).id, path, verifyState, nowIso(), nowIso());
}

function setAllowSmallFiles(subscriptionId: number, value: boolean): void {
  getDb()
    .prepare('UPDATE subscriptions SET allow_small_files = ? WHERE id = ?')
    .run(value ? 1 : 0, subscriptionId);
}

test('81: queueUnit 三种 mode 是同一决策（automated/幂等键/forced 候选键）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    for (const episode of [1, 2]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode });
    }
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const scheduled = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'scheduled' });
    assert.equal(scheduled.status, 'created');
    assert.equal(scheduled.task?.automated, true);
    assert.equal(
      scheduled.task?.idempotencyKey,
      unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 1 }),
    );

    const manual = queueUnit(subscription, drama, { season: 1, episode: 2 }, { mode: 'manual' });
    assert.equal(manual.status, 'created');
    assert.equal(manual.task?.automated, false);
    assert.equal(
      manual.task?.idempotencyKey,
      unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 2 }),
    );

    updateSettings({ minDownloadSizeMb: 1 });
    const small = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 3,
      sizeBytes: SMALL_BYTES,
    });
    const refused = queueUnit(subscription, drama, { season: 1, episode: 3 }, {
      mode: 'manual',
      candidateId: small,
    });
    assert.equal(refused.status, 'blocked');
    assert.equal(refused.reason, 'size_floor');
    assert.equal(taskRows(subscriptionId).length, 2, 'a refusal never writes a task');

    const forced = queueUnit(subscription, drama, { season: 1, episode: 3 }, {
      mode: 'forced',
      candidateId: small,
    });
    assert.equal(forced.status, 'created');
    assert.equal(forced.task?.automated, false);
    assert.equal(forced.task?.candidateId, small);
    assert.match(forced.task?.idempotencyKey ?? '', new RegExp(`^candidate:${small}:`));
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await scene.close();
  }
});

test('81: queueUnit 钉住的候选不会被排序绕过（本人候选/别人家/退休墓碑）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    const big = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      sizeBytes: BIG_BYTES,
    });
    const small = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    // A different drama/subscription: its candidate must never be dropped into
    // this subscription's task.
    const other = scene.addDrama({ title: '别的剧' });
    const foreign = scene.addCandidate({
      subscriptionId: other.subscriptionId,
      sourceId: other.sourceId,
      dramaId: other.dramaId,
      episode: 1,
    });

    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const pinned = queueUnit(subscription, drama, { season: 1, episode: 1 }, {
      mode: 'manual',
      candidateId: small,
    });
    assert.equal(pinned.status, 'created');
    assert.equal(pinned.task?.candidateId, small, 'the pinned row wins over ranking');

    const missing = queueUnit(subscription, drama, { season: 1, episode: 2 }, {
      mode: 'manual',
      candidateId: foreign,
    });
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.reason, 'candidate_missing');

    // Retirement tombstone: the scan must not resurrect it, an explicit click
    // reports its own refusal (verdict first, floor second).
    const retired = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      verdict: 'excluded',
      reviewState: 'rejected',
    });
    const scan = queueUnit(subscription, drama, { season: 1, episode: 2 }, {
      mode: 'scheduled',
      candidateId: retired,
    });
    assert.equal(scan.reason, 'rejected_candidate');
    const click = queueUnit(subscription, drama, { season: 1, episode: 2 }, {
      mode: 'manual',
      candidateId: retired,
    });
    assert.equal(click.status, 'blocked');
    assert.equal(click.reason, 'candidate_excluded');

    // A needs_review row that a human has not confirmed yet.
    const unconfirmed = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 3,
      verdict: 'needs_review',
    });
    const confirm = queueUnit(subscription, drama, { season: 1, episode: 3 }, {
      mode: 'manual',
      candidateId: unconfirmed,
    });
    assert.equal(confirm.reason, 'candidate_needs_confirmation');
    assert.ok(big > 0);
  } finally {
    await scene.close();
  }
});

test('81: 体积下限取订阅有效下限（allow_small_files=1 放行全局下限以下的小文件）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    const small = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      sizeBytes: SMALL_BYTES,
    });
    // Same shape, no bypass: the global floor still applies.
    const plain = scene.addDrama({ title: '普通剧' });
    scene.addCandidate({
      subscriptionId: plain.subscriptionId,
      sourceId: plain.sourceId,
      dramaId: plain.dramaId,
      episode: 1,
      sizeBytes: SMALL_BYTES,
    });
    updateSettings({ minDownloadSizeMb: 1 });

    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const beforeBypass = queueUnit(subscription, drama, { season: 1, episode: 1 }, {
      mode: 'manual',
      candidateId: small,
    });
    assert.equal(beforeBypass.reason, 'size_floor', 'the global floor still applies');

    setAllowSmallFiles(subscriptionId, true);
    const bypassed = scene.subscription(subscriptionId);
    const pinned = queueUnit(bypassed, drama, { season: 1, episode: 1 }, {
      mode: 'manual',
      candidateId: small,
    });
    assert.equal(pinned.status, 'created', 'the subscription floor is 0 while bypassing');
    assert.equal(pinned.task?.candidateId, small);

    // Ranking path uses the same subscription floor, not the bare global one.
    const other = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      sizeBytes: SMALL_BYTES,
    });
    const ranked = queueUnit(bypassed, drama, { season: 1, episode: 2 }, { mode: 'manual' });
    assert.equal(ranked.status, 'created');
    assert.equal(ranked.task?.candidateId, other);

    // The other subscription has no bypass: unchanged size_floor refusal.
    const plainSubscription = scene.subscription(plain.subscriptionId);
    const plainRefusal = queueUnit(
      plainSubscription,
      scene.drama(plain.dramaId),
      { season: 1, episode: 1 },
      { mode: 'manual' },
    );
    assert.equal(plainRefusal.reason, 'size_floor');
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await scene.close();
  }
});

test('81: 同一 liveness 规则贯穿三种 mode（在跑的任务谁都不重建）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama();
    const first = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const second = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const scan = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'scheduled' });
    assert.equal(scan.status, 'created');
    const taskId = scan.taskId;
    assert.ok(taskId);

    // Manual and forced reuse the live row instead of refusing or duplicating it.
    const manual = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'manual' });
    assert.equal(manual.status, 'duplicate');
    assert.equal(manual.taskId, taskId);
    assert.equal(manual.task?.id, taskId);
    const forced = queueUnit(subscription, drama, { season: 1, episode: 1 }, {
      mode: 'forced',
      candidateId: first,
    });
    assert.equal(forced.status, 'duplicate');
    assert.equal(forced.taskId, taskId);
    assert.equal(taskRows(subscriptionId).length, 1);

    // A candidate-keyed live row (forced) is still the unit's owner: the scan
    // answers live_task instead of building a second task.
    const forcedTask = queueUnit(subscription, drama, { season: 1, episode: 2 }, {
      mode: 'forced',
      candidateId: second,
    });
    assert.equal(forcedTask.status, 'created');
    assert.ok(forcedTask.taskId);
    assert.match(forcedTask.task?.idempotencyKey ?? '', new RegExp(`^candidate:${second}:`));
    const replay = queueUnit(subscription, drama, { season: 1, episode: 2 }, { mode: 'scheduled' });
    assert.equal(replay.status, 'blocked');
    assert.equal(replay.reason, 'live_task');
    assert.equal(replay.existingTaskId, forcedTask.taskId);
    assert.equal(taskRows(subscriptionId).length, 2);
  } finally {
    await scene.close();
  }
});

test('81: ADR-0007 missing 媒体不算已入库，queueUnit 各 mode 都会重建任务', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 2 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    addEpisodeMedia(dramaId, 1, 1, 'missing', '测试剧/测试剧 - S01E01 - 1080p.mp4');
    addEpisodeMedia(dramaId, 1, 2, 'missing', '测试剧/测试剧 - S01E02 - 1080p.mp4');

    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    const scan = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'scheduled' });
    assert.equal(scan.status, 'created', 'a missing media row must not block the scan');
    const manual = queueUnit(subscription, drama, { season: 1, episode: 2 }, { mode: 'manual' });
    assert.equal(manual.status, 'created', 'nor an explicit click');
    assert.equal(taskRows(subscriptionId).length, 2);

    // A usable row (any verify_state other than missing) is still already_archived
    // in every mode.
    addEpisodeMedia(dramaId, 1, 1, 'verified', '测试剧/测试剧 - S01E01 - 1080p - verified.mp4');
    const scanAgain = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'scheduled' });
    assert.equal(scanAgain.status, 'blocked');
    assert.equal(scanAgain.reason, 'already_archived');
    const clickAgain = queueUnit(subscription, drama, { season: 1, episode: 1 }, { mode: 'manual' });
    assert.equal(clickAgain.reason, 'already_archived');
  } finally {
    await scene.close();
  }
});

test('81: /api/candidates/:id/download 由 queueUnit 决策（allow_small_files 放行/入库拒绝/重复）', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({ minDownloadSizeMb: 1 });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const db = getDb();
    const stamp = nowIso();
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES ('route-seam', '接口测试频道', NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(stamp, stamp).lastInsertRowid,
    );
    const dramaId = Number(
      db
        .prepare(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('接口测试剧', 2026, 3, 'watching', 'tv', ?, ?)`,
        )
        .run(stamp, stamp).lastInsertRowid,
    );
    const subscriptionId = Number(
      db
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, allow_small_files, created_at, updated_at)
           VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, 1, ?, ?)`,
        )
        .run(dramaId, sourceId, stamp, stamp).lastInsertRowid,
    );
    const candidate = (episode: number): number =>
      Number(
        db
          .prepare(
            `INSERT INTO candidates
               (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
                quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
                season_number, episode_number, first_seen_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, '接口测试', '1080p', ?, ?, 'ep.mp4', 'matched', '测试候选',
                     'auto', 1, ?, ?, ?)`,
          )
          .run(
            subscriptionId,
            sourceId,
            dramaId,
            `route-${episode}-${Math.random()}`,
            SMALL_BYTES,
            `att-route-${episode}-${Math.random()}`,
            episode,
            stamp,
            stamp,
          ).lastInsertRowid,
      );

    // The QQ size-floor accept path creates the subscription with the bypass; a
    // matched-but-below-floor candidate must download through the candidate route
    // (this is the bug slice 02 fixes: the route used the bare global floor).
    const first = candidate(1);
    const created = await t.client.post(`/api/candidates/${first}/download`);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((created.body as { task: { automated: boolean } }).task.automated, false);

    const duplicate = await t.client.post(`/api/candidates/${first}/download`);
    assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
    assert.equal((duplicate.body as { duplicate: boolean }).duplicate, true);
    assert.equal(
      (duplicate.body as { task: { id: number } }).task.id,
      (created.body as { task: { id: number } }).task.id,
    );

    // Body `episode` is an explicit identity override: the click plans the
    // requested episode, not the candidate's parsed one (historic contract).
    const parsed5 = candidate(5);
    const overridden = await t.client.post(`/api/candidates/${parsed5}/download`, { episode: 7 });
    assert.equal(overridden.status, 201, JSON.stringify(overridden.body));
    const overriddenTask = get<{ episode_id: number; idempotency_key: string }>(
      'SELECT episode_id, idempotency_key FROM download_tasks WHERE id = ?',
      (overridden.body as { task: { id: number } }).task.id,
    );
    assert.ok(overriddenTask);
    assert.equal(overriddenTask.idempotency_key, `subscription:${subscriptionId}:episode:1x7`);
    assert.equal(
      get<{ episode_number: number }>(
        'SELECT episode_number FROM episodes WHERE id = ?',
        overriddenTask.episode_id,
      )?.episode_number,
      7,
    );

    // Bypass gone: the subscription floor refuses with the historical payload.
    db.prepare('UPDATE subscriptions SET allow_small_files = 0 WHERE id = ?').run(subscriptionId);
    const belowFloor = candidate(2);
    const refused = await t.client.post(`/api/candidates/${belowFloor}/download`);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    const error = (refused.body as { error: { message: string; details: Record<string, unknown> } })
      .error;
    assert.match(error.message, /小于最小下载限制/);
    assert.equal(error.details.sizeBytes, SMALL_BYTES);
    assert.equal(error.details.minSizeBytes, 1024 * 1024);

    // The archive gate now lives in the seam too (the route had none).
    const archivedCandidate = candidate(3);
    addEpisodeMedia(dramaId, 1, 3, 'verified', '接口测试剧/接口测试剧 - S01E03 - 1080p.mp4');
    const archived = await t.client.post(`/api/candidates/${archivedCandidate}/download`);
    assert.equal(archived.status, 409, JSON.stringify(archived.body));
    assert.match((archived.body as { error: { message: string } }).error.message, /已入库/);
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await t.close();
  }
});

test('81: episodeOverride 把钉住的候选排进指定集；缺省时集号不符仍被拒绝', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 10 });
    const parsed5 = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 5 });
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    // (a) Explicit override: the requested episode wins over the candidate's own
    // parsed number (candidate-download body `episode`), and the task/episode row
    // is built for that episode.
    const overridden = queueUnit(
      subscription,
      drama,
      { season: 1, episode: 7, candidateId: parsed5 },
      {
        mode: 'manual',
        candidateId: parsed5,
        episodeOverride: { season: 1, episode: 7 },
      },
    );
    assert.equal(overridden.status, 'created', JSON.stringify(overridden));
    assert.equal(overridden.task?.candidateId, parsed5);
    assert.equal(
      overridden.task?.idempotencyKey,
      unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 7 }),
    );
    assert.match(overridden.task?.targetPath ?? '', /S01E07/);
    const seven = get<{ season_number: number; episode_number: number }>(
      'SELECT season_number, episode_number FROM episodes WHERE id = ?',
      overridden.task?.episodeId ?? -1,
    );
    assert.deepEqual([seven?.season_number, seven?.episode_number], [1, 7]);

    // (b) No override: the same pin for a different episode is a documented
    // `candidate_missing` refusal (the candidate's parsed episode must match).
    const mismatch = queueUnit(subscription, drama, { season: 1, episode: 8 }, {
      mode: 'manual',
      candidateId: parsed5,
    });
    assert.equal(mismatch.status, 'blocked');
    assert.equal(mismatch.reason, 'candidate_missing');
    assert.equal(taskRows(subscriptionId).length, 1, 'the refusal writes nothing');

    // (c) Season defaults to the requested unit's season when only the episode is
    // overridden.
    const episodeOnly = queueUnit(subscription, drama, { season: 1, episode: 9 }, {
      mode: 'manual',
      candidateId: parsed5,
      episodeOverride: { episode: 9 },
    });
    assert.equal(episodeOnly.status, 'created', JSON.stringify(episodeOnly));
    assert.equal(
      episodeOnly.task?.idempotencyKey,
      unitTaskIdempotencyKey(subscriptionId, { season: 1, episode: 9 }),
    );
    assert.equal(taskRows(subscriptionId).length, 2);
  } finally {
    await scene.close();
  }
});

/* --------------------- 10. size-blocked liveness uses the shared vocabulary */

test('81: size-blocked 救护清单与队列同一条 live 规则（needs_review(media_invalid) 不压住）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 2 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      sizeBytes: SMALL_BYTES,
    });
    updateSettings({ minDownloadSizeMb: 1 });

    const episode = ensureEpisode(dramaId, 1, 1);
    const created = createTask({
      idempotencyKey: `size-blocked:${dramaId}:1x1`,
      candidateId,
      episodeId: episode.id,
      dramaId,
      targetPath: '体积门槛/1x1.mp4',
    });
    const setState = (state: string, errorCode: string | null): void => {
      getDb()
        .prepare('UPDATE download_tasks SET state = ?, error_code = ? WHERE id = ?')
        .run(state, errorCode, created.task.id);
    };
    const rescues = (): number[] =>
      listSizeBlockedResources({ dramaId, subscriptionId, airedBoundary: 1 }).map(
        (resource) => resource.candidateId,
      );

    // A live task still owns the unit: nothing to rescue.
    setState('queued', null);
    assert.deepEqual(rescues(), []);

    // The fix: a scan-retryable row no longer counts as live, so the below-floor
    // resource is offered again (before it was masked by `state NOT IN (...)`).
    setState('needs_review', 'media_invalid');
    assert.deepEqual(rescues(), [candidateId]);

    setState('failed', 'attempts_exhausted');
    assert.deepEqual(rescues(), [candidateId]);

    // Review codes that need a human are not scan-retryable → still live
    // (unchanged).
    setState('needs_review', 'archive_conflict');
    assert.deepEqual(rescues(), []);

    // `cancelled` is a user decision that does not own the unit either (the scan
    // may record it again), exactly like `units.liveOwner` — the rescue
    // stays on offer (unchanged behaviour).
    setState('cancelled', null);
    assert.deepEqual(rescues(), [candidateId]);
  } finally {
    updateSettings({ minDownloadSizeMb: 0 });
    await scene.close();
  }
});
