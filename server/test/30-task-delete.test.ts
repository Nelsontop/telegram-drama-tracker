import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/**
 * task-15 — DELETE /api/tasks/:id.
 *
 * Deletes a finished task record only: the download_tasks row (+ cascaded
 * task_attempts / archive_operations), the task's staging directory, and never a
 * published media file. Queued/running/waiting tasks must be cancelled first.
 */

const NON_TERMINAL_STATES = [
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
] as const;

let sequence = 0;

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

function insertTask(state: string, extra: { dramaId?: number; episodeId?: number } = {}): number {
  sequence += 1;
  const now = nowIso();
  const key = `task-delete-${sequence}`;
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, drama_id, episode_id, target_path, state, created_at, updated_at)
     VALUES (?, 'download', ?, ?, ?, ?, ?, ?)`,
    key,
    extra.dramaId ?? null,
    extra.episodeId ?? null,
    `media/${key}.mp4`,
    state,
    now,
    now,
  );
  return Number(result.lastInsertRowid);
}

/** Create `<downloadsDir>/task-<id>/attempt-1/payload.tmp` and return its path. */
async function seedStaging(t: TestApp, taskId: number): Promise<string> {
  const dir = path.join(t.downloadsDir, `task-${taskId}`, 'attempt-1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'payload.tmp'), 'partial-download-bytes');
  return dir;
}

function insertAttempt(taskId: number, state = 'failed'): number {
  const result = run(
    `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
     VALUES (?, 1, ?, NULL, 12, ?)`,
    taskId,
    state,
    nowIso(),
  );
  return Number(result.lastInsertRowid);
}

/** Attach drama/episode + a published media file for a `completed` task. */
async function seedPublishedMedia(
  t: TestApp,
  taskId: number,
): Promise<{ mediaPath: string; relativePath: string; sha256: string; sizeBytes: number }> {
  const now = nowIso();
  run(
    `INSERT INTO dramas (title, status, aliases_json, created_at, updated_at)
     VALUES ('删除测试剧', 'watching', '[]', ?, ?)`,
    now,
    now,
  );
  const dramaId = get<{ id: number }>("SELECT id FROM dramas WHERE title = '删除测试剧'")!.id;
  run('INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, 1)', dramaId);
  const episodeId = get<{ id: number }>(
    'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 1',
    dramaId,
  )!.id;
  run('UPDATE download_tasks SET drama_id = ?, episode_id = ? WHERE id = ?', dramaId, episodeId, taskId);

  const relativePath = '删除测试剧/S01E01.mp4';
  const mediaPath = path.join(t.mediaDir, relativePath);
  await mkdir(path.dirname(mediaPath), { recursive: true });
  const content = Buffer.from('published-media-payload-should-survive-task-delete');
  await writeFile(mediaPath, content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
     VALUES (?, ?, ?, '2160p', ?, ?, ?, 'verified', ?, ?)`,
    dramaId,
    episodeId,
    taskId,
    relativePath,
    content.length,
    sha256,
    now,
    now,
  );
  return { mediaPath, relativePath, sha256, sizeBytes: content.length };
}

async function loggedInApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

