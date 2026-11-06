import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { resetSettingsCache, updateSettings } from '../src/services/settings.ts';
import { createArchiveProgressReporter } from '../src/services/archive.ts';
import { autoloadWorkers } from '../src/workers/registry.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  TestClient,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * VS06 — cancel / network loss / flood wait / auth loss / lease recovery
 * (contract §5 worker step 1 and VS06 scenarios).
 */

const CHANNEL_KEY = 'dramachannel';
const PASSWORD = 'test-password-123';

interface Api {
  get(url: string): Promise<{ status: number; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
}

interface Scene {
  t: TestApp;
  api: Api;
  cookie: string;
  candidateId: number;
  tick(): Promise<void>;
  setFaults(faults: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function video(episode: number, paddingBytes = 4096): Buffer {
  return makeMp4({ episode, paddingBytes });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    const { stat } = await import('node:fs/promises');
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

function getTask(taskId: number): any {
  return getDb().prepare('SELECT * FROM download_tasks WHERE id = ?').get(taskId);
}

async function createScene(content: Buffer = video(1)): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
  // reject every candidate as "too small" before the download path runs.
  updateSettings({ minDownloadSizeMb: 0 });
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  const api: Api = {
    get: (url) => t.client.get(url, { cookie }),
    post: (url, body) => t.client.post(url, body, { cookie }),
  };
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '测试频道', username: '@testdrama' }],
    messages: {
      [CHANNEL_KEY]: [
        {
          messageKey: '101',
          text: '测试剧 第1集 1080p',
          attachments: [{ attachmentKey: 'att-1', fileName: 'ep01.mp4', content }],
        },
      ],
    },
  });
  const now = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '测试频道', '@testdrama', 'healthy', NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, now, now).lastInsertRowid,
  );
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
         VALUES ('测试剧', 2026, 1, 'watching', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  );
  const subscriptionId = Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
            created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 0, 1, NULL, NULL, ?, ?)`,
      )
      .run(dramaId, sourceId, now, now).lastInsertRowid,
  );
  const candidateId = Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, '101', 'https://t.me/dramachannel/101', '测试剧 第1集 1080p',
                 '1080p', ?, 'att-1', 'ep01.mp4', 'matched',
                 '测试候选', 'auto', 1, 1, ?, ?)`,
      )
      .run(subscriptionId, sourceId, dramaId, content.length, now, now).lastInsertRowid,
  );
  return {
    t,
    api,
    cookie,
    candidateId,
    tick: async () => {
      const result = await api.post('/api/_test/tick');
      assert.equal(result.status, 200);
    },
    setFaults: async (faults) => {
      const { writeFile: write } = await import('node:fs/promises');
      const dir = path.join(t.dataDir, 'mock', 'telegram');
      await mkdir(dir, { recursive: true });
      await write(path.join(dir, 'faults.json'), `${JSON.stringify(faults)}\n`, 'utf8');
    },
    close: () => t.close(),
  };
}

async function createTaskFor(scene: Scene): Promise<number> {
  const created = await scene.api.post(`/api/candidates/${scene.candidateId}/download`);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.task.id as number;
}

test('VS06: 断网 → waiting_network；网络恢复后从头重试成功', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    await scene.setFaults({ networkDown: true });
    await scene.tick();

    let task = getTask(taskId);
    assert.equal(task.state, 'waiting_network', JSON.stringify(task));
    assert.equal(task.error_code, 'network');
    assert.ok(task.next_retry_at, 'retry time expected');
    assert.deepEqual(await listFileFacts(scene.t.mediaDir), []);
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);

    // Simulate the retry timer elapsing, then recover the network.
    await scene.setFaults({});
    getDb()
      .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), taskId);
    await scene.tick();

    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
  } finally {
    await scene.close();
  }
});

test('VS06: 限流 flood_wait → retry_scheduled 且 next_retry_at 按服务端等待时间', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    await scene.setFaults({ floodWaitSeconds: 45 });
    const before = Date.now();
    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'retry_scheduled', JSON.stringify(task));
    assert.equal(task.error_code, 'flood_wait');
    const waitMs = Date.parse(task.next_retry_at) - before;
    assert.ok(waitMs >= 40_000 && waitMs <= 50_000, `wait=${waitMs}`);
    // No aggressive retry while flood-waiting.
    assert.equal(getTask(taskId).attempts, 1);
  } finally {
    await scene.close();
  }
});

