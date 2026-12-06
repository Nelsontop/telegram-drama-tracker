import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
/**
 * Seed the persisted gap projection directly. The production write entry is
 * `progress.refreshProgress()` (recompute + write); a test that only needs rows
 * to exist writes them here instead of calling a production path out of context.
 */
function seedMissingProjection(
  subscriptionId: number,
  refs: readonly { season: number; episode: number }[],
): void {
  const db = getDb();
  db.prepare('DELETE FROM subscription_missing WHERE subscription_id = ?').run(subscriptionId);
  const insert = db.prepare(
    'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
  );
  for (const ref of refs) insert.run(subscriptionId, ref.season, ref.episode);
}

import { nowIso } from '../src/lib/util.ts';
import { subscriptionMissing } from '../src/services/catalog.ts';
import type { IncidentInput } from '../src/services/incident.ts';
import {
  activeLeaseRenewTimersForTests,
  setLeaseRenewIntervalForTests,
} from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  awaitDownloadWorkerIdle,
  downloadTick,
  downloadWorkerInFlight,
  resetDownloadWorkerDepsForTests,
  setDownloadWorkerDepsForTests,
} from '../src/workers/download-worker.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedSubscription,
  seedTelegramFixtures,
  waitFor,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * VS04 — manual download → staged file → verified archive (contract §5).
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
  dramaId: number;
  sourceId: number;
  subscriptionId: number;
  candidateIds: Record<string, number>;
  tick(): Promise<void>;
  setFaults(faults: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

interface MessageSpec {
  messageKey: string;
  attachmentKey: string;
  fileName: string;
  text: string;
  content: Buffer;
  season?: number;
  episode?: number;
  quality?: string | null;
  verdict?: string;
  reviewState?: string;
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

async function directoryNames(target: string): Promise<string[]> {
  try {
    return await readdir(target);
  } catch {
    return [];
  }
}

function insertSource(): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, ?, 'healthy', NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, '测试频道', '@testdrama', now, now);
  return Number(result.lastInsertRowid);
}

function insertDrama(options: { totalEpisodes?: number | null } = {}): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'watching', ?, ?)`,
    )
    .run('测试剧', 2026, options.totalEpisodes ?? null, now, now);
  return Number(result.lastInsertRowid);
}

function insertSubscription(dramaId: number, sourceId: number, enabled = 0): number {
  // `enabled` is the historical 0/1 column value; the builder takes the flag.
  return seedSubscription({ dramaId, sourceId, enabled: enabled === 1, at: nowIso() });
}

function insertCandidate(input: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  spec: MessageSpec;
}): number {
  const now = nowIso();
  const season = input.spec.season ?? 1;
  const episode = input.spec.episode ?? 1;
  const result = getDb()
    .prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.subscriptionId,
      input.sourceId,
      input.dramaId,
      input.spec.messageKey,
      `https://t.me/${CHANNEL_KEY}/${input.spec.messageKey}`,
      input.spec.text,
      input.spec.quality === undefined ? '1080p' : input.spec.quality,
      input.spec.content.length,
      input.spec.attachmentKey,
      input.spec.fileName,
      input.spec.verdict ?? 'matched',
      '测试候选：命中集号',
      input.spec.reviewState ?? 'auto',
      season,
      episode,
      now,
      now,
    );
  return Number(result.lastInsertRowid);
}

async function createScene(
  messages: MessageSpec[],
  options: { totalEpisodes?: number | null } = {},
): Promise<Scene> {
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
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: [
          {
            attachmentKey: message.attachmentKey,
            fileName: message.fileName,
            content: message.content,
          },
        ],
      })),
    },
  });
  const sourceId = insertSource();
  const dramaId = insertDrama(options);
  const subscriptionId = insertSubscription(dramaId, sourceId);
  const candidateIds: Record<string, number> = {};
  for (const spec of messages) {
    candidateIds[spec.attachmentKey] = insertCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      spec,
    });
  }
  return {
    t,
    api,
    dramaId,
    sourceId,
    subscriptionId,
    candidateIds,
    tick: async () => {
      const result = await api.post('/api/_test/tick');
      assert.equal(result.status, 200);
    },
    setFaults: async (faults) => {
      const { writeFile, mkdir } = await import('node:fs/promises');
      const dir = path.join(t.dataDir, 'mock', 'telegram');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'faults.json'), `${JSON.stringify(faults)}\n`, 'utf8');
    },
    close: () => t.close(),
  };
}

