/**
 * 152 — Publication outcome resolver (D4).
 *
 * The four publication paths (normal archive, expired-lease adoption, durable
 * intent resolution, published-op finalization) share one module. This suite
 * enumerates the crash windows on that interface and pins HEAD's consequences:
 * outcome, events, task/attempt final state, archive_operations state,
 * media_files write, and staging/temp cleanup.
 */

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso, pathExists } from '../src/lib/util.ts';
import { createTestApp, makeMp4, writeMediaFile, type TestApp } from '../src/testing/harness.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  createTask,
  getTaskRow,
  requeueExpiredLeases,
  startAttempt,
  type TaskRow,
} from '../src/services/task-queue.ts';
import {
  adoptPublishedTarget,
  createArchiveIntent,
  finalizePublishedOperation,
  getArchiveOperation,
  publishArchiveOperation,
  publishArchivedTarget,
  resolveArchiveIntent,
} from '../src/services/publication.ts';

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

interface Scene {
  t: TestApp;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  return { t, close: () => t.close() };
}

function seedEpisode(_t: TestApp, title: string): { dramaId: number; episodeId: number } {
  const now = nowIso();
  const dramaId = Number(
    run(
      `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
       VALUES (?, 2026, 12, 'watching', ?, ?)`,
      title,
      now,
      now,
    ).lastInsertRowid,
  );
  const episode = ensureEpisode(dramaId, 1, 1);
  return { dramaId, episodeId: episode.id };
}

function seedTask(input: {
  key: string;
  dramaId: number;
  episodeId: number;
  targetPath: string;
  state?: string;
  attempts?: number;
  maxAttempts?: number;
  generation?: number;
}): TaskRow {
  const created = createTask({
    idempotencyKey: input.key,
    kind: 'download',
    episodeId: input.episodeId,
    dramaId: input.dramaId,
    targetPath: input.targetPath,
    targetQuality: '1080p',
  });
  const state = input.state ?? 'archiving';
  run(
    `UPDATE download_tasks
        SET state = ?, attempts = ?, max_attempts = ?, generation = ?,
            result_unknown = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
      WHERE id = ?`,
    state,
    input.attempts ?? 1,
    input.maxAttempts ?? 3,
    input.generation ?? 1,
    state === 'archiving' ? 1 : 0,
    state === 'archiving' ? 'dead-worker' : null,
    state === 'archiving' ? new Date(Date.now() - 60_000).toISOString() : null,
    nowIso(),
    created.task.id,
  );
  const row = getTaskRow(created.task.id);
  assert.ok(row);
  return row;
}

function seedAttempt(taskId: number, stagedPath: string, content: Buffer): number {
  const started = startAttempt(taskId, 1, stagedPath);
  run(
    `UPDATE task_attempts
        SET state = 'verified', bytes = ?, total_bytes = ?, sha256 = ?
      WHERE id = ?`,
    content.length,
    content.length,
    sha256(content),
    started.id,
  );
  return started.id;
}

interface IntentScene {
  opId: string;
  targetAbs: string;
  tempAbs: string;
  stagedPath: string;
}

async function seedIntent(input: {
  t: TestApp;
  task: TaskRow;
  episodeId: number;
  relativePath: string;
  content: Buffer;
  expectedContent?: Buffer;
  withStagedFile?: boolean;
  withTempFile?: boolean;
  state?: 'intent' | 'published';
}): Promise<IntentScene> {
  const opId = `op-${randomUUID()}`;
  const targetAbs = path.join(input.t.mediaDir, ...input.relativePath.split('/'));
  const tempAbs = path.join(path.dirname(targetAbs), `.drama-tmp-${opId}`);
  const stagedDir = path.join(input.t.downloadsDir, `task-${input.task.id}`, 'attempt-1');
  const stagedPath = path.join(stagedDir, 'ep01.mp4');
  if (input.withStagedFile) {
    await mkdir(stagedDir, { recursive: true });
    await writeFile(stagedPath, input.content);
  }
  if (input.withTempFile) {
    await mkdir(path.dirname(tempAbs), { recursive: true });
    await writeFile(tempAbs, input.content.subarray(0, Math.min(32, input.content.length)));
  }
  const expected = input.expectedContent ?? input.content;
  createArchiveIntent({
    id: opId,
    taskId: input.task.id,
    episodeId: input.episodeId,
    targetPath: targetAbs,
    tempPath: tempAbs,
    stagedPath,
    expectedSize: expected.length,
    expectedSha256: sha256(expected),
  });
  if (input.state === 'published') publishArchiveOperation(opId);
  return { opId, targetAbs, tempAbs, stagedPath };
}

