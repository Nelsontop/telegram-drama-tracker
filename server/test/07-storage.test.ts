import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { buildMediaRelativePath } from '../src/services/archive.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { reconcileOnStartup } from '../src/services/reconcile.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * VS07 — media volume loss, storage diagnostics, crash-window reconciliation
 * (contract §5 "启动对账" and "归档" bullet 5–6).
 */

const CHANNEL_KEY = 'dramachannel';
const PASSWORD = 'test-password-123';
const TARGET_RELATIVE = buildMediaRelativePath({
  title: '测试剧',
  year: 2026,
  season: 1,
  episode: 1,
  quality: '1080p',
  fileName: 'ep01.mp4',
});

interface Api {
  get(url: string): Promise<{ status: number; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
}

interface Scene {
  t: TestApp;
  api: Api;
  candidateId: number;
  dramaId: number;
  episodeId: number;
  content: Buffer;
  tick(): Promise<void>;
  close(): Promise<void>;
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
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

function insertTask(input: {
  dramaId: number;
  episodeId: number;
  targetPath: string;
  state: string;
  attempts?: number;
  generation?: number;
  resultUnknown?: boolean;
}): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO download_tasks
         (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, target_quality,
          state, priority, attempts, max_attempts, lease_owner, lease_expires_at, generation,
          next_retry_at, progress_bytes, total_bytes, error_code, error_message, result_unknown,
          automated, created_at, updated_at)
       VALUES (?, 'download', NULL, ?, ?, ?, NULL, ?, 0, ?, 3, NULL, NULL, ?, NULL, 0, NULL,
               NULL, NULL, ?, 0, ?, ?)`,
    )
    .run(
      `test-task-${Math.random().toString(36).slice(2)}`,
      input.episodeId,
      input.dramaId,
      input.targetPath,
      input.state,
      input.attempts ?? 1,
      input.generation ?? 1,
      input.resultUnknown ? 1 : 0,
      now,
      now,
    );
  return Number(result.lastInsertRowid);
}

function insertArchiveOp(input: {
  taskId: number;
  episodeId: number;
  targetAbsolute: string;
  tempAbsolute: string;
  stagedPath: string;
  size: number;
  sha256: string;
}): string {
  const opId = `op-${Math.random().toString(36).slice(2)}`;
  const now = nowIso();
  getDb()
    .prepare(
      `INSERT INTO archive_operations
         (id, task_id, episode_id, target_path, temp_path, staged_path, expected_size,
          expected_sha256, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?)`,
    )
    .run(
      opId,
      input.taskId,
      input.episodeId,
      input.targetAbsolute,
      input.tempAbsolute,
      input.stagedPath,
      input.size,
      input.sha256,
      now,
      now,
    );
  return opId;
}

async function createScene(content: Buffer = makeMp4({ episode: 1, paddingBytes: 4096 })): Promise<Scene> {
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
        `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, created_at, updated_at)
         VALUES (?, '测试频道', '@testdrama', 'healthy', ?, NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, JSON.stringify(null), now, now).lastInsertRowid,
  );
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, aliases_json, total_episodes, status, created_at, updated_at)
         VALUES ('测试剧', 2026, '[]', 1, 'watching', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  );
  const episode = ensureEpisode(dramaId, 1, 1);
  const subscriptionId = Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, include_json, exclude_json, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
            missing_json, created_at, updated_at)
         VALUES (?, ?, '[]', '[]', NULL, NULL, 3600, 'Asia/Shanghai', 0, 1, NULL, NULL, '[]', ?, ?)`,
      )
      .run(dramaId, sourceId, now, now).lastInsertRowid,
  );
  const candidateId = Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text, parsed_json,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, '101', 'https://t.me/dramachannel/101', '测试剧 第1集 1080p',
                 '{"season":1,"episode":1}', '1080p', ?, 'att-1', 'ep01.mp4', 'matched',
                 '测试候选', 'auto', 1, 1, ?, ?)`,
      )
      .run(subscriptionId, sourceId, dramaId, content.length, now, now).lastInsertRowid,
  );
  return {
    t,
    api,
    candidateId,
    dramaId,
    episodeId: episode.id,
    content,
    tick: async () => {
      const result = await api.post('/api/_test/tick');
      assert.equal(result.status, 200);
    },
    close: () => t.close(),
  };
}

