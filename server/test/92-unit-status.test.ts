/**
 * Slice arch-S2 — one answer for "who owns this unit?".
 *
 * `units.unitState()` already answered how many segments a unit expects / has /
 * misses. It now also answers `owner`, so a reader never has to combine that with
 * a second liveness rule:
 *
 *  - `live`      — a task owns the unit (worker/queue holds it, or it is parked
 *                  for a human): a scan will not re-queue it;
 *  - `retryable` — every row is revivable (`failed`, `cancelled`,
 *                  `needs_review(media_invalid)`): nothing is working, the next
 *                  scan/manual click may rebuild it;
 *  - `none`      — no task.
 *
 * The vocabulary is `task-queue.isRevivableTask` and nothing else, which is also
 * what `units.liveOwner` applies (the decision `queueing` asks before it may
 * create a task) and what the auto-switch baseline needs.
 * The regression test at the bottom pins the two read paths to the same answer:
 * `needs_review(media_invalid)` used to be "covered" for the scheduler
 * (`state NOT IN ('failed','cancelled')`) while the scan treated it as
 * re-queueable — the same tick, two answers.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  alreadyHave,
  isUnitCovered,
  liveOwner,
  maxLiveEpisode,
  unitKey,
  unitOwners,
  unitState,
  type UnitOwner,
} from '../src/services/units.ts';

/* ---------------------------------------------------------------- fixtures */

interface SceneOptions {
  mediaType?: 'tv' | 'variety' | 'movie';
}

interface TaskOptions {
  episode: number;
  season?: number;
  state?: string;
  /** `download_tasks.error_code` — `media_invalid` is the scan-retryable code. */
  errorCode?: string | null;
  segment?: number | null;
}

interface Scene {
  dramaId: number;
  addTask(options: TaskOptions): number;
  addMedia(options: {
    episode: number;
    season?: number;
    segment?: number | null;
    verifyState?: string;
  }): number;
  owner(season: number, episode: number): UnitOwner;
  close(): Promise<void>;
}

let sceneSeq = 0;

async function createScene(options: SceneOptions = {}): Promise<Scene> {
  const t = await createTestApp();
  updateSettings({ minDownloadSizeMb: 0 });
  const db = getDb();
  sceneSeq += 1;
  const tag = `unit-status-${sceneSeq}`;
  const stamp = nowIso();
  let sequence = 0;

  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas
           (title, year, total_episodes, aired_episodes, status, media_type, variety_format,
            created_at, updated_at)
         VALUES (?, 2026, NULL, NULL, 'watching', ?, NULL, ?, ?)`,
      )
      .run('单元状态测试剧', options.mediaType ?? 'tv', stamp, stamp).lastInsertRowid,
  );

  const addTask = (input: TaskOptions): number => {
    sequence += 1;
    const key = `${tag}-task-${sequence}`;
    const season = input.season ?? 1;
    const episode = ensureEpisode(dramaId, season, input.episode);
    return Number(
      db
        .prepare(
          `INSERT INTO download_tasks
             (idempotency_key, kind, episode_id, drama_id, target_path, target_quality,
              segment_index, state, priority, attempts, max_attempts, generation,
              progress_bytes, result_unknown, automated, error_code, created_at, updated_at)
           VALUES (?, 'download', ?, ?, ?, '1080p', ?, ?, 0, 0, 3, 0, 0, 0, 1, ?, ?, ?)`,
        )
        .run(
          key,
          episode.id,
          dramaId,
          `${tag}/${sequence}.mp4`,
          input.segment ?? null,
          input.state ?? 'queued',
          input.errorCode ?? null,
          stamp,
          stamp,
        ).lastInsertRowid,
    );
  };

  const addMedia = (input: {
    episode: number;
    season?: number;
    segment?: number | null;
    verifyState?: string;
  }): number => {
    sequence += 1;
    const episode = ensureEpisode(dramaId, input.season ?? 1, input.episode);
    return Number(
      db
        .prepare(
          `INSERT INTO media_files
             (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state,
              segment_index, merged_at, merged_segment_count, archived_at, created_at)
           VALUES (?, ?, '1080p', ?, 1024, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          dramaId,
          episode.id,
          `${tag}/${sequence}.mp4`,
          `sha-${tag}-${sequence}`,
          input.verifyState ?? 'verified',
          input.segment ?? null,
          stamp,
          stamp,
        ).lastInsertRowid,
    );
  };

  return {
    dramaId,
    addTask,
    addMedia,
    owner(season: number, episode: number) {
      return unitState({ dramaId, season, episode }).owner;
    },
    async close() {
      await t.close();
    },
  };
}

/* ------------------------------------------------------------ owner states */

