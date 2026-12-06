/**
 * B2: library-card ingestion progress on `GET /api/dramas`.
 *
 * Contract: every listed drama carries
 *   progress = { have, total, latestArchivedAt, missing }
 * where `have` is COUNT(DISTINCT media_files.episode_id), `total` is
 * `total_episodes` (1 for a movie without one), `latestArchivedAt` is
 * MAX(media_files.archived_at), and `missing` sums the `subscription_missing`
 * row counts of the drama's enabled primary subscriptions (same accounting as
 * `/api/home/summary`). Both aggregates are bulk queries for the whole list
 * (no N+1), and the fields are present even when nothing is archived.
 *
 * Run: node --test server/test/32-drama-progress.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedSubscription, createTestApp, type TestApp } from '../src/testing/harness.ts';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createDrama, listDramas, type DramaDTO } from '../src/services/catalog.ts';
/**
 * Seed the persisted gap projection directly. The production write entry is
 * `progress.refreshProgress()` (recompute + write); a test that only needs rows
 * to exist writes them here instead of calling a production path out of context.
 */
function seedMissingProjection(
  subscriptionId: number,
  refs: readonly { season: number; episode: number }[],
): void {
  run('DELETE FROM subscription_missing WHERE subscription_id = ?', subscriptionId);
  for (const ref of refs) {
    run(
      'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
      subscriptionId,
      ref.season,
      ref.episode,
    );
  }
}


/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

function insertEpisode(dramaId: number, episode: number, season = 1): number {
  return run(
    `INSERT INTO episodes (drama_id, season_number, episode_number, title)
     VALUES (?, ?, ?, ?)`,
    dramaId,
    season,
    episode,
    `第${episode}集`,
  ).lastInsertRowid;
}

let mediaSeq = 0;

function insertMediaFile(dramaId: number, episodeId: number, archivedAt: string): number {
  mediaSeq += 1;
  return run(
    `INSERT INTO media_files (
       drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
       verify_state, archived_at, created_at
     ) VALUES (?, ?, NULL, '1080p', ?, 2048, ?, 'verified', ?, ?)`,
    dramaId,
    episodeId,
    `/media/fixture-${mediaSeq}.mp4`,
    String(mediaSeq).padStart(64, '0'),
    archivedAt,
    archivedAt,
  ).lastInsertRowid;
}

/** Movies are catalog rows with `media_type='movie'` and no total episodes. */
function insertMovie(title: string): number {
  const now = nowIso();
  return run(
    `INSERT INTO dramas (
       title, year, total_episodes, status, poster_url, notes,
       media_type, created_at, updated_at
     ) VALUES (?, 2024, NULL, 'watching', NULL, NULL, 'movie', ?, ?)`,
    title,
    now,
    now,
  ).lastInsertRowid;
}

function listedProgress(dramas: DramaDTO[], dramaId: number): DramaDTO['progress'] {
  const drama = dramas.find((item) => item.id === dramaId);
  assert.ok(drama, `drama ${dramaId} missing from listDramas()`);
  return drama.progress;
}

let sourceSeq = 0;

function insertSource(): number {
  sourceSeq += 1;
  const now = nowIso();
  return run(
    `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
     VALUES (?, ?, 'healthy', ?, ?)`,
    `progress-fixture-${sourceSeq}`,
    `进度测试频道 ${sourceSeq}`,
    now,
    now,
  ).lastInsertRowid;
}

function insertSubscription(
  dramaId: number,
  missing: { season: number; episode: number }[] | null,
  options: { enabled?: boolean; kind?: string } = {},
): number {
  const now = nowIso();
  const subscriptionId = seedSubscription({
    dramaId,
    sourceId: insertSource(),
    enabled: options.enabled !== false,
    kind: (options.kind ?? 'primary') as 'primary' | 'fallback' | 'bot',
    at: now,
  });
  // `subscription_missing` is authoritative.
  seedMissingProjection(subscriptionId, missing ?? []);
  return subscriptionId;
}

