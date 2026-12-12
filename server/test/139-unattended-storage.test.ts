/**
 * R4：磁盘满（ENOSPC）不再是「白烧 attempts 的下载失败」。
 *
 * 现场（2026-12-12 只读评审 reliability.md A 第 5 行）：全仓没有 `ENOSPC` 分支，
 * 写失败被 `classifyDownloadError` 归成 `retry`/`download_failed`；`waiting_storage`
 * 只在归档失败后进入，下载前不看剩余空间。后果是盘满时按 10s 退避反复重试，
 * 把每条任务的 attempts 烧到 `failed`，而且没有任何一步说出「磁盘满」。
 *
 * Covers:
 *  1. `classifyDownloadError`：`ENOSPC` / `EDQUOT`（真实 errno、被适配器包成
 *     `AdapterError` 后的文案、以及 `cause` 链）→ `storage` / `storage_full`；
 *     其余分类逐条不变（network / unauthorized / flood / message_deleted /
 *     web_changed / 无码兜底）；
 *  2. `preflightStagingStorage`：剩余不足 → 落 `waiting_storage` + `storage_full`，
 *     **attempts 不变、不写 failed、不动 lease、不建 attempt 行**，并记一条 storage
 *     warning；
 *  3. 队头放不下、后面的放得下 → 只挪走队头，本拍仍然可以认领（blocked=false）；
 *  4. 节流窗口内不重复落盘（避免 promote 把任务拉回后每拍一条事件）；
 *  5. 认领入口接线：预检 blocked 时 `claimAndProcessOne` 一行都不认领；
 *  6. 归档路径：`archiveTask` 在空间不足时直接落 `waiting_storage(storage_full)`，
 *     不写归档意图、不复制临时文件。
 *
 * Run: node --test --test-concurrency=1 server/test/139-unattended-storage.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { AdapterError } from '../src/adapters/types.ts';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  archiveTask,
  isStorageFullError,
  requiredStorageBytes,
  STORAGE_HEADROOM_FLOOR_BYTES,
  STORAGE_HEADROOM_RATIO,
  volumeFreeBytes,
} from '../src/services/archive.ts';
import {
  classifyDownloadError,
  claimAndProcessOne,
  preflightStagingStorage,
  resetStoragePreflightForTests,
  type StoragePreflightSummary,
} from '../src/services/download.ts';
import { promoteWaitingTasks } from '../src/services/reconcile.ts';
import { updateSettings } from '../src/services/settings.ts';
import type { TaskRow } from '../src/services/task-queue.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';

const GIB = 1024 ** 3;

/* ------------------------------------------------------------ 常量口径 */

test('139 剩余空间口径：目标字节 × 1.1 + 1 GiB，未知体积只留固定缓冲', () => {
  assert.equal(STORAGE_HEADROOM_RATIO, 1.1);
  assert.equal(STORAGE_HEADROOM_FLOOR_BYTES, GIB);

  assert.equal(requiredStorageBytes(10 * GIB), Math.ceil(11 * GIB + GIB));
  assert.equal(requiredStorageBytes(0), GIB);
  assert.equal(requiredStorageBytes(null), GIB);
  assert.equal(requiredStorageBytes(undefined), GIB);
  assert.equal(requiredStorageBytes(-5), GIB);
  assert.equal(requiredStorageBytes(Number.NaN), GIB);
});

/* -------------------------------------------------------- ENOSPC 分类 */