function video(episode: number, paddingBytes = 4096): Buffer {
  return makeMp4({ episode, paddingBytes });
}

test('VS04: 手动下载候选 → 归档字节/哈希正确、media_files 写入、暂存清理、重复提交幂等', async () => {
  const content = video(1);
  const scene = await createScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '第1集 1080p', content },
  ]);
  try {
    const first = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const taskId = first.body.task.id as number;
    assert.equal(first.body.task.state, 'queued');
    assert.equal(first.body.task.automated, false);

    const duplicate = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(duplicate.body.task.id, taskId);
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM download_tasks').get() as { n: number }).n,
      1,
    );

    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body));
    assert.equal(detail.body.task.progressBytes, content.length);
    // task-23: archive progress ends clean (phase cleared, byte totals kept).
    assert.equal(detail.body.task.archivePhase, null);
    assert.equal(detail.body.task.archiveProgressBytes, content.length);
    assert.equal(detail.body.task.archiveTotalBytes, content.length);
    assert.equal(detail.body.attempts.length, 1);
    assert.equal(detail.body.attempts[0].state, 'completed');
    assert.ok(detail.body.mediaFile, 'mediaFile should be attached');
    assert.equal(detail.body.mediaFile.sha256, sha256(content));
    assert.equal(detail.body.mediaFile.sizeBytes, content.length);

    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.size, content.length);
    assert.equal(facts[0]?.sha256, sha256(content));
    assert.match(
      facts[0]?.relativePath ?? '',
      /测试剧 \(2026\)\/Season 01\/S01E01 - 1080p\.mp4$/,
    );

    // Staging is only removed after the media record is durable.
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);

    const libraryResult = await scene.api.get('/api/library');
    assert.equal(libraryResult.status, 200);
    const groups = libraryResult.body.groups as any[];
    assert.equal(groups.length, 1);
    assert.equal(groups[0].title, '测试剧');
    assert.equal(groups[0].seasons[0].episodes[0].mediaFiles[0].sha256, sha256(content));

    const home = await scene.api.get('/api/home/summary');
    assert.equal(home.status, 200);
    assert.equal(home.body.tracking, 1);
    assert.equal(home.body.completedToday, 1);
    assert.equal(home.body.downloading, 0);
    assert.equal(home.body.storage.mediaOk, true);

    // A completed task cannot be cancelled or retried.
    const cancel = await scene.api.post(`/api/tasks/${taskId}/cancel`);
    assert.equal(cancel.status, 409);
    const retry = await scene.api.post(`/api/tasks/${taskId}/retry`);
    assert.equal(retry.status, 409);

    // Task list filters + input validation.
    const completedList = await scene.api.get('/api/tasks?state=completed');
    assert.equal(completedList.status, 200);
    assert.equal(completedList.body.tasks.length, 1);
    assert.equal(completedList.body.tasks[0].dramaTitle, '测试剧');
    const badState = await scene.api.get('/api/tasks?state=not-a-state');
    assert.equal(badState.status, 400);
    assert.equal(badState.body.error.code, 'bad_request');

    // Library detail for a single drama.
    const libraryDrama = await scene.api.get(`/api/library/dramas/${scene.dramaId}`);
    assert.equal(libraryDrama.status, 200);
    assert.equal(libraryDrama.body.seasons[0].episodes[0].episodeNumber, 1);
    const libraryMissing = await scene.api.get('/api/library/dramas/9999');
    assert.equal(libraryMissing.status, 404);
  } finally {
    await scene.close();
  }
});

test('VS04: 归档成功后立即刷新 subscription_missing（网页缺集与 QQ 完成卡一致）', async () => {
  const content = video(1);
  const scene = await createScene(
    [
      {
        messageKey: '101',
        attachmentKey: 'att-1',
        fileName: 'ep01.mp4',
        text: '第1集 1080p',
        content,
      },
    ],
    { totalEpisodes: 3 },
  );
  try {
    // Enable the subscription so the web list counts its `subscription_missing`, but keep
    // it far from due so the scheduler tick does not rescan/rewrite coverage.
    getDb()
      .prepare('UPDATE subscriptions SET enabled = 1, next_run_at = ? WHERE id = ?')
      .run(new Date(Date.now() + 3600_000).toISOString(), scene.subscriptionId);
    // Stale coverage written by an earlier scan: episode 1 is still listed as
    // missing even though this test is about to archive it.
    seedMissingProjection(scene.subscriptionId, [{ season: 1, episode: 1 }]);
    const before = await scene.api.get('/api/dramas');
    const beforeDrama = (before.body.dramas as any[]).find((drama) => drama.id === scene.dramaId);
    assert.equal(beforeDrama?.progress?.missing, 1, 'precondition: stale missing rows are visible');

    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const taskId = created.body.task.id as number;
    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body));

    const missing = subscriptionMissing(scene.subscriptionId);
    assert.deepEqual(
      missing.filter((entry) => entry.episode === 1),
      [],
      'archived episode must disappear from subscription_missing immediately',
    );
    // Only episode 1 is aired (observed boundary); episode 2-3 are not missing.
    assert.deepEqual(missing, []);

    const after = await scene.api.get('/api/dramas');
    const afterDrama = (after.body.dramas as any[]).find((drama) => drama.id === scene.dramaId);
    assert.equal(afterDrama?.progress?.missing, 0, 'web 缺集 count must agree right away');
  } finally {
    await scene.close();
  }
});