test('VS06: 授权失效 → waiting_auth；重新授权后队列恢复', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    await scene.setFaults({ unauthorized: true });
    await scene.tick();
    let task = getTask(taskId);
    assert.equal(task.state, 'waiting_auth', JSON.stringify(task));
    assert.equal(task.error_code, 'unauthorized');
    assert.equal(task.next_retry_at, null);

    // Authorization restored: the next tick promotes and processes the task.
    await scene.setFaults({});
    await scene.tick();
    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
  } finally {
    await scene.close();
  }
});

test('VS06: 租约过期回收 → 下一次 tick 重试成功，无双执行/重复入库', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    // Simulate a dead worker that claimed the task and never wrote anything.
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'downloading', lease_owner = 'dead-worker', lease_expires_at = ?,
                generation = 1, attempts = 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.attempts, 2);
    assert.equal(task.recovery_retries, 1, '中断恢复应计入 recovery_retries');
    assert.ok(task.generation >= 2, 'generation must advance on reclaim');
    const recoveryEvent = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'recovery' AND ref_id = ? AND message LIKE '%第 1 次恢复%'",
      )
      .get(String(taskId)) as { n: number };
    assert.equal(Number(recoveryEvent.n), 1, '应记录第 1 次恢复事件');
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM media_files').get() as { n: number }).n,
      1,
    );
    assert.equal((await listFileFacts(scene.t.mediaDir)).length, 1);
  } finally {
    await scene.close();
  }
});

test('VS06/task14: 归档中进程中断（result_unknown）→ 重新排队后完成，不判死/不重复入库', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'archiving', lease_owner = 'dead-worker', lease_expires_at = ?,
                generation = 1, attempts = 1, result_unknown = 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.recovery_retries, 1, '中断应按恢复预算重新排队而不是判死');
    assert.equal(task.result_unknown, 0);
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM media_files').get() as { n: number }).n,
      1,
      '重新排队不得重复入库',
    );
    assert.equal((await listFileFacts(scene.t.mediaDir)).length, 1);
    const recoveryEvent = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'recovery' AND ref_id = ? AND message LIKE '%第 1 次恢复%'",
      )
      .get(String(taskId)) as { n: number };
    assert.equal(Number(recoveryEvent.n), 1, '应记录「第 1 次恢复」事件');
  } finally {
    await scene.close();
  }
});

test('VS06/task14: 恢复次数超过上限 → failed(lease_expired)', async () => {
  const scene = await createScene();
  const previous = process.env.DOWNLOAD_MAX_RECOVERY_RETRIES;
  try {
    const taskId = await createTaskFor(scene);
    process.env.DOWNLOAD_MAX_RECOVERY_RETRIES = '0';
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'downloading', lease_owner = 'dead-worker', lease_expires_at = ?,
                generation = 1, attempts = 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'failed', JSON.stringify(task));
    assert.equal(task.error_code, 'lease_expired');
    assert.equal(task.recovery_retries, 1);
    assert.match(String(task.error_message), /恢复上限/);
  } finally {
    if (previous === undefined) delete process.env.DOWNLOAD_MAX_RECOVERY_RETRIES;
    else process.env.DOWNLOAD_MAX_RECOVERY_RETRIES = previous;
    await scene.close();
  }
});

