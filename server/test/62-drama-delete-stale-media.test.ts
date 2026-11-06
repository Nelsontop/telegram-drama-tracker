import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, writeMediaFile, type TestApp } from '../src/testing/harness.ts';

/**
 * DELETE /api/dramas/:id must distinguish archived media that is still on disk
 * from stale `media_files` rows whose file was already deleted outside the app.
 * Stale rows must not block deletion; real files must.
 */

interface ErrorBody {
  error?: { code?: string; message?: string };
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
  const response = await t.client.post('/api/dramas', { title, mediaType: 'movie' });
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

/** A subscription proves the drama-level CASCADE also clears child tables. */
function seedSubscription(dramaId: number): number {
  const now = nowIso();
  const sourceId = Number(
    run(
      'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      `delete-test-${dramaId}`,
      '删除测试频道',
      'healthy',
      now,
      now,
    ).lastInsertRowid,
  );
  return Number(
    run(
      'INSERT INTO subscriptions (drama_id, source_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
      dramaId,
      sourceId,
      now,
      now,
    ).lastInsertRowid,
  );
}

function seedTask(dramaId: number): number {
  const now = nowIso();
  return Number(
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, target_path, state, created_at, updated_at)
       VALUES (?, 'download', ?, ?, 'queued', ?, ?)`,
      `drama-delete-${dramaId}-${now}`,
      dramaId,
      'media/task.mp4',
      now,
      now,
    ).lastInsertRowid,
  );
}

function conflictBody(response: { body: unknown }): ErrorBody['error'] {
  return (response.body as ErrorBody).error;
}

test('A 残留 media_files（磁盘文件已删）→ 204，剧集/集数/媒体/订阅级联清理', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '老江湖');
  try {
    const episodeId = seedEpisode(dramaId);
    seedSubscription(dramaId);
    const stalePath = '老江湖/老江湖 - 2160p.mp4';
    seedMediaRow(dramaId, episodeId, stalePath);
    assert.equal(existsSync(path.join(t.mediaDir, stalePath)), false);

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM episodes WHERE drama_id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM subscriptions WHERE drama_id = ?', dramaId), 0);

    const event = get<{ message: string; category: string; ref_type: string; ref_id: string }>(
      `SELECT * FROM events
        WHERE category = 'catalog' AND ref_type = 'drama' AND ref_id = ?
          AND message = '已删除剧集'`,
      String(dramaId),
    );
    assert.ok(event, '应写入「已删除剧集」事件');
  } finally {
    await t.close();
  }
});

test('B 媒体文件仍在磁盘 → 409，剧集/媒体行/文件全部保留', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '在库电影');
  try {
    const episodeId = seedEpisode(dramaId);
    const relativePath = '在库电影/在库电影 - 2160p.mp4';
    await writeMediaFile(t.mediaDir, relativePath, 'published-media-bytes');
    seedMediaRow(dramaId, episodeId, relativePath);
    assert.equal(existsSync(path.join(t.mediaDir, relativePath)), true);

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    const error = conflictBody(response);
    assert.equal(error?.code, 'conflict');
    assert.match(error?.message ?? '', /仍在磁盘上/);

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM episodes WHERE drama_id = ?', dramaId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 1);
    assert.equal(
      existsSync(path.join(t.mediaDir, relativePath)),
      true,
      '真实媒体文件绝不能被删除',
    );
  } finally {
    await t.close();
  }
});

test('C 混合（一条存在 + 一条残留）→ 409，两行都保留且残留行不被提前删除', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '混合剧');
  try {
    const episodeId = seedEpisode(dramaId);
    const presentPath = '混合剧/在库.mp4';
    const stalePath = '混合剧/已删除.mp4';
    await writeMediaFile(t.mediaDir, presentPath, 'present-media-bytes');
    seedMediaRow(dramaId, episodeId, presentPath);
    seedMediaRow(dramaId, episodeId, stalePath);

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    const error = conflictBody(response);
    assert.equal(error?.code, 'conflict');
    assert.match(error?.message ?? '', /1 个媒体文件仍在磁盘上/);

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 2);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ? AND path = ?', dramaId, stalePath),
      1,
      '409 时不得单独删除残留行',
    );
    assert.equal(existsSync(path.join(t.mediaDir, presentPath)), true);
    assert.equal(existsSync(path.join(t.mediaDir, stalePath)), false);
  } finally {
    await t.close();
  }
});

test('D 下载任务守卫：无媒体 / 媒体已残留 均 409，行数不变', async () => {
  const t = await loggedInApp();
  try {
    // D1: 无 media_files，只有任务。
    const noMediaDrama = await createDrama(t, '任务占用剧-无媒体');
    seedTask(noMediaDrama);
    const noMediaDelete = await t.client.del(`/api/dramas/${noMediaDrama}`);
    assert.equal(noMediaDelete.status, 409, JSON.stringify(noMediaDelete.body));
    assert.match(conflictBody(noMediaDelete)?.message ?? '', /下载任务/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', noMediaDrama), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', noMediaDrama), 1);

    // D2: 媒体已是磁盘残留，但仍有任务 → 媒体行也必须保持原样。
    const staleDrama = await createDrama(t, '任务占用剧-残留媒体');
    const episodeId = seedEpisode(staleDrama);
    seedMediaRow(staleDrama, episodeId, '任务占用剧-残留媒体/已删除.mp4');
    seedTask(staleDrama);
    const staleDelete = await t.client.del(`/api/dramas/${staleDrama}`);
    assert.equal(staleDelete.status, 409, JSON.stringify(staleDelete.body));
    assert.match(conflictBody(staleDelete)?.message ?? '', /下载任务/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', staleDrama), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', staleDrama), 1);
  } finally {
    await t.close();
  }
});

test('E 路径无法解析（逃出媒体目录/绝对外部路径）→ 按存在处理并 409', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '可疑路径剧');
  try {
    const episodeId = seedEpisode(dramaId);
    seedMediaRow(dramaId, episodeId, '../逃出媒体目录.mp4');
    seedMediaRow(dramaId, episodeId, '/media/外部/不存在.mp4');

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.match(conflictBody(response)?.message ?? '', /2 个媒体文件仍在磁盘上/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 2);
  } finally {
    await t.close();
  }
});