test('139 classifyDownloadError：ENOSPC / EDQUOT 归 storage_full，其余分类不变', () => {
  const enospc = Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC',
  });
  const disposition = classifyDownloadError(enospc);
  assert.equal(disposition.kind, 'storage');
  assert.equal(disposition.code, 'storage_full');
  assert.match(disposition.message, /磁盘空间不足/);

  const edquot = Object.assign(new Error('disk quota exceeded'), { code: 'EDQUOT' });
  assert.equal(classifyDownloadError(edquot).code, 'storage_full');

  // 适配器会把底层 errno 包成 AdapterError('unknown'|'network')：错误码没了，
  // 但文案里仍然带 ENOSPC —— 这条路径必须也能认出来。
  const wrapped = new AdapterError('unknown', 'ENOSPC: no space left on device, write');
  assert.equal(classifyDownloadError(wrapped).code, 'storage_full');
  assert.equal(isStorageFullError(wrapped), true);

  // cause 链（Node 20+ 的 `new Error(msg, {cause})` 形态）。
  const withCause = new Error('写入暂存文件失败', {
    cause: Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }),
  });
  assert.equal(classifyDownloadError(withCause).code, 'storage_full');

  // 既有分类逐条不变。
  assert.equal(classifyDownloadError(new AdapterError('network', 'net::ERR_TIMED_OUT')).kind, 'network');
  assert.equal(classifyDownloadError(new AdapterError('unauthorized', 'x')).kind, 'auth');
  assert.equal(classifyDownloadError(new AdapterError('not_connected', 'x')).kind, 'auth');
  assert.deepEqual(classifyDownloadError(new AdapterError('flood_wait', 'x', 42)), {
    kind: 'flood',
    code: 'flood_wait',
    message: 'x',
    retryAfterMs: 42_000,
  });
  assert.equal(classifyDownloadError(new AdapterError('message_deleted', 'x')).kind, 'fatal');
  assert.equal(classifyDownloadError(new AdapterError('web_changed', 'x')).kind, 'review');
  assert.equal(classifyDownloadError(new AdapterError('storage', '目录不可写')).kind, 'storage');
  assert.deepEqual(classifyDownloadError(new Error('boom')), {
    kind: 'retry',
    code: 'download_failed',
    message: 'boom',
  });
  assert.equal(isStorageFullError(new Error('boom')), false);
  assert.equal(isStorageFullError(null), false);
});

/* -------------------------------------------------------------- 场景 */

interface Scene {
  t: TestApp;
  downloadsDir: string;
  dramaId: number;
  sourceId: number;
  subscriptionId: number;
  close(): Promise<void>;
}

let sequence = 0;

async function createScene(): Promise<Scene> {
  const t = await createTestApp();
  const downloadsDir = path.join(t.dataDir, 'downloads');
  await mkdir(downloadsDir, { recursive: true });
  updateSettings({ downloadsDir, minDownloadSizeMb: 0 });
  sequence += 1;
  const stamp = nowIso();
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
      `storage-source-${sequence}`,
      '磁盘满测试频道',
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const dramaId = Number(
    run(
      `INSERT INTO dramas
         (title, year, total_episodes, aired_episodes, status, media_type, created_at, updated_at)
       VALUES (?, 2026, 10, 10, 'watching', 'tv', ?, ?)`,
      `磁盘满测试剧 ${sequence}`,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const subscriptionId = seedSubscription({ dramaId, sourceId, at: stamp });
  return {
    t,
    downloadsDir,
    dramaId,
    sourceId,
    subscriptionId,
    close: () => t.close(),
  };
}

function insertCandidate(
  scene: Scene,
  episode: number,
  sizeBytes: number | null,
): number {
  const stamp = nowIso();
  return Number(
    run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, '磁盘满测试', '1080p', ?, ?, ?, 'matched', 'test', 'auto',
               1, ?, ?, ?)`,
      scene.subscriptionId,
      scene.sourceId,
      scene.dramaId,
      `storage-msg-${sequence}-${episode}`,
      sizeBytes,
      `storage-att-${sequence}-${episode}`,
      `storage-${episode}.mp4`,
      episode,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
}

function insertQueuedTask(
  scene: Scene,
  options: { episode: number; sizeBytes: number | null; priority?: number },
): number {
  const candidateId = insertCandidate(scene, options.episode, options.sizeBytes);
  const stamp = nowIso();
  return Number(
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, candidate_id, drama_id, target_path, state, priority,
          created_at, updated_at)
       VALUES (?, 'download', ?, ?, ?, 'queued', ?, ?, ?)`,
      `storage-task-${sequence}-${options.episode}`,
      candidateId,
      scene.dramaId,
      `media/storage/e${options.episode}.mp4`,
      options.priority ?? 0,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
}

function taskRow(taskId: number): TaskRow {
  const row = get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', taskId);
  assert.ok(row, `任务 #${taskId} 不存在`);
  return row;
}

function storageEvents(taskId: number): Array<{ severity: string; message: string }> {
  return all<{ severity: string; message: string }>(
    `SELECT severity, message FROM events
      WHERE category = ? AND ref_type = ? AND ref_id = ?
      ORDER BY id ASC`,
    'storage',
    'task',
    String(taskId),
  );
}

const FREE = (bytes: number) => async () => bytes;

function countEvents(category: string, taskId: number): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM events WHERE category = ? AND ref_type = ? AND ref_id = ?',
    category,
    'task',
    String(taskId),
  );
  return Number(row?.n ?? 0);
}

/* -------------------------------------------------- 1) 认领前空间不足 */