function opState(opId: string): string | null {
  return get<{ state: string }>('SELECT state FROM archive_operations WHERE id = ?', opId)?.state ?? null;
}

function countRows(sql: string, ...params: (string | number | null)[]): number {
  return Number(get<{ n: number }>(sql, ...params)?.n ?? 0);
}

function eventCount(taskId: number, messageLike: string): number {
  return countRows(
    'SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message LIKE ?',
    String(taskId),
    messageLike,
  );
}

test('adoptPublishedTarget（expired lease）：target 匹配/不匹配/媒体记录冲突/target 缺失', async () => {
  const scene = await createScene();
  try {
    const { t } = scene;
    const content = makeMp4({ episode: 1, paddingBytes: 1024 });
    const relativePath = 'Adopt/Season 01/Adopt - S01E01 - 1080p.mp4';

    // 1) intent + target 匹配 → completed（media row + op published + task/attempt 完成 + staging/temp 清理）
    const ep1 = seedEpisode(t, 'Adopt Match');
    const task1 = seedTask({
      key: `adopt-ok-${randomUUID()}`,
      dramaId: ep1.dramaId,
      episodeId: ep1.episodeId,
      targetPath: relativePath,
    });
    await writeMediaFile(t.mediaDir, relativePath, content);
    const intent1 = await seedIntent({
      t,
      task: task1,
      episodeId: ep1.episodeId,
      relativePath,
      content,
      withStagedFile: true,
      withTempFile: true,
    });
    const attempt1 = seedAttempt(task1.id, intent1.stagedPath, content);
    const adopted = await adoptPublishedTarget(getTaskRow(task1.id)!, intent1.targetAbs);
    assert.equal(adopted, 'completed');
    assert.equal(opState(intent1.opId), 'published');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', relativePath), 1);
    const row1 = get<{ state: string; error_code: string | null; progress_bytes: number }>(
      'SELECT state, error_code, progress_bytes FROM download_tasks WHERE id = ?',
      task1.id,
    );
    assert.equal(row1?.state, 'completed');
    assert.equal(row1?.error_code, null);
    assert.equal(row1?.progress_bytes, content.length);
    const attemptRow = get<{ state: string; ended_at: string | null }>(
      'SELECT state, ended_at FROM task_attempts WHERE id = ?',
      attempt1,
    );
    assert.equal(attemptRow?.state, 'completed');
    assert.ok(attemptRow?.ended_at);
    assert.equal(await pathExists(path.join(t.downloadsDir, `task-${task1.id}`)), false);
    assert.equal(await pathExists(intent1.tempAbs), false);
    assert.equal(eventCount(task1.id, `任务 #${task1.id} 启动对账发现已发布目标，直接完成（不重新下载）`), 1);

    // 2) target 内容不匹配 → conflict（op conflict + task needs_review archive_conflict + 事件；暂存保留）
    const ep2 = seedEpisode(t, 'Adopt Conflict');
    const task2 = seedTask({
      key: `adopt-conflict-${randomUUID()}`,
      dramaId: ep2.dramaId,
      episodeId: ep2.episodeId,
      targetPath: relativePath,
    });
    const actual = Buffer.from(content);
    actual[actual.length - 1] = actual[actual.length - 1]! ^ 0xff;
    await writeMediaFile(t.mediaDir, relativePath, actual);
    const intent2 = await seedIntent({
      t,
      task: task2,
      episodeId: ep2.episodeId,
      relativePath,
      content,
      withStagedFile: true,
    });
    const conflict = await adoptPublishedTarget(getTaskRow(task2.id)!, intent2.targetAbs);
    assert.equal(conflict, 'conflict');
    assert.equal(opState(intent2.opId), 'conflict');
    const row2 = get<{ state: string; error_code: string | null; error_message: string | null }>(
      'SELECT state, error_code, error_message FROM download_tasks WHERE id = ?',
      task2.id,
    );
    assert.equal(row2?.state, 'needs_review');
    assert.equal(row2?.error_code, 'archive_conflict');
    assert.equal(row2?.error_message, '启动对账发现同名目标内容不一致，保留暂存待核对');
    assert.equal(
      eventCount(task2.id, `任务 #${task2.id} 启动对账发现同名目标内容不一致，保留暂存并转人工核对`),
      1,
    );
    assert.equal(await pathExists(intent2.stagedPath), true, '冲突时保留暂存');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', relativePath), 1);

    // 3) target 匹配但 media 记录哈希冲突 → conflict（op conflict + task needs_review，不写第二条 media）
    const ep3 = seedEpisode(t, 'Adopt Record Conflict');
    const path3 = 'Adopt/Season 01/Adopt - S01E03 - 1080p.mp4';
    const task3 = seedTask({
      key: `adopt-record-${randomUUID()}`,
      dramaId: ep3.dramaId,
      episodeId: ep3.episodeId,
      targetPath: path3,
    });
    await writeMediaFile(t.mediaDir, path3, content);
    const stamp = nowIso();
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, ?, '1080p', ?, ?, ?, 'verified', ?, ?)`,
      ep3.dramaId,
      ep3.episodeId,
      task3.id,
      path3,
      content.length,
      'e'.repeat(64),
      stamp,
      stamp,
    );
    const intent3 = await seedIntent({
      t,
      task: task3,
      episodeId: ep3.episodeId,
      relativePath: path3,
      content,
    });
    const recordConflict = await adoptPublishedTarget(getTaskRow(task3.id)!, intent3.targetAbs);
    assert.equal(recordConflict, 'conflict');
    assert.equal(opState(intent3.opId), 'conflict');
    const row3 = get<{ state: string; error_message: string | null }>(
      'SELECT state, error_message FROM download_tasks WHERE id = ?',
      task3.id,
    );
    assert.equal(row3?.state, 'needs_review');
    assert.equal(row3?.error_message, '启动对账发现媒体记录与已发布目标哈希不一致');

    // 4) target 缺失 → none（不改任务/op）
    const ep4 = seedEpisode(t, 'Adopt Missing');
    const task4 = seedTask({
      key: `adopt-missing-${randomUUID()}`,
      dramaId: ep4.dramaId,
      episodeId: ep4.episodeId,
      targetPath: 'Adopt/Season 01/Adopt - S01E04 - 1080p.mp4',
    });
    const intent4 = await seedIntent({
      t,
      task: task4,
      episodeId: ep4.episodeId,
      relativePath: task4.target_path,
      content,
    });
    assert.equal(await adoptPublishedTarget(getTaskRow(task4.id)!, intent4.targetAbs), 'none');
    assert.equal(opState(intent4.opId), 'intent');
    assert.equal(getTaskRow(task4.id)?.state, 'archiving');
  } finally {
    await scene.close();
  }
});

test('resolveArchiveIntent（intent+target）：published / conflict / dropped / 记录冲突', async () => {
  const scene = await createScene();
  try {
    const { t } = scene;
    const content = makeMp4({ episode: 2, paddingBytes: 1024 });
    const relativePath = 'Intent/Season 01/Intent - S01E01 - 1080p.mp4';

    // 1) target 匹配 → published（media row + op published + task completed + 暂存/temp 清理 + 事件）
    const ep1 = seedEpisode(t, 'Intent Published');
    const task1 = seedTask({
      key: `intent-ok-${randomUUID()}`,
      dramaId: ep1.dramaId,
      episodeId: ep1.episodeId,
      targetPath: relativePath,
    });
    await writeMediaFile(t.mediaDir, relativePath, content);
    const intent1 = await seedIntent({
      t,
      task: task1,
      episodeId: ep1.episodeId,
      relativePath,
      content,
      withStagedFile: true,
      withTempFile: true,
    });
    const published = await resolveArchiveIntent(getArchiveOperation(intent1.opId)!, getTaskRow(task1.id));
    assert.equal(published, 'published');
    assert.equal(opState(intent1.opId), 'published');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', relativePath), 1);
    assert.equal(getTaskRow(task1.id)?.state, 'completed');
    assert.equal(await pathExists(path.dirname(intent1.stagedPath)), false, 'intent 路径清理 attempt 目录');
    assert.equal(await pathExists(intent1.tempAbs), false);
    assert.equal(
      eventCount(task1.id, `归档对账完成：目标文件存在且哈希匹配，已补写媒体记录（${relativePath}）`),
      1,
    );

    // 2) target 内容不匹配 → conflict（op conflict + task needs_review + 事件）
    const ep2 = seedEpisode(t, 'Intent Conflict');
    const path2 = 'Intent/Season 01/Intent - S01E02 - 1080p.mp4';
    const task2 = seedTask({
      key: `intent-conflict-${randomUUID()}`,
      dramaId: ep2.dramaId,
      episodeId: ep2.episodeId,
      targetPath: path2,
    });
    const mismatch = Buffer.from(content);
    mismatch[mismatch.length - 1] = mismatch[mismatch.length - 1]! ^ 0xff;
    await writeMediaFile(t.mediaDir, path2, mismatch);
    const intent2 = await seedIntent({
      t,
      task: task2,
      episodeId: ep2.episodeId,
      relativePath: path2,
      content,
      withTempFile: true,
    });
    const conflict = await resolveArchiveIntent(getArchiveOperation(intent2.opId)!, getTaskRow(task2.id));
    assert.equal(conflict, 'conflict');
    assert.equal(opState(intent2.opId), 'conflict');
    const row2 = get<{ state: string; error_code: string | null; error_message: string | null }>(
      'SELECT state, error_code, error_message FROM download_tasks WHERE id = ?',
      task2.id,
    );
    assert.equal(row2?.state, 'needs_review');
    assert.equal(row2?.error_code, 'archive_conflict');
    assert.equal(row2?.error_message, '目标文件已存在且与预期内容不同，保留双方副本待核对');
    assert.equal(eventCount(task2.id, `归档对账发现同名冲突：${intent2.targetAbs}`), 1);

    // 3) target 缺失 → dropped（op 删除、temp 清理、settleMissingArchiveTarget 重排队 + 事件）
    const ep3 = seedEpisode(t, 'Intent Dropped');
    const path3 = 'Intent/Season 01/Intent - S01E03 - 1080p.mp4';
    const task3 = seedTask({
      key: `intent-drop-${randomUUID()}`,
      dramaId: ep3.dramaId,
      episodeId: ep3.episodeId,
      targetPath: path3,
      attempts: 1,
      maxAttempts: 3,
    });
    const intent3 = await seedIntent({
      t,
      task: task3,
      episodeId: ep3.episodeId,
      relativePath: path3,
      content,
      withTempFile: true,
    });
    const dropped = await resolveArchiveIntent(getArchiveOperation(intent3.opId)!, getTaskRow(task3.id));
    assert.equal(dropped, 'dropped');
    assert.equal(getArchiveOperation(intent3.opId), null, 'intent 行被删除');
    assert.equal(await pathExists(intent3.tempAbs), false);
    const row3 = get<{ state: string; error_code: string | null; next_retry_at: string | null }>(
      'SELECT state, error_code, next_retry_at FROM download_tasks WHERE id = ?',
      task3.id,
    );
    assert.equal(row3?.state, 'retry_scheduled');
    assert.equal(row3?.error_code, 'archive_target_missing');
    assert.ok(row3?.next_retry_at);
    assert.equal(eventCount(task3.id, '归档对账：目标文件不存在，删除发布意图并重新排队'), 1);

    // 4) target 匹配但 media 记录冲突 → conflict（op conflict；task 不动）
    const ep4 = seedEpisode(t, 'Intent Record Conflict');
    const path4 = 'Intent/Season 01/Intent - S01E04 - 1080p.mp4';
    const task4 = seedTask({
      key: `intent-record-${randomUUID()}`,
      dramaId: ep4.dramaId,
      episodeId: ep4.episodeId,
      targetPath: path4,
    });
    await writeMediaFile(t.mediaDir, path4, content);
    const stamp = nowIso();
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, ?, '1080p', ?, ?, ?, 'verified', ?, ?)`,
      ep4.dramaId,
      ep4.episodeId,
      task4.id,
      path4,
      content.length,
      'd'.repeat(64),
      stamp,
      stamp,
    );
    const intent4 = await seedIntent({
      t,
      task: task4,
      episodeId: ep4.episodeId,
      relativePath: path4,
      content,
    });
    const recordConflict = await resolveArchiveIntent(
      getArchiveOperation(intent4.opId)!,
      getTaskRow(task4.id),
    );
    assert.equal(recordConflict, 'conflict');
    assert.equal(opState(intent4.opId), 'conflict');
    assert.equal(getTaskRow(task4.id)?.state, 'archiving');
  } finally {
    await scene.close();
  }
});

