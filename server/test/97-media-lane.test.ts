/**
 * 切片 H3：媒体车道（docs/implementation/media-lane-plan.md §4）。
 *
 * 2026-11-12《后会友期》期下 seg1 下载与期上 7.15 GB 合并同时开始，下载流读取
 * 65s 无响应。本用例钉住车道的四组契约：
 *
 *  1. 纯状态机：download/merge 互斥、merge 请求挡住 download、release 不越权、
 *     reset 清空；
 *  2. `claimAndProcessOne`：车道被 merge 占用时本轮不认领；释放后下一次正常
 *     认领（ESM 命名空间导出只读，无法 monkey-patch `claimNextTask`，因此用
 *     认领本应产生的 DB 副作用——state/attempts/lease_owner/task_attempts——
 *     作为“未被调用”的等价证据）；
 *  3. `runMergeTick`：车道被 download 占用时返回 `busy`，job 仍 pending、
 *     attempts 不变、不写事件；释放后下一个 tick 进入合并；
 *  4. 回归：`MEDIA_MERGE_ENABLED=0`、维护态、无候选时行为不变。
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
  clearMergeRequest,
  mediaLaneState,
  releaseMediaLane,
  requestMergeLane,
  resetMediaLaneForTests,
  tryAcquireMediaLane,
} from '../src/services/media-lane.ts';
import { runMergeTick } from '../src/services/media-merge.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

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
  const subscriptionId = Number(
    run(
      `INSERT INTO subscriptions
         (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
          timezone, enabled, rule_version, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, ?, ?)`,
      dramaId,
      sourceId,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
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
 * 只登记媒体行、不生成真实文件：足以让 `runMergeTick` 走到 due 作业与车道
 * 闸门；真正合并会在探测输入时失败，正好用来验证“释放后确实进入了工作”。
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

test('车道纯状态机：download/merge 互斥、merge 请求挡住 download、release 不越权、reset 清空', () => {
  resetMediaLaneForTests();
  try {
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });

    assert.equal(tryAcquireMediaLane('download'), true);
    assert.equal(tryAcquireMediaLane('merge'), false, 'download 占用时 merge 必须失败');
    assert.equal(tryAcquireMediaLane('download'), false, '同一车道不可重复占用');

    releaseMediaLane('merge');
    assert.deepEqual(
      mediaLaneState(),
      { owner: 'download', mergeRequested: false },
      '错误 lane 的 release 不得清掉别人的 owner',
    );

    releaseMediaLane('download');
    assert.equal(mediaLaneState().owner, null);

    requestMergeLane();
    assert.equal(tryAcquireMediaLane('download'), false, 'merge 请求期间的 download 必须失败');
    assert.equal(tryAcquireMediaLane('merge'), true, 'merge 空闲时可以进场');
    assert.equal(mediaLaneState().mergeRequested, false, 'merge 进场后撤销自己的请求');
    assert.equal(mediaLaneState().owner, 'merge');

    releaseMediaLane('download');
    assert.equal(mediaLaneState().owner, 'merge', '不同 lane 的 release 无效');
    releaseMediaLane('merge');
    releaseMediaLane('merge');
    releaseMediaLane('download');
    assert.equal(mediaLaneState().owner, null, '重复 release 是幂等的');

    requestMergeLane();
    resetMediaLaneForTests();
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });
  } finally {
    resetMediaLaneForTests();
  }
});

/* ------------------------------------------------------------------ */
/* 2. claimAndProcessOne：拿不到车道就不认领                            */
/* ------------------------------------------------------------------ */

test('claimAndProcessOne：车道被 merge 占用时不认领（无 state/attempts/租约副作用），释放后正常认领', async () => {
  resetMediaLaneForTests();
  const t = await createTestApp();
  try {
    const taskId = insertQueuedTask('media-lane-gate-merge');
    assert.equal(tryAcquireMediaLane('merge'), true);

    const blocked = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(blocked, null, '车道被占时必须返回 null');
    assert.deepEqual(taskRow(taskId), { state: 'queued', attempts: 0, lease_owner: null });
    assert.equal(attemptCount(taskId), 0, 'claimNextTask 的副作用（attempts 行）不得出现');

    releaseMediaLane('merge');
    const claimed = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(claimed?.taskId, taskId);
    const after = taskRow(taskId);
    assert.equal(after?.attempts, 1, '释放后必须真的认领（attempts +1）');
    assert.equal(after?.state, 'needs_review', '无候选的任务在本用例里直接进入待核对');
    assert.equal(mediaLaneState().owner, null, '处理完成后车道必须释放');
  } finally {
    resetMediaLaneForTests();
    await t.close();
  }
});

