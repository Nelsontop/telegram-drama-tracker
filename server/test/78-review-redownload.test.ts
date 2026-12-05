/**
 * Download failure → re-download (docs/implementation/failed-task-redownload-plan.md).
 *
 * Production bug: a `needs_review(media_invalid)` task stayed "live" forever, so
 * every scan reported "可自动下载 0 个" and the manual episode download answered
 * "已有任务" with the stale row. The operator had to DELETE the task first.
 *
 * Covers:
 *  - classification helpers (`isScanRetryableTask` / `isRevivableTask`);
 *  - scheduled scan: 10m/1h/6h rebuild of media-invalid tasks (same row);
 *  - manual scan: immediate re-queue, counters, `tasksRetried` contract;
 *  - end-to-end: needs_review → manual scan → real mock download → completed +
 *    media_files row;
 *  - manual episode download revive for needs_review(media_invalid) / failed /
 *    cancelled (and never for archive_conflict);
 *  - cancelled is never revived by a scan;
 *  - retirement at the rebuild cap is unchanged;
 *  - a live queued task is still a duplicate (never reset).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { candidateRelativeTargetPath, ensureEpisode } from '../src/services/download.ts';
import { tickScheduler } from '../src/services/scheduler.ts';
import {
  REBUILD_BACKOFF_MS,
  REBUILD_HARD_CAP,
} from '../src/services/task-queue.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTask,
  isRevivableTask,
  isScanRetryableTask,
} from '../src/services/task-queue.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const CHANNEL_KEY = 'redownload-channel';
const PASSWORD = 'test-password-123';
const TITLE = '重下剧';

interface MessageSpec {
  messageKey: string;
  text: string;
  content?: Buffer;
}

interface ApiResult {
  status: number;
  body: any;
}

interface Api {
  get(url: string): Promise<ApiResult>;
  post(url: string, body?: unknown): Promise<ApiResult>;
}

interface Scene {
  t: TestApp;
  api: Api;
  dramaId: number;
  subscriptionId: number;
  /** Scheduler tick only (no download worker), so states stay observable. */
  tick(now: Date): Promise<void>;
  /** Scheduler + download worker (`/api/_test/tick`), like the E2E scripts. */
  fullTick(): Promise<void>;
  setNextRun(at: Date): void;
  close(): Promise<void>;
}

async function createScene(messages: MessageSpec[]): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate before the download path runs.
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '重下频道', username: '@redownload', accessible: true }],
    messages: {
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: message.content
          ? [
              {
                attachmentKey: `att-${message.messageKey}`,
                fileName: `${message.messageKey}.mp4`,
                content: message.content,
              },
            ]
          : [],
      })),
    },
  });
  const stamp = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '重下频道', '@redownload', 'healthy', NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES (?, 2026, 1, 'watching', 'tv', ?, ?)`,
      )
      .run(TITLE, stamp, stamp).lastInsertRowid,
  );
  const subscriptionId = Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
            created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
      )
      .run(dramaId, sourceId, stamp, stamp).lastInsertRowid,
  );
  replaceSubscriptionKeywords(subscriptionId, 'include', [TITLE]);
  return {
    t,
    api: {
      get: (url) => t.client.get(url, { cookie }),
      post: (url, body) => t.client.post(url, body, { cookie }),
    },
    dramaId,
    subscriptionId,
    tick: async (now) => {
      await tickScheduler({ now: () => now });
    },
    fullTick: async () => {
      const result = await t.client.post('/api/_test/tick', undefined, { cookie });
      assert.equal(result.status, 200);
    },
    setNextRun: (at) => {
      getDb()
        .prepare('UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?')
        .run(at.toISOString(), nowIso(), subscriptionId);
    },
    close: () => t.close(),
  };
}

function episodeMessage(key: string, episode: number, content?: Buffer): MessageSpec {
  return {
    messageKey: key,
    text: `${TITLE} 第${episode}集 1080p`,
    content: content ?? makeMp4({ episode, paddingBytes: 256 }),
  };
}

function row<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number(row<{ n: number }>(sql, ...params)?.n ?? 0);
}

function allRows<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

interface TaskSubset {
  id: number;
  state: string;
  error_code: string | null;
  attempts: number;
  network_retries: number;
  recovery_retries: number;
  hard_failures: number;
  scheduler_rebuilds: number;
  next_retry_at: string | null;
  candidate_id: number | null;
}

function taskRow(dramaId: number): TaskSubset | undefined {
  return row<TaskSubset>(
    `SELECT id, state, error_code, attempts, network_retries, recovery_retries,
            hard_failures, scheduler_rebuilds, next_retry_at, candidate_id
       FROM download_tasks WHERE drama_id = ? ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
}