test('VS04: 伪装媒体（无 MP4/MKV 头）不发布、不写库存、进入 needs_review', async () => {
  const fake = Buffer.concat([
    Buffer.from('just some text pretending to be a video. '),
    Buffer.alloc(4096, 0x41),
  ]);
  const scene = await createScene([
    { messageKey: '301', attachmentKey: 'att-fake', fileName: 'ep03.mp4', text: '第3集 720p', content: fake },
  ]);
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-fake']}/download`);
    assert.equal(created.status, 201);
    const taskId = created.body.task.id as number;
    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.body.task.state, 'needs_review', JSON.stringify(detail.body));
    assert.equal(detail.body.task.errorCode, 'media_invalid');
    assert.equal(detail.body.mediaFile, null);
    assert.deepEqual(await listFileFacts(scene.t.mediaDir), []);
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM media_files').get() as { n: number }).n,
      0,
    );
    // Corrupt staging is discarded so a retry starts from a clean attempt.
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);
  } finally {
    await scene.close();
  }
});

test('VS04: 下载流截断 → 等待网络，不发布正式文件，暂存清理', async () => {
  const content = video(1, 8192);
  const scene = await createScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '第1集 1080p', content },
  ]);
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    const taskId = created.body.task.id as number;
    await scene.setFaults({ dropAfterBytes: 1024 });
    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.body.task.state, 'waiting_network', JSON.stringify(detail.body));
    assert.equal(detail.body.task.errorCode, 'network');
    assert.ok(detail.body.task.nextRetryAt, 'nextRetryAt must be scheduled');
    assert.deepEqual(await listFileFacts(scene.t.mediaDir), []);
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);
  } finally {
    await scene.close();
  }
});

test('VS04: 同名同内容 → 认领已有文件并写入库存', async () => {
  const content = video(1, 4096);
  const scene = await createScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '第1集 1080p', content },
  ]);
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    const taskId = created.body.task.id as number;
    const targetPath = created.body.task.targetPath as string;

    // Claim path: a same-content file already exists at the target.
    const { mkdir, writeFile } = await import('node:fs/promises');
    const absoluteTarget = path.join(scene.t.mediaDir, targetPath);
    await mkdir(path.dirname(absoluteTarget), { recursive: true });
    await writeFile(absoluteTarget, content);
    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.body.task.state, 'completed', JSON.stringify(detail.body));
    assert.equal(detail.body.mediaFile.sha256, sha256(content));
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
  } finally {
    await scene.close();
  }
});

