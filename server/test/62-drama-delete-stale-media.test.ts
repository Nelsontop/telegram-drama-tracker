import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  createTestApp,
  seedSubscription,
  writeMediaFile,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * DELETE /api/dramas/:id deletes the record regardless of what is on disk: a
 * stale `media_files` row and a real archived file behave the same unless the
 * caller asks for `?deleteFiles=1`. Those tests pin the two halves of that
 * promise — rows always go, bytes only on request, and paths that escape the
 * media volume are never followed.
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
function seedSubscriptionWithSource(dramaId: number): number {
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
  // The row named only the keys, so `enabled` was the schema default (0): the
  // harness builder has to be told instead of relying on that default.
  return seedSubscription({ dramaId, sourceId, enabled: false, at: now });
}

function seedTask(dramaId: number, state = 'queued'): number {
  const now = nowIso();
  return Number(
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, target_path, state, created_at, updated_at)
       VALUES (?, 'download', ?, ?, ?, ?, ?)`,
      `drama-delete-${dramaId}-${state}-${now}`,
      dramaId,
      'media/task.mp4',
      state,
      now,
      now,
    ).lastInsertRowid,
  );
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

test('A 残留 media_files（磁盘文件已删）→ 204，剧集/集数/媒体/订阅级联清理', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '老江湖');
  try {
    const episodeId = seedEpisode(dramaId);
    seedSubscriptionWithSource(dramaId);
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
    assert.equal(deleteEventData(dramaId).mediaFiles, 1);
  } finally {
    await t.close();
  }
});

test('B 媒体文件仍在磁盘 → 204，行清理且文件默认保留', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '在库电影');
  try {
    const episodeId = seedEpisode(dramaId);
    const relativePath = '在库电影/在库电影 - 2160p.mp4';
    await writeMediaFile(t.mediaDir, relativePath, 'published-media-bytes');
    seedMediaRow(dramaId, episodeId, relativePath);
    assert.equal(existsSync(path.join(t.mediaDir, relativePath)), true);

    const response = await t.client.del(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM episodes WHERE drama_id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
    assert.equal(
      existsSync(path.join(t.mediaDir, relativePath)),
      true,
      '默认删除记录时真实媒体文件必须保留',
    );
    assert.deepEqual(deleteEventData(dramaId), {
      mediaFiles: 1,
      deletedTasks: 0,
      deleteFiles: false,
      leftovers: [],
    });
  } finally {
    await t.close();
  }
});

test('C 混合（一条存在 + 一条残留）deleteFiles=1 → 只删登记文件并清空该剧目录', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '混合剧');
  try {
    const episodeId = seedEpisode(dramaId);
    const presentPath = '混合剧/在库.mp4';
    const stalePath = '混合剧/已删除.mp4';
    await writeMediaFile(t.mediaDir, presentPath, 'present-media-bytes');
    seedMediaRow(dramaId, episodeId, presentPath);
    seedMediaRow(dramaId, episodeId, stalePath);

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
    assert.equal(existsSync(path.join(t.mediaDir, presentPath)), false);
    assert.equal(existsSync(path.join(t.mediaDir, stalePath)), false);
    assert.equal(existsSync(path.join(t.mediaDir, '混合剧')), false, '清空后的该剧文件夹应被 rmdir');
    assert.equal(existsSync(t.mediaDir), true, '媒体根目录保留');
    const event = deleteEventData(dramaId);
    assert.equal(event.mediaFiles, 2);
    assert.equal(event.deleteFiles, true);
  } finally {
    await t.close();
  }
});

test('D 下载任务不再阻止删除：任务行随剧集一并删除', async () => {
  const t = await loggedInApp();
  try {
    const noMediaDrama = await createDrama(t, '任务占用剧-无媒体');
    seedTask(noMediaDrama, 'queued');
    const noMediaDelete = await t.client.del(`/api/dramas/${noMediaDrama}`);
    assert.equal(noMediaDelete.status, 204, JSON.stringify(noMediaDelete.body));
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', noMediaDrama), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', noMediaDrama), 0);

    const mediaDrama = await createDrama(t, '任务占用剧-残留媒体');
    const episodeId = seedEpisode(mediaDrama);
    seedMediaRow(mediaDrama, episodeId, '任务占用剧-残留媒体/已删除.mp4');
    seedTask(mediaDrama, 'downloading');
    const mediaDelete = await t.client.del(`/api/dramas/${mediaDrama}`);
    assert.equal(mediaDelete.status, 204, JSON.stringify(mediaDelete.body));
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', mediaDrama), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', mediaDrama), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', mediaDrama), 0);
    assert.equal(deleteEventData(mediaDrama).deletedTasks, 1);
  } finally {
    await t.close();
  }
});

test('E 路径无法解析（逃出媒体目录/绝对外部路径）→ 204，外部文件不动并记入 leftovers', async () => {
  const t = await loggedInApp();
  const dramaId = await createDrama(t, '可疑路径剧');
  try {
    const episodeId = seedEpisode(dramaId);
    // mediaDir = <dataDir>/media → ../逃出媒体目录.mp4 落在 <dataDir> 内。
    const escaped = path.join(t.dataDir, '逃出媒体目录.mp4');
    const absoluteOutside = path.join(t.dataDir, '外部.mp4');
    await writeFile(escaped, 'outside-bytes');
    await writeFile(absoluteOutside, 'outside-bytes');
    seedMediaRow(dramaId, episodeId, '../逃出媒体目录.mp4');
    seedMediaRow(dramaId, episodeId, absoluteOutside);

    const response = await t.client.del(`/api/dramas/${dramaId}?deleteFiles=1`);
    assert.equal(response.status, 204, JSON.stringify(response.body));

    assert.equal(count('SELECT COUNT(*) AS n FROM dramas WHERE id = ?', dramaId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
    assert.equal(existsSync(escaped), true, '越界路径不得删除媒体目录外的文件');
    assert.equal(existsSync(absoluteOutside), true, '绝对外部路径不得删除');
    const event = deleteEventData(dramaId);
    assert.equal(event.mediaFiles, 2);
    assert.deepEqual(
      [...event.leftovers].sort(),
      ['../逃出媒体目录.mp4', absoluteOutside].sort(),
    );
  } finally {
    await t.close();
  }
});