function candidateRow(): { id: number; verdict: string; review_state: string } | undefined {
  return row<{ id: number; verdict: string; review_state: string }>(
    'SELECT id, verdict, review_state FROM candidates ORDER BY id ASC LIMIT 1',
  );
}

interface TaskTerminalPatch {
  errorCode?: string | null;
  errorMessage?: string | null;
  schedulerRebuilds?: number;
  attempts?: number;
  networkRetries?: number;
  recoveryRetries?: number;
  hardFailures?: number;
}

/** Park a task exactly like the production failure (direct DB seeding). */
function parkTask(taskId: number, state: string, patch: TaskTerminalPatch = {}): void {
  getDb()
    .prepare(
      `UPDATE download_tasks
          SET state = ?, error_code = ?, error_message = ?, scheduler_rebuilds = ?,
              attempts = ?, network_retries = ?, recovery_retries = ?, hard_failures = ?,
              next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(
      state,
      patch.errorCode === undefined ? 'media_invalid' : patch.errorCode,
      patch.errorMessage === undefined ? '媒体文件校验失败' : patch.errorMessage,
      patch.schedulerRebuilds ?? 0,
      patch.attempts ?? 0,
      patch.networkRetries ?? 0,
      patch.recoveryRetries ?? 0,
      patch.hardFailures ?? 0,
      nowIso(),
      taskId,
    );
}

async function seedQueuedTask(scene: Scene): Promise<TaskSubset> {
  const base = new Date('2026-11-09T00:00:00.000Z');
  scene.setNextRun(new Date(base.getTime() - 60_000));
  await scene.tick(base);
  const task = taskRow(scene.dramaId);
  assert.ok(task, 'precondition: first scan creates the task');
  assert.equal(task.state, 'queued');
  return task;
}

/* ------------------------------------------- movie manual-revive fixture */

const MOVIE_TITLE = '重下电影';

interface MovieScene {
  t: TestApp;
  api: Api;
  dramaId: number;
  subscriptionId: number;
  candidateId: number;
  /** Target path the manual movie route will compute for this candidate. */
  targetPath: string;
  close(): Promise<void>;
}

/** Minimal movie drama/subscription/candidate (no scan: the route reads the DB). */
async function createMovieScene(content: Buffer): Promise<MovieScene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  const stamp = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES ('redownload-movie', '重下电影频道', '@redownloadmovie', 'healthy', NULL, ?, ?)`,
      )
      .run(stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES (?, 2026, NULL, 'watching', 'movie', ?, ?)`,
      )
      .run(MOVIE_TITLE, stamp, stamp).lastInsertRowid,
  );
  const subscriptionId = Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
            created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
      )
      .run(dramaId, sourceId, stamp, stamp).lastInsertRowid,
  );
  const candidateId = Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, 'm1', 'https://t.me/redownload-movie/m1', '重下电影 1080p',
                 '1080p', ?, 'att-m1', 'movie.mp4', 'matched', '测试候选', 'auto', 1, 1, ?, ?)`,
      )
      .run(subscriptionId, sourceId, dramaId, content.length, stamp, stamp).lastInsertRowid,
  );
  const candidate = row<Record<string, unknown>>('SELECT * FROM candidates WHERE id = ?', candidateId);
  const drama = row<Record<string, unknown>>('SELECT * FROM dramas WHERE id = ?', dramaId);
  assert.ok(candidate && drama);
  const targetPath = candidateRelativeTargetPath(candidate as any, drama as any, 1, 1);
  return {
    t,
    api: {
      get: (url) => t.client.get(url, { cookie }),
      post: (url, body) => t.client.post(url, body, { cookie }),
    },
    dramaId,
    subscriptionId,
    candidateId,
    targetPath,
    close: () => t.close(),
  };
}

