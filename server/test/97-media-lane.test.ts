/**
 * 切片 H3：媒体车道（docs/implementation/media-lane-plan.md §4）。
 *
 * 2026-12-20 起 download 与 merge 各用独立车道（可同时各跑一个，同车道内互斥），
 * 合并不再被下载挡住、下载也不再因 merge 请求停止认领。本用例钉住契约：
 *
 *  1. 纯状态机：download/merge 独立占用、同 lane 重复 acquire 失败、release
 *     幂等且不越权、reset 清空、state 形状 `{download, merge}`；
 *  2. `claimAndProcessOne`：download 车道被占时本轮不认领；merge 车道被占时
 *     下载仍正常认领处理（ESM 命名空间导出只读，无法 monkey-patch
 *     `claimNextTask`，因此用认领本应产生的 DB 副作用——state/attempts/
 *     lease_owner/task_attempts——作为“未被调用”的等价证据）；
 *  3. `runMergeTick`：download 车道被占时仍进入合并（真实 ffmpeg 两段成功、
 *     merge 车道仍被占时返回 busy 且 job 仍 pending/attempts 0/不写事件）；
 *  4. 回归：`MEDIA_MERGE_ENABLED=0`、维护态、无候选时行为不变且不碰车道。
 *
 * Run: node --test server/test/97-media-lane.test.ts
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso, sha256File } from '../src/lib/util.ts';
import { buildMediaRelativePath, resolveMediaAbsolutePath } from '../src/services/archive.ts';
import { claimAndProcessOne, ensureEpisode } from '../src/services/download.ts';
import {
  mediaLaneState,
  releaseMediaLane,
  resetMediaLaneForTests,
  tryAcquireMediaLane,
} from '../src/services/media-lane.ts';
import { runMergeTick } from '../src/services/media-merge.ts';
import {
  createTestApp,
  seedSubscription,
  type TestApp,
} from '../src/testing/harness.ts';

const TITLE = '后会友期';
const YEAR = 2026;
const SEASON = 1;
const EPISODE = 1;
const QUALITY = '2160p';

const FFMPEG_BIN = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
const HAS_FFMPEG = spawnSync(FFMPEG_BIN, ['-version'], { stdio: 'ignore' }).status === 0;
const SKIP = HAS_FFMPEG ? false : `ffmpeg 不可用（${FFMPEG_BIN}）`;

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

interface Scene {
  t: TestApp;
  dramaId: number;
  subscriptionId: number;
  episodeId: number;
  episodeNumber: number;
  close(): Promise<void>;
}

let sourceSequence = 0;

async function createScene(options: { episodeNumber?: number } = {}): Promise<Scene> {
  const t = await createTestApp();
  const episodeNumber = options.episodeNumber ?? EPISODE;
  const stamp = nowIso();
  sourceSequence += 1;
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
      `media-lane-source-${sourceSequence}`,
      '媒体车道测试频道',
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const dramaId = Number(
    run(
      `INSERT INTO dramas
         (title, year, total_episodes, aired_episodes, status, media_type, variety_format,
          created_at, updated_at)
       VALUES (?, ?, 1, 1, 'watching', 'variety', 'episode', ?, ?)`,
      TITLE,
      YEAR,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const subscriptionId = seedSubscription({ dramaId, sourceId, at: stamp });
  const episode = ensureEpisode(dramaId, SEASON, episodeNumber);
  return {
    t,
    dramaId,
    subscriptionId,
    episodeId: episode.id,
    episodeNumber,
    close: () => t.close(),
  };
}

function segmentRelativePath(segment: number): string {
  return buildMediaRelativePath({
    title: TITLE,
    year: YEAR,
    season: SEASON,
    episode: EPISODE,
    quality: QUALITY,
    segment,
  });
}

/** 观测到的分段候选（units 投影的 expected 侧）。 */
function addCandidate(scene: Scene, segment: number): void {
  const stamp = nowIso();
  run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
        season_number, episode_number, air_date, part, segment_index, segment_base,
        first_seen_at, updated_at)
     VALUES (?, (SELECT source_id FROM subscriptions WHERE id = ?), ?, ?, NULL, ?,
             ?, NULL, ?, ?, 'matched', 'test', 'auto', ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
    scene.subscriptionId,
    scene.subscriptionId,
    scene.dramaId,
    `media-lane-msg-${scene.episodeNumber}-${segment}`,
    `第 ${segment} 段`,
    QUALITY,
    `media-lane-att-${segment}`,
    `seg${segment}.mp4`,
    SEASON,
    scene.episodeNumber,
    segment,
    stamp,
    stamp,
  );
}

