/**
 * Slice S1b③ — `queueing` reuses ONE availability snapshot.
 *
 * S1 moved availability/ownership into `units` (`alreadyHave` / `liveOwner` /
 * `archivedSnapshot`), but the queue side still asked per unit:
 *
 *  - `requestUnitInto` called `alreadyHave()` for every unit, and without the
 *    bulk fact that answer reads `media_files` itself (1–3 statements per unit);
 *  - `missingUnits` took its own read shape (`archivedSegmentsByUnit()`) for the
 *    same fact the snapshot carries.
 *
 * Now one `archivedSnapshot(drama.id)` answers the whole gap list, and the gap
 * decision folds the same snapshot. These tests pin:
 *
 *  1. the batch reads `media_files` exactly twice (`archivedRows` +
 *     `mergedCounts`) no matter how many units it queues, while the old per-unit
 *     read shape scales with the unit count;
 *  2. the answers are unchanged: `already_archived` from the snapshot agrees with
 *     the per-unit read for plain / `missing` / merged / split-segment units;
 *  3. `missingUnits` keeps the same gaps (merge folded) and reads the snapshot
 *     once, not per unit;
 *  4. `create: false` stays the read half: no availability read, no task,
 *     `skipped` per unit.
 */

import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode, type DramaRow } from '../src/services/download.ts';
import { missingUnits, requestUnits } from '../src/services/queueing.ts';
import type { SubscriptionRow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { alreadyHave } from '../src/services/units.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';

const BIG_BYTES = 2 * 1024 * 1024;

/* ------------------------------------------------------------------ fixture */

interface Scene {
  t: TestApp;
  addDrama(options?: { totalEpisodes?: number | null }): {
    dramaId: number;
    subscriptionId: number;
    sourceId: number;
  };
  addCandidate(options: {
    subscriptionId: number;
    sourceId: number;
    dramaId: number;
    episode: number;
    segment?: number | null;
  }): number;
  addMedia(options: {
    dramaId: number;
    episode: number;
    segment?: number | null;
    verifyState?: string;
    /** A merge product: `merged_at` set and `merged_segment_count = mergedCount`. */
    mergedCount?: number;
  }): void;
  subscription(id: number): SubscriptionRow;
  drama(id: number): DramaRow;
  close(): Promise<void>;
}

let sceneSeq = 0;

async function createScene(): Promise<Scene> {
  const t = await createTestApp();
  updateSettings({ minDownloadSizeMb: 0 });
  sceneSeq += 1;
  const tag = `avail-${sceneSeq}`;
  let mediaSeq = 0;
  const db = () => getDb();

  return {
    t,
    addDrama(options = {}) {
      const stamp = nowIso();
      const sourceId = Number(
        db()
          .prepare(
            `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
             VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
          )
          .run(`${tag}-src-${Math.random()}`, '可用性测试频道', stamp, stamp).lastInsertRowid,
      );
      const dramaId = Number(
        db()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, ?, 'watching', 'tv', ?, ?)`,
          )
          .run('可用性测试剧', options.totalEpisodes ?? null, stamp, stamp).lastInsertRowid,
      );
      const subscriptionId = seedSubscription({ dramaId, sourceId, at: stamp });
      return { dramaId, subscriptionId, sourceId };
    },
    addCandidate(options) {
      const stamp = nowIso();
      const key = `${tag}-${Math.random()}`;
      return Number(
        db()
          .prepare(
            `INSERT INTO candidates
               (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
                quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
                season_number, episode_number, segment_index, first_seen_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, '可用性测试', '1080p', ?, ?, 'ep.mp4', 'matched', '测试候选',
                     'auto', 1, ?, ?, ?, ?)`,
          )
          .run(
            options.subscriptionId,
            options.sourceId,
            options.dramaId,
            key,
            BIG_BYTES,
            `att-${key}`,
            options.episode,
            options.segment ?? null,
            stamp,
            stamp,
          ).lastInsertRowid,
      );
    },
    addMedia(options) {
      mediaSeq += 1;
      const stamp = nowIso();
      const episodeRow = ensureEpisode(options.dramaId, 1, options.episode);
      const merged = options.mergedCount !== undefined;
      const segmentIndex = merged ? null : (options.segment ?? null);
      const mergedAt = merged ? stamp : null;
      const mergedSegmentCount = merged ? options.mergedCount ?? 1 : null;
      db()
        .prepare(
          `INSERT INTO media_files
             (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state,
              segment_index, merged_at, merged_segment_count, archived_at, created_at)
           VALUES (?, ?, '1080p', ?, 1024, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          options.dramaId,
          episodeRow.id,
          `${tag}/${mediaSeq}.mp4`,
          `sha-${tag}-${mediaSeq}`,
          options.verifyState ?? 'verified',
          segmentIndex,
          mergedAt,
          mergedSegmentCount,
          stamp,
          stamp,
        );
    },
    subscription(id) {
      const row = db().prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as
        | SubscriptionRow
        | undefined;
      assert.ok(row, 'subscription row');
      return row;
    },
    drama(id) {
      const row = db().prepare('SELECT * FROM dramas WHERE id = ?').get(id) as DramaRow | undefined;
      assert.ok(row, 'drama row');
      return row;
    },
    async close() {
      await t.close();
    },
  };
}

/**
 * Count the `SELECT … FROM media_files` statements **executed** by `body`.
 *
 * `db/index.ts` caches prepared statements, so `DatabaseSync.prototype.prepare`
 * calls are no longer executions: the first batch prepares twice and every later
 * batch reuses those statements, which would count as `2, 0, 0` for three
 * batches. Patching `StatementSync.prototype.all` / `.get` counts executions,
 * which is what this slice is about (one snapshot read per batch, independent of
 * the unit count).
 *
 * `iterate()` is deliberately not patched: no code path in `server/src` uses it
 * (`grep -rn "\.iterate(" server/src` is empty), so a future caller reading
 * `media_files` through it would report 0 here and fail loudly instead of
 * silently inflating the count.
 *
 * Only reads are counted: the fixtures' `INSERT INTO media_files` does not match
 * `FROM media_files`.
 */
function countMediaReads(body: () => void): number {
  const proto = StatementSync.prototype as unknown as Record<string, unknown>;
  const originalAll = proto.all as (this: { sourceSQL: string }, ...args: unknown[]) => unknown[];
  const originalGet = proto.get as (this: { sourceSQL: string }, ...args: unknown[]) => unknown;
  let reads = 0;
  const isMediaRead = (self: { sourceSQL: string }): boolean =>
    typeof self.sourceSQL === 'string' && /\bFROM media_files\b/.test(self.sourceSQL);
  function all(this: { sourceSQL: string }, ...args: unknown[]): unknown[] {
    if (isMediaRead(this)) reads += 1;
    return originalAll.call(this, ...args);
  }
  function get(this: { sourceSQL: string }, ...args: unknown[]): unknown {
    if (isMediaRead(this)) reads += 1;
    return originalGet.call(this, ...args);
  }
  proto.all = all;
  proto.get = get;
  try {
    body();
  } finally {
    proto.all = originalAll;
    proto.get = originalGet;
  }
  return reads;
}

/* ------------------------------------------- 1. one archived read per batch */

test('129: 一批 requestUnits 只读一次归档快照——查询数与 unit 数无关', async () => {
  const scene = await createScene();
  try {
    const sizes = [1, 3, 5];
    const batchReads: number[] = [];
    const perUnitReads: number[] = [];
    for (const size of sizes) {
      const { dramaId, subscriptionId, sourceId } = scene.addDrama();
      const units: { season: number; episode: number }[] = [];
      for (let episode = 1; episode <= size; episode += 1) {
        scene.addCandidate({ subscriptionId, sourceId, dramaId, episode });
        units.push({ season: 1, episode });
      }
      const subscription = scene.subscription(subscriptionId);
      const drama = scene.drama(dramaId);

      // Control: the per-unit read shape the loop used before this slice.
      perUnitReads.push(
        countMediaReads(() => {
          for (const unit of units) {
            alreadyHave({ dramaId, mediaType: 'tv', season: unit.season, episode: unit.episode });
          }
        }),
      );

      batchReads.push(
        countMediaReads(() => {
          requestUnits(subscription, drama, units, {
            mode: 'scheduled',
            automated: true,
            airedBoundary: size,
          });
        }),
      );
    }

    assert.deepEqual(
      batchReads,
      [2, 2, 2],
      '每批只有 archivedRows + mergedCounts 两次 media_files 读，与 unit 数无关',
    );
    assert.ok(
      perUnitReads.every((reads, index) => reads >= sizes[index]),
      `逐 unit 读法至少每 unit 一次 media_files 读，实际 ${perUnitReads.join('/')}`,
    );
    assert.ok(
      perUnitReads[2] > batchReads[2],
      `5 个 unit：逐 unit ${perUnitReads[2]} 次 vs 批量 ${batchReads[2]} 次`,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- 2. same answers, per unit */

test('129: countMediaReads 计的是执行次数——1 次 vs N 次可区分', async () => {
  // Guard for the counter itself: if the patch ever stopped seeing the engine's
  // execution path (e.g. the driver moved to `iterate()`), every count would be
  // 0 and the [2, 2, 2] assertion above would only catch it indirectly here.
  const scene = await createScene();
  try {
    const one = countMediaReads(() => {
      getDb().prepare('SELECT id FROM media_files').all();
    });
    assert.equal(one, 1, '一次执行计一次');

    const three = countMediaReads(() => {
      for (let i = 0; i < 3; i += 1) getDb().prepare('SELECT id FROM media_files').all();
    });
    assert.equal(three, 3, '同一 SQL 文本执行三次计三次');

    const mixed = countMediaReads(() => {
      getDb().prepare('SELECT id FROM media_files WHERE id = ?').get(1);
      getDb().prepare('SELECT id FROM media_files WHERE id = ?').get(1);
    });
    assert.equal(mixed, 2, '`get` 路径同样计数（不与 `all` 重复计）');
  } finally {
    await scene.close();
  }
});

test('129: already_archived 判定等价——快照答题与单条读法逐条同答', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 6 });
    // ep1: 普通归档（seg1）
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.addMedia({ dramaId, episode: 1 });
    // ep2: 只有 verify_state='missing' 的行 —— ADR 0007：不可用 = 不算已有
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2 });
    scene.addMedia({ dramaId, episode: 2, verifyState: 'missing' });
    // ep3: 合并产物覆盖 1..2，没有分段行
    for (const segment of [1, 2]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 3, segment });
    }
    scene.addMedia({ dramaId, episode: 3, mergedCount: 2 });
    // ep4: 只有 seg1 归档，seg2 还缺
    for (const segment of [1, 2]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 4, segment });
    }
    scene.addMedia({ dramaId, episode: 4, segment: 1 });

    const units = [
      { season: 1, episode: 1, segment: 1 },
      { season: 1, episode: 2, segment: 1 },
      { season: 1, episode: 3, segment: 1 },
      { season: 1, episode: 3, segment: 2 },
      { season: 1, episode: 4, segment: 1 },
      { season: 1, episode: 4, segment: 2 },
    ];
    // The per-unit read shape (no snapshot) is the reference answer.
    const expected = units.map((unit) =>
      alreadyHave({ dramaId, mediaType: 'tv', ...unit }),
    );

    const outcome = requestUnits(scene.subscription(subscriptionId), scene.drama(dramaId), units, {
      mode: 'scheduled',
      automated: true,
      airedBoundary: 6,
    });
    const actual = outcome.units.map((entry) => entry.reason === 'already_archived');

    assert.deepEqual(actual, expected, '快照答题必须与逐 unit 读法逐条一致');
    assert.deepEqual(
      expected,
      [true, false, true, true, true, false],
      '归档 / missing 不可用 / 合并折叠 1..2 / 分段只归档 seg1',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 3. missingUnits reads the same fact */

test('129: missingUnits 从同一快照读归档集——缺口与合并折叠不变，且只读一次', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 8 });
    // ep1 已归档 → 不是缺口
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.addMedia({ dramaId, episode: 1 });
    // ep2 合并产物覆盖 1..2 → 两段都不缺
    for (const segment of [1, 2]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 2, segment });
    }
    scene.addMedia({ dramaId, episode: 2, mergedCount: 2 });
    // ep3 观测到 seg1/seg2，都没有归档 → 两个缺口
    for (const segment of [1, 2]) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 3, segment });
    }

    let missing: ReturnType<typeof missingUnits> = [];
    const reads = countMediaReads(() => {
      missing = missingUnits(scene.subscription(subscriptionId), scene.drama(dramaId), 8);
    });

    assert.deepEqual(
      missing.map((unit) => [unit.episode, unit.segment ?? 1]),
      [
        [3, 1],
        [3, 2],
      ],
      '缺口判定只看可用归档行，合并产物折叠为 1..2',
    );
    assert.equal(reads, 2, '读一次归档快照（rows + merged），不按 unit 展开');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ 4. create:false half */

test('129: create:false 是读半——不读归档快照、不写任务、逐 unit 报 skipped', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 4 });
    const units = [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ];
    for (const unit of units) {
      scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: unit.episode });
    }
    const subscription = scene.subscription(subscriptionId);
    const drama = scene.drama(dramaId);

    let outcome: ReturnType<typeof requestUnits> | undefined;
    const reads = countMediaReads(() => {
      outcome = requestUnits(subscription, drama, units, {
        mode: 'scheduled',
        create: false,
        airedBoundary: 4,
      });
    });

    assert.equal(reads, 0, '读半不碰 availability：一次 media_files 都不读');
    assert.deepEqual(outcome?.units.map((entry) => entry.status), ['skipped', 'skipped']);
    assert.equal(outcome?.created, 0);
    const tasks = getDb().prepare('SELECT COUNT(*) AS n FROM download_tasks').get() as {
      n: number;
    };
    assert.equal(tasks.n, 0, '读半不写任务');
  } finally {
    await scene.close();
  }
});