/* ------------------------------------------------------------- helpers */

test('78: 分类边界 — media_invalid/failed 可重排，cancelled 仅显式动作可复活', () => {
  assert.equal(isScanRetryableTask({ state: 'failed', error_code: null }), true);
  assert.equal(isScanRetryableTask({ state: 'needs_review', error_code: 'media_invalid' }), true);
  assert.equal(isScanRetryableTask({ state: 'needs_review', error_code: 'archive_conflict' }), false);
  assert.equal(isScanRetryableTask({ state: 'needs_review', error_code: 'web_changed' }), false);
  assert.equal(isScanRetryableTask({ state: 'cancelled', error_code: null }), false);
  assert.equal(isScanRetryableTask({ state: 'queued', error_code: null }), false);

  assert.equal(isRevivableTask({ state: 'failed', error_code: 'attempts_exhausted' }), true);
  assert.equal(isRevivableTask({ state: 'cancelled', error_code: null }), true);
  assert.equal(isRevivableTask({ state: 'needs_review', error_code: 'media_invalid' }), true);
  assert.equal(isRevivableTask({ state: 'needs_review', error_code: 'archive_conflict' }), false);
  assert.equal(isRevivableTask({ state: 'queued', error_code: null }), false);
  assert.equal(isRevivableTask({ state: 'completed', error_code: null }), false);
});

/* --------------------------------------------------- scheduled rebuild */

test('78: needs_review(media_invalid) 定时扫描按 10m 退避重建，同一任务不新建', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'needs_review', { errorCode: 'media_invalid' });

    const scanAt = new Date('2026-11-09T00:01:00.000Z');
    scene.setNextRun(new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    const rebuilt = taskRow(scene.dramaId);
    assert.ok(rebuilt);
    assert.equal(rebuilt.id, task.id, 'the same row is rebuilt, never duplicated');
    assert.equal(rebuilt.state, 'retry_scheduled');
    assert.equal(rebuilt.scheduler_rebuilds, 1);
    assert.equal(
      rebuilt.next_retry_at,
      new Date(scanAt.getTime() + REBUILD_BACKOFF_MS[0]!).toISOString(),
      'first backoff is 10 minutes',
    );
    assert.equal(rebuilt.error_code, null, 'the previous media error is cleared on rebuild');
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', scene.dramaId),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ manual retry */

test('78: 手动扫描把 media_invalid 任务立即重新排队（计数/预算/tasksRetried）', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'needs_review', {
      errorCode: 'media_invalid',
      attempts: 3,
      networkRetries: 4,
      recoveryRetries: 2,
      hardFailures: 3,
      schedulerRebuilds: 2,
    });

    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksRetried, 1);
    assert.deepEqual(scan.body.scan.retriedTaskIds, [task.id]);
    assert.equal(scan.body.scan.tasksCreated, 0, 'a revive is not a new task');
    assert.equal(scan.body.hint, undefined, 'a scan that re-queued a task is never "no missing"');

    const revived = taskRow(scene.dramaId);
    assert.ok(revived);
    assert.equal(revived.id, task.id);
    assert.equal(revived.state, 'queued');
    assert.equal(revived.attempts, 4, 'attempts + 1');
    assert.equal(revived.network_retries, 0);
    assert.equal(revived.recovery_retries, 0);
    assert.equal(revived.hard_failures, 0);
    assert.equal(revived.scheduler_rebuilds, 0);
    assert.equal(revived.error_code, null);
    assert.equal(revived.next_retry_at, null);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', scene.dramaId),
      1,
      'no new task row',
    );

    const scanEvent = row<{ data_json: string | null }>(
      "SELECT data_json FROM events WHERE category = 'scheduler' AND ref_type = 'subscription' ORDER BY id DESC LIMIT 1",
    );
    const data = JSON.parse(scanEvent?.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.tasksRetried, 1);
    assert.deepEqual(data.retriedTaskIds, [task.id]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- end-to-end */

test('78: needs_review → 手动扫描 → 真实下载成功 → completed + media_files', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 4096 });
  const scene = await createScene([episodeMessage('r1', 1, content)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'needs_review', { errorCode: 'media_invalid' });
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files'), 0, 'precondition: not archived');

    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksRetried, 1);

    await scene.fullTick();

    const finished = taskRow(scene.dramaId);
    assert.ok(finished);
    assert.equal(finished.id, task.id);
    assert.equal(finished.state, 'completed');
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 1);
    const media = row<{ episode_id: number; size_bytes: number }>(
      'SELECT episode_id, size_bytes FROM media_files WHERE task_id = ?',
      task.id,
    );
    assert.equal(media?.size_bytes, content.length);
    assert.ok(media?.episode_id);
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.size, content.length);
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------- manual download route */

