import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, writeMediaFile, type TestApp } from '../src/testing/harness.ts';

/**
 * Deleting a drama is a record delete: it never blocks on archived media or on
 * queued downloads. Download records are always removed with the drama, media
 * bytes only when `?deleteFiles=1` is asked for, and nothing outside the
 * media volume is ever touched.
 */

interface DeleteEventData {
  mediaFiles: number;
  deletedTasks: number;
  deleteFiles: boolean;
  leftovers: string[];
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

async function loggedInApp(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

async function createDrama(t: TestApp, title: string): Promise<number> {
  const response = await t.client.post('/api/dramas', { title, mediaType: 'tv' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: { id: number } }).drama.id;
}

function seedEpisode(dramaId: number): number {
  run('INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, 1)', dramaId);
  const row = get<{ id: number }>(
    'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 1',
    dramaId,
  );
  assert.ok(row);
  return row.id;
}

function seedMediaRow(dramaId: number, episodeId: number, mediaPath: string): number {
  const now = nowIso();
  return Number(
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
          verify_state, archived_at, created_at)
       VALUES (?, ?, NULL, '2160p', ?, 4096, ?, 'verified', ?, ?)`,
      dramaId,
      episodeId,
      mediaPath,
      'a'.repeat(64),
      now,
      now,
    ).lastInsertRowid,
  );
}

function seedTask(dramaId: number, state: string): number {
  const now = nowIso();
  return Number(
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, target_path, state, created_at, updated_at)
       VALUES (?, 'download', ?, ?, ?, ?, ?)`,
      `drama-delete-102-${dramaId}-${state}-${now}`,
      dramaId,
      'media/task.mp4',
      state,
      now,
      now,
    ).lastInsertRowid,
  );
}

function seedAttempt(taskId: number): number {
  return Number(
    run(
      `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
       VALUES (?, 1, 'started', ?, 128, ?)`,
      taskId,
      `media/task-${taskId}/attempt-1/payload.tmp`,
      nowIso(),
    ).lastInsertRowid,
  );
}

/** `<downloadsDir>/task-<id>/attempt-1/payload.tmp`, like a live download. */
async function seedStaging(t: TestApp, taskId: number): Promise<string> {
  const dir = path.join(t.downloadsDir, `task-${taskId}`, 'attempt-1');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'payload.tmp'), 'partial-download-bytes');
  return dir;
}

function deleteEventData(dramaId: number): DeleteEventData {
  const row = get<{ data_json: string | null }>(
    `SELECT data_json FROM events
      WHERE category = 'catalog' AND ref_type = 'drama' AND ref_id = ?
        AND message = '已删除剧集'
      ORDER BY id DESC LIMIT 1`,
    String(dramaId),
  );
  assert.ok(row?.data_json, '应写入「已删除剧集」事件');
  return JSON.parse(row.data_json) as DeleteEventData;
}

function orphanTaskCount(): number {
  return count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id IS NULL');
}

test('1 磁盘有文件 + 有下载任务 → 204，行清理、文件默认保留、事件 deleteFiles=false', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '在库有任务');
  try {
    const episodeId = seedEpisode(dramaId);
    const relativePath = '在库有任务/Season 01/在库有任务 - S01E01 - 2160p.mp4';
    await writeMediaFile(t.mediaDir, relativePath, 'published-media-bytes');
    seedMediaRow(dramaId, episodeId, relativePath);
    const taskId = seedTask(dramaId, 'queued');

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 0);
    assert.equal(
      existsSync(path.join(t.mediaDir, relativePath)),
      true,
      '未要求 deleteFiles 时一个字节都不能动',
    );
    assert.deepEqual(deleteEventData(dramaId), {
      mediaFiles: 1,
      deletedTasks: 1,
      deleteFiles: false,
      leftovers: [],
    });
  } finally {
    await t.close();
  }
});

test('2 deleteFiles=1 → 204，文件与该剧文件夹删除、媒体根目录保留', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '删文件剧');
  try {
    const episodeId = seedEpisode(dramaId);
    const relativePath = '删文件剧/Season 01/删文件剧 - S01E01 - 2160p.mp4';
    const absolute = await writeMediaFile(t.mediaDir, relativePath, 'published-media-bytes');
    seedMediaRow(dramaId, episodeId, relativePath);
    seedTask(dramaId, 'completed');

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(existsSync(absolute), false, '登记文件应被删除');
    assert.equal(existsSync(path.join(t.mediaDir, '删文件剧')), false, '该剧的空文件夹应被 rmdir');
    assert.equal(existsSync(t.mediaDir), true, '媒体根目录绝不能被删除');
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    const event = deleteEventData(dramaId);
    assert.equal(event.deleteFiles, true);
    assert.equal(event.mediaFiles, 1);
    assert.deepEqual(event.leftovers, []);
  } finally {
    await t.close();
  }
});