test('92: owner 五态 — live / retryable / cancelled / 不可重建 review / 无任务', async () => {
  const scene = await createScene();
  try {
    // live: a worker/queue holds the row.
    scene.addTask({ episode: 1, state: 'queued' });
    scene.addTask({ episode: 2, state: 'downloading' });
    // retryable: the scan/manual click may rebuild these in place.
    scene.addTask({ episode: 3, state: 'failed' });
    scene.addTask({ episode: 4, state: 'needs_review', errorCode: 'media_invalid' });
    // cancelled is a user decision, but still revivable by an explicit click.
    scene.addTask({ episode: 5, state: 'cancelled' });
    // A review code that needs a human (or an adapter fix) owns its unit.
    scene.addTask({ episode: 6, state: 'needs_review', errorCode: 'archive_conflict' });
    // episode 7: no task at all.

    assert.equal(scene.owner(1, 1), 'live');
    assert.equal(scene.owner(1, 2), 'live');
    assert.equal(scene.owner(1, 3), 'retryable');
    assert.equal(scene.owner(1, 4), 'retryable');
    assert.equal(scene.owner(1, 5), 'retryable');
    assert.equal(scene.owner(1, 6), 'live');
    assert.equal(scene.owner(1, 7), 'none');

    // The bulk answer is the same answer.
    const owners = unitOwners(scene.dramaId);
    assert.equal(owners.get(unitKey(1, 1)), 'live');
    assert.equal(owners.get(unitKey(1, 3)), 'retryable');
    assert.equal(owners.get(unitKey(1, 4)), 'retryable');
    assert.equal(owners.get(unitKey(1, 5)), 'retryable');
    assert.equal(owners.get(unitKey(1, 6)), 'live');
    assert.equal(owners.has(unitKey(1, 7)), false, 'a unit without tasks has no owner entry');
  } finally {
    await scene.close();
  }
});

test('92: live 优先于 retryable（同一 unit 多分段、多任务）', async () => {
  const scene = await createScene({ mediaType: 'variety' });
  try {
    // ep1: revivable row first, live row second.
    scene.addTask({ episode: 1, segment: 1, state: 'failed' });
    scene.addTask({ episode: 1, segment: 2, state: 'queued' });
    // ep2: the live row is the older one — insertion order must not matter.
    scene.addTask({ episode: 2, segment: 1, state: 'archiving' });
    scene.addTask({ episode: 2, segment: 2, state: 'needs_review', errorCode: 'media_invalid' });
    // ep3: only revivable rows → retryable.
    scene.addTask({ episode: 3, segment: 1, state: 'failed' });
    scene.addTask({ episode: 3, segment: 2, state: 'cancelled' });

    assert.equal(scene.owner(1, 1), 'live');
    assert.equal(scene.owner(1, 2), 'live');
    assert.equal(scene.owner(1, 3), 'retryable');
  } finally {
    await scene.close();
  }
});

test('92: 分段维度 — 只有 segment 2 有活任务时 liveOwner 与 unitOwners 同答', async () => {
  const scene = await createScene({ mediaType: 'variety' });
  try {
    const segment2TaskId = scene.addTask({ episode: 1, segment: 2, state: 'downloading' });
    // Segment 1 has no task at all; ownership is a unit question, not a segment one.
    assert.equal(scene.owner(1, 1), 'live');
    assert.equal(unitOwners(scene.dramaId).get(unitKey(1, 1)), 'live');
    // The single-unit entry point answers exactly what the bulk map answers.
    const unit = liveOwner({ dramaId: scene.dramaId, season: 1, episode: 1 });
    assert.equal(unit.owner, unitOwners(scene.dramaId).get(unitKey(1, 1)));
    assert.equal(unit.owner, 'live');
    assert.equal(unit.task?.id, segment2TaskId, 'the owning row is reported');
    // The segment-scoped narrow stays exact: a split 期 still gets one task per
    // segment, so segment 1 is not "owned" by segment 2's task.
    assert.equal(
      liveOwner({ dramaId: scene.dramaId, season: 1, episode: 1, segment: 1 }).owner,
      'none',
    );
    assert.equal(
      liveOwner({ dramaId: scene.dramaId, season: 1, episode: 1, segment: 2 }).task?.id,
      segment2TaskId,
    );
  } finally {
    await scene.close();
  }
});