function insertMissingDrama(title: string): number {
  return run(
    `INSERT INTO dramas (
       title, year, total_episodes, status, poster_url, notes,
       media_type, created_at, updated_at
     ) VALUES (?, 2026, 40, 'watching', NULL, NULL, 'tv', ?, ?)`,
    title,
    nowIso(),
    nowIso(),
  ).lastInsertRowid;
}

/* ------------------------------------------------------------------ */
/* listDramas aggregation                                             */
/* ------------------------------------------------------------------ */

test('新剧 total=40 入库两集：have=2 / total=40 / latestArchivedAt 取最大值', async () => {
  const t: TestApp = await createTestApp();
  try {
    const drama = createDrama({
      title: '庆余年',
      aliases: ['庆余年 第二季'],
      year: 2024,
      totalEpisodes: 40,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    // Single-row paths do not aggregate media; the field is explicitly null.
    assert.equal(drama.progress, null);

    const first = insertEpisode(drama.id, 1);
    const second = insertEpisode(drama.id, 2);
    insertMediaFile(drama.id, first, '2026-10-01T08:00:00.000Z');
    insertMediaFile(drama.id, second, '2026-10-03T09:30:00.000Z');

    const progress = listedProgress(listDramas(), drama.id);
    assert.ok(progress);
    assert.equal(progress.have, 2);
    assert.equal(progress.total, 40);
    assert.equal(progress.latestArchivedAt, '2026-10-03T09:30:00.000Z');
  } finally {
    await t.close();
  }
});

test('无媒体的剧仍返回 progress 对象（have=0, latestArchivedAt=null）', async () => {
  const t = await createTestApp();
  try {
    const drama = createDrama({
      title: '嫁金钗',
      aliases: [],
      year: 2026,
      totalEpisodes: 33,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    // Episode rows without archived files must not count as "have".
    insertEpisode(drama.id, 1);

    const progress = listedProgress(listDramas(), drama.id);
    assert.ok(progress);
    assert.equal(progress.have, 0);
    assert.equal(progress.total, 33);
    assert.equal(progress.latestArchivedAt, null);
  } finally {
    await t.close();
  }
});

test('电影 total_episodes 为空时 total=1，入库后 have=1', async () => {
  const t = await createTestApp();
  try {
    const movieId = insertMovie('老江湖');
    const before = listedProgress(listDramas(), movieId);
    assert.ok(before);
    assert.equal(before.total, 1);
    assert.equal(before.have, 0);
    assert.equal(before.latestArchivedAt, null);

    // Movie mode still stores exactly one episode row (media_files.episode_id is NOT NULL).
    const episodeId = insertEpisode(movieId, 1);
    insertMediaFile(movieId, episodeId, '2026-10-28T03:55:11.807Z');

    const after = listedProgress(listDramas(), movieId);
    assert.ok(after);
    assert.equal(after.total, 1);
    assert.equal(after.have, 1);
    assert.equal(after.latestArchivedAt, '2026-10-28T03:55:11.807Z');
  } finally {
    await t.close();
  }
});

test('同一集的多个媒体文件只算一集（COUNT DISTINCT）', async () => {
  const t = await createTestApp();
  try {
    const drama = createDrama({
      title: '空枪',
      aliases: [],
      year: 2024,
      totalEpisodes: 10,
      status: 'watching',
      posterUrl: null,
      notes: null,
    });
    const episode = insertEpisode(drama.id, 1);
    insertMediaFile(drama.id, episode, '2026-10-02T00:00:00.000Z');
    insertMediaFile(drama.id, episode, '2026-10-04T00:00:00.000Z');

    const progress = listedProgress(listDramas(), drama.id);
    assert.ok(progress);
    assert.equal(progress.have, 1);
    assert.equal(progress.total, 10);
    assert.equal(progress.latestArchivedAt, '2026-10-04T00:00:00.000Z');
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* missing-episode aggregation                                        */
/* ------------------------------------------------------------------ */

test('启用订阅的 subscription_missing 行数进入 progress.missing', async () => {
  const t = await createTestApp();
  try {
    const dramaId = insertMissingDrama('尚公主');
    insertSubscription(dramaId, [
      { season: 1, episode: 3 },
      { season: 1, episode: 7 },
      { season: 1, episode: 9 },
    ]);

    const progress = listedProgress(listDramas(), dramaId);
    assert.ok(progress);
    assert.equal(progress.missing, 3);
    assert.equal(progress.total, 40);
    assert.equal(progress.have, 0);
  } finally {
    await t.close();
  }
});

test('多订阅按 drama 求和，disabled 订阅不计入', async () => {
  const t = await createTestApp();
  try {
    const first = insertMissingDrama('多订阅剧 A');
    const second = insertMissingDrama('多订阅剧 B');
    insertSubscription(first, [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ]);
    insertSubscription(first, [{ season: 1, episode: 5 }]);
    insertSubscription(first, [{ season: 1, episode: 6 }], { enabled: false });
    insertSubscription(second, [{ season: 2, episode: 4 }]);

    const dramas = listDramas();
    assert.equal(listedProgress(dramas, first)?.missing, 3);
    assert.equal(listedProgress(dramas, second)?.missing, 1);
  } finally {
    await t.close();
  }
});

test('无订阅、disabled 订阅或 fallback 订阅时 missing=0', async () => {
  const t = await createTestApp();
  try {
    const noSubscription = insertMissingDrama('无订阅剧');
    const disabledOnly = insertMissingDrama('禁用订阅剧');
    insertSubscription(disabledOnly, [{ season: 1, episode: 1 }], { enabled: false });
    const fallbackOnly = insertMissingDrama('补源订阅剧');
    insertSubscription(fallbackOnly, [{ season: 1, episode: 2 }], { kind: 'fallback' });

    const dramas = listDramas();
    assert.equal(listedProgress(dramas, noSubscription)?.missing, 0);
    assert.equal(listedProgress(dramas, disabledOnly)?.missing, 0);
    assert.equal(listedProgress(dramas, fallbackOnly)?.missing, 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* HTTP surface                                                       */
/* ------------------------------------------------------------------ */

test('GET /api/dramas 返回 progress 字段且既有排序/字段不变', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const created = await t.client.post('/api/dramas', {
      title: '尚公主',
      totalEpisodes: 40,
      year: 2026,
      mediaType: 'tv',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;

    const first = insertEpisode(dramaId, 1);
    const second = insertEpisode(dramaId, 2);
    insertMediaFile(dramaId, first, '2026-10-20T10:00:00.000Z');
    insertMediaFile(dramaId, second, '2026-10-28T10:25:55.890Z');

    const response = await t.client.get('/api/dramas');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { dramas: Array<DramaDTO & { mediaType?: string }> };
    assert.equal(body.dramas.length, 1);
    const [drama] = body.dramas;
    assert.ok(drama);
    assert.equal(drama.id, dramaId);
    assert.equal(drama.title, '尚公主');
    assert.equal(drama.totalEpisodes, 40);
    assert.equal(drama.mediaType, 'tv');
    assert.ok(drama.progress, 'progress must be present on list responses');
    assert.equal(drama.progress.have, 2);
    assert.equal(drama.progress.total, 40);
    assert.equal(drama.progress.latestArchivedAt, '2026-10-28T10:25:55.890Z');

    // Status filter still narrows the list and keeps the same progress shape.
    const filtered = await t.client.get('/api/dramas?status=paused');
    assert.equal(filtered.status, 200);
    assert.equal((filtered.body as { dramas: DramaDTO[] }).dramas.length, 0);
  } finally {
    await t.close();
  }
});

test('GET /api/dramas 返回 progress.missing', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const created = await t.client.post('/api/dramas', {
      title: '缺集接口剧',
      totalEpisodes: 24,
      year: 2026,
      mediaType: 'tv',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;
    insertSubscription(dramaId, [
      { season: 1, episode: 2 },
      { season: 1, episode: 11 },
    ]);

    const response = await t.client.get('/api/dramas');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { dramas: DramaDTO[] };
    const drama = body.dramas.find((item) => item.id === dramaId);
    assert.ok(drama?.progress);
    assert.equal(drama.progress.missing, 2);
  } finally {
    await t.close();
  }
});