/**
 * 只登记媒体行、不生成真实文件：足以让 `runMergeTick` 走到 due 作业并进入
 * processUnit；真正合并会在探测输入时失败，用来验证“确实进入了合并工作”。
 */
function addDummySegment(scene: Scene, segment: number): void {
  const stamp = nowIso();
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
        segment_index, merged_at, merged_segment_count, archived_at, created_at)
     VALUES (?, ?, NULL, ?, ?, 1, ?, 'verified', ?, NULL, NULL, ?, ?)`,
    scene.dramaId,
    scene.episodeId,
    QUALITY,
    `media-lane-dummy/seg${segment}.mp4`,
    'a'.repeat(64),
    segment,
    stamp,
    stamp,
  );
}

function makeClip(target: string): void {
  const result = spawnSync(
    FFMPEG_BIN,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x240:rate=25:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'mpeg4',
      '-q:v',
      '5',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-shortest',
      target,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `ffmpeg 生成测试片段失败：${result.stderr}`);
}

/** 生成真实 1s 片段并登记分段媒体行（ffmpeg 合并用例）。 */
async function addRealSegment(scene: Scene, segment: number): Promise<void> {
  const relativePath = segmentRelativePath(segment);
  const absolutePath = resolveMediaAbsolutePath(relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  makeClip(absolutePath);
  const info = await stat(absolutePath);
  const sha256 = await sha256File(absolutePath);
  const stamp = nowIso();
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
        segment_index, merged_at, merged_segment_count, archived_at, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, NULL, NULL, ?, ?)`,
    scene.dramaId,
    scene.episodeId,
    QUALITY,
    relativePath,
    info.size,
    sha256,
    segment,
    stamp,
    stamp,
  );
}

function mergeJob(scene: Scene) {
  const row = get<{ state: string; attempts: number; last_error: string | null }>(
    'SELECT state, attempts, last_error FROM media_merge_jobs WHERE episode_id = ?',
    scene.episodeId,
  );
  // sqlite 行是 null-prototype 对象，deepEqual 需要普通对象。
  return row ? { ...row } : undefined;
}

/** maintenance_state 行不一定存在（fresh 安装的 backfill 依赖 settings 行）。 */
function setMaintenance(active: boolean): void {
  run(
    `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
     VALUES (1, ?, NULL, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET active = excluded.active, updated_at = excluded.updated_at`,
    active ? 1 : 0,
    nowIso(),
  );
}

function mediaEventCount(): number {
  return Number(
    get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE category = 'media'")?.n ?? 0,
  );
}

