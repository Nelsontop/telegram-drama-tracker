/**
 * task-21 v2: aired boundary (已播边界).
 *
 * Rules under test (Lead contract):
 *   1. `dramas.aired_episodes` manual value wins (`0` = nothing aired yet);
 *   2. auto-complete: total known and observedMax >= total → boundary = total and
 *      the status is persisted as `completed` (watching → completed), event once;
 *   3. manual `status='completed'` + total → boundary = total (never auto-reverted);
 *   4. otherwise boundary = observedMax (max matched/confirmed candidate,
 *      episodes row or archived media episode number).
 * Only `episode <= boundary` may become a missing episode / download task; the rest
 * is `upcoming` and queued automated tasks for them are cancelled.
 *
 * Run: node --test server/test/20-aired-boundary.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestApp,
  seedSubscription,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TelemetryFixtureSpec,
  type TestApp,
} from '../src/testing/harness.ts';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { updateSettings } from '../src/services/settings.ts';
import type { DramaDTO } from '../src/services/catalog.ts';
import type { CoverageDTO } from '../src/services/coverage.ts';

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

const CHANNEL_KEY = 'aired-channel';

interface HintLike {
  code: string;
  message: string;
  suggestion?: string;
  upcomingCount?: number;
  knownAiredEpisode?: number;
  airedBoundary?: number;
  crossObservedMaxEpisode?: number;
}

interface ScanBody {
  scan: {
    scanned: number;
    ingested: number;
    tasksCreated: number;
    taskIds: number[];
    upcomingCount: number;
    airedBoundary: number;
    cancelledUpcoming: number;
  };
  subscription: { id: number; enabled: boolean };
  hint?: HintLike;
}

interface RecomputeBody {
  coverage: CoverageDTO;
  hint: HintLike;
}

/**
 * `GET /api/dramas/:id` sends one flat copy of the drama (the nested `drama`
 * duplicate is gone), so the fields are read straight off the body.
 */
interface DetailBody {
  status: string;
  airedEpisodes: number | null;
  coverage: CoverageDTO;
}

async function createAuthedApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate as "too small" and observed episodes would stay 0.
  updateSettings({ minDownloadSizeMb: 0 });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

function insertSource(): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    CHANNEL_KEY,
    '连载测试频道',
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

function episodeFixtures(count: number): TelemetryFixtureSpec {
  const messages: MockMessageSpec[] = [];
  for (let episode = 1; episode <= count; episode += 1) {
    messages.push({
      messageKey: `m${String(episode).padStart(3, '0')}`,
      text: `测试剧 第${episode}集 1080p`,
      attachments: [{ attachmentKey: `att-${episode}`, fileName: `ep${episode}.mp4` }],
    });
  }
  return {
    channels: [{ channelKey: CHANNEL_KEY, title: '连载测试频道' }],
    messages: { [CHANNEL_KEY]: messages },
  };
}

interface BoundaryHarness {
  t: TestApp;
  dramaId: number;
  sourceId: number;
  subscriptionId: number;
}