test('claimAndProcessOne：merge 请求挡住 download claim，撤销后恢复认领', async () => {
  resetMediaLaneForTests();
  const t = await createTestApp();
  try {
    const taskId = insertQueuedTask('media-lane-gate-request');
    requestMergeLane();
    assert.equal(await claimAndProcessOne({ owner: 'media-lane-owner' }), null);
    assert.deepEqual(taskRow(taskId), { state: 'queued', attempts: 0, lease_owner: null });

    clearMergeRequest();
    const claimed = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(claimed?.taskId, taskId);
    assert.equal(taskRow(taskId)?.attempts, 1);
    assert.equal(mediaLaneState().owner, null);
  } finally {
    resetMediaLaneForTests();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. runMergeTick：download 占用 → busy，不耗 attempts、不写事件       */
/* ------------------------------------------------------------------ */

test('runMergeTick：download 占用返回 busy，job 仍 pending/attempts=0；释放后进入合并', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    addDummySegment(scene, 1);
    addDummySegment(scene, 2);

    assert.equal(tryAcquireMediaLane('download'), true);
    const busy = await runMergeTick();
    assert.deepEqual(
      { processed: busy.processed, outcome: busy.outcome },
      { processed: false, outcome: 'busy' },
    );
    assert.deepEqual(mediaLaneState(), { owner: 'download', mergeRequested: true });
    assert.deepEqual(
      mergeJob(scene),
      { state: 'pending', attempts: 0, last_error: null },
      'busy 不得标记 running、不得消耗 attempts',
    );
    assert.equal(mediaEventCount(), 0, 'busy 不写媒体事件');

    // busy 期间 merge 请求必须挡住 download：新任务保持 queued。
    const taskId = insertQueuedTask('media-lane-busy-download');
    assert.equal(await claimAndProcessOne({ owner: 'media-lane-owner' }), null);
    assert.deepEqual(taskRow(taskId), { state: 'queued', attempts: 0, lease_owner: null });

    releaseMediaLane('download');
    const next = await runMergeTick();
    // 输入文件不存在 → 明确进入 processUnit 后失败；证明车道已放行且 finally 释放。
    assert.equal(next.outcome, 'failed', JSON.stringify(next));
    const job = mergeJob(scene);
    assert.equal(job?.state, 'failed');
    assert.equal(job?.attempts, 1, '放行后 merge 正常记账 attempts');
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });

    // 车道清空后下载恢复，不会永久饥饿。
    const claimed = await claimAndProcessOne({ owner: 'media-lane-owner' });
    assert.equal(claimed?.taskId, taskId);
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

test('runMergeTick：download 释放后真实合并成功（ffmpeg 两段）', { skip: SKIP }, async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    addCandidate(scene, 1);
    addCandidate(scene, 2);
    await addRealSegment(scene, 1);
    await addRealSegment(scene, 2);

    assert.equal(tryAcquireMediaLane('download'), true);
    const busy = await runMergeTick();
    assert.equal(busy.outcome, 'busy', JSON.stringify(busy));
    assert.deepEqual(mediaLaneState().owner, 'download');
    assert.equal(mergeJob(scene)?.state, 'pending');
    assert.equal(mergeJob(scene)?.attempts, 0);

    releaseMediaLane('download');
    const merged = await runMergeTick();
    assert.equal(merged.outcome, 'merged', JSON.stringify(merged));
    assert.equal(merged.episodeId, scene.episodeId);

    const rows = get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM media_files WHERE episode_id = ?',
      scene.episodeId,
    );
    assert.equal(Number(rows?.n ?? 0), 1, '两段应合并为一行');
    assert.equal(mergeJob(scene)?.state, 'done');
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });
  } finally {
    resetMediaLaneForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 回归：disabled / maintenance / 无候选                             */
/* ------------------------------------------------------------------ */

test('回归：无候选时 idle 并撤销 merge 请求（下载不会被永久挡住）', async () => {
  resetMediaLaneForTests();
  const scene = await createScene();
  try {
    requestMergeLane();
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'idle' },
    );
    assert.equal(mediaLaneState().mergeRequested, false, '无待合并工作时必须撤销请求');
    assert.equal(mediaEventCount(), 0);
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
    const result = await runMergeTick();
    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'disabled' },
    );
    assert.equal(mergeJob(scene), undefined, 'disabled 不创建合并 job');
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });
    assert.equal(mediaEventCount(), 0);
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
    const result = await runMergeTick();    assert.deepEqual(
      { processed: result.processed, outcome: result.outcome },
      { processed: false, outcome: 'maintenance' },
    );
    assert.equal(mergeJob(scene), undefined, '维护态不创建合并 job');
    assert.deepEqual(mediaLaneState(), { owner: null, mergeRequested: false });
    assert.equal(mediaEventCount(), 0);
  } finally {
    setMaintenance(false);
    resetMediaLaneForTests();
    await scene.close();
  }
});