/** 直接种一个 queued 任务：车道被挡住时它必须保持原样。 */
function insertQueuedTask(key: string): number {
  const stamp = nowIso();
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, target_quality,
        state, priority, attempts, max_attempts, generation, progress_bytes, result_unknown,
        automated, created_at, updated_at)
     VALUES (?, 'download', NULL, NULL, NULL, ?, NULL, 'queued', 0, 0, 3, 0, 0, 0, 0, ?, ?)`,
    key,
    `media-lane-task/${key}.mp4`,
    stamp,
    stamp,
  );
  return Number(result.lastInsertRowid);
}

function taskRow(taskId: number) {
  const row = get<{ state: string; attempts: number; lease_owner: string | null }>(
    'SELECT state, attempts, lease_owner FROM download_tasks WHERE id = ?',
    taskId,
  );
  return row ? { ...row } : undefined;
}

function attemptCount(taskId: number): number {
  return Number(
    get<{ n: number }>('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId)?.n ?? 0,
  );
}

/* ------------------------------------------------------------------ */
/* 1. 纯状态机                                                         */
/* ------------------------------------------------------------------ */

test('车道纯状态机：download/merge 独立占用、同 lane 重复占用失败、release 幂等且不越权、reset 清空', () => {
  resetMediaLaneForTests();
  try {
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });

    assert.equal(tryAcquireMediaLane('download'), true);
    assert.deepEqual(mediaLaneState(), { download: true, merge: false });
    assert.equal(tryAcquireMediaLane('download'), false, '同一车道不可重复占用');

    assert.equal(
      tryAcquireMediaLane('merge'),
      true,
      'download 占用时 merge 必须能独立占用',
    );
    assert.deepEqual(mediaLaneState(), { download: true, merge: true });
    assert.equal(tryAcquireMediaLane('merge'), false, 'merge 车道不可重复占用');

    releaseMediaLane('download');
    assert.deepEqual(
      mediaLaneState(),
      { download: false, merge: true },
      '释放 download 不得清掉 merge 的占用',
    );
    releaseMediaLane('download');
    assert.deepEqual(
      mediaLaneState(),
      { download: false, merge: true },
      '重复 release 是幂等的且不影响另一车道',
    );

    assert.equal(tryAcquireMediaLane('download'), true, 'merge 占用时 download 可独立占用');
    releaseMediaLane('merge');
    assert.deepEqual(mediaLaneState(), { download: true, merge: false });
    releaseMediaLane('merge');
    releaseMediaLane('download');
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });

    assert.equal(tryAcquireMediaLane('download'), true);
    assert.equal(tryAcquireMediaLane('merge'), true);
    resetMediaLaneForTests();
    assert.deepEqual(mediaLaneState(), { download: false, merge: false }, 'reset 必须清空两条车道');
  } finally {
    resetMediaLaneForTests();
  }
});

/* ------------------------------------------------------------------ */
/* 2. claimAndProcessOne：车道语义                                     */
/* ------------------------------------------------------------------ */

test('claimAndProcessOne：download 车道被占时不认领（无 state/attempts/租约副作用），释放后正常认领', async () => {
  resetMediaLaneForTests();
  const t = await createTestApp();
  try {
    const taskId = insertQueuedTask('media-lane-gate-download');
    assert.equal(tryAcquireMediaLane('download'), true);

    const blocked = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(blocked, null, 'download 车道被占时必须返回 null');
    assert.deepEqual(taskRow(taskId), { state: 'queued', attempts: 0, lease_owner: null });
    assert.equal(attemptCount(taskId), 0, 'claimNextTask 的副作用（attempts 行）不得出现');
    assert.deepEqual(mediaLaneState(), { download: true, merge: false });

    releaseMediaLane('download');
    const claimed = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(claimed?.taskId, taskId);
    const after = taskRow(taskId);
    assert.equal(after?.attempts, 1, '释放后必须真的认领（attempts +1）');
    assert.equal(after?.state, 'needs_review', '无候选的任务在本用例里直接进入待核对');
    assert.deepEqual(mediaLaneState(), { download: false, merge: false }, '处理完成后 download 车道必须释放');
  } finally {
    resetMediaLaneForTests();
    await t.close();
  }
});

test('claimAndProcessOne：merge 车道被占时 download 仍正常认领处理（并行语义）', async () => {
  resetMediaLaneForTests();
  const t = await createTestApp();
  try {
    const taskId = insertQueuedTask('media-lane-parallel-merge');
    assert.equal(tryAcquireMediaLane('merge'), true);

    const claimed = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(claimed?.taskId, taskId, 'merge 占用不得挡住 download 认领');
    const after = taskRow(taskId);
    assert.equal(after?.attempts, 1, 'download 正常认领（attempts +1）');
    assert.equal(after?.state, 'needs_review');
    assert.deepEqual(
      mediaLaneState(),
      { download: false, merge: true },
      'download 处理完成后只释放自己的车道，merge 占用保持不变',
    );

    releaseMediaLane('merge');
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });
  } finally {
    resetMediaLaneForTests();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. runMergeTick：独立车道语义                                       */
/* ------------------------------------------------------------------ */

test('runMergeTick：download 车道被占用时仍进入合并（dummy 段走到 processUnit 失败），不返回 busy', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    addDummySegment(scene, 1);
    addDummySegment(scene, 2);

    assert.equal(tryAcquireMediaLane('download'), true);
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: true, outcome: 'failed' },
      'download 占用时 merge 必须照常进场，而不是 busy',
    );
    assert.equal(result.episodeId, scene.episodeId);
    const job = mergeJob(scene);
    assert.equal(job?.state, 'failed', '进入合并后正常记账失败状态');
    assert.equal(job?.attempts, 1, '进入合并后正常记账 attempts=1（输入文件不存在所以失败）');
    assert.ok(job?.last_error, '失败必须记录 last_error');
    assert.deepEqual(
      mediaLaneState(),
      { download: true, merge: false },
      '合并失败后只释放 merge 车道，download 车道仍保持占用',
    );
    assert.ok(mediaEventCount() >= 1, '进入合并后的失败必须记媒体事件');

    releaseMediaLane('download');
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

test('runMergeTick：download 占用下真实合并成功（ffmpeg 两段），download 车道保持占用直到手动释放', { skip: SKIP }, async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    await addRealSegment(scene, 1);
    await addRealSegment(scene, 2);

    assert.equal(tryAcquireMediaLane('download'), true);
    const merged = await runMergeTick();
    assert.equal(merged.outcome, 'merged', JSON.stringify(merged));
    assert.equal(merged.episodeId, scene.episodeId);

    const rows = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM media_files WHERE episode_id = ?',
      scene.episodeId,
    );
    assert.equal(Number(rows?.n ?? 0), 1, '两段应合并为一行');
    assert.equal(mergeJob(scene)?.state, 'done');
    assert.deepEqual(
      mediaLaneState(),
      { download: true, merge: false },
      '合并释放 merge 车道，download 车道仍保持占用',
    );

    releaseMediaLane('download');
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

test('runMergeTick：merge 车道已被占时返回 busy，job 仍 pending/attempts=0、不写事件', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    addDummySegment(scene, 1);
    addDummySegment(scene, 2);

    assert.equal(tryAcquireMediaLane('merge'), true);
    const busy = await runMergeTick();
    assert.deepEqual(
      { processed: busy.processed, outcome: busy.outcome },
      { processed: false, outcome: 'busy' },
    );
    assert.deepEqual(
      mergeJob(scene),
      { state: 'pending', attempts: 0, last_error: null },
      'busy 不得标记 running、不得消耗 attempts',
    );
    assert.equal(mediaEventCount(), 0, 'busy 不写媒体事件');
    assert.deepEqual(
      mediaLaneState(),
      { download: false, merge: true },
      '抢不到 merge 车道不得释放已有占用',
    );

    releaseMediaLane('merge');
    const next = await runMergeTick();
    assert.deepEqual(
      { processed: next.processed, outcome: next.outcome },
      { processed: true, outcome: 'failed' },
      '释放 merge 车道后下一个 tick 正常进入合并（dummy 段失败）',
    );
    assert.equal(mergeJob(scene)?.attempts, 1);
    assert.deepEqual(mediaLaneState(), { download: false, merge: false });
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 回归：disabled / maintenance / 无候选                             */
/* ------------------------------------------------------------------ */

test('回归：无候选时 idle，不碰任何车道', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    assert.equal(tryAcquireMediaLane('download'), true);
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'idle' },
    );
    assert.deepEqual(
      mediaLaneState(),
      { download: true, merge: false },
      'idle 不碰车道（download 占用保留、merge 未被占用）',
    );
    assert.equal(mediaEventCount(), 0);
    releaseMediaLane('download');
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

test('回归：MEDIA_MERGE_ENABLED=0 行为不变（disabled，不碰车道、不建 job）', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  const previous = process.env.MEDIA_MERGE_ENABLED;
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    addDummySegment(scene, 1);
    addDummySegment(scene, 2);

    process.env.MEDIA_MERGE_ENABLED = '0';
    assert.equal(tryAcquireMediaLane('download'), true);
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'disabled' },
    );
    assert.equal(mergeJob(scene), undefined, 'disabled 不创建合并 job');
    assert.deepEqual(mediaLaneState(), { download: true, merge: false }, 'disabled 不碰车道');
    assert.equal(mediaEventCount(), 0);
    releaseMediaLane('download');
  } finally {
    if (previous === undefined) delete process.env.MEDIA_MERGE_ENABLED;
    else process.env.MEDIA_MERGE_ENABLED = previous;
    resetMediaLaneForTests();
    await scene.close();
  }
});

test('回归：维护态行为不变（maintenance，不碰车道、不建 job）', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    addDummySegment(scene, 1);
    addDummySegment(scene, 2);

    setMaintenance(true);
    assert.equal(tryAcquireMediaLane('download'), true);
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'maintenance' },
    );
    assert.equal(mergeJob(scene), undefined, '维护态不创建合并 job');
    assert.deepEqual(mediaLaneState(), { download: true, merge: false }, '维护态不碰车道');
    assert.equal(mediaEventCount(), 0);
    releaseMediaLane('download');
  } finally {
    setMaintenance(false);
    resetMediaLaneForTests();
    await scene.close();
  }
});