async function createTaskFor(scene: Scene): Promise<number> {
  const created = await scene.api.post(`/api/candidates/${scene.candidateId}/download`);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.task.id as number;
}

test('VS07: 媒体目录不可用 → waiting_storage、不建本地回退目录、暂存保留，恢复后从暂存继续归档', async () => {
  const scene = await createScene();
  try {
    const taskId = await createTaskFor(scene);
    await rm(scene.t.mediaDir, { recursive: true, force: true });
    assert.equal(await pathExists(scene.t.mediaDir), false);

    await scene.tick();

    let task = getTask(taskId);
    assert.equal(task.state, 'waiting_storage', JSON.stringify(task));
    assert.equal(task.error_code, 'storage_unavailable');
    assert.equal(
      await pathExists(scene.t.mediaDir),
      false,
      'media directory must not be recreated locally',
    );
    // The verified staging file is the only copy and must be kept.
    const stagingNames = await listFileFacts(path.join(scene.t.downloadsDir, `task-${taskId}`));
    assert.equal(stagingNames.length, 1);
    assert.equal(stagingNames[0]?.sha256, sha256(scene.content));
    // No hidden temp residue in the media tree.
    const dataFacts = await listFileFacts(scene.t.dataDir);
    assert.equal(dataFacts.some((fact) => fact.relativePath.includes('.drama-tmp-')), false);
    assert.equal(task.attempts, 1);

    // The operator repairs the mount; the next tick resumes from staging.
    await mkdir(scene.t.mediaDir, { recursive: true });
    await scene.tick();

    task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.attempts, 1, 'resume must not start a second download attempt');
    const attempts = getDb()
      .prepare('SELECT state FROM task_attempts WHERE task_id = ? ORDER BY attempt_no')
      .all(taskId) as Array<{ state: string }>;
    assert.deepEqual(
      attempts.map((attempt) => attempt.state),
      ['completed'],
    );
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(scene.content));
    assert.equal(
      await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)),
      false,
      'staging must be cleaned after successful archive',
    );
  } finally {
    await scene.close();
  }
});

test('VS07: POST /api/storage/check 返回媒体/下载目录诊断', async () => {
  const scene = await createScene();
  try {
    const healthy = await scene.api.post('/api/storage/check', {});
    assert.equal(healthy.status, 200);
    assert.equal(healthy.body.media.ok, true);
    assert.equal(healthy.body.downloads.ok, true);

    await rm(scene.t.mediaDir, { recursive: true, force: true });
    const broken = await scene.api.post('/api/storage/check', { kind: 'media' });
    assert.equal(broken.status, 200);
    assert.equal(broken.body.media.ok, false);
    assert.ok(broken.body.media.reason, 'reason expected when media mount is missing');

    const bad = await scene.api.post('/api/storage/check', { kind: 'nope' });
    assert.equal(bad.status, 400);
  } finally {
    await scene.close();
  }
});