test('139/1 剩余空间不足：落 waiting_storage，attempts 不变、不写 failed、不建 attempt', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const sizeBytes = 8 * GIB;
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes });

    const summary = await preflightStagingStorage({ freeBytes: FREE(2 * GIB) });
    assert.equal(summary.checked, true);
    assert.equal(summary.freeBytes, 2 * GIB);
    assert.deepEqual(summary.parked, [taskId]);
    assert.equal(summary.blocked, true, '队头都放不下 → 本拍不得认领');

    const row = taskRow(taskId);
    assert.equal(row.state, 'waiting_storage');
    assert.equal(row.error_code, 'storage_full');
    assert.equal(row.attempts, 0, '预检发生在认领之前：绝不能消耗 attempts');
    assert.equal(row.lease_owner, null);
    assert.equal(row.lease_expires_at, null);
    assert.equal(row.next_retry_at, null);
    assert.match(String(row.error_message), /剩余空间不足/);

    const attempts = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?',
      taskId,
    );
    assert.equal(Number(attempts?.n ?? 0), 0, '没有认领就没有 attempt 行');

    // 不许被写成 failed。
    assert.notEqual(row.state, 'failed');

    const events = storageEvents(taskId);
    assert.equal(events.length, 1, '一次落盘只记一条 storage 事件');
    assert.equal(events[0]?.severity, 'warning');
    assert.match(String(events[0]?.message), /未消耗重试次数/);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/2 队头放不下、次位放得下：只挪队头，本拍仍可认领', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const bigId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB, priority: 10 });
    const smallId = insertQueuedTask(scene, { episode: 2, sizeBytes: 200 * 1024 * 1024 });

    const summary = await preflightStagingStorage({ freeBytes: FREE(2 * GIB) });
    assert.deepEqual(summary.parked, [bigId], '只挪走放不下的队头');
    assert.equal(summary.blocked, false, '后面那条放得下 → 本拍可以认领');
    assert.equal(taskRow(bigId).state, 'waiting_storage');
    assert.equal(taskRow(smallId).state, 'queued');
    assert.equal(taskRow(smallId).attempts, 0);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/3 节流：promote 把任务拉回队列后，窗口内不重复落盘也不认领', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    const clock = { now: Date.parse('2026-12-12T00:00:00.000Z') };
    const now = () => new Date(clock.now);

    const first = await preflightStagingStorage({ now, freeBytes: FREE(1 * GIB) });
    assert.deepEqual(first.parked, [taskId]);

    // 模拟 promoteWaitingTasks 的「没有暂存文件 → 重新排队」。
    run("UPDATE download_tasks SET state = 'queued', error_code = 'staging_missing' WHERE id = ?", taskId);
    const before = storageEvents(taskId).length;

    clock.now += 60_000; // 1 分钟后：仍在 10 分钟节流窗口内
    const second: StoragePreflightSummary = await preflightStagingStorage({
      now,
      freeBytes: FREE(1 * GIB),
    });
    assert.deepEqual(second.parked, [], '窗口内不重复落盘');
    assert.equal(second.blocked, true, '队头放不下 → 不认领');
    assert.equal(taskRow(taskId).state, 'queued', '节流期间保持原状，不动行');
    assert.equal(storageEvents(taskId).length, before, '不重复写事件');

    clock.now += 10 * 60_000; // 窗口外
    const third = await preflightStagingStorage({ now, freeBytes: FREE(1 * GIB) });
    assert.deepEqual(third.parked, [taskId]);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/4 空间充足 / statfs 不可用 / 没有到期任务：都不动队列', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 200 * 1024 * 1024 });

    const enough = await preflightStagingStorage({ freeBytes: FREE(500 * GIB) });
    assert.equal(enough.checked, true);
    assert.deepEqual(enough.parked, []);
    assert.equal(enough.blocked, false);
    assert.equal(taskRow(taskId).state, 'queued');

    // 判断不了体积（statfs 不可用）：按原语义继续，绝不能当成 0 字节可用。
    const unknown = await preflightStagingStorage({ freeBytes: async () => null });
    assert.equal(unknown.checked, false);
    assert.equal(unknown.blocked, false);
    assert.equal(taskRow(taskId).state, 'queued');

    // 真实 statfs 也要能工作（临时目录所在卷）。
    const real = await volumeFreeBytes(scene.downloadsDir);
    assert.ok(typeof real === 'number' && real > 0, 'volumeFreeBytes 必须能在临时目录上取到可用字节');

    run("UPDATE download_tasks SET state = 'completed' WHERE id = ?", taskId);
    const idle = await preflightStagingStorage({ freeBytes: FREE(1) });
    assert.equal(idle.checked, false);
    assert.equal(idle.blocked, false);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/5 认领入口：预检 blocked 时一行都不认领（不碰 attempts / 不占车道）', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    const summary = await claimAndProcessOne({
      owner: 'test-owner',
      now: () => new Date(),
      preflight: async () => ({ checked: true, freeBytes: 1, parked: [], blocked: true }),
    });
    assert.equal(summary, null, 'blocked 时认领器必须返回 null');
    const row = taskRow(taskId);
    assert.equal(row.state, 'queued');
    assert.equal(row.attempts, 0);
    assert.equal(row.lease_owner, null);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------ 2) 归档路径 */