test('finalizePublishedOperation（published+task 未完成）：缺失 / 冲突 / 完成', async () => {
  const scene = await createScene();
  try {
    const { t } = scene;
    const content = makeMp4({ episode: 3, paddingBytes: 1024 });
    const relativePath = 'Finalize/Season 01/Finalize - S01E01 - 1080p.mp4';

    // 1) target 缺失 → false：op failed、media 标 missing、task needs_review(published_file_missing)
    const ep1 = seedEpisode(t, 'Finalize Missing');
    const task1 = seedTask({
      key: `finalize-missing-${randomUUID()}`,
      dramaId: ep1.dramaId,
      episodeId: ep1.episodeId,
      targetPath: relativePath,
    });
    const intent1 = await seedIntent({
      t,
      task: task1,
      episodeId: ep1.episodeId,
      relativePath,
      content,
      state: 'published',
    });
    const now = nowIso();
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, ?, '1080p', ?, ?, ?, 'verified', ?, ?)`,
      ep1.dramaId,
      ep1.episodeId,
      task1.id,
      relativePath,
      content.length,
      sha256(content),
      now,
      now,
    );
    const missing = await finalizePublishedOperation(
      getArchiveOperation(intent1.opId)!,
      getTaskRow(task1.id)!,
    );
    assert.equal(missing, false);
    assert.equal(opState(intent1.opId), 'failed');
    assert.equal(
      get<{ verify_state: string }>('SELECT verify_state FROM media_files WHERE path = ?', relativePath)
        ?.verify_state,
      'missing',
      'ADR-0007：发布的 target 丢失 → media 行标 missing',
    );
    const row1 = get<{ state: string; error_code: string | null; result_unknown: number }>(
      'SELECT state, error_code, result_unknown FROM download_tasks WHERE id = ?',
      task1.id,
    );
    assert.equal(row1?.state, 'needs_review');
    assert.equal(row1?.error_code, 'published_file_missing');
    assert.equal(row1?.result_unknown, 1);

    // 2) media 记录冲突 → false：op conflict、task needs_review(archive_conflict)
    const ep2 = seedEpisode(t, 'Finalize Conflict');
    const path2 = 'Finalize/Season 01/Finalize - S01E02 - 1080p.mp4';
    const task2 = seedTask({
      key: `finalize-conflict-${randomUUID()}`,
      dramaId: ep2.dramaId,
      episodeId: ep2.episodeId,
      targetPath: path2,
    });
    await writeMediaFile(t.mediaDir, path2, content);
    const existing = nowIso();
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, ?, '1080p', ?, ?, ?, 'verified', ?, ?)`,
      ep2.dramaId,
      ep2.episodeId,
      task2.id,
      path2,
      content.length,
      '0'.repeat(64),
      existing,
      existing,
    );
    const intent2 = await seedIntent({
      t,
      task: task2,
      episodeId: ep2.episodeId,
      relativePath: path2,
      content,
      state: 'published',
    });
    const conflict = await finalizePublishedOperation(
      getArchiveOperation(intent2.opId)!,
      getTaskRow(task2.id)!,
    );
    assert.equal(conflict, false);
    assert.equal(opState(intent2.opId), 'conflict');
    const row2 = get<{ state: string; error_code: string | null; error_message: string | null }>(
      'SELECT state, error_code, error_message FROM download_tasks WHERE id = ?',
      task2.id,
    );
    assert.equal(row2?.state, 'needs_review');
    assert.equal(row2?.error_code, 'archive_conflict');
    assert.equal(row2?.error_message, '媒体记录与目标文件哈希不一致');

    // 3) 完整 → true：op published、media 写入、task completed、staging/temp 清理 + 事件
    const ep3 = seedEpisode(t, 'Finalize Completed');
    const path3 = 'Finalize/Season 01/Finalize - S01E03 - 1080p.mp4';
    const task3 = seedTask({
      key: `finalize-complete-${randomUUID()}`,
      dramaId: ep3.dramaId,
      episodeId: ep3.episodeId,
      targetPath: path3,
    });
    await writeMediaFile(t.mediaDir, path3, content);
    const intent3 = await seedIntent({
      t,
      task: task3,
      episodeId: ep3.episodeId,
      relativePath: path3,
      content,
      withStagedFile: true,
      withTempFile: true,
      state: 'published',
    });
    const completed = await finalizePublishedOperation(
      getArchiveOperation(intent3.opId)!,
      getTaskRow(task3.id)!,
    );
    assert.equal(completed, true);
    assert.equal(opState(intent3.opId), 'published');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', path3), 1);
    assert.equal(getTaskRow(task3.id)?.state, 'completed');
    assert.equal(await pathExists(path.dirname(intent3.stagedPath)), false);
    assert.equal(await pathExists(intent3.tempAbs), false);
    assert.equal(eventCount(task3.id, `归档崩溃窗口对账：任务 #${task3.id} 已补记媒体并完成`), 1);
  } finally {
    await scene.close();
  }
});