test('VS07: 发布后未记库崩溃窗口 → 启动对账补写 media_files 并完成任务', async () => {
  const scene = await createScene();
  try {
    const targetAbsolute = path.join(scene.t.mediaDir, TARGET_RELATIVE);
    await mkdir(path.dirname(targetAbsolute), { recursive: true });
    await writeFile(targetAbsolute, scene.content);

    const stagingDir = path.join(scene.t.downloadsDir, 'task-orbit', 'attempt-1');
    await mkdir(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, 'ep01.mp4');
    await writeFile(stagedPath, scene.content);

    const taskId = insertTask({
      dramaId: scene.dramaId,
      episodeId: scene.episodeId,
      targetPath: TARGET_RELATIVE,
      state: 'archiving',
      resultUnknown: true,
    });
    const opId = insertArchiveOp({
      taskId,
      episodeId: scene.episodeId,
      targetAbsolute,
      tempAbsolute: path.join(path.dirname(targetAbsolute), '.drama-tmp-crash'),
      stagedPath,
      size: scene.content.length,
      sha256: sha256(scene.content),
    });

    const summary = await reconcileOnStartup();
    assert.ok(summary.archivePublished >= 1, JSON.stringify(summary));

    const task = getTask(taskId);
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.result_unknown, 0);
    const media = getDb()
      .prepare('SELECT * FROM media_files WHERE path = ?')
      .get(TARGET_RELATIVE) as any;
    assert.ok(media, 'media_files row must be backfilled');
    assert.equal(media.sha256, sha256(scene.content));
    assert.equal(media.size_bytes, scene.content.length);
    const op = getDb().prepare('SELECT state FROM archive_operations WHERE id = ?').get(opId) as {
      state: string;
    };
    assert.equal(op.state, 'published');
    assert.equal(await pathExists(stagedPath), false);
    assert.equal(
      sha256(await (await import('node:fs/promises')).readFile(targetAbsolute)),
      sha256(scene.content),
    );
  } finally {
    await scene.close();
  }
});

test('VS07: 归档意图存在但目标文件缺失 → 删除意图并重新排队', async () => {
  const scene = await createScene();
  try {
    const missingTarget = path.join(scene.t.mediaDir, TARGET_RELATIVE);
    const stagingDir = path.join(scene.t.downloadsDir, 'task-lost', 'attempt-1');
    await mkdir(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, 'ep01.mp4');
    await writeFile(stagedPath, scene.content);

    const taskId = insertTask({
      dramaId: scene.dramaId,
      episodeId: scene.episodeId,
      targetPath: TARGET_RELATIVE,
      state: 'archiving',
      resultUnknown: true,
    });
    const opId = insertArchiveOp({
      taskId,
      episodeId: scene.episodeId,
      targetAbsolute: missingTarget,
      tempAbsolute: path.join(path.dirname(missingTarget), '.drama-tmp-lost'),
      stagedPath,
      size: scene.content.length,
      sha256: sha256(scene.content),
    });

    const summary = await reconcileOnStartup();
    assert.ok(summary.archiveDropped >= 1, JSON.stringify(summary));
    const task = getTask(taskId);
    assert.equal(task.state, 'retry_scheduled', JSON.stringify(task));
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM archive_operations WHERE id = ?').get(opId) as {
        n: number;
      }).n,
      0,
    );
    assert.equal(await pathExists(missingTarget), false);

    // The retried task needs its candidate to locate the source message again.
    getDb()
      .prepare('UPDATE download_tasks SET candidate_id = ? WHERE id = ?')
      .run(scene.candidateId, taskId);
    await scene.tick();
    const retried = getTask(taskId);
    assert.equal(retried.state, 'completed', JSON.stringify(retried));
    assert.equal((await listFileFacts(scene.t.mediaDir)).length, 1);
  } finally {
    await scene.close();
  }
});

test('VS07: media_files 指向的文件缺失 → 标记 verify_state=missing 并写事件', async () => {
  const scene = await createScene();
  try {
    const now = nowIso();
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
            archived_at, created_at)
         VALUES (?, ?, NULL, '1080p', 'gone/never-existed.mp4', 1234, ?, 'verified', ?, ?)`,
      )
      .run(scene.dramaId, scene.episodeId, 'a'.repeat(64), now, now);

    const summary = await reconcileOnStartup();
    assert.ok(summary.missingMediaFiles >= 1, JSON.stringify(summary));
    const row = getDb()
      .prepare("SELECT verify_state FROM media_files WHERE path = 'gone/never-existed.mp4'")
      .get() as { verify_state: string };
    assert.equal(row.verify_state, 'missing');
    const event = getDb()
      .prepare("SELECT message FROM events WHERE category = 'storage' AND message LIKE ?")
      .get('%媒体文件缺失%') as { message: string } | undefined;
    assert.ok(event, 'missing-file event expected');

    // The record is retained (never silently deleted).
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM media_files').get() as { n: number }).n,
      1,
    );
  } finally {
    await scene.close();
  }
});