test('78: media_invalid 任务 → 手动下载接口复活（201/duplicate=false/同 id）', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'needs_review', { errorCode: 'media_invalid', attempts: 2 });

    const download = await scene.api.post(
      `/api/dramas/${scene.dramaId}/episodes/1/1/download`,
    );
    assert.equal(download.status, 201, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, false);
    assert.equal(download.body.task.id, task.id);
    assert.equal(download.body.task.state, 'queued');
    assert.equal(download.body.task.errorCode, null);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', scene.dramaId),
      1,
    );
  } finally {
    await scene.close();
  }
});

test('78: failed 任务 → 手动下载接口复活并覆盖旧失败记录', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'failed', {
      errorCode: 'attempts_exhausted',
      errorMessage: '网络重试超过上限',
      attempts: 5,
      hardFailures: 3,
      schedulerRebuilds: 2,
    });

    const download = await scene.api.post(
      `/api/dramas/${scene.dramaId}/episodes/1/1/download`,
    );
    assert.equal(download.status, 201, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, false);
    assert.equal(download.body.task.id, task.id);
    assert.equal(download.body.task.state, 'queued');
    assert.equal(download.body.task.errorCode, null);

    const revived = taskRow(scene.dramaId);
    assert.equal(revived?.attempts, 6);
    assert.equal(revived?.scheduler_rebuilds, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('78: cancelled 手动下载可复活；但定时与手动扫描都不自动复活', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'cancelled', { errorCode: null, errorMessage: null });

    // Scheduled scan: cancelled is a user decision, never re-queued by a tick.
    const scanAt = new Date('2026-11-09T00:01:00.000Z');
    scene.setNextRun(new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);
    assert.equal(taskRow(scene.dramaId)?.state, 'cancelled');

    // Manual scan: still not revived automatically.
    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksRetried, 0);
    assert.equal(taskRow(scene.dramaId)?.state, 'cancelled');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);

    // Explicit click: revived in place.
    const download = await scene.api.post(
      `/api/dramas/${scene.dramaId}/episodes/1/1/download`,
    );
    assert.equal(download.status, 201, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, false);
    assert.equal(download.body.task.id, task.id);
    assert.equal(download.body.task.state, 'queued');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('78: needs_review(archive_conflict) 扫描不重排、手动下载仍是 duplicate', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    parkTask(task.id, 'needs_review', { errorCode: 'archive_conflict' });

    const scanAt = new Date('2026-11-09T00:01:00.000Z');
    scene.setNextRun(new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);
    assert.equal(taskRow(scene.dramaId)?.state, 'needs_review');
    assert.equal(taskRow(scene.dramaId)?.scheduler_rebuilds, 0);

    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksRetried, 0);

    const download = await scene.api.post(
      `/api/dramas/${scene.dramaId}/episodes/1/1/download`,
    );
    assert.equal(download.status, 200, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, true);
    assert.equal(download.body.task.id, task.id);
    assert.equal(taskRow(scene.dramaId)?.state, 'needs_review');
    assert.equal(taskRow(scene.dramaId)?.error_code, 'archive_conflict');
  } finally {
    await scene.close();
  }
});