test('VS04: 同名不同内容 → 冲突保留双方、任务 needs_review、暂存保留', async () => {
  const content = video(1, 4096);
  const competitor = video(9, 8192);
  const scene = await createScene([
    { messageKey: '201', attachmentKey: 'att-c', fileName: 'ep01.mp4', text: '第1集 1080p', content },
  ]);
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-c']}/download`);
    const taskId = created.body.task.id as number;
    const targetPath = created.body.task.targetPath as string;
    const { mkdir, writeFile, readFile } = await import('node:fs/promises');
    const absoluteTarget = path.join(scene.t.mediaDir, targetPath);
    await mkdir(path.dirname(absoluteTarget), { recursive: true });
    await writeFile(absoluteTarget, competitor);
    await scene.tick();

    const detail = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(detail.body.task.state, 'needs_review', JSON.stringify(detail.body));
    assert.equal(detail.body.task.errorCode, 'archive_conflict');
    assert.equal(detail.body.mediaFile, null);
    // Competitor file untouched.
    assert.equal(sha256(await readFile(absoluteTarget)), sha256(competitor));
    assert.equal((await listFileFacts(scene.t.mediaDir)).length, 1);
    // Complete staging is retained for manual merging.
    const staged = await directoryNames(path.join(scene.t.downloadsDir, `task-${taskId}`, 'attempt-1'));
    assert.ok(staged.length > 0, 'staging must be retained on conflict');
    const op = getDb()
      .prepare('SELECT state FROM archive_operations WHERE task_id = ?')
      .get(taskId) as { state: string };
    assert.equal(op.state, 'conflict');
    // task-23: failed/needs_review archive must not leave a stale archive phase.
    const archivedRow = getDb()
      .prepare('SELECT archive_phase, archive_progress_bytes, archive_total_bytes FROM download_tasks WHERE id = ?')
      .get(taskId) as { archive_phase: string | null; archive_progress_bytes: number; archive_total_bytes: number | null };
    assert.equal(archivedRow.archive_phase, null);
    assert.equal(archivedRow.archive_progress_bytes, 0);
    assert.equal(archivedRow.archive_total_bytes, null);
  } finally {
    await scene.close();
  }
});

test('VS04: 下载中取消 → 终态 cancelled、无正式文件；重试使用新的隔离尝试并成功', async () => {
  const content = video(1, 128 * 1024);
  const scene = await createScene([
    { messageKey: '101', attachmentKey: 'att-1', fileName: 'ep01.mp4', text: '第1集 1080p', content },
  ]);
  const { readFile } = await import('node:fs/promises');
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-1']}/download`);
    const taskId = created.body.task.id as number;
    await scene.setFaults({ downloadChunkDelayMs: 60 });

    const tickPromise = scene.api.post('/api/_test/tick');
    await waitFor(
      async () => {
        const row = getDb()
          .prepare('SELECT state FROM download_tasks WHERE id = ?')
          .get(taskId) as { state: string } | undefined;
        return row?.state === 'downloading';
      },
      { timeoutMs: 3000, label: 'task downloading' },
    );
    const cancel = await scene.api.post(`/api/tasks/${taskId}/cancel`);
    assert.equal(cancel.status, 202, JSON.stringify(cancel.body));
    assert.equal(cancel.body.task.state, 'cancelled');
    await tickPromise;

    const cancelled = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(cancelled.body.task.state, 'cancelled');
    assert.deepEqual(await listFileFacts(scene.t.mediaDir), []);
    assert.equal(await pathExists(path.join(scene.t.downloadsDir, `task-${taskId}`)), false);

    // Retry starts a new isolated attempt and completes.
    await scene.setFaults({});
    const retry = await scene.api.post(`/api/tasks/${taskId}/retry`);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.task.state, 'queued');
    await scene.tick();

    const finished = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(finished.body.task.state, 'completed', JSON.stringify(finished.body));
    assert.ok(finished.body.attempts.length >= 2, 'attempt history should keep the cancelled attempt');
    const facts = await listFileFacts(scene.t.mediaDir);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.sha256, sha256(content));
    assert.equal(
      sha256(await readFile(path.join(scene.t.mediaDir, facts[0]!.relativePath))),
      sha256(content),
    );
  } finally {
    await scene.close();
  }
});

