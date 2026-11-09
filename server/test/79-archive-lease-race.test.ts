/**
 * Archive lease race (docs/implementation/archive-lease-race-plan.md).
 *
 * Production bug (#106 / #110): the 60s lease was only set at the
 * verifying→archiving transition and never renewed. A multi-GB copy + full
 * SHA-256 takes longer than 60s, so the 1s download tick reclaimed the lease,
 * `prepareInterruptedTask` unlinked the archive temp file and requeued the task
 * while the archive worker was still running. `verifyCopy` passed (open fd),
 * then `probeMediaFile(tempAbs)` stat'ed by path → ENOENT → the task was parked
 * in needs_review(media_invalid) even though the staged bytes matched.
 *
 * Covers:
 *  - lease keep-alive spans the archive phase (reclaim during the copy is a no-op);
 *  - temp file lost after verifyCopy → retry_scheduled/archive_temp_missing
 *    (staged file kept, so no second download);
 *  - probeMediaFile(unreadable) reports unreadable + errno;
 *  - a stale archive outcome is discarded and never overwrites a requeued task;
 *  - the normal download→archive path still completes with no timer leak;
 *  - #110 end-to-end: needs_review(media_invalid) + manual scan + preserved
 *    staged file → completed without any adapter download.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { probeMediaFile } from '../src/lib/media.ts';
import { setArchiveHooksForTests } from '../src/services/archive.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import {
  activeLeaseRenewTimersForTests,
  applyArchiveOutcome,
  claimAndProcessOne,
  setLeaseRenewIntervalForTests,
} from '../src/services/download.ts';
import { tickScheduler } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  claimNextTask,
  finishAttempt,
  getTaskRow,
  requeueExpiredLeases,
  startAttempt,
  transitionTask,
} from '../src/services/task-queue.ts';
import { getAdapter } from '../src/runtime.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const CHANNEL_KEY = 'lease-race-channel';
const PASSWORD = 'test-password-123';
const TITLE = '租约竞态剧';

interface MessageSpec {
  messageKey: string;
  text: string;
  content: Buffer;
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
  tick(now: Date): Promise<void>;
  /** Scheduler + download worker (`/api/_test/tick`), like the E2E scripts. */
  fullTick(): Promise<void>;
  setNextRun(at: Date): void;
  close(): Promise<void>;
}

interface TaskSubset {
  id: number;
  state: string;
  error_code: string | null;
  attempts: number;
  generation: number;
  next_retry_at: string | null;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function row<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number(row<{ n: number }>(sql, ...params)?.n ?? 0);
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
    channels: [{ channelKey: CHANNEL_KEY, title: '租约竞态频道', username: '@leaserace', accessible: true }],
    messages: {
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: [
          {
            attachmentKey: `att-${message.messageKey}`,
            fileName: `${message.messageKey}.mp4`,
            content: message.content,
          },
        ],
      })),
    },
  });
  const stamp = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '租约竞态频道', '@leaserace', 'healthy', NULL, ?, ?)`,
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
    content: content ?? makeMp4({ episode, paddingBytes: 64 * 1024 }),
  };
}

function taskRow(dramaId: number): TaskSubset | undefined {
  return row<TaskSubset>(
    `SELECT id, state, error_code, attempts, generation, next_retry_at
       FROM download_tasks WHERE drama_id = ? ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
}

/** Create the queued task through the real scheduler scan path. */
async function seedQueuedTask(scene: Scene): Promise<TaskSubset> {
  const base = new Date('2026-11-09T00:00:00.000Z');
  scene.setNextRun(new Date(base.getTime() - 60_000));
  await scene.tick(base);
  const task = taskRow(scene.dramaId);
  assert.ok(task, 'precondition: first scan creates the task');
  assert.equal(task.state, 'queued');
  return task;
}

function recoveryEventsFor(taskId: number): number {
  return count(
    "SELECT COUNT(*) AS n FROM events WHERE ref_type = 'task' AND ref_id = ? AND category LIKE 'recovery%'",
    String(taskId),
  );
}

/* ------------------------------------------- 1. lease spans the archive phase */