test('92: 电影单元 — 整个 drama 是一个 owner 作用域（无集号也同答）', async () => {
  const scene = await createScene({ mediaType: 'movie' });
  try {
    assert.equal(liveOwner({ dramaId: scene.dramaId }).owner, 'none');
    assert.equal(liveOwner({ dramaId: scene.dramaId }).task, null);
    const taskId = scene.addTask({ episode: 1, state: 'queued' });
    assert.equal(liveOwner({ dramaId: scene.dramaId }).owner, 'live');
    assert.equal(liveOwner({ dramaId: scene.dramaId }).task?.id, taskId);
    // A revivable row never owns the unit, whatever the scope.
    scene.addTask({ episode: 1, state: 'failed' });
    assert.equal(liveOwner({ dramaId: scene.dramaId }).task?.id, taskId);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ movies */

test('92: 电影单元 — 有可用媒体 vs 只有 missing 行 vs 有活任务', async () => {
  // No media, no task: nothing archived, nobody owning it.
  const empty = await createScene({ mediaType: 'movie' });
  try {
    const state = unitState({ dramaId: empty.dramaId, season: 1, episode: 1 });
    assert.deepEqual(state.archived, []);
    assert.equal(state.owner, 'none');
    assert.equal(alreadyHave({ dramaId: empty.dramaId, mediaType: 'movie' }), false);
  } finally {
    await empty.close();
  }

  // A `missing` row is audit evidence only (ADR 0007): not archived.
  const lost = await createScene({ mediaType: 'movie' });
  try {
    lost.addMedia({ episode: 1, verifyState: 'missing' });
    const state = unitState({ dramaId: lost.dramaId, season: 1, episode: 1 });
    assert.deepEqual(state.archived, []);
    assert.equal(state.owner, 'none');
    assert.equal(alreadyHave({ dramaId: lost.dramaId, mediaType: 'movie' }), false);
    assert.equal(isUnitCovered({ dramaId: lost.dramaId, season: 1, episode: 1 }), false);
  } finally {
    await lost.close();
  }

  // Usable media + a live task: archived and owned at the same time.
  const had = await createScene({ mediaType: 'movie' });
  try {
    had.addMedia({ episode: 1 });
    assert.equal(alreadyHave({ dramaId: had.dramaId, mediaType: 'movie' }), true);
    assert.equal(had.owner(1, 1), 'none');
    had.addTask({ episode: 1, state: 'verifying' });
    const state = unitState({ dramaId: had.dramaId, season: 1, episode: 1 });
    assert.deepEqual(state.archived, [1]);
    assert.equal(state.owner, 'live');
  } finally {
    await had.close();
  }
});

/* --------------------------------------------------- same-tick consistency */

test('92: 同 tick 一致性 — needs_review(media_invalid) 既不算覆盖也不算「在跑」', async () => {
  const scene = await createScene();
  try {
    // The exact defect this slice closes: a parked-but-rebuildable row.
    scene.addTask({ episode: 5, state: 'needs_review', errorCode: 'media_invalid' });

    // Scan side: nothing owns the unit, so it may be re-queued.
    assert.equal(unitState({ dramaId: scene.dramaId, season: 1, episode: 5 }).owner, 'retryable');
    const parked = liveOwner({ dramaId: scene.dramaId, season: 1, episode: 5 });
    assert.equal(parked.owner, 'retryable');
    assert.equal(parked.task, null, 'a revivable row owns nothing');

    // Auto-switch side: the same unit must not raise the "covered" baseline.
    // The old `state NOT IN ('failed','cancelled')` query answered 5 here while
    // `liveOwner` answered "not owned" — the same tick, two answers.
    assert.equal(maxLiveEpisode(scene.dramaId), 0);
    assert.equal(maxLiveEpisode(scene.dramaId, 1), 0);

    // Sanity: the baseline is not trivially 0 — one genuinely live unit raises it.
    scene.addTask({ episode: 6, state: 'queued' });
    assert.equal(unitState({ dramaId: scene.dramaId, season: 1, episode: 6 }).owner, 'live');
    assert.equal(maxLiveEpisode(scene.dramaId), 6);
    assert.equal(maxLiveEpisode(scene.dramaId, 2), 0, 'season narrows the answer');
  } finally {
    await scene.close();
  }
});

test('92: failed / cancelled 也不再抬高 baseline，其余状态仍然算', async () => {
  const scene = await createScene();
  try {
    scene.addTask({ episode: 2, state: 'failed' });
    scene.addTask({ episode: 3, state: 'cancelled' });
    assert.equal(maxLiveEpisode(scene.dramaId), 0);

    scene.addTask({ episode: 4, state: 'awaiting_manual' });
    assert.equal(maxLiveEpisode(scene.dramaId), 4);
    scene.addTask({ episode: 5, state: 'completed' });
    assert.equal(maxLiveEpisode(scene.dramaId), 5);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- bulk vs per-unit */

test('92: unitOwners() 与逐集 unitState() 在同一 fixture 上结果一致', async () => {
  const scene = await createScene({ mediaType: 'variety' });
  try {
    scene.addTask({ episode: 1, state: 'queued' });
    scene.addTask({ episode: 2, state: 'failed' });
    scene.addTask({ episode: 2, segment: 2, state: 'queued' });
    scene.addTask({ episode: 3, state: 'needs_review', errorCode: 'archive_conflict' });
    scene.addTask({ episode: 4, season: 2, state: 'cancelled' });
    scene.addMedia({ episode: 1, segment: 1 });

    const bulk = unitOwners(scene.dramaId);
    const perUnit = new Map<string, UnitOwner>();
    for (const [season, episode] of [
      [1, 1],
      [1, 2],
      [1, 3],
      [1, 4],
      [2, 4],
    ] as const) {
      const owner = unitState({ dramaId: scene.dramaId, season, episode }).owner;
      if (owner !== 'none') perUnit.set(unitKey(season, episode), owner);
    }
    assert.deepEqual([...bulk.entries()].sort(), [...perUnit.entries()].sort());
    assert.deepEqual(
      [...bulk.keys()].sort(),
      [unitKey(1, 1), unitKey(1, 2), unitKey(1, 3), unitKey(2, 4)].sort(),
    );
  } finally {
    await scene.close();
  }
});
