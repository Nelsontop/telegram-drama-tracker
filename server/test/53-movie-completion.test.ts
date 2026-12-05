/**
 * task-37: movie completion (电影 = 单资源).
 *
 * Contract under test:
 *   1. `deriveAiredBoundary(movie)` = `{1, auto_completed}` when an archived
 *      `media_files` row exists (`verify_state <> 'missing'`, the system-wide
 *      "archived" rule), `{0, observed}` when not — read-only (no status/event
 *      writes);
 *   2. `syncAiredCompletion(movie)` persists watching → completed exactly once,
 *      with one `已自动识别完结` event carrying the movie media file; it never
 *      auto-reverts and never touches paused/dropped/planned;
 *   3. movie coverage reports `completedAutoDetected` from archived media;
 *   4. a movie is completed by the archive path itself;
 *   5. TV behavior is unchanged (a TV drama with unknown total is not completed).
 *
 * Run: node --test server/test/53-movie-completion.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  computeCoverage,
  deriveAiredBoundary,
  syncAiredCompletion,
} from '../src/services/coverage.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const PASSWORD = 'test-password-123';
const CHANNEL_KEY = 'movie-completion-channel';

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

function autoCompleteEventCount(dramaId: number): number {
  return count(
    "SELECT COUNT(*) AS n FROM events WHERE ref_type = 'drama' AND ref_id = ? AND message LIKE '已自动识别完结%'",
    String(dramaId),
  );
}

function statusOf(dramaId: number): string {
  return get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', dramaId)?.status ?? '';
}

interface DramaSeed {
  id?: number;
  title: string;
  mediaType: 'tv' | 'movie';
  status?: string;
  totalEpisodes?: number | null;
}

function insertDrama(seed: DramaSeed): number {
  const now = nowIso();
  return run(
    `INSERT INTO dramas (title, total_episodes, status, media_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    seed.title,
    seed.totalEpisodes ?? null,
    seed.status ?? 'watching',
    seed.mediaType,
    now,
    now,
  ).lastInsertRowid;
}

/** Movies anchor their single file to the internal S01E01 row (media_files.episode_id is NOT NULL). */
function insertMedia(
  dramaId: number,
  suffix: string,
  verifyState: 'verified' | 'missing' = 'verified',
): { episodeId: number; mediaFileId: number } {
  const existingAnchor = get<{ id: number }>(
    'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 1',
    dramaId,
  );
  const episodeId =
    existingAnchor?.id ??
    run(
      'INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, 1)',
      dramaId,
    ).lastInsertRowid;
  const now = nowIso();
  const mediaFileId = run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
     VALUES (?, ?, NULL, '1080p', ?, 2048, ?, ?, ?, ?)`,
    dramaId,
    episodeId,
    `/media/${dramaId}/${suffix}.mp4`,
    `sha256-${dramaId}-${suffix}`,
    verifyState,
    now,
    now,
  ).lastInsertRowid;
  return { episodeId, mediaFileId };
}

/* ------------------------------------------------------------------ */
/* a) movie + media: persisted completion, one event, idempotent       */
/* ------------------------------------------------------------------ */

test('电影已入库：syncAiredCompletion 置 completed、写 1 条事件、二次调用幂等', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const dramaId = insertDrama({ title: '尚公主', mediaType: 'movie' });
    const media = insertMedia(dramaId, 'shang');

    const first = syncAiredCompletion(dramaId);
    assert.equal(first.statusChanged, 'completed');
    assert.deepEqual(first.boundary, { boundary: 1, source: 'auto_completed' });
    assert.equal(statusOf(dramaId), 'completed');
    assert.equal(autoCompleteEventCount(dramaId), 1);

    const event = get<{
      category: string;
      ref_type: string;
      ref_id: string;
      message: string;
      data_json: string;
    }>(
      "SELECT category, ref_type, ref_id, message, data_json FROM events WHERE ref_type = 'drama' AND ref_id = ? ORDER BY id DESC LIMIT 1",
      String(dramaId),
    );
    assert.ok(event);
    assert.equal(event.category, 'catalog');
    assert.equal(event.ref_type, 'drama');
    assert.equal(event.ref_id, String(dramaId));
    assert.ok(event.message.startsWith('已自动识别完结'), event.message);
    assert.ok(event.message.includes('电影已入库'), event.message);
    const data = JSON.parse(event.data_json) as {
      autoCompletion?: boolean;
      mediaType?: string;
      mediaFileId?: number;
    };
    assert.equal(data.autoCompletion, true);
    assert.equal(data.mediaType, 'movie');
    assert.equal(data.mediaFileId, media.mediaFileId);

    // Idempotent: no second event, no status churn.
    const second = syncAiredCompletion(dramaId);
    assert.equal(second.statusChanged, null);
    assert.deepEqual(second.boundary, { boundary: 1, source: 'auto_completed' });
    assert.equal(autoCompleteEventCount(dramaId), 1);
    assert.equal(statusOf(dramaId), 'completed');

    // Movies never auto-revert: deleting the file keeps `completed`.
    run('DELETE FROM media_files WHERE drama_id = ?', dramaId);
    syncAiredCompletion(dramaId);
    assert.equal(statusOf(dramaId), 'completed');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM events WHERE ref_type = 'drama' AND ref_id = ? AND message LIKE '已自动回退%'",
        String(dramaId),
      ),
      0,
    );
  } finally {
    await t.close();
  }
});

test('电影 paused/dropped/planned：有媒体也不被自动改为 completed', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    for (const status of ['paused', 'dropped', 'planned']) {
      const dramaId = insertDrama({ title: `电影-${status}`, mediaType: 'movie', status });
      insertMedia(dramaId, status);
      const result = syncAiredCompletion(dramaId);
      assert.equal(result.statusChanged, null, status);
      assert.equal(statusOf(dramaId), status, status);
      assert.equal(autoCompleteEventCount(dramaId), 0, status);
    }
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* b) movie without media: stays watching, observed boundary            */
/* ------------------------------------------------------------------ */

test('电影未入库：保持 watching、无事件、边界 observed=0', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const dramaId = insertDrama({ title: '误杀', mediaType: 'movie' });
    const result = syncAiredCompletion(dramaId);
    assert.equal(result.statusChanged, null);
    assert.deepEqual(result.boundary, { boundary: 0, source: 'observed' });
    assert.equal(statusOf(dramaId), 'watching');
    assert.equal(autoCompleteEventCount(dramaId), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* c) deriveAiredBoundary: read-only, both movie outcomes               */
/* ------------------------------------------------------------------ */

test('deriveAiredBoundary：电影有媒体 → {1, auto_completed}，无媒体 → {0, observed}（不写库）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const emptyId = insertDrama({ title: '空电影', mediaType: 'movie' });
    assert.deepEqual(deriveAiredBoundary(emptyId).boundary, { boundary: 0, source: 'observed' });

    const withMediaId = insertDrama({ title: '有片电影', mediaType: 'movie' });
    insertMedia(withMediaId, 'present');
    const derived = deriveAiredBoundary(withMediaId);
    assert.deepEqual(derived.boundary, { boundary: 1, source: 'auto_completed' });
    assert.equal(statusOf(withMediaId), 'watching', '读时派生不得回写 status');
    assert.equal(autoCompleteEventCount(withMediaId), 0, '读时派生不得写事件');

    // Explicit inputs do not change the movie rule.
    assert.deepEqual(
      deriveAiredBoundary(withMediaId, { status: 'watching', totalEpisodes: 40 }).boundary,
      { boundary: 1, source: 'auto_completed' },
    );
  } finally {
    await t.close();
  }
});

test('电影媒体行 verify_state=missing：不算归档，不置 completed、无事件、边界 observed', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const dramaId = insertDrama({ title: '文件丢失电影', mediaType: 'movie' });
    insertMedia(dramaId, 'lost', 'missing');

    const result = syncAiredCompletion(dramaId);
    assert.equal(result.statusChanged, null);
    assert.deepEqual(result.boundary, { boundary: 0, source: 'observed' });
    assert.equal(statusOf(dramaId), 'watching');
    assert.equal(autoCompleteEventCount(dramaId), 0);

    // Same helper ⇒ deriveAiredBoundary agrees.
    assert.deepEqual(deriveAiredBoundary(dramaId).boundary, { boundary: 0, source: 'observed' });

    // Coverage: missing rows are not "have" either (same rule as tv).
    const coverage = computeCoverage({ dramaId, totalEpisodes: null, startEpisode: 1 });
    assert.equal(coverage.completedAutoDetected, false);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.equal(coverage.have, 0);
    assert.equal(coverage.special, 'movie');
  } finally {
    await t.close();
  }
});

test('电影同时有 missing 与 verified 行：以 verified 行判定完结（事件指向该行）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const dramaId = insertDrama({ title: '一条丢失一条有效', mediaType: 'movie' });
    insertMedia(dramaId, 'lost-first', 'missing');
    const valid = insertMedia(dramaId, 'valid', 'verified');

    const result = syncAiredCompletion(dramaId);
    assert.equal(result.statusChanged, 'completed');
    assert.deepEqual(result.boundary, { boundary: 1, source: 'auto_completed' });
    assert.equal(statusOf(dramaId), 'completed');
    assert.equal(autoCompleteEventCount(dramaId), 1);
    const event = get<{ data_json: string }>(
      "SELECT data_json FROM events WHERE ref_type = 'drama' AND ref_id = ? ORDER BY id DESC LIMIT 1",
      String(dramaId),
    );
    assert.equal((JSON.parse(event!.data_json) as { mediaFileId?: number }).mediaFileId, valid.mediaFileId);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* d) GET detail shows a completed movie (read-time derivation)         */
/* ------------------------------------------------------------------ */

test('GET /api/dramas/:id：电影有媒体时展示 completed（不落库、不写事件）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const dramaId = insertDrama({ title: '详情电影', mediaType: 'movie' });
    insertMedia(dramaId, 'detail');

    const response = await t.client.get(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    // `GET /api/dramas/:id` sends one flat copy of the drama (no nested `drama`).
    const body = response.body as {
      status: string;
      mediaType: string;
      coverage: { mediaType: string; completedAutoDetected: boolean; airedBoundarySource: string; have: number };
    };
    // The nested copy and the flat field used to assert the same value twice;
    // one flat assertion now covers the same field and expectation.
    assert.equal(body.status, 'completed');
    assert.equal(body.mediaType, 'movie');
    assert.equal(body.coverage.mediaType, 'movie');
    assert.equal(body.coverage.completedAutoDetected, true);
    assert.equal(body.coverage.airedBoundarySource, 'auto_completed');
    assert.equal(body.coverage.have, 1);
    assert.equal(statusOf(dramaId), 'watching', 'GET 详情不得回写 status');
    assert.equal(autoCompleteEventCount(dramaId), 0, 'GET 详情不得写事件');
  } finally {
    await t.close();
  }
});

test('电影覆盖率：有媒体 → completedAutoDetected=true；无媒体 → false（其余字段不变）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const emptyId = insertDrama({ title: '空电影-覆盖', mediaType: 'movie' });
    const withMediaId = insertDrama({ title: '有片电影-覆盖', mediaType: 'movie' });
    insertMedia(withMediaId, 'coverage');

    const empty = computeCoverage({ dramaId: emptyId, totalEpisodes: null, startEpisode: 1 });
    assert.equal(empty.mediaType, 'movie');
    assert.equal(empty.completedAutoDetected, false);
    assert.equal(empty.airedBoundarySource, 'observed');
    assert.equal(empty.have, 0);

    const completed = computeCoverage({ dramaId: withMediaId, totalEpisodes: 40, startEpisode: 1 });
    assert.equal(completed.completedAutoDetected, true);
    assert.equal(completed.airedBoundarySource, 'auto_completed');
    assert.equal(completed.have, 1);
    assert.deepEqual(completed.missing, []);
    assert.deepEqual(completed.upcoming, []);
    assert.equal(completed.special, 'movie');
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* e) TV regression: unknown total + media is NOT auto-completed        */
/* ------------------------------------------------------------------ */

test('电视剧回归：total_episodes=null 且有媒体时不自动完结', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const tvId = insertDrama({ title: '测试剧', mediaType: 'tv' });
    insertMedia(tvId, 'tv');

    const result = syncAiredCompletion(tvId);
    assert.equal(result.statusChanged, null);
    assert.equal(statusOf(tvId), 'watching');
    assert.equal(autoCompleteEventCount(tvId), 0);
    assert.equal(deriveAiredBoundary(tvId).boundary.source, 'observed');
    assert.equal(computeCoverage({ dramaId: tvId, totalEpisodes: null, startEpisode: 1 }).completedAutoDetected, false);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* g) archive path completes the movie                                 */
/* ------------------------------------------------------------------ */

test('归档链路：电影入库后 status=completed 并写 1 条自动完结事件', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    updateSettings({ minDownloadSizeMb: 0 });
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: CHANNEL_KEY, title: '电影频道' }],
      messages: {
        [CHANNEL_KEY]: [
          {
            messageKey: 'movie-1',
            text: '尚公主 2160p',
            attachments: [
              {
                attachmentKey: 'movie-1-a',
                fileName: 'shang-gongzhu.mp4',
                content: makeMp4({ episode: 1, paddingBytes: 4096 }),
              },
            ],
          },
        ],
      },
    });
    const now = nowIso();
    const sourceId = run(
      'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      CHANNEL_KEY,
      '电影频道',
      'healthy',
      now,
      now,
    ).lastInsertRowid;
    const login = await t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const created = await t.client.post('/api/dramas', {
      title: '尚公主',
      year: 2026,
      mediaType: 'movie',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: { id: number } }).drama.id;
    const saved = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: [],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const scanned = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scanned.status, 200, JSON.stringify(scanned.body));
    assert.equal((scanned.body as { scan: { tasksCreated: number } }).scan.tasksCreated, 1);
    assert.equal(statusOf(dramaId), 'watching', '入库前仍为连载中');

    const tick = await t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200, JSON.stringify(tick.body));

    assert.equal(
      count("SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ? AND verify_state != 'missing'", dramaId),
      1,
      '下载任务应完成归档',
    );
    assert.equal(statusOf(dramaId), 'completed', '归档成功路径应自动完结电影');
    assert.equal(autoCompleteEventCount(dramaId), 1);

    // The scheduler does not revert it on the next scan.
    const rescan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(rescan.status, 200, JSON.stringify(rescan.body));
    assert.equal(statusOf(dramaId), 'completed');
    assert.equal(autoCompleteEventCount(dramaId), 1);
  } finally {
    await t.close();
  }
});