test('publishArchivedTarget（正常工作路径）：完成 / target 冲突 / 媒体记录冲突 / claimed', async () => {
  const scene = await createScene();
  try {
    const { t } = scene;
    const content = makeMp4({ episode: 4, paddingBytes: 2048 });
    const relativePath = 'Publish/Season 01/Publish - S01E01 - 1080p.mp4';

    // 1) success: exclusive publish → media record → op published → staging cleanup → event
    const ep1 = seedEpisode(t, 'Publish OK');
    const task1 = seedTask({
      key: `publish-ok-${randomUUID()}`,
      dramaId: ep1.dramaId,
      episodeId: ep1.episodeId,
      targetPath: relativePath,
    });
    const intent1 = await seedIntent({
      t,
      task: task1,
      episodeId: ep1.episodeId,
      relativePath,
      content,
      withStagedFile: true,
      withTempFile: true,
    });
    await mkdir(path.dirname(intent1.targetAbs), { recursive: true });
    await writeFile(intent1.tempAbs, content);
    let failed = 0;
    let finished = 0;
    const outcome1 = await publishArchivedTarget({
      task: getTaskRow(task1.id)!,
      archiveOpId: intent1.opId,
      episodeId: ep1.episodeId,
      dramaId: ep1.dramaId,
      relativeTargetPath: relativePath,
      targetPath: intent1.targetAbs,
      tempPath: intent1.tempAbs,
      stagedPath: intent1.stagedPath,
      expectedSize: content.length,
      expectedSha256: sha256(content),
      quality: '1080p',
      segmentIndex: null,
      hooks: {
        failProgress: () => {
          failed += 1;
        },
        finishProgress: () => {
          finished += 1;
        },
      },
    });
    assert.equal(outcome1.kind, 'completed');
    assert.equal(outcome1.errorCode, undefined);
    assert.equal(opState(intent1.opId), 'published');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', relativePath), 1);
    assert.equal(await pathExists(intent1.targetAbs), true);
    assert.equal(await pathExists(intent1.tempAbs), false, 'new 发布后 temp 清理');
    assert.equal(await pathExists(path.join(t.downloadsDir, `task-${task1.id}`)), false);
    assert.equal(failed, 0);
    assert.equal(finished, 1);
    assert.equal(eventCount(task1.id, `任务 #${task1.id} 已入库：${relativePath}`), 1);

    // 2) 同名不同内容 → needs_review(archive_conflict)：op conflict、temp 清理、暂存保留、事件
    const ep2 = seedEpisode(t, 'Publish Conflict');
    const path2 = 'Publish/Season 01/Publish - S01E02 - 1080p.mp4';
    const task2 = seedTask({
      key: `publish-conflict-${randomUUID()}`,
      dramaId: ep2.dramaId,
      episodeId: ep2.episodeId,
      targetPath: path2,
    });
    const other = Buffer.from(content);
    other[other.length - 1] = other[other.length - 1]! ^ 0xff;
    await writeMediaFile(t.mediaDir, path2, other);
    const intent2 = await seedIntent({
      t,
      task: task2,
      episodeId: ep2.episodeId,
      relativePath: path2,
      content,
      withStagedFile: true,
      withTempFile: true,
    });
    await mkdir(path.dirname(intent2.targetAbs), { recursive: true });
    await writeFile(intent2.tempAbs, content);
    let failed2 = 0;
    const outcome2 = await publishArchivedTarget({
      task: getTaskRow(task2.id)!,
      archiveOpId: intent2.opId,
      episodeId: ep2.episodeId,
      dramaId: ep2.dramaId,
      relativeTargetPath: path2,
      targetPath: intent2.targetAbs,
      tempPath: intent2.tempAbs,
      stagedPath: intent2.stagedPath,
      expectedSize: content.length,
      expectedSha256: sha256(content),
      quality: '1080p',
      segmentIndex: null,
      hooks: {
        failProgress: () => {
          failed2 += 1;
        },
      },
    });
    assert.equal(outcome2.kind, 'needs_review');
    assert.equal(outcome2.errorCode, 'archive_conflict');
    assert.equal(opState(intent2.opId), 'conflict');
    assert.equal(await pathExists(intent2.tempAbs), false);
    assert.equal(await pathExists(intent2.stagedPath), true, '冲突保留暂存');
    assert.equal(failed2, 1);
    assert.equal(eventCount(task2.id, `同名文件内容冲突，保留原件与暂存：${path2}`), 1);

    // 3) 相同内容已存在 → claimed：不覆写，media 写入，op published，事件 outcome=claimed
    const ep3 = seedEpisode(t, 'Publish Claim');
    const path3 = 'Publish/Season 01/Publish - S01E03 - 1080p.mp4';
    const task3 = seedTask({
      key: `publish-claim-${randomUUID()}`,
      dramaId: ep3.dramaId,
      episodeId: ep3.episodeId,
      targetPath: path3,
    });
    await writeMediaFile(t.mediaDir, path3, content);
    const intent3 = await seedIntent({
      t,
      task: task3,
      episodeId: ep3.episodeId,
      relativePath: path3,
      content,
      withStagedFile: true,
      withTempFile: true,
    });
    await mkdir(path.dirname(intent3.targetAbs), { recursive: true });
    await writeFile(intent3.tempAbs, content);
    const outcome3 = await publishArchivedTarget({
      task: getTaskRow(task3.id)!,
      archiveOpId: intent3.opId,
      episodeId: ep3.episodeId,
      dramaId: ep3.dramaId,
      relativeTargetPath: path3,
      targetPath: intent3.targetAbs,
      tempPath: intent3.tempAbs,
      stagedPath: intent3.stagedPath,
      expectedSize: content.length,
      expectedSha256: sha256(content),
      quality: '1080p',
      segmentIndex: null,
    });
    assert.equal(outcome3.kind, 'completed');
    assert.equal(opState(intent3.opId), 'published');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', path3), 1);
    const claimEvent = get<{ data_json: string }>(
      `SELECT data_json FROM events WHERE ref_id = ? AND message LIKE '任务 % 已入库：%'`,
      String(task3.id),
    );
    assert.ok(claimEvent?.data_json.includes('"outcome":"claimed"'));
    assert.equal(await pathExists(intent3.tempAbs), false);

    // 4) media 记录哈希冲突 → needs_review(archive_conflict)：op conflict、无第二条 media
    const ep4 = seedEpisode(t, 'Publish Record Conflict');
    const path4 = 'Publish/Season 01/Publish - S01E04 - 1080p.mp4';
    const task4 = seedTask({
      key: `publish-record-${randomUUID()}`,
      dramaId: ep4.dramaId,
      episodeId: ep4.episodeId,
      targetPath: path4,
    });
    const stamp = nowIso();
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
       VALUES (?, ?, ?, '1080p', ?, ?, ?, 'verified', ?, ?)`,
      ep4.dramaId,
      ep4.episodeId,
      task4.id,
      path4,
      content.length,
      'f'.repeat(64),
      stamp,
      stamp,
    );
    const intent4 = await seedIntent({
      t,
      task: task4,
      episodeId: ep4.episodeId,
      relativePath: path4,
      content,
      withTempFile: true,
    });
    await mkdir(path.dirname(intent4.targetAbs), { recursive: true });
    await writeFile(intent4.tempAbs, content);
    const outcome4 = await publishArchivedTarget({
      task: getTaskRow(task4.id)!,
      archiveOpId: intent4.opId,
      episodeId: ep4.episodeId,
      dramaId: ep4.dramaId,
      relativeTargetPath: path4,
      targetPath: intent4.targetAbs,
      tempPath: intent4.tempAbs,
      stagedPath: intent4.stagedPath,
      expectedSize: content.length,
      expectedSha256: sha256(content),
      quality: '1080p',
      segmentIndex: null,
    });
    assert.equal(outcome4.kind, 'needs_review');
    assert.equal(outcome4.errorCode, 'archive_conflict');
    assert.match(outcome4.errorMessage ?? '', /^媒体记录已存在且哈希不同（/);
    assert.equal(opState(intent4.opId), 'conflict');
    assert.equal(countRows('SELECT COUNT(*) AS n FROM media_files WHERE path = ?', path4), 1);
  } finally {
    await scene.close();
  }
});

test('prepareInterruptedTask：经 publication 具名入口清理 intent（state=failed + temp 清理）', async () => {
  const scene = await createScene();
  try {
    const { t } = scene;
    const content = makeMp4({ episode: 5, paddingBytes: 512 });
    const ep = seedEpisode(t, 'Interrupted Intent');
    const relativePath = 'Interrupted/Season 01/Interrupted - S01E01 - 1080p.mp4';
    const task = seedTask({
      key: `interrupted-${randomUUID()}`,
      dramaId: ep.dramaId,
      episodeId: ep.episodeId,
      targetPath: relativePath,
      state: 'archiving',
    });
    const intent = await seedIntent({
      t,
      task,
      episodeId: ep.episodeId,
      relativePath,
      content,
      withTempFile: true,
    });
    assert.equal(opState(intent.opId), 'intent');
    assert.equal(await pathExists(intent.tempAbs), true);

    const requeued = await requeueExpiredLeases(new Date());
    assert.equal(requeued, 1);
    assert.equal(opState(intent.opId), 'failed', '中断时 intent 行经 publication 具名迁移落 failed');
    assert.equal(await pathExists(intent.tempAbs), false, 'intent 的 temp 文件被清理');
    const after = getTaskRow(task.id);
    assert.equal(after?.state, 'retry_scheduled');
    assert.equal(after?.error_code, 'lease_expired');
    assert.equal(after?.recovery_retries, 1);
  } finally {
    await scene.close();
  }
});

test('结构守卫：archive_operations / publication 决策只在 publication module', async () => {
  const source = (name: string): string =>
    readFileSync(new URL(`../src/services/${name}`, import.meta.url), 'utf8');
  const publication = source('publication.ts');
  const reconcile = source('reconcile.ts');
  const archive = source('archive.ts');
  const queueSource = source('task-queue.ts');
  assert.ok(publication.includes('archive_operations'), 'publication 是 op 表 owner');
  assert.ok(!reconcile.includes('archive_operations'), 'reconcile 不再直写 archive_operations');
  assert.ok(!archive.includes('archive_operations'), 'archiveTask 不再直写 archive_operations');
  assert.ok(!queueSource.includes('FROM archive_operations'), 'task-queue 不再直读 archive_operations');
  assert.ok(!queueSource.includes('UPDATE archive_operations'), 'task-queue 不再直写 archive_operations');
  assert.ok(!publication.includes('transitionTask('), 'publication 只用具名 task 迁移');
  assert.ok(!publication.includes('finishAttempt('), 'publication 不直接 finishAttempt');
});