test('139/6 归档前空间不足：落 waiting_storage(storage_full)，不写意图、不复制', async () => {
  const scene = await createScene();
  const mediaDir = path.join(scene.t.dataDir, 'storage-media');
  await mkdir(mediaDir, { recursive: true });
  updateSettings({ mediaDir });
  try {
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 4 * GIB });
    run("UPDATE download_tasks SET state = 'archiving' WHERE id = ?", taskId);
    const task = taskRow(taskId);

    // 期望体积取 10 PB：任何真实卷都不可能满足 ×1.1 + 1 GiB，稳定的预检失败。
    const outcome = await archiveTask({
      task,
      episodeId: 1,
      relativeTargetPath: 'vol/test/archive.mp4',
      stagedPath: path.join(scene.downloadsDir, 'payload.tmp'),
      expectedSize: 10 ** 16,
      expectedSha256: 'deadbeef',
    });

    assert.equal(outcome.kind, 'waiting_storage');
    assert.equal(outcome.errorCode, 'storage_full');
    assert.match(String(outcome.errorMessage), /剩余空间不足/);

    const intents = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM archive_operations WHERE task_id = ?',
      taskId,
    );
    assert.equal(Number(intents?.n ?? 0), 0, '预检在写归档意图之前：不留 intent 行');
    const mediaRows = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM media_files WHERE task_id = ?',
      taskId,
    );
    assert.equal(Number(mediaRows?.n ?? 0), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------- 8-11) 与 promoteWaitingTasks 对齐 */