test('79: 归档阶段持续续租 → 租约过期回收不会重排正在归档的任务', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 64 * 1024 });
  const scene = await createScene([episodeMessage('race-1', 1, content)]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  setLeaseRenewIntervalForTests(20);
  setArchiveHooksForTests({
    afterVerifyCopy: async () => {
      markEntered();
      await gate;
    },
  });
  let processing: ReturnType<typeof claimAndProcessOne> | null = null;
  try {
    const task = await seedQueuedTask(scene);
    processing = claimAndProcessOne({ owner: 'lease-race-owner', leaseMs: 200 });
    await entered;

    // Real time passes well beyond the lease; the keep-alive (20ms) must renew it.
    await sleep(400);
    const reclaimed = await requeueExpiredLeases(new Date());
    assert.equal(reclaimed, 0, 'a renewed lease must never be reclaimed mid-archive');
    assert.equal(taskRow(scene.dramaId)?.state, 'archiving', 'task still owned during the copy');
    assert.equal(recoveryEventsFor(task.id), 0, 'no recovery/requeue event during the copy');

    release();
    await processing;
    processing = null;

    const finished = taskRow(scene.dramaId);
    assert.equal(finished?.state, 'completed', JSON.stringify(finished));
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 1);
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${task.id}`)), false);
    assert.equal(activeLeaseRenewTimersForTests(), 0, 'keep-alive stopped after completion');
  } finally {
    release();
    if (processing) await processing.catch(() => undefined);
    setArchiveHooksForTests(null);
    setLeaseRenewIntervalForTests(null);
    await scene.close();
  }
});

/* --------------------------- 2. temp lost after verify = retry, not review */

test('79: verify 后 temp 消失 → retry_scheduled/archive_temp_missing，staged 保留', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 64 * 1024 });
  const scene = await createScene([episodeMessage('race-2', 1, content)]);
  setArchiveHooksForTests({
    afterVerifyCopy: async ({ tempPath }) => {
      await unlink(tempPath);
    },
  });
  try {
    const task = await seedQueuedTask(scene);
    await claimAndProcessOne({ owner: 'temp-missing-owner' });

    const finished = taskRow(scene.dramaId);
    assert.equal(finished?.state, 'retry_scheduled', JSON.stringify(finished));
    assert.equal(finished?.error_code, 'archive_temp_missing');
    assert.notEqual(finished?.state, 'needs_review');

    const attempt = row<{ staged_path: string | null }>(
      `SELECT staged_path FROM task_attempts
        WHERE task_id = ? AND staged_path IS NOT NULL ORDER BY id DESC LIMIT 1`,
      task.id,
    );
    assert.ok(attempt?.staged_path, 'the verified staged path must still be recorded');
    assert.equal(await pathExists(attempt.staged_path), true, 'staged file preserved for the retry');
    assert.equal(sha256(await readFile(attempt.staged_path)), sha256(content));

    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 0);
    const op = row<{ state: string }>(
      'SELECT state FROM archive_operations WHERE task_id = ? ORDER BY created_at DESC LIMIT 1',
      task.id,
    );
    assert.equal(op?.state, 'failed');
    assert.equal(activeLeaseRenewTimersForTests(), 0);
  } finally {
    setArchiveHooksForTests(null);
    await scene.close();
  }
});

/* ------------------------------------------------ 3. unreadable != invalid */

test('79: probeMediaFile(不存在的路径) → unreadable=true 且 reason 带 ENOENT', async () => {
  const missing = path.join('/tmp', `drama-missing-${Date.now()}-${Math.random().toString(16).slice(2)}.mp4`);
  const probe = await probeMediaFile(missing, 'missing.mp4');
  assert.equal(probe.ok, false);
  assert.equal(probe.unreadable, true);
  assert.equal(probe.container, 'unknown');
  assert.match(String(probe.reason), /ENOENT/);
});

test('79: copy 后确实是非法媒体 → needs_review(media_invalid)，不是 archive_temp_missing', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 64 * 1024 });
  const scene = await createScene([episodeMessage('race-invalid', 1, content)]);
  let tempPath: string | null = null;
  setArchiveHooksForTests({
    afterVerifyCopy: async (ctx) => {
      // The file still exists (no ENOENT), but the bytes are not a media
      // container: 4 KiB of 'x' has no MP4 ftyp / MKV EBML header.
      tempPath = ctx.tempPath;
      await writeFile(ctx.tempPath, Buffer.alloc(4096, 0x78));
    },
  });
  try {
    const task = await seedQueuedTask(scene);
    await claimAndProcessOne({ owner: 'invalid-media-owner' });

    const finished = taskRow(scene.dramaId);
    assert.equal(finished?.state, 'needs_review', JSON.stringify(finished));
    assert.equal(finished?.error_code, 'media_invalid');
    assert.notEqual(finished?.error_code, 'archive_temp_missing');
    assert.ok(tempPath, 'hook captured the archive temp path');
    assert.equal(await pathExists(tempPath!), false, 'invalid archive temp is cleaned');
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 0);
    const op = row<{ state: string }>(
      'SELECT state FROM archive_operations WHERE task_id = ? ORDER BY created_at DESC LIMIT 1',
      task.id,
    );
    assert.equal(op?.state, 'failed');
    assert.equal(activeLeaseRenewTimersForTests(), 0);
  } finally {
    setArchiveHooksForTests(null);
    await scene.close();
  }
});

/* --------------------------------------- 4. stale archive outcome discarded */

test('79: 已被接管的归档结果被丢弃（状态/attempt/暂存都不受影响）', async () => {
  const scene = await createScene([episodeMessage('race-4', 1)]);
  try {
    const task = await seedQueuedTask(scene);
    const claimed = claimNextTask('stale-owner', 60_000);
    assert.ok(claimed, 'task claimed');
    assert.equal(claimed!.id, task.id);

    const stagedPath = path.join(scene.t.downloadsDir, `task-${task.id}`, 'attempt-1', 'payload.tmp');
    await mkdir(path.dirname(stagedPath), { recursive: true });
    await writeFile(stagedPath, 'keep-me');

    const archiving = transitionTask(claimed!, { state: 'archiving' });
    assert.ok(archiving, 'task moved to archiving');
    const requeued = transitionTask(archiving!, {
      state: 'retry_scheduled',
      errorCode: 'lease_expired',
      nextRetryAt: new Date().toISOString(),
    });
    assert.ok(requeued, 'task requeued by the reclaimer');
    const attemptsBefore = requeued!.attempts;

    await applyArchiveOutcome(
      archiving!,
      { kind: 'needs_review', errorCode: 'media_invalid', errorMessage: 'stale archive probe' },
      { attemptId: null, stagedPath, leaseMs: 60_000 },
    );

    const after = getTaskRow(task.id);
    assert.equal(after?.state, 'retry_scheduled', 'stale outcome must not overwrite the requeue');
    assert.equal(after?.error_code, 'lease_expired');
    assert.equal(after?.attempts, attemptsBefore, 'attempt budget untouched by a stale outcome');
    assert.equal(await pathExists(stagedPath), true, 'staged file kept for the retry');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message LIKE '%归档结果已丢弃%'",
        String(task.id),
      ),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ----------------------------------------------- 5. normal path regression */

test('79: 普通下载归档（默认租约）完成，无租约定时器或 recovery 事件残留', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 64 * 1024 });
  const scene = await createScene([episodeMessage('race-5', 1, content)]);
  try {
    const task = await seedQueuedTask(scene);
    await claimAndProcessOne({ owner: 'normal-owner' });

    const finished = taskRow(scene.dramaId);
    assert.equal(finished?.state, 'completed', JSON.stringify(finished));
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 1);
    assert.equal(activeLeaseRenewTimersForTests(), 0);
    assert.equal(recoveryEventsFor(task.id), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 6. #110 end-to-end: re-archive only */

test('79: #110 复现 — needs_review(media_invalid) + 手动扫描 → 暂存重归档完成且不再下载', async () => {
  const content = makeMp4({ episode: 1, paddingBytes: 96 * 1024 });
  const messageKey = 'race110';
  const scene = await createScene([episodeMessage(messageKey, 1, content)]);
  const adapter = getAdapter();
  const realDownload = adapter.download.bind(adapter);
  let downloadCalls = 0;
  adapter.download = async (request) => {
    downloadCalls += 1;
    return realDownload(request);
  };
  try {
    const task = await seedQueuedTask(scene);

    // Reproduce the production row: a verified staged file exists, but the
    // interrupted archive left the task parked in needs_review/media_invalid.
    const stagedPath = path.join(scene.t.downloadsDir, `task-${task.id}`, 'attempt-1', 'payload.tmp');
    await mkdir(path.dirname(stagedPath), { recursive: true });
    await writeFile(stagedPath, content);
    const attempt = startAttempt(task.id, 1, stagedPath);
    finishAttempt(attempt.id, {
      state: 'verified',
      bytes: content.length,
      totalBytes: content.length,
      sha256: sha256(content),
    });
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'needs_review', error_code = 'media_invalid',
                error_message = '归档文件媒体头校验失败：文件不存在或不可读',
                attempts = 1, next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL,
                archive_phase = NULL, archive_progress_bytes = 0, archive_total_bytes = NULL,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(nowIso(), task.id);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files'), 0, 'precondition: not archived');

    // Any real download would fail now: the source fixture is gone.
    await unlink(path.join(scene.t.dataDir, 'mock', 'telegram', 'media', `${messageKey}.mp4`));

    const scan = await scene.api.post(`/api/dramas/${scene.dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(scan.body.scan.tasksRetried, 1);
    assert.deepEqual(scan.body.scan.retriedTaskIds, [task.id]);

    await scene.fullTick();

    assert.equal(downloadCalls, 0, 'the re-archive must reuse the staged bytes');
    const finished = getTaskRow(task.id);
    assert.equal(finished?.state, 'completed', JSON.stringify(finished));
    assert.equal(finished?.error_code, null);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?', task.id), 1);
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
  } finally {
    adapter.download = realDownload;
    await scene.close();
  }
});