test('78: 候选下载键不同但同目标 → 复用手动复活路径（同一行）', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    const candidate = candidateRow();
    assert.ok(candidate);
    parkTask(task.id, 'needs_review', { errorCode: 'media_invalid' });

    // The candidate route uses `candidate:<id>:<path>`, a different idempotency
    // key than the subscription task: the same-target revive path must be taken.
    const download = await scene.api.post(`/api/candidates/${candidate.id}/download`);
    assert.equal(download.status, 201, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, undefined);
    assert.equal(download.body.task.id, task.id);
    assert.equal(download.body.task.state, 'queued');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------------- retirement */

test('78: media_invalid 达重建上限 → 下一次扫描仍按退休策略删除任务并停用候选', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    const candidate = candidateRow();
    assert.ok(candidate);
    assert.equal(candidate.review_state, 'auto');
    parkTask(task.id, 'needs_review', {
      errorCode: 'media_invalid',
      schedulerRebuilds: REBUILD_HARD_CAP,
    });

    const scanAt = new Date('2026-11-09T00:01:00.000Z');
    scene.setNextRun(new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', scene.dramaId),
      0,
      'an exhausted media-invalid task is retired, not rebuilt forever',
    );
    const retired = candidateRow();
    assert.equal(retired?.verdict, 'excluded');
    assert.equal(retired?.review_state, 'rejected');
    assert.equal(count("SELECT COUNT(*) AS n FROM events WHERE category = 'task.retired'"), 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------- live task guard */

test('78: live queued 任务重复手动下载仍是 duplicate（不重置进行中任务）', async () => {
  const scene = await createScene([episodeMessage('r1', 1)]);
  try {
    const task = await seedQueuedTask(scene);

    const download = await scene.api.post(
      `/api/dramas/${scene.dramaId}/episodes/1/1/download`,
    );
    assert.equal(download.status, 200, JSON.stringify(download.body));
    assert.equal(download.body.duplicate, true);
    assert.equal(download.body.task.id, task.id);
    const unchanged = taskRow(scene.dramaId);
    assert.equal(unchanged?.state, 'queued');
    assert.equal(unchanged?.attempts, task.attempts, 'a live task keeps its attempt count');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------- movie manual revive (automated key) */

test('78: 电影手动下载复活 automated 失败任务（同 id / queued / 预算清零，不新建）', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 4096 });
  const scene = await createMovieScene(content);
  try {
    const anchor = ensureEpisode(scene.dramaId, 1, 1);
    // The scheduled scan creates the movie task under `subscription:<id>:movie`.
    const seeded = createTask({
      idempotencyKey: `subscription:${scene.subscriptionId}:movie`,
      candidateId: scene.candidateId,
      episodeId: anchor.id,
      dramaId: scene.dramaId,
      targetPath: scene.targetPath,
      targetQuality: '1080p',
      automated: true,
    });
    assert.equal(seeded.duplicate, false, 'precondition: the movie task is created');
    const taskId = seeded.task.id;
    parkTask(taskId, 'failed', {
      errorCode: 'attempts_exhausted',
      errorMessage: '网络重试超过上限',
      attempts: 2,
      networkRetries: 4,
      recoveryRetries: 2,
      hardFailures: 3,
      schedulerRebuilds: 2,
    });

    const download = await scene.api.post(`/api/dramas/${scene.dramaId}/movie/download`);
    assert.equal(download.status, 201, JSON.stringify(download.body));
    // The movie route reports `created` (its duplicate=false equivalent).
    assert.equal(download.body.created, true);
    assert.equal(download.body.taskId, taskId);
    assert.equal(download.body.task.id, taskId);
    assert.equal(download.body.task.state, 'queued');

    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, 'no second row');
    const revived = row<{
      id: number;
      state: string;
      idempotency_key: string;
      attempts: number;
      network_retries: number;
      recovery_retries: number;
      hard_failures: number;
      scheduler_rebuilds: number;
      error_code: string | null;
      error_message: string | null;
      next_retry_at: string | null;
      progress_bytes: number;
      total_bytes: number | null;
      archive_phase: string | null;
      archive_progress_bytes: number;
      archive_total_bytes: number | null;
      lease_owner: string | null;
      lease_expires_at: string | null;
    }>('SELECT * FROM download_tasks WHERE id = ?', taskId);
    assert.ok(revived);
    assert.equal(revived!.id, taskId);
    assert.equal(revived!.state, 'queued');
    assert.equal(revived!.idempotency_key, `subscription:${scene.subscriptionId}:movie`);
    assert.equal(revived!.attempts, 3, 'attempts + 1');
    assert.equal(revived!.network_retries, 0);
    assert.equal(revived!.recovery_retries, 0);
    assert.equal(revived!.hard_failures, 0);
    assert.equal(revived!.scheduler_rebuilds, 0);
    assert.equal(revived!.error_code, null);
    assert.equal(revived!.error_message, null);
    assert.equal(revived!.next_retry_at, null);
    assert.equal(revived!.progress_bytes, 0);
    assert.equal(revived!.total_bytes, null);
    assert.equal(revived!.archive_phase, null);
    assert.equal(revived!.archive_progress_bytes, 0);
    assert.equal(revived!.archive_total_bytes, null);
    assert.equal(revived!.lease_owner, null);
    assert.equal(revived!.lease_expires_at, null);
  } finally {
    await scene.close();
  }
});

/* ------------------------------ units.liveOwner: media-invalid is not live */

test('78: 不同幂等键且目标不冲突的 media_invalid 任务不再阻塞扫描建任务', async () => {
  const scene = await createScene([episodeMessage('h1', 1)]);
  try {
    const original = await seedQueuedTask(scene);
    const candidate = candidateRow();
    assert.ok(candidate);
    const originalRow = row<{ target_path: string }>(
      'SELECT target_path FROM download_tasks WHERE id = ?',
      original.id,
    );
    assert.ok(originalRow?.target_path);
    const newTarget = originalRow.target_path;
    // A non-colliding target for the stale row: the scan will compute `newTarget`
    // from the same candidate, so the createTask same-target guard cannot match.
    const staleTarget = newTarget.replace(/ - 1080p\.mp4$/, ' - 720p.mp4');
    assert.notEqual(staleTarget, newTarget, 'precondition: target paths differ');

    // Only blocker: a needs_review(media_invalid) task under a DIFFERENT key
    // (manual candidate key) for the same drama/season/episode/segment.
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET idempotency_key = ?, target_path = ?, state = 'needs_review',
                error_code = 'media_invalid', error_message = '媒体文件校验失败',
                next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(`candidate:${candidate.id}:${staleTarget}`, staleTarget, nowIso(), original.id);

    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksCreated, 1, 'the scan must own the episode again');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2, 'existing row kept + new row');

    const rows = allRows<{
      id: number;
      state: string;
      error_code: string | null;
      idempotency_key: string;
      target_path: string;
    }>('SELECT id, state, error_code, idempotency_key, target_path FROM download_tasks ORDER BY id ASC');
    const stale = rows.find((item) => item.id === original.id);
    assert.ok(stale);
    assert.equal(stale!.state, 'needs_review', 'the stale row is untouched');
    assert.equal(stale!.error_code, 'media_invalid');
    assert.equal(stale!.target_path, staleTarget);

    const created = rows.find((item) => item.id !== original.id);
    assert.ok(created, 'a new subscription task is queued');
    assert.equal(created!.state, 'queued');
    assert.equal(created!.idempotency_key, `subscription:${scene.subscriptionId}:episode:1x1`);
    assert.equal(created!.target_path, newTarget);
  } finally {
    await scene.close();
  }
});