async function setupBoundary(options: {
  fixtureEpisodes: number;
  totalEpisodes: number | null;
  status?: string;
}): Promise<BoundaryHarness> {
  const t = await createAuthedApp();
  try {
    await seedTelegramFixtures(t.dataDir, episodeFixtures(options.fixtureEpisodes));
    const sourceId = insertSource();
    const created = await t.client.post('/api/dramas', {
      title: '测试剧',
      totalEpisodes: options.totalEpisodes,
      status: options.status ?? 'watching',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const dramaId = (created.body as { drama: DramaDTO }).drama.id;
    const saved = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
      sourceId,
      include: [],
      exclude: [],
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const subscriptionId = (saved.body as { subscription: { id: number } }).subscription.id;
    return { t, dramaId, sourceId, subscriptionId };
  } catch (error) {
    await t.close();
    throw error;
  }
}

/**
 * Another source's subscription with one matched candidate for `episode`.
 * Models the cross-source observation that raises the aired boundary.
 */
function insertCrossSourceCandidate(
  dramaId: number,
  episode: number,
  options: { verdict?: string; reviewState?: string } = {},
): { sourceId: number; subscriptionId: number } {
  const now = nowIso();
  const suffix = `${dramaId}-${episode}`;
  const sourceId = run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    `cross-channel-${suffix}`,
    `外来源 ${suffix}`,
    'healthy',
    now,
    now,
  ).lastInsertRowid;
  // The statement named only `kind='primary'`, so the schema default
  // (`enabled = 0`) was the row's state: the builder must be told explicitly.
  const subscriptionId = seedSubscription({ dramaId, sourceId, enabled: false, at: now });
  run(
    `INSERT INTO candidates (
       subscription_id, source_id, drama_id, message_key, message_link, raw_text,
       quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
       season_number, episode_number, first_seen_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, ?, '外来源命中', ?, 1, ?, ?, ?)`,
    subscriptionId,
    sourceId,
    dramaId,
    `cross-${suffix}`,
    `测试剧 第${episode}集 1080p`,
    `cross-att-${episode}`,
    `cross-ep${episode}.mp4`,
    options.verdict ?? 'matched',
    options.reviewState ?? 'auto',
    episode,
    now,
    now,
  );
  return { sourceId, subscriptionId };
}

async function scan(harness: BoundaryHarness): Promise<ScanBody> {
  const response = await harness.t.client.post(`/api/dramas/${harness.dramaId}/scan`, {
    queueMissing: true,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as ScanBody;
}

async function recompute(harness: BoundaryHarness): Promise<RecomputeBody> {
  const response = await harness.t.client.post(
    `/api/dramas/${harness.dramaId}/coverage/recompute`,
    {},
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as RecomputeBody;
}

async function detail(harness: BoundaryHarness): Promise<DetailBody> {
  const response = await harness.t.client.get(`/api/dramas/${harness.dramaId}`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as DetailBody;
}

interface TaskRowFact {
  id: number;
  state: string;
  automated: number;
  episode_number: number | null;
}

function tasksOf(dramaId: number): TaskRowFact[] {
  return all<TaskRowFact>(
    `SELECT t.id, t.state, t.automated, e.episode_number
       FROM download_tasks t
       LEFT JOIN episodes e ON e.id = t.episode_id
      WHERE t.drama_id = ?
      ORDER BY t.id ASC`,
    dramaId,
  );
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ total: number }>(sql, ...params);
  return row ? Number(row.total) : 0;
}

function autoCompleteEventCount(dramaId: number): number {
  return count(
    "SELECT COUNT(*) AS total FROM events WHERE ref_type = 'drama' AND ref_id = ? AND message LIKE '已自动识别完结%'",
    String(dramaId),
  );
}

function autoRevertEventCount(dramaId: number): number {
  return count(
    "SELECT COUNT(*) AS total FROM events WHERE ref_type = 'drama' AND ref_id = ? AND message LIKE '已自动回退%'",
    String(dramaId),
  );
}

/* ------------------------------------------------------------------ */
/* 1) serialized drama: only aired episodes may become tasks/gaps      */
/* ------------------------------------------------------------------ */

test('连载中 total=40 只观察到 1..10：自动任务只到第 10 集，upcoming=11..40', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    // Scheduled tick creates `automated=1` tasks (the download worker has no
    // queued work yet, so tasks stay queued for inspection).
    const tickResponse = await harness.t.client.post('/api/_test/tick');
    assert.equal(tickResponse.status, 200, JSON.stringify(tickResponse.body));

    const tasks = tasksOf(harness.dramaId);
    assert.equal(tasks.length, 10);
    assert.ok(tasks.every((task) => task.automated === 1));
    assert.ok(
      tasks.every((task) => (task.episode_number ?? 0) <= 10),
      JSON.stringify(tasks),
    );

    // Status stays watching (10 < 40, no manual completion).
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'watching',
    );
    assert.equal(autoCompleteEventCount(harness.dramaId), 0);

    const coverage = (await recompute(harness)).coverage;
    assert.equal(coverage.knownAiredEpisode, 10);
    assert.equal(coverage.missingTotal, 10);
    assert.equal(coverage.missing[0]?.episode, 1);
    assert.equal(coverage.missing.at(-1)?.episode, 10);
    assert.equal(coverage.upcomingCount, 30);
    assert.deepEqual(coverage.upcoming[0], { season: 1, episode: 11 });
    assert.deepEqual(coverage.upcoming.at(-1), { season: 1, episode: 40 });
    assert.equal(coverage.completedAutoDetected, false);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.equal(coverage.total, 40);
    assert.equal(coverage.totalKnown, true);

    const stored = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM subscription_missing m
         JOIN subscriptions s ON s.id = m.subscription_id
        WHERE s.drama_id = ?`,
      harness.dramaId,
    );
    assert.ok(stored);
    assert.equal(Number(stored.n), 10);

    // Return the queued tasks so close() does not leave leases/workers running.
    await harness.t.client.post('/api/_test/tick');
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2) manual aired_episodes wins                                       */
/* ------------------------------------------------------------------ */

test('aired_episodes=12 优先于观察值 10，清除后回落到观察值', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    const patched = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: 12,
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((patched.body as { drama: DramaDTO }).drama.airedEpisodes, 12);

    const result = await scan(harness);
    assert.equal(result.scan.airedBoundary, 12);
    assert.equal(result.scan.upcomingCount, 28);

    const coverage = (await recompute(harness)).coverage;
    assert.equal(coverage.knownAiredEpisode, 12);
    assert.equal(coverage.airedBoundarySource, 'manual');
    assert.equal(coverage.missingTotal, 12); // 1..12, no media archived
    assert.deepEqual(coverage.upcoming[0], { season: 1, episode: 13 });
    assert.equal(coverage.upcomingCount, 28);

    // Only episodes with a candidate can become tasks → still 1..10.
    const tasks = tasksOf(harness.dramaId);
    assert.equal(tasks.length, 10);
    assert.ok(tasks.every((task) => (task.episode_number ?? 0) <= 10));

    // Clear the manual value → boundary falls back to the observed max (10).
    const cleared = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: null,
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body as { drama: DramaDTO }).drama.airedEpisodes, null);
    const fallback = (await recompute(harness)).coverage;
    assert.equal(fallback.knownAiredEpisode, 10, '清除人工值后回落到观察值（候选/集数最大到第 10 集）');
    assert.equal(fallback.airedBoundarySource, 'observed');

    // aired_episodes=0 → “尚未播出任何集”，边界 0、全部 upcoming。
    const zero = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: 0,
    });
    assert.equal(zero.status, 200, JSON.stringify(zero.body));
    const zeroCoverage = (await recompute(harness)).coverage;
    assert.equal(zeroCoverage.knownAiredEpisode, 0);
    assert.equal(zeroCoverage.airedBoundarySource, 'manual');
    assert.equal(zeroCoverage.missingTotal, 0);
    assert.equal(zeroCoverage.upcomingCount, 40);

    // Invalid manual values are rejected.
    const tooLarge = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: 10000,
    });
    assert.equal(tooLarge.status, 400);
    const negative = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: -1,
    });
    assert.equal(negative.status, 400);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3) manual completed drama keeps total as boundary                   */
/* ------------------------------------------------------------------ */

test('人工 completed + total=6：边界=6、upcoming=0、不被自动回退', async () => {
  const harness = await setupBoundary({
    fixtureEpisodes: 4,
    totalEpisodes: 6,
    status: 'completed',
  });
  try {
    const result = await scan(harness);
    assert.equal(result.scan.airedBoundary, 6);
    assert.equal(result.scan.upcomingCount, 0);

    const coverage = (await recompute(harness)).coverage;
    assert.equal(coverage.knownAiredEpisode, 6);
    assert.equal(coverage.airedBoundarySource, 'completed');
    assert.equal(coverage.completedAutoDetected, false);
    assert.equal(coverage.missingTotal, 6); // 1..6, nothing archived
    assert.equal(coverage.upcomingCount, 0);

    // Tasks only for episodes that have candidates (1..4).
    const tasks = tasksOf(harness.dramaId);
    assert.ok(tasks.every((task) => (task.episode_number ?? 0) <= 6));

    await scan(harness);
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'completed',
      '人工 completed 不得被自动回退',
    );
    assert.equal(autoRevertEventCount(harness.dramaId), 0);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4) auto-complete + idempotent event + revert on total increase      */
/* ------------------------------------------------------------------ */

test('total=12 观察到 12 → 自动完结（事件一次）；total 改 13 → 自动回退 watching', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 12, totalEpisodes: 12 });
  try {
    const first = await scan(harness);
    assert.equal(first.scan.airedBoundary, 12);
    assert.equal(first.scan.upcomingCount, 0);
    assert.equal(first.scan.tasksCreated, 12);

    // Persisted status flips to completed, exactly one auto event.
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'completed',
    );
    assert.equal(autoCompleteEventCount(harness.dramaId), 1);

    const detailAfter = await detail(harness);
    assert.equal(detailAfter.status, 'completed');
    assert.equal(detailAfter.coverage.completedAutoDetected, true);
    assert.equal(detailAfter.coverage.knownAiredEpisode, 12);
    assert.equal(detailAfter.coverage.upcomingCount, 0);

    // Repeated scan is idempotent: no second auto event, no extra tasks.
    const second = await scan(harness);
    assert.equal(second.scan.tasksCreated, 0);
    assert.equal(autoCompleteEventCount(harness.dramaId), 1);
    assert.equal(tasksOf(harness.dramaId).length, 12);

    // total 12 → 13: auto revert to watching + upcoming [13].
    const patched = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      totalEpisodes: 13,
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((patched.body as { drama: DramaDTO }).drama.status, 'watching');
    assert.equal(autoRevertEventCount(harness.dramaId), 1);

    const coverage = (await recompute(harness)).coverage;
    assert.equal(coverage.knownAiredEpisode, 12);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.equal(coverage.completedAutoDetected, false);
    assert.deepEqual(coverage.upcoming, [{ season: 1, episode: 13 }]);
    assert.equal(coverage.upcomingCount, 1);
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'watching',
    );
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5) watching with observed < total: no auto-complete                 */
/* ------------------------------------------------------------------ */

test('total=12 只观察到 11 → 仍连载中、upcoming=[12]、无自动完结事件', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 11, totalEpisodes: 12 });
  try {
    const result = await scan(harness);
    assert.equal(result.scan.airedBoundary, 11);
    assert.equal(result.scan.upcomingCount, 1);
    assert.equal(autoCompleteEventCount(harness.dramaId), 0);

    const detailBody = await detail(harness);
    assert.equal(detailBody.status, 'watching');
    assert.equal(detailBody.coverage.completedAutoDetected, false);
    assert.deepEqual(detailBody.coverage.upcoming, [{ season: 1, episode: 12 }]);

    const coverage = (await recompute(harness)).coverage;
    assert.equal(coverage.knownAiredEpisode, 11);
    assert.equal(coverage.missingTotal, 11);
    assert.equal(coverage.upcomingCount, 1);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6) manual single-episode download rejects unaired episodes          */
/* ------------------------------------------------------------------ */

test('单集手动下载：第 13 集（未播出）→ 409；第 3 集 → 可建任务', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    await scan(harness);

    const unaired = await harness.t.client.post(
      `/api/dramas/${harness.dramaId}/episodes/1/13/download`,
      {},
    );
    assert.equal(unaired.status, 409, JSON.stringify(unaired.body));
    const error = (unaired.body as { error: { message: string } }).error;
    assert.ok(error.message.includes('第 13 集尚未在来源中出现'), error.message);
    assert.ok(error.message.includes('尚未播出'), error.message);
    assert.equal(tasksOf(harness.dramaId).length, 10, '不得为未播集创建任务');

    const aired = await harness.t.client.post(
      `/api/dramas/${harness.dramaId}/episodes/1/3/download`,
      {},
    );
    assert.ok([200, 201].includes(aired.status), JSON.stringify(aired.body));
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 7) scanning cancels out-of-boundary automated tasks                 */
/* ------------------------------------------------------------------ */

test('扫描取消已存在的越界自动任务（automated=1），不取消手动任务', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    // Initial manual scan persists aired candidates/episodes 1..10.
    await scan(harness);

    const now = nowIso();
    for (const episode of [20, 21]) {
      run(
        'INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, ?)',
        harness.dramaId,
        episode,
      );
    }
    const episode20 = get<{ id: number }>(
      'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 20',
      harness.dramaId,
    );
    const episode21 = get<{ id: number }>(
      'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 21',
      harness.dramaId,
    );
    assert.ok(episode20 && episode21);
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, episode_id, target_path, state, automated, created_at, updated_at)
       VALUES (?, 'download', ?, ?, ?, 'queued', 1, ?, ?)`,
      `test:upcoming:${harness.dramaId}:20`,
      harness.dramaId,
      episode20.id,
      '/media/测试剧/S01E20.mp4',
      now,
      now,
    );
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, episode_id, target_path, state, automated, created_at, updated_at)
       VALUES (?, 'download', ?, ?, ?, 'queued', 0, ?, ?)`,
      `test:manual:${harness.dramaId}:21`,
      harness.dramaId,
      episode21.id,
      '/media/测试剧/S01E21.mp4',
      now,
      now,
    );

    // Manual aired boundary (10) wins over observedMax (21) → episode 20 is
    // "upcoming" again and its automated task must be cancelled by the next scan.
    const patched = await harness.t.client.patch(`/api/dramas/${harness.dramaId}`, {
      airedEpisodes: 10,
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));

    const rescanned = await scan(harness);
    assert.equal(rescanned.scan.airedBoundary, 10);
    assert.equal(rescanned.scan.cancelledUpcoming, 1);

    const upcomingTask = get<{
      state: string;
      error_code: string | null;
      error_message: string | null;
    }>(
      'SELECT state, error_code, error_message FROM download_tasks WHERE idempotency_key = ?',
      `test:upcoming:${harness.dramaId}:20`,
    );
    assert.ok(upcomingTask);
    assert.equal(upcomingTask.state, 'cancelled');
    assert.equal(upcomingTask.error_code, 'upcoming');
    assert.ok((upcomingTask.error_message ?? '').includes('第20集尚未播出，已跳过'));

    const manualTask = get<{ state: string }>(
      'SELECT state FROM download_tasks WHERE idempotency_key = ?',
      `test:manual:${harness.dramaId}:21`,
    );
    assert.equal(manualTask?.state, 'queued', '手动任务（automated=0）不得被自动取消');

    const cancelEvent = get<{ message: string }>(
      "SELECT message FROM events WHERE ref_type = 'task' AND message LIKE '第20集尚未播出%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(cancelEvent);
    assert.ok(cancelEvent.message.includes('已播边界=10'), cancelEvent.message);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 9) GET detail derives auto-completed status without writing         */
/* ------------------------------------------------------------------ */

test('GET 详情派生「已完结」状态但不写库、不写事件；recompute 才持久化', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 3, totalEpisodes: 3 });
  try {
    // Simulate observations arriving through another path (no scan): matched
    // candidate rows up to episode 3 = total.
    const now = nowIso();
    for (let episode = 1; episode <= 3; episode += 1) {
      run(
        `INSERT INTO candidates (
           subscription_id, source_id, drama_id, message_key, message_link, raw_text,
           quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
           season_number, episode_number, first_seen_at, updated_at
         ) VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, 'matched', '命中', 'auto', 1, ?, ?, ?)`,
        harness.subscriptionId,
        harness.sourceId,
        harness.dramaId,
        `direct-${episode}`,
        `测试剧 第${episode}集 1080p`,
        `att-${episode}`,
        `ep${episode}.mp4`,
        episode,
        now,
        now,
      );
    }

    // Read path: derived status is completed, but nothing is persisted.
    const detailBody = await detail(harness);
    assert.equal(detailBody.status, 'completed', 'GET 详情应展示派生后的已完结状态');
    assert.equal(detailBody.coverage.completedAutoDetected, true);
    assert.equal(detailBody.airedEpisodes, null);
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'watching',
      'GET 详情不得回写 status',
    );
    assert.equal(autoCompleteEventCount(harness.dramaId), 0, 'GET 详情不得写自动完结事件');

    // Write path (recompute) persists the auto-completion exactly once.
    await recompute(harness);
    assert.equal(
      (get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', harness.dramaId))?.status,
      'completed',
    );
    assert.equal(autoCompleteEventCount(harness.dramaId), 1);
  } finally {
    await harness.t.close();
  }
});


/* ------------------------------------------------------------------ */
/* 10) hints mention upcoming episodes                                 */
/* ------------------------------------------------------------------ */

test('recompute / scan 的 hint 包含未播出（upcoming）说明', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    await scan(harness);

    const recomputed = await recompute(harness);
    assert.ok(recomputed.hint.message.includes('尚未播出'), recomputed.hint.message);
    assert.equal(recomputed.hint.upcomingCount, 30);
    assert.equal(recomputed.hint.knownAiredEpisode, 10);

    // Re-scan: no new tasks (all aired candidates already queued), upcoming=30.
    const rescanned = await scan(harness);
    assert.equal(rescanned.scan.tasksCreated, 0);
    assert.ok(rescanned.hint, '无任务可建时应给出 hint');
    assert.equal(rescanned.hint.code, 'no_missing_to_queue');
    assert.ok(rescanned.hint.message.includes('尚未播出'), rescanned.hint.message);
    assert.equal(rescanned.hint.upcomingCount, 30);
    assert.equal(rescanned.hint.airedBoundary, 10);
  } finally {
    await harness.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 11) cross-source observation raises the boundary                    */
/* ------------------------------------------------------------------ */

test('外来源候选抬到 E22：cross_observed、upcoming 不含 22、hint 标注其它来源', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 21, totalEpisodes: 40 });
  try {
    await scan(harness);
    const before = (await recompute(harness)).coverage;
    assert.equal(before.knownAiredEpisode, 21);
    assert.equal(before.airedBoundarySource, 'observed');
    assert.equal(before.crossObservedMaxEpisode, 0);
    assert.equal(before.observedMaxEpisode, 21);

    insertCrossSourceCandidate(harness.dramaId, 22);

    const recomputed = await recompute(harness);
    const coverage = recomputed.coverage;
    assert.equal(coverage.knownAiredEpisode, 22);
    assert.equal(coverage.airedBoundarySource, 'cross_observed');
    assert.equal(coverage.observedMaxEpisode, 22);
    assert.equal(coverage.crossObservedMaxEpisode, 22);
    assert.equal(coverage.missingTotal, 22);
    assert.ok(
      coverage.downloadableMissing.some((ref) => ref.episode === 22),
      JSON.stringify(coverage.downloadableMissing),
    );
    assert.equal(coverage.upcomingCount, 18);
    assert.ok(!coverage.upcoming.some((ref) => ref.episode === 22), JSON.stringify(coverage.upcoming));
    assert.deepEqual(coverage.upcoming[0], { season: 1, episode: 23 });
    assert.ok(
      recomputed.hint.message.includes('（其它来源已到第 22 集）'),
      recomputed.hint.message,
    );
    assert.equal(recomputed.hint.crossObservedMaxEpisode, 22);

    // Detail read path derives the same boundary without writing status.
    const detailBody = await detail(harness);
    assert.equal(detailBody.coverage.knownAiredEpisode, 22);
    assert.equal(detailBody.coverage.airedBoundarySource, 'cross_observed');
    assert.equal(detailBody.coverage.crossObservedMaxEpisode, 22);
  } finally {
    await harness.t.close();
  }
});

test('外来源证据低于自有来源：仍标 observed，边界不变', async () => {
  const harness = await setupBoundary({ fixtureEpisodes: 10, totalEpisodes: 40 });
  try {
    await scan(harness);
    insertCrossSourceCandidate(harness.dramaId, 8);

    const recomputed = await recompute(harness);
    const coverage = recomputed.coverage;
    assert.equal(coverage.knownAiredEpisode, 10);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.equal(coverage.observedMaxEpisode, 10);
    assert.equal(coverage.crossObservedMaxEpisode, 8);
    assert.deepEqual(coverage.upcoming[0], { season: 1, episode: 11 });
    assert.ok(
      !recomputed.hint.message.includes('其它来源已到第'),
      recomputed.hint.message,
    );
  } finally {
    await harness.t.close();
  }
});