test('VS06: 重启后回收过期租约（同 dataDir 重建 app）', async () => {
  const content = video(1);
  const scene = await createScene(content);
  const dataDir = scene.t.dataDir;
  const config = scene.t.config;
  let taskId = 0;
  try {
    taskId = await createTaskFor(scene);
    // Crash window: an attempt was started, staging partially written.
    const stagingDir = path.join(config.downloadsDir, `task-${taskId}`, 'attempt-1');
    await mkdir(stagingDir, { recursive: true });
    await writeFile(path.join(stagingDir, 'ep01.mp4'), content.subarray(0, 512));
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'downloading', lease_owner = 'dead-worker', lease_expires_at = ?,
                generation = 1, attempts = 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);
    getDb()
      .prepare(
        `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
         VALUES (?, 1, 'started', ?, 512, ?)`,
      )
      .run(taskId, path.join(stagingDir, 'ep01.mp4'), nowIso());

    await scene.t.app.close();
    const rebuilt = await buildApp({ config });
    await autoloadWorkers();
    try {
      const client = new TestClient(rebuilt.app);
      const headers = { cookie: scene.cookie };
      const tick = await client.post('/api/_test/tick', undefined, headers);
      assert.equal(tick.status, 200);
      const detail = (await client.get(`/api/tasks/${taskId}`, headers)) as { body: any };
      assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body));
      assert.equal(detail.body.task.attempts, 2);
      assert.equal(
        (getDb().prepare('SELECT COUNT(*) AS n FROM media_files').get() as { n: number }).n,
        1,
      );
      const facts = await listFileFacts(config.mediaDir);
      assert.equal(facts.length, 1);
      assert.equal(facts[0]?.sha256, sha256(content));
      // Stale staging from the dead attempt must not be reused or leaked.
      assert.equal(await pathExists(path.join(config.downloadsDir, `task-${taskId}`)), false);
    } finally {
      await rebuilt.app.close();
    }
  } finally {
    resetSettingsCache();
    // The app is closed mid-test and rebuilt; a failure before that point must
    // not leave this scene's app holding the module-global DB open.
    await scene.t.app.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('VS06/task14: 附件不可用按硬失败预算重试，耗尽后 failed；人工重试后成功', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    await scene.setFaults({ unavailableAttachments: ['att-1'] });
    await scene.tick();
    let task = getTask(taskId);
    assert.equal(task.state, 'retry_scheduled', JSON.stringify(task));
    assert.equal(task.error_code, 'attachment_unavailable');
    assert.equal(task.hard_failures, 1);
    assert.ok(task.next_retry_at, '硬失败也应有退避重试时间');

    // 硬失败上限 = max_attempts(3)：再失败两次后判 failed(attempts_exhausted)
    for (let index = 0; index < 2; index += 1) {
      getDb()
        .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), taskId);
      await scene.tick();
    }
    task = getTask(taskId);
    assert.equal(task.state, 'failed', JSON.stringify(task));
    assert.equal(task.error_code, 'attempts_exhausted');
    assert.equal(task.hard_failures, 3);
    assert.match(String(task.error_message), /硬失败 3\/3/);
    // incident-alerts C: 硬失败用尽必须落显式 category，事件桥据此发 P0。
    const permanentEvent = getDb()
      .prepare(
        `SELECT ref_id FROM events
          WHERE category = 'task.failed_permanently' AND ref_id = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(String(taskId)) as { ref_id: string } | undefined;
    assert.ok(permanentEvent, '硬失败用尽应写 task.failed_permanently 事件');
    assert.equal(permanentEvent.ref_id, String(taskId));

    await scene.setFaults({});
    const retry = await scene.api.post(`/api/tasks/${taskId}/retry`);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.task.state, 'queued');
    assert.equal(retry.body.task.hardFailures, 0, '手动重试应重置硬失败预算');
    await scene.tick();
    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    const attempts = getDb()
      .prepare('SELECT state FROM task_attempts WHERE task_id = ? ORDER BY attempt_no')
      .all(taskId) as Array<{ state: string }>;
    assert.deepEqual(
      attempts.map((attempt) => attempt.state),
      ['failed', 'failed', 'failed', 'completed'],
    );
  } finally {
    await scene.close();
  }
});

test('VS06: 维护态（VS09 备份）暂停认领与调度，解除后自动恢复', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    const subscription = getDb().prepare('SELECT id FROM subscriptions LIMIT 1').get() as {
      id: number;
    };
    getDb()
      .prepare('UPDATE subscriptions SET enabled = 1, next_run_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), subscription.id);

    // Simulate services/backup.ts beginMaintenance(): maintenance_state row.
    const startedAt = nowIso();
    getDb()
      .prepare(
        `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
         VALUES (1, 1, 'backup', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           active = excluded.active,
           reason = excluded.reason,
           started_at = excluded.started_at,
           updated_at = excluded.updated_at`,
      )
      .run(startedAt, startedAt);

    await scene.tick();
    let task = getTask(taskId);
    assert.equal(task.state, 'queued', JSON.stringify(task));
    assert.equal(task.attempts, 0, 'no task may be claimed during maintenance');
    const subscriptionAfter = getDb()
      .prepare('SELECT last_scan_at FROM subscriptions WHERE id = ?')
      .get(subscription.id) as { last_scan_at: string | null };
    assert.equal(subscriptionAfter.last_scan_at, null, 'scheduler must not scan during maintenance');
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM candidates').get() as { n: number }).n,
      1,
      'no new candidates during maintenance',
    );

    // Backup finished: the marker is cleared, workers resume without a restart.
    getDb()
      .prepare('UPDATE maintenance_state SET active = 0, reason = NULL, updated_at = ? WHERE id = 1')
      .run(nowIso());
    await scene.tick();
    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    const resumed = getDb()
      .prepare('SELECT last_scan_at FROM subscriptions WHERE id = ?')
      .get(subscription.id) as { last_scan_at: string | null };
    assert.ok(resumed.last_scan_at, 'scheduler must resume after maintenance');
  } finally {
    await scene.close();
  }
});

/* ================= task-21: 阶段级恢复（verified 暂存不重下） ================= */

async function writeVerifiedStagingFor(
  config: { downloadsDir: string },
  taskId: number,
  content: Buffer,
): Promise<{ stagedPath: string; attemptId: number }> {
  const dir = path.join(config.downloadsDir, `task-${taskId}`, 'attempt-1');
  await mkdir(dir, { recursive: true });
  const stagedPath = path.join(dir, 'ep01.mp4');
  await writeFile(stagedPath, content);
  const result = getDb()
    .prepare(
      `INSERT INTO task_attempts
         (task_id, attempt_no, state, staged_path, bytes, total_bytes, sha256, started_at, ended_at)
       VALUES (?, 1, 'verified', ?, ?, ?, ?, ?, ?)`,
    )
    .run(taskId, stagedPath, content.length, content.length, sha256(content), nowIso(), nowIso());
  return { stagedPath, attemptId: Number(result.lastInsertRowid) };
}

function markArchivingInterrupted(taskId: number): void {
  getDb()
    .prepare(
      `UPDATE download_tasks
          SET state = 'archiving', lease_owner = 'dead-worker', lease_expires_at = ?,
              generation = 1, attempts = 1, result_unknown = 1, updated_at = ?
        WHERE id = ?`,
    )
    .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);
}

function insertArchiveIntent(input: {
  taskId: number;
  episodeId: number;
  mediaDir: string;
  relativePath: string;
  stagedPath: string;
  content: Buffer;
}): { targetAbs: string; tempPath: string } {
  const targetAbs = path.join(input.mediaDir, ...input.relativePath.split('/'));
  const tempPath = path.join(path.dirname(targetAbs), `.drama-tmp-test-${Date.now()}`);
  const stamp = nowIso();
  getDb()
    .prepare(
      `INSERT INTO archive_operations
         (id, task_id, episode_id, target_path, temp_path, staged_path, expected_size,
          expected_sha256, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?)`,
    )
    .run(
      `test-op-${Date.now()}-${input.taskId}`,
      input.taskId,
      input.episodeId,
      targetAbs,
      tempPath,
      input.stagedPath,
      input.content.length,
      sha256(input.content),
      stamp,
      stamp,
    );
  return { targetAbs, tempPath };
}

function countRows(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

test('VS06/task21: verified 暂存 + 归档中断 → 跳过下载直接归档完成，暂存清理', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    await writeVerifiedStagingFor(scene.t.config, taskId, content);
    markArchivingInterrupted(taskId);
    // 若错误地走了下载路径，mock 会抛 unauthorized；成功完成即证明未下载。
    await scene.setFaults({ unauthorized: true });

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.recovery_retries, 1);
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files'), 1);
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
    assert.equal(
      await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)),
      false,
      '归档完成后清理暂存',
    );
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ? AND message LIKE '%复用已校验暂存%'",
        String(taskId),
      ),
      1,
      '应记录「复用已校验暂存」事件',
    );
  } finally {
    await scene.close();
  }
});

test('VS06/task21: 暂存 sha 不符 → 回退重新下载（不伪称续传）', async () => {
  const content = video(1);
  const corrupted = Buffer.from(content);
  corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 0xff;
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    const { stagedPath, attemptId } = await writeVerifiedStagingFor(scene.t.config, taskId, content);
    // 暂存内容被破坏（attempt 仍记录原本的 bytes/sha）。
    await writeFile(stagedPath, corrupted);
    assert.equal((await stat(stagedPath)).size, content.length);
    void attemptId;
    markArchivingInterrupted(taskId);
    await scene.setFaults({ unauthorized: true });
    await scene.tick();
    let task = getTask(taskId);
    assert.equal(task.state, 'waiting_auth', JSON.stringify(task));
    assert.equal(
      countRows('SELECT COUNT(*) AS n FROM media_files'),
      0,
      'sha 不符时不得归档',
    );

    await scene.setFaults({});
    getDb()
      .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), taskId);
    await scene.tick();
    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ? AND message LIKE '%复用已校验暂存%'",
        String(taskId),
      ),
      0,
      'sha 不符不得复用',
    );
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files'), 1);
  } finally {
    await scene.close();
  }
});

test('VS06/task21: partial 下载中断 → 清理暂存并重新下载（不支持字节续传）', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    const dir = path.join(scene.t.config.downloadsDir, `task-${taskId}`, 'attempt-1');
    await mkdir(dir, { recursive: true });
    const partial = path.join(dir, 'ep01.mp4');
    await writeFile(partial, content.subarray(0, 512));
    getDb()
      .prepare(
        `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
         VALUES (?, 1, 'started', ?, 512, ?)`,
      )
      .run(taskId, partial, nowIso());
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET state = 'downloading', lease_owner = 'dead-worker', lease_expires_at = ?,
                generation = 1, attempts = 1, updated_at = ?
          WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), nowIso(), taskId);

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files'), 1);
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ? AND message LIKE '%复用已校验暂存%'",
        String(taskId),
      ),
      0,
      'partial 不得当作可续传',
    );
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);
  } finally {
    await scene.close();
  }
});

test('VS06/task21: 归档 intent+temp 中断、目标未发布 → 复用暂存重归档且不重复入库', async () => {
  const content = video(1);
  const scene = await createScene(content);
  try {
    const taskId = await createTaskFor(scene);
    const taskRow = getTask(taskId);
    assert.ok(taskRow.episode_id);
    const { stagedPath } = await writeVerifiedStagingFor(scene.t.config, taskId, content);
    const intent = insertArchiveIntent({
      taskId,
      episodeId: taskRow.episode_id,
      mediaDir: scene.t.mediaDir,
      relativePath: taskRow.target_path,
      stagedPath,
      content,
    });
    await mkdir(path.dirname(intent.targetAbs), { recursive: true });
    await writeFile(intent.tempPath, content.subarray(0, 1024)); // partial temp copy
    markArchivingInterrupted(taskId);
    await scene.setFaults({ unauthorized: true });

    await scene.tick();
    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files'), 1, '不得重复入库');
    assert.equal(await pathExists(intent.tempPath), false, '残留临时文件应清理');
    assert.equal(
      await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)),
      false,
      '归档完成后清理暂存',
    );
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ? AND message LIKE '%复用已校验暂存%'",
        String(taskId),
      ),
      1,
    );
  } finally {
    await scene.close();
  }
});

test('VS06/task21: 已发布目标但 DB 未更新 + 重启 → 启动对账直接完成（不重下、不覆盖）', async () => {
  const content = video(1);
  const scene = await createScene(content);
  const dataDir = scene.t.dataDir;
  const config = scene.t.config;
  let taskId = 0;
  try {
    taskId = await createTaskFor(scene);
    const taskRow = getTask(taskId);
    assert.ok(taskRow.episode_id);
    const { stagedPath } = await writeVerifiedStagingFor(config, taskId, content);
    const intent = insertArchiveIntent({
      taskId,
      episodeId: taskRow.episode_id,
      mediaDir: config.mediaDir,
      relativePath: taskRow.target_path,
      stagedPath,
      content,
    });
    // 真实事故形态：UNC 目标已完整写入，DB 未记录，进程在 archiving 阶段重启。
    await mkdir(path.dirname(intent.targetAbs), { recursive: true });
    await writeFile(intent.targetAbs, content);
    await writeFile(intent.tempPath, content.subarray(0, 512));
    markArchivingInterrupted(taskId);
    await scene.setFaults({ unauthorized: true }); // 若重下会失败

    await scene.t.app.close();
    const rebuilt = await buildApp({ config });
    await autoloadWorkers();
    try {
      const client = new TestClient(rebuilt.app);
      const headers = { cookie: scene.cookie };
      const tick = await client.post('/api/_test/tick', undefined, headers);
      assert.equal(tick.status, 200);
      const detail = (await client.get(`/api/tasks/${taskId}`, headers)) as { body: any };
      assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body));
      // 目标文件保持原样（内容一致、未被覆盖/改写）。
      assert.equal((await stat(intent.targetAbs)).size, content.length);
      assert.equal(sha256(await readFile(intent.targetAbs)), sha256(content));
      assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files'), 1);
      assert.equal(await pathExists(intent.tempPath), false, '启动对账应清理临时文件');
      assert.equal(
        await pathExists(path.join(config.downloadsDir, `task-${taskId}`)),
        false,
        '启动对账完成后清理暂存',
      );
      assert.equal(
        countRows(
          "SELECT COUNT(*) AS n FROM events WHERE category = 'recovery' AND ref_id = ? AND message LIKE '%启动对账发现已发布目标，直接完成%'",
          String(taskId),
        ),
        1,
        '应记录「启动对账发现已发布目标」事件',
      );
    } finally {
      await rebuilt.app.close();
    }
  } finally {
    resetSettingsCache();
    // The app is closed mid-test and rebuilt; a failure before that point must
    // not leave this scene's app holding the module-global DB open.
    await scene.t.app.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ================= task-23: 归档阶段进度 reporter（节流/心跳/阶段/清理） ================= */

test('VS06/task23: 归档进度 reporter 节流更新、30s 心跳、阶段序列、finish/fail 清理', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    getDb()
      .prepare("UPDATE download_tasks SET state = 'archiving', generation = 1 WHERE id = ?")
      .run(taskId);
    const total = 10_000;
    let fakeNow = 1_000_000;
    const updates: Array<{ phase: string | null; progressBytes: number; totalBytes: number | null }> = [];
    const reporter = createArchiveProgressReporter({
      taskId,
      generation: 1,
      totalBytes: total,
      clock: () => fakeNow,
      onUpdate: (snapshot) => updates.push({ ...snapshot }),
    });

    // Initial phase is persisted immediately.
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0], { phase: 'copying', progressBytes: 0, totalBytes: total });

    // 100 chunks × 100ms = 10s: throttle 2s → at most ~6 writes (initial + 5).
    for (let index = 0; index < 100; index += 1) {
      fakeNow += 100;
      reporter.addBytes(100);
    }
    const copying = updates.filter((update) => update.phase === 'copying');
    assert.ok(copying.length <= 6, `DB 写入应节流（实际 ${copying.length} 次）`);
    for (let index = 1; index < copying.length; index += 1) {
      assert.ok(
        copying[index]!.progressBytes >= copying[index - 1]!.progressBytes,
        '归档进度必须单调递增',
      );
    }
    assert.equal(updates.at(-1)?.progressBytes, total);
    const heartbeatBefore = countRows(
      "SELECT COUNT(*) AS n FROM events WHERE category = 'archive' AND ref_id = ? AND message LIKE '%归档心跳%'",
      String(taskId),
    );
    assert.equal(heartbeatBefore, 0, '10s 内不应有 30s 心跳');

    // Another 50s: heartbeat fires every 30s, still throttled (≤ one write/2s).
    const writeCountBefore = updates.length;
    for (let index = 0; index < 50; index += 1) {
      fakeNow += 1_000;
      reporter.addBytes(100);
    }
    const newWrites = updates.length - writeCountBefore;
    assert.ok(newWrites <= 26, `50s 内写入应受 2s 节流限制（实际 ${newWrites} 次）`);
    const heartbeatAfter = countRows(
      "SELECT COUNT(*) AS n FROM events WHERE category = 'archive' AND ref_id = ? AND message LIKE '%归档心跳%'",
      String(taskId),
    );
    assert.ok(heartbeatAfter >= 1 && heartbeatAfter <= 2, `心跳数量应受控（实际 ${heartbeatAfter}）`);

    reporter.setPhase('verifying');
    assert.deepEqual(updates.at(-1), { phase: 'verifying', progressBytes: total, totalBytes: total });
    reporter.setPhase('publishing');
    assert.equal(updates.at(-1)?.phase, 'publishing');

    reporter.finish();
    let row = getDb()
      .prepare('SELECT archive_phase, archive_progress_bytes, archive_total_bytes FROM download_tasks WHERE id = ?')
      .get(taskId) as { archive_phase: string | null; archive_progress_bytes: number; archive_total_bytes: number | null };
    assert.equal(row.archive_phase, null, '完成后清空 phase');
    assert.equal(row.archive_progress_bytes, total);
    assert.equal(row.archive_total_bytes, total);

    reporter.fail();
    row = getDb()
      .prepare('SELECT archive_phase, archive_progress_bytes, archive_total_bytes FROM download_tasks WHERE id = ?')
      .get(taskId) as { archive_phase: string | null; archive_progress_bytes: number; archive_total_bytes: number | null };
    assert.equal(row.archive_phase, null);
    assert.equal(row.archive_progress_bytes, 0);
    assert.equal(row.archive_total_bytes, null);
  } finally {
    await scene.close();
  }
});