test('VS04: needs_review / excluded 候选拒绝下载（409）', async () => {
  const content = video(1);
  const scene = await createScene([
    {
      messageKey: '401',
      attachmentKey: 'att-review',
      fileName: 'ep01.mp4',
      text: '第1集',
      content,
      verdict: 'needs_review',
      reviewState: 'auto',
    },
    {
      messageKey: '402',
      attachmentKey: 'att-excluded',
      fileName: 'ep02.mp4',
      text: '第2集',
      content,
      verdict: 'excluded',
      reviewState: 'auto',
      episode: 2,
    },
  ]);
  try {
    const review = await scene.api.post(`/api/candidates/${scene.candidateIds['att-review']}/download`);
    assert.equal(review.status, 409);
    assert.equal(review.body.error.code, 'conflict');
    assert.equal(review.body.error.details.verdict, 'needs_review');

    const excluded = await scene.api.post(`/api/candidates/${scene.candidateIds['att-excluded']}/download`);
    assert.equal(excluded.status, 409);

    // A confirmed review-state candidate (verdict needs_review) is allowed.
    getDb()
      .prepare("UPDATE candidates SET review_state = 'confirmed' WHERE id = ?")
      .run(scene.candidateIds['att-review']);
    const confirmed = await scene.api.post(`/api/candidates/${scene.candidateIds['att-review']}/download`);
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- task-14: 网络重试不消耗 max_attempts */

test('VS04/task14: 网络连续失败 10 次仍保持重试（attempts 可超 max_attempts），恢复后成功', async () => {
  const content = video(1, 4096);
  const scene = await createScene([
    {
      messageKey: '501',
      attachmentKey: 'att-net',
      fileName: 'ep01.mp4',
      text: '第1集 1080p',
      content,
    },
  ]);
  try {
    const created = await scene.api.post(`/api/candidates/${scene.candidateIds['att-net']}/download`);
    const taskId = created.body.task.id as number;
    await scene.setFaults({ networkDown: true });
    for (let index = 0; index < 10; index += 1) {
      await scene.tick();
      const row = getDb()
        .prepare('SELECT state, attempts, network_retries, max_attempts FROM download_tasks WHERE id = ?')
        .get(taskId) as { state: string; attempts: number; network_retries: number; max_attempts: number };
      assert.equal(row.state, 'waiting_network', `第 ${index + 1} 次网络失败仍应等待重试`);
      assert.equal(row.network_retries, index + 1);
      assert.ok(row.attempts > 0);
      getDb()
        .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), taskId);
    }
    const mid = getDb()
      .prepare('SELECT state, attempts, network_retries, max_attempts FROM download_tasks WHERE id = ?')
      .get(taskId) as { state: string; attempts: number; network_retries: number; max_attempts: number };
    assert.equal(mid.state, 'waiting_network');
    assert.equal(mid.network_retries, 10);
    assert.ok(
      mid.attempts > mid.max_attempts,
      `网络重试不应消耗 max_attempts（attempts=${mid.attempts}, max=${mid.max_attempts}）`,
    );

    await scene.setFaults({});
    getDb()
      .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), taskId);
    await scene.tick();
    const done = getDb()
      .prepare('SELECT state, network_retries FROM download_tasks WHERE id = ?')
      .get(taskId) as { state: string; network_retries: number };
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.network_retries, 10);
    assert.equal((await listFileFacts(scene.t.mediaDir)).length, 1);
  } finally {
    await scene.close();
  }
});