test('task-15：删除 failed 任务 → 200、任务与 attempts 级联删除、事件、暂存清理', async () => {
  const t = await loggedInApp();
  try {
    const taskId = insertTask('failed');
    insertAttempt(taskId);
    insertAttempt(taskId);
    const staging = await seedStaging(t, taskId);
    assert.equal(count('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId), 2);

    const response = await t.client.del(`/api/tasks/${taskId}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, { ok: true, id: taskId });

    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId), 0);
    assert.equal(existsSync(staging), false, '暂存目录应被清理');

    const event = get<{ message: string; severity: string; category: string; ref_id: string }>(
      "SELECT * FROM events WHERE category = 'task' AND ref_type = 'task' AND ref_id = ?",
      String(taskId),
    );
    assert.ok(event, '应写入删除事件');
    assert.equal(event.category, 'task');
    assert.equal(event.severity, 'info');
    assert.equal(event.message, `任务 #${taskId} 已删除（原状态 failed）`);
  } finally {
    await t.close();
  }
});

test('task-15：删除 completed 任务 → 200 且已发布媒体文件/media_files 保留', async () => {
  const t = await loggedInApp();
  try {
    const taskId = insertTask('completed');
    const media = await seedPublishedMedia(t, taskId);
    const staging = await seedStaging(t, taskId);

    const response = await t.client.del(`/api/tasks/${taskId}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, { ok: true, id: taskId });

    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 0);
    assert.equal(existsSync(staging), false, '暂存目录应被清理');
    assert.equal(existsSync(media.mediaPath), true, '正式媒体文件不得被删除');

    const mediaRow = get<{
      id: number;
      task_id: number | null;
      path: string;
      size_bytes: number;
      sha256: string;
      verify_state: string;
    }>('SELECT * FROM media_files WHERE path = ?', media.relativePath);
    assert.ok(mediaRow, 'media_files 记录应保留');
    assert.equal(mediaRow.path, media.relativePath);
    assert.equal(mediaRow.size_bytes, media.sizeBytes);
    assert.equal(mediaRow.sha256, media.sha256);
    assert.equal(mediaRow.verify_state, 'verified');
    // FK: media_files.task_id REFERENCES download_tasks(id) ON DELETE SET NULL.
    assert.equal(mediaRow.task_id, null);

    assert.equal(
      count("SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ?", String(taskId)),
      1,
    );
  } finally {
    await t.close();
  }
});

test('task-15：其余终态（cancelled / needs_review）同样可删除', async () => {
  const t = await loggedInApp();
  try {
    for (const state of ['cancelled', 'needs_review'] as const) {
      const taskId = insertTask(state);
      const response = await t.client.del(`/api/tasks/${taskId}`);
      assert.equal(response.status, 200, `${state}: ${JSON.stringify(response.body)}`);
      assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 0);
    }
  } finally {
    await t.close();
  }
});

test('task-15：排队/执行/等待态 → 409，任务与暂存目录保持原样', async () => {
  const t = await loggedInApp();
  try {
    for (const state of NON_TERMINAL_STATES) {
      const taskId = insertTask(state);
      const staging = await seedStaging(t, taskId);
      const response = await t.client.del(`/api/tasks/${taskId}`);
      assert.equal(response.status, 409, `${state} 应返回 409: ${JSON.stringify(response.body)}`);
      const error = (response.body as { error?: { code?: string; message?: string } }).error;
      assert.equal(error?.code, 'conflict', state);
      assert.match(error?.message ?? '', /任务正在执行或等待中，请先取消后再删除/, state);
      assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 1, state);
      assert.equal(existsSync(staging), true, `${state} 不得清理暂存目录`);
      assert.equal(
        count("SELECT COUNT(*) AS n FROM events WHERE category = 'task' AND ref_id = ?", String(taskId)),
        0,
        `${state} 不得写删除事件`,
      );
    }
  } finally {
    await t.close();
  }
});

test('task-15：不存在 → 404；重复删除 → 404；非法 id → 400', async () => {
  const t = await loggedInApp();
  try {
    const missing = await t.client.del('/api/tasks/999999');
    assert.equal(missing.status, 404, JSON.stringify(missing.body));

    const taskId = insertTask('failed');
    assert.equal((await t.client.del(`/api/tasks/${taskId}`)).status, 200);
    const repeated = await t.client.del(`/api/tasks/${taskId}`);
    assert.equal(repeated.status, 404, JSON.stringify(repeated.body));

    const invalid = await t.client.del('/api/tasks/not-a-number');
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  } finally {
    await t.close();
  }
});

test('task-15：未登录 → 401，且任务不被删除', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    const taskId = insertTask('failed');
    const response = await t.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${taskId}`,
      headers: { 'x-dsh-client': 'web' },
    });
    assert.equal(response.statusCode, 401, response.body);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 1);
  } finally {
    await t.close();
  }
});
