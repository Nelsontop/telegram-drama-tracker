/**
 * c7 — `drama-progress.ts` owns "how far along is this drama?".
 *
 * Pinned here:
 *
 *  1. the two historical readings live in one implementation: `all` counts every
 *     `media_files` row (the library grid's reading), `usable` drops the rows
 *     reconciliation flagged `missing` (ADR-0007);
 *  2. `missing` counts enabled **primary** subscriptions only — a fallback's rows
 *     and a disabled rule never contribute;
 *  3. `total` keeps the card rule: `total_episodes`, `1` for a movie without one,
 *     `null` when unknown;
 *  4. `refreshProgress()` is the only writer of the projection: a primary
 *     recomputes coverage, a fallback (and a movie, whose coverage is empty)
 *     persists an empty list;
 *  5. `primarySubscriptionOf()` is the single answer to "which rule owns the
 *     drama" (oldest row wins);
 *  6. `progressOf()` reads a whole batch in a constant number of grouped queries.
 *
 * The interface is the test surface: everything below goes through the exported
 * functions (or reads the projection table to assert the write).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { archiveTask } from '../src/services/archive.ts';
import { createDrama } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  primarySubscriptionOf,
  progressOf,
  refreshProgress,
} from '../src/services/drama-progress.ts';
import { createTask, getTaskRow } from '../src/services/task-queue.ts';
import { createTestApp, makeMp4, seedSubscription } from '../src/testing/harness.ts';

const T = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';

/* ------------------------------------------------------------------ fixture */

let sourceSeq = 0;

function insertSource(): number {
  sourceSeq += 1;
  const key = `c7-chan-${sourceSeq}`;
  run(
    `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
     VALUES (?, ?, 'healthy', ?, ?)`,
    key,
    key,
    T,
    T,
  );
  return Number(get<{ id: number }>('SELECT id FROM sources WHERE channel_key = ?', key)?.id);
}

interface DramaSpec {
  title: string;
  totalEpisodes?: number | null;
  mediaType?: string;
}

function addDrama(spec: DramaSpec): number {
  const drama = createDrama({
    title: spec.title,
    aliases: [],
    year: null,
    totalEpisodes: spec.totalEpisodes ?? null,
    status: 'watching',
    posterUrl: null,
    notes: null,
  });
  if (spec.mediaType !== undefined) {
    run('UPDATE dramas SET media_type = ? WHERE id = ?', spec.mediaType, drama.id);
  }
  return drama.id;
}

function addEpisode(dramaId: number, season: number, episode: number): number {
  return ensureEpisode(dramaId, season, episode).id;
}