test('3 queued + downloading 混合 → 204，任务/attempt 行与暂存目录清空、不产生孤儿任务', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '任务混合剧');
  try {
    const queuedTask = seedTask(dramaId, 'queued');
    const downloadingTask = seedTask(dramaId, 'downloading');
    seedAttempt(queuedTask);
    seedAttempt(downloadingTask);
    const staging = [
      await seedStaging(t, queuedTask),
      await seedStaging(t, downloadingTask),
    ];
    const orphansBefore = orphanTaskCount();

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 0);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id IN (?, ?)', queuedTask, downloadingTask),
      0,
      'task_attempts 靠外键级联清理',
    );
    for (const dir of staging) assert.equal(existsSync(dir), false, '暂存目录应被 best-effort 清理');
    assert.equal(orphanTaskCount(), orphansBefore, '本次删除不得留下 drama_id IS NULL 的孤儿任务');

    // 可取消状态确实走了既有 cancelTask 路径（留下「已取消」事件）。
    for (const taskId of [queuedTask, downloadingTask]) {
      const cancelled = get<{ id: number }>(
        `SELECT id FROM events WHERE category = 'task' AND ref_id = ? AND message = ?`,
        String(taskId),
        `任务 #${taskId} 已取消`,
      );
      assert.ok(cancelled, `任务 #${taskId} 应先被取消`);
    }
    assert.equal(deleteEventData(dramaId).deletedTasks, 2);
  } finally {
    await t.close();
  }
});

test('4 媒体路径越界 → 204，目录外文件不动并记入 leftovers', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '越界路径剧');
  try {
    const episodeId = seedEpisode(dramaId);
    // mediaDir = <dataDir>/media，所以 ../escape.mp4 指向 <dataDir>/escape.mp4。
    const outside = path.join(t.dataDir, 'escape.mp4');
    await writeFile(outside, 'outside-bytes');
    seedMediaRow(dramaId, episodeId, '../escape.mp4');

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(existsSync(outside), true, '媒体目录外的文件绝不能被删除');
    const event = deleteEventData(dramaId);
    assert.equal(event.deleteFiles, true);
    assert.equal(event.mediaFiles, 1);
    assert.deepEqual(event.leftovers, ['../escape.mp4']);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
  } finally {
    await t.close();
  }
});

test('5 文件直接位于媒体根 → deleteFiles=1 只删文件、根目录保留', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '根目录电影');
  try {
    const episodeId = seedEpisode(dramaId);
    const absolute = await writeMediaFile(t.mediaDir, 'ep1.mp4', 'root-media-bytes');
    seedMediaRow(dramaId, episodeId, 'ep1.mp4');

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(existsSync(absolute), false);
    assert.equal(existsSync(t.mediaDir), true, '媒体根目录是红线');
    assert.deepEqual(deleteEventData(dramaId).leftovers, []);
  } finally {
    await t.close();
  }
});

test('6 重复删除同一 id → 404', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '只删一次');
  try {
    const first = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(first.status, 204, JSON.stringify(first.body));
    const second = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(second.status, 404, JSON.stringify(second.body));
  } finally {
    await t.close();
  }
});

test('7 回归：磁盘文件已不在（文件夹已删）→ 204', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '残留行剧');
  try {
    const episodeId = seedEpisode(dramaId);
    seedMediaRow(dramaId, episodeId, '残留行剧/Season 01/已手动删除.mp4');
    assert.equal(existsSync(path.join(t.mediaDir, '残留行剧')), false);

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.deepEqual(deleteEventData(dramaId).leftovers, [], 'ENOENT 不算失败');
  } finally {
    await t.close();
  }
});

test('8 媒体目录内软链指向目录外 → 204，外部真实文件不动并记入 leftovers', async (ctx) => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '软链逃逸剧');
  try {
    const episodeId = seedEpisode(dramaId);
    // <mediaDir>/linkdir → <dataDir>/outside-link-target，即伸出媒体根之外。
    const outsideDir = path.join(t.dataDir, 'outside-link-target');
    const secret = path.join(outsideDir, 'secret.mp4');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(secret, 'outside-secret-bytes');
    try {
      await symlink(outsideDir, path.join(t.mediaDir, 'linkdir'), 'dir');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'ENOSYS') {
        ctx.skip(`当前环境不允许创建软链（${code}）`);
        return;
      }
      throw error;
    }
    seedMediaRow(dramaId, episodeId, 'linkdir/secret.mp4');

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(existsSync(secret), true, '软链目录外的真实文件绝不能被删除');
    assert.equal(existsSync(path.join(t.mediaDir, 'linkdir')), true, '软链本身不应被删除');
    const event = deleteEventData(dramaId);
    assert.equal(event.deleteFiles, true);
    assert.equal(event.mediaFiles, 1);
    assert.deepEqual(event.leftovers, ['linkdir/secret.mp4']);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
  } finally {
    await t.close();
  }
});