test('VS04/task14: 网络重试超过独立上限 → failed(attempts_exhausted) 且说明网络重试耗尽', async () => {
  const previous = process.env.DOWNLOAD_MAX_NETWORK_RETRIES;
  const scene = await createScene([
    {
      messageKey: '502',
      attachmentKey: 'att-net-limit',
      fileName: 'ep02.mp4',
      text: '第2集 1080p',
      content: video(2, 4096),
    },
  ]);
  try {
    process.env.DOWNLOAD_MAX_NETWORK_RETRIES = '2';
    const created = await scene.api.post(
      `/api/candidates/${scene.candidateIds['att-net-limit']}/download`,
    );
    const taskId = created.body.task.id as number;
    await scene.setFaults({ networkDown: true });
    for (let index = 0; index < 3; index += 1) {
      await scene.tick();
      getDb()
        .prepare('UPDATE download_tasks SET next_retry_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), taskId);
    }
    const task = getDb()
      .prepare('SELECT state, error_code, error_message, network_retries FROM download_tasks WHERE id = ?')
      .get(taskId) as { state: string; error_code: string | null; error_message: string | null; network_retries: number };
    assert.equal(task.state, 'failed', JSON.stringify(task));
    assert.equal(task.error_code, 'attempts_exhausted');
    assert.equal(task.network_retries, 3);
    assert.match(String(task.error_message), /网络重试 3 次超过上限 2/);
  } finally {
    if (previous === undefined) delete process.env.DOWNLOAD_MAX_NETWORK_RETRIES;
    else process.env.DOWNLOAD_MAX_NETWORK_RETRIES = previous;
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* Worker pump: a long download must not block the shared tick         */
/* ------------------------------------------------------------------ */

async function expectResolvesQuickly(pending: Promise<unknown>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), 1000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function stubWorkerDeps(): {
  isMaintenanceActive: () => boolean;
  ensureStartupReconcile: () => Promise<void>;
  reclaimExpiredLeases: () => Promise<number>;
  promoteWaitingTasks: () => Promise<{ network: number; auth: number; storage: number; awaitingManual: number }>;
  owner: () => string;
  now: () => Date;
} {
  return {
    isMaintenanceActive: () => false,
    ensureStartupReconcile: async () => undefined,
    reclaimExpiredLeases: async () => 0,
    promoteWaitingTasks: async () => ({ network: 0, auth: 0, storage: 0, awaitingManual: 0 }),
    owner: () => 'test-owner',
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  };
}

test('worker pump：download tick 立即返回，同一时刻只领取一个任务', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  setDownloadWorkerDepsForTests({
    ...stubWorkerDeps(),
    claimAndProcessOne: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return null;
    },
  });
  try {
    await expectResolvesQuickly(downloadTick(), 'download tick blocked on claimAndProcessOne');
    assert.equal(calls, 1);
    assert.equal(downloadWorkerInFlight(), true, 'claim must still be running in background');

    // A second tick while the first claim is unresolved must not claim again.
    await downloadTick();
    assert.equal(calls, 1, 'concurrent tick must not claim a second task');

    release();
    await awaitDownloadWorkerIdle();
    assert.equal(downloadWorkerInFlight(), false);

    // After the background run settles the next tick may claim again.
    await downloadTick();
    assert.equal(calls, 2);
    await awaitDownloadWorkerIdle();
    assert.equal(downloadWorkerInFlight(), false);
  } finally {
    resetDownloadWorkerDepsForTests();
  }
});

test('worker pump：后台领取抛错 → 上报 download incident 且无未处理 rejection', async () => {
  const incidents: IncidentInput[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  setDownloadWorkerDepsForTests({
    ...stubWorkerDeps(),
    claimAndProcessOne: async () => {
      throw new Error('claim boom');
    },
    reportIncident: (input) => {
      incidents.push(input);
    },
  });
  try {
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(incidents.length, 1, 'one incident per failed background claim');
    assert.equal(incidents[0]?.kind, 'incident.worker_tick_failed');
    assert.equal(incidents[0]?.title, '下载任务异常');
    assert.equal(incidents[0]?.context?.worker, 'download');
    assert.match((incidents[0]?.error as Error).message, /claim boom/);
    assert.equal(downloadWorkerInFlight(), false);

    // Let any stray rejection surface before asserting there is none.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    resetDownloadWorkerDepsForTests();
  }
});

test('download：无进度回调时租约仍被定时续期，取消后清理定时器', async () => {
  const content = video(1, 256 * 1024);
  const scene = await createScene([
    {
      messageKey: '601',
      attachmentKey: 'att-lease-renew',
      fileName: 'ep01.mp4',
      text: '第1集 1080p',
      content,
    },
  ]);
  setLeaseRenewIntervalForTests(20);
  try {
    const created = await scene.api.post(
      `/api/candidates/${scene.candidateIds['att-lease-renew']}/download`,
    );
    const taskId = created.body.task.id as number;
    // Slow chunks but no progress callbacks during each delay, so only the
    // independent renewal timer can keep the lease alive.
    await scene.setFaults({ downloadChunkDelayMs: 200 });

    const tickPromise = scene.api.post('/api/_test/tick');
    const leaseOf = (): string | null => {
      const row = getDb()
        .prepare('SELECT lease_expires_at FROM download_tasks WHERE id = ?')
        .get(taskId) as { lease_expires_at: string | null } | undefined;
      return row?.lease_expires_at ?? null;
    };
    await waitFor(
      async () => {
        const row = getDb()
          .prepare('SELECT state FROM download_tasks WHERE id = ?')
          .get(taskId) as { state: string } | undefined;
        return row?.state === 'downloading';
      },
      { timeoutMs: 3000, label: 'task downloading' },
    );
    const before = leaseOf();
    assert.ok(before);
    const renewed = await waitFor(
      async () => {
        const current = leaseOf();
        return current && Date.parse(current) > Date.parse(before) ? current : null;
      },
      { timeoutMs: 3000, label: 'lease renewed without progress' },
    );
    assert.ok(Date.parse(renewed) > Date.parse(before));

    const cancel = await scene.api.post(`/api/tasks/${taskId}/cancel`);
    assert.equal(cancel.status, 202, JSON.stringify(cancel.body));
    await tickPromise;

    assert.equal(activeLeaseRenewTimersForTests(), 0, 'renewal timer must be cleared on cancel');
    const finished = await scene.api.get(`/api/tasks/${taskId}`);
    assert.equal(finished.body.task.state, 'cancelled');
    assert.deepEqual(await listFileFacts(scene.t.mediaDir), []);
  } finally {
    setLeaseRenewIntervalForTests(null);
    await scene.close();
  }
});