function addMedia(options: {
  dramaId: number;
  episodeId: number;
  path: string;
  verifyState?: string;
  archivedAt?: string;
}): void {
  const stamp = options.archivedAt ?? T;
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
     VALUES (?, ?, '1080p', ?, 1024, ?, ?, ?, ?)`,
    options.dramaId,
    options.episodeId,
    options.path,
    `sha-${options.path}`,
    options.verifyState ?? 'verified',
    stamp,
    stamp,
  );
}

/** Persisted gap projection of one subscription, ordered by (season, episode). */
function readMissing(subscriptionId: number): { season: number; episode: number }[] {
  return all<{ season: number; episode: number }>(
    `SELECT season, episode FROM subscription_missing
      WHERE subscription_id = ? ORDER BY season ASC, episode ASC`,
    subscriptionId,
  ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) }));
}

/* ------------------------------------------------------------------- tests */

test('c7: 两种口径共用一份实现——all 数 missing 行，usable 不数', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '口径剧', totalEpisodes: 8 });
    const ep1 = addEpisode(dramaId, 1, 1);
    const ep2 = addEpisode(dramaId, 1, 2);
    addMedia({ dramaId, episodeId: ep1, path: '口径剧/S01E01.mp4' });
    // A row reconciliation flagged `missing` is audit evidence, not media.
    addMedia({
      dramaId,
      episodeId: ep2,
      path: '口径剧/S01E02.mp4',
      verifyState: 'missing',
      archivedAt: T2,
    });

    const all0 = progressOf([dramaId], { availability: 'all' }).get(dramaId);
    const usable = progressOf([dramaId]).get(dramaId);

    assert.deepEqual(all0, { have: 2, total: 8, missing: 0, latest: T2 });
    assert.deepEqual(usable, { have: 1, total: 8, missing: 0, latest: T });
  } finally {
    await t.close();
  }
});

test('c7: missing 只数启用中的 primary 订阅（备用与停用都不算）', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '缺集剧', totalEpisodes: 8 });
    const otherDramaId = addDrama({ title: '停用剧', totalEpisodes: 8 });
    const primary = seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    const fallback = seedSubscription({
      dramaId,
      sourceId: insertSource(),
      kind: 'fallback',
      at: T,
    });
    const disabled = seedSubscription({
      dramaId: otherDramaId,
      sourceId: insertSource(),
      enabled: false,
      at: T,
    });
    for (const episode of [2, 3, 4]) {
      run(
        'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, ?)',
        primary,
        episode,
      );
    }
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 9)',
      fallback,
    );
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 9)',
      disabled,
    );

    const progress = progressOf([dramaId, otherDramaId]);
    assert.equal(progress.get(dramaId)?.missing, 3);
    assert.equal(progress.get(otherDramaId)?.missing, 0);
  } finally {
    await t.close();
  }
});

test('c7: total 保持卡片口径——电影无总集数为 1，未知为 null', async () => {
  const t = await createTestApp();
  try {
    const movieId = addDrama({ title: '电影', mediaType: 'movie' });
    const unknownId = addDrama({ title: '未知总集数' });
    const progress = progressOf([movieId, unknownId, movieId]);

    assert.equal(progress.size, 2, '重复 id 只算一次');
    assert.deepEqual(progress.get(movieId), { have: 0, total: 1, missing: 0, latest: null });
    assert.deepEqual(progress.get(unknownId), { have: 0, total: null, missing: 0, latest: null });
    assert.equal(progressOf([]).size, 0);
  } finally {
    await t.close();
  }
});

test('c7: refreshProgress 是唯一写入口——primary 重算，fallback 清空', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '重算剧', totalEpisodes: 8 });
    const ep1 = addEpisode(dramaId, 1, 1);
    addEpisode(dramaId, 1, 2);
    addEpisode(dramaId, 1, 3);
    addMedia({ dramaId, episodeId: ep1, path: '重算剧/S01E01.mp4' });
    const primary = seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    const fallback = seedSubscription({
      dramaId,
      sourceId: insertSource(),
      kind: 'fallback',
      at: T,
    });
    // Stale projections on both rows: the primary must be replaced by coverage,
    // the fallback must end up empty.
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 99)',
      primary,
    );
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 99)',
      fallback,
    );

    refreshProgress(primary);
    const expected = [
      { season: 1, episode: 2 },
      { season: 1, episode: 3 },
    ];
    assert.deepEqual(readMissing(primary), expected);
    // Idempotent: the projection is replaced, not appended (the PK would throw).
    refreshProgress(primary);
    assert.deepEqual(readMissing(primary), expected);

    refreshProgress(fallback);
    assert.deepEqual(readMissing(fallback), []);
  } finally {
    await t.close();
  }
});

test('c7: refreshProgress 吃 season 参数——显式季与主季各写各的引用', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '多季剧', totalEpisodes: 3 });
    // Both seasons have a gap at episode 2; the parameter decides which one lands.
    for (const season of [1, 2]) {
      const archived = addEpisode(dramaId, season, 1);
      addEpisode(dramaId, season, 2);
      addMedia({ dramaId, episodeId: archived, path: `多季剧/S0${season}E01.mp4` });
    }
    const primary = seedSubscription({ dramaId, sourceId: insertSource(), at: T });

    refreshProgress(primary, { season: 2 });
    assert.deepEqual(readMissing(primary), [{ season: 2, episode: 2 }], 'season 参数决定写哪一季');

    // Without the parameter the same subscription writes the primary season.
    refreshProgress(primary);
    assert.deepEqual(readMissing(primary), [{ season: 1, episode: 2 }]);
  } finally {
    await t.close();
  }
});

test('c7: 电影重算写空——单资源没有缺集', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '电影重算', mediaType: 'movie' });
    const anchor = addEpisode(dramaId, 1, 1);
    addMedia({ dramaId, episodeId: anchor, path: '电影重算/movie.mp4' });
    const primary = seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, 99)',
      primary,
    );

    refreshProgress(primary);
    assert.deepEqual(readMissing(primary), []);
  } finally {
    await t.close();
  }
});

test('c7: primarySubscriptionOf 是「哪条规则拥有这部剧」的唯一答案', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '主订阅剧', totalEpisodes: 8 });
    const bare = addDrama({ title: '无订阅剧', totalEpisodes: 8 });
    const fallback = seedSubscription({
      dramaId,
      sourceId: insertSource(),
      kind: 'fallback',
      at: T,
    });
    const first = seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    const second = seedSubscription({ dramaId, sourceId: insertSource(), at: T });

    assert.equal(primarySubscriptionOf(dramaId)?.id, first, '最旧的一条 primary 胜出');
    assert.notEqual(primarySubscriptionOf(dramaId)?.id, second);
    assert.notEqual(primarySubscriptionOf(dramaId)?.id, fallback);
    assert.equal(primarySubscriptionOf(bare), null);
  } finally {
    await t.close();
  }
});

test('c7: progressOf 一批只读三次（媒体、缺集、剧集各一），与 id 数无关', async () => {
  const t = await createTestApp();
  try {
    const ids: number[] = [];
    for (const index of [1, 2, 3]) ids.push(addDrama({ title: `批量剧 ${index}`, totalEpisodes: 8 }));

    const count = (batch: readonly number[]): { media: number; missing: number } => {
      const proto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
      const original = proto.prepare;
      let media = 0;
      let missing = 0;
      proto.prepare = function (this: unknown, sql: string) {
        if (/FROM media_files/.test(sql)) media += 1;
        if (/subscription_missing/.test(sql)) missing += 1;
        return original.call(this, sql);
      };
      try {
        progressOf(batch);
      } finally {
        proto.prepare = original;
      }
      return { media, missing };
    };

    assert.deepEqual(count([ids[0] as number]), { media: 1, missing: 1 });
    assert.deepEqual(count(ids), { media: 1, missing: 1 });
  } finally {
    await t.close();
  }
});

test('c7: 归档路径真的刷新缺集投影——入库存第 2 集后，缓存行只剩第 3 集', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama({ title: '归档刷新剧', totalEpisodes: 8 });
    const ep1 = addEpisode(dramaId, 1, 1);
    const ep2 = addEpisode(dramaId, 1, 2);
    addEpisode(dramaId, 1, 3);
    addMedia({ dramaId, episodeId: ep1, path: '归档刷新剧/S01E01.mp4' });
    const primary = seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    // Stale projection (what the last scan left behind): the archive must rewrite
    // it through `refreshProgress`, not leave it for the next scheduler tick.
    for (const episode of [2, 3, 4]) {
      run(
        'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, 1, ?)',
        primary,
        episode,
      );
    }

    const relativeTargetPath = '归档刷新剧/S01E02.mp4';
    const created = createTask({
      idempotencyKey: `c7-archive:${dramaId}:1x2`,
      episodeId: ep2,
      dramaId,
      targetPath: relativeTargetPath,
      targetQuality: '1080p',
      automated: true,
    });
    const task = getTaskRow(created.task.id);
    assert.ok(task !== null, '归档夹具需要一条 download_tasks 行');
    assert.equal(task.episode_id, ep2);

    const stagedPath = path.join(
      t.downloadsDir,
      `task-${task.id}`,
      'attempt-1',
      'staged.mp4',
    );
    await mkdir(path.dirname(stagedPath), { recursive: true });
    const bytes = makeMp4();
    await writeFile(stagedPath, bytes);
    const expectedSha256 = createHash('sha256').update(bytes).digest('hex');

    const outcome = await archiveTask({
      task,
      episodeId: ep2,
      relativeTargetPath,
      stagedPath,
      expectedSize: bytes.length,
      expectedSha256,
    });

    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    // Episode 1 and (now) 2 are archived; episode 3 is still aired-and-missing.
    assert.deepEqual(readMissing(primary), [{ season: 1, episode: 3 }]);
  } finally {
    await t.close();
  }
});