test('139/8 R4×promote：盘仍满时 promote 不拉回、attempts 不变、无事件抖动', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    await preflightStagingStorage({ freeBytes: FREE(1 * GIB) });
    assert.equal(taskRow(taskId).state, 'waiting_storage');

    const before = countEvents('task', taskId) + countEvents('storage', taskId);
    // 盘一直满：连续 5 拍 promote，任务必须原地不动。
    for (let tick = 0; tick < 5; tick += 1) {
      const summary = await promoteWaitingTasks({
        owner: 'promote-test',
        now: new Date(),
        freeBytes: FREE(1 * GIB),
      });
      assert.equal(summary.storage, 0, '空间不足时不得拉回');
      assert.equal(summary.storageHeld ?? 0, 1, '要能说出「因为空间不足所以没拉回」');
      assert.equal(taskRow(taskId).state, 'waiting_storage');
      assert.equal(taskRow(taskId).attempts, 0);
      assert.equal(taskRow(taskId).error_code, 'storage_full');
    }
    assert.equal(
      countEvents('task', taskId) + countEvents('storage', taskId),
      before,
      '盘满期间 promote 不得写事件（否则每拍一条 = 抖动）',
    );
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/9 R4×promote：空间恢复后下一拍正常拉回（attempts 仍不变）', async () => {
  const scene = await createScene();
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    await preflightStagingStorage({ freeBytes: FREE(1 * GIB) });
    assert.equal(taskRow(taskId).state, 'waiting_storage');

    // 空间恢复（500 GiB）：下一拍 promote 拉回。没有已校验暂存文件，走既有
    // `staging_missing` 重新排队语义（不额外消耗 attempts）。
    const summary = await promoteWaitingTasks({
      owner: 'promote-test',
      now: new Date(),
      freeBytes: FREE(500 * GIB),
    });
    // 注意 `summary.storage` 只统计「暂存续传归档」那条路径（既有语义）；
    // 没有暂存文件的拉回走 `staging_missing` 重新排队，返回 null，所以这里断言的是行状态。
    assert.equal(summary.storageHeld ?? 0, 0, '空间恢复后不得再被闸门挡住');
    const row = taskRow(taskId);
    assert.equal(row.state, 'queued', '拉回后回到队列等认领');
    assert.equal(row.attempts, 0, '拉回不是认领：attempts 仍然不变');
    assert.equal(row.lease_owner, null);

    // 拉回之后再走预检：空间够 → 允许认领（blocked=false），不会又被落盘。
    const preflight = await preflightStagingStorage({ freeBytes: FREE(500 * GIB) });
    assert.equal(preflight.blocked, false);
    assert.deepEqual(preflight.parked, []);
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/10 R4×promote：非 storage_full 的 waiting_storage 老语义不变', async () => {
  const scene = await createScene();
  const mediaDir = path.join(scene.t.dataDir, 'promote-media');
  await mkdir(mediaDir, { recursive: true });
  updateSettings({ mediaDir });
  try {
    resetStoragePreflightForTests();
    // 媒体卷不可达留下的历史行（error_code 不是 storage_full）。
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    run(
      "UPDATE download_tasks SET state = 'waiting_storage', error_code = 'storage_unavailable' WHERE id = ?",
      taskId,
    );

    // 即便两个卷都只剩 1 字节，这类任务也要按原语义拉回（等的是「卷可达」而不是「卷够大」）。
    const summary = await promoteWaitingTasks({
      owner: 'promote-test',
      now: new Date(),
      freeBytes: FREE(1),
    });
    assert.equal(
      summary.storageHeld ?? 0,
      0,
      'staging_missing / storage_unavailable 老路径不得被空间闸门挡住',
    );
    assert.equal(taskRow(taskId).state, 'queued', '老路径照旧拉回队列');
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/11 R4×promote：归档期写满（有暂存文件）看媒体卷，媒体卷满则不拉回', async () => {
  const scene = await createScene();
  const mediaDir = path.join(scene.t.dataDir, 'promote-media-2');
  await mkdir(mediaDir, { recursive: true });
  updateSettings({ mediaDir });
  try {
    resetStoragePreflightForTests();
    const taskId = insertQueuedTask(scene, { episode: 1, sizeBytes: 8 * GIB });
    run(
      "UPDATE download_tasks SET state = 'waiting_storage', error_code = 'storage_full' WHERE id = ?",
      taskId,
    );
    // 已校验的暂存产物（归档期 ENOSPC 就是在这个阶段发生的）。
    await mkdir(scene.downloadsDir, { recursive: true });
    const stagedPath = path.join(scene.downloadsDir, 'staged-payload.mp4');
    await writeFile(stagedPath, 'x');
    run(
      `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, sha256, started_at)
       VALUES (?, 1, 'waiting_storage', ?, ?, 'deadbeef', ?)`,
      taskId,
      stagedPath,
      8 * GIB,
      nowIso(),
    );

    const blocked = await promoteWaitingTasks({
      owner: 'promote-test',
      now: new Date(),
      freeBytes: async () => GIB, // 媒体卷装不下 8 GiB × 1.1 + 1 GiB
    });
    assert.equal(blocked.storage, 0);
    assert.equal(blocked.storageHeld, 1);
    assert.equal(taskRow(taskId).state, 'waiting_storage');

    const allowed = await promoteWaitingTasks({
      owner: 'promote-test',
      now: new Date(),
      freeBytes: async () => 500 * GIB,
    });
    assert.equal(allowed.storage, 1, '媒体卷空出来后由既有暂存续传路径拉回');
    assert.notEqual(taskRow(taskId).state, 'waiting_storage');
  } finally {
    resetStoragePreflightForTests();
    await scene.close();
  }
});

test('139/7 归档复制的 ENOSPC：归 waiting_storage 而不是 retry_scheduled', async () => {
  // 复制失败分支的分类用的是同一个 `isStorageFullError`；这里直接钉住
  // 「errno → 是否为空间类失败」这条判据（真实写满卷在容器里无法稳定复现）。
  const quota = Object.assign(new Error('EDQUOT: disk quota exceeded'), { code: 'EDQUOT' });
  assert.equal(isStorageFullError(quota), true);
  const wrapped = new AdapterError('storage', '写入失败：No space left on device');
  assert.equal(isStorageFullError(wrapped), true);
  assert.equal(isStorageFullError(Object.assign(new Error('EACCES'), { code: 'EACCES' })), false);
  // 预检常量与归档路径共用（避免两处口径漂移）。
  assert.equal(
    requiredStorageBytes(4 * GIB) > 4 * GIB,
    true,
    '归档需要的空间必须大于目标体积本身',
  );
});
