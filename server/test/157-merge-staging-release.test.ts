/**
 * 157 — 多段综艺「合并完成后才进资源目录」(merge staging before release).
 *
 * Contract: 需要合并的多段综艺分段留在 downloadsDir 的 `.merge-staging`（媒体行
 * 路径为 `@staging/<target>`），合并 worker 的 ffmpeg 工作区也在 downloadsDir，
 * 校验通过后才把 canonical 发布到 mediaDir；失败/未完成时资源目录不得出现该期
 * 分段或半成品，用户可见读取也不得看到 staged 行。
 *
 * Covers:
 *  1. 两段日期综艺下载/归档：全部 staged、mediaDir 为空、任务 completed、units/
 *     coverage 仍算已齐（不重排任务）、用户读取全部隐藏；
 *  2. runMergeTick 成功：ffmpeg 参数中的 list / 临时输出只在 downloadsDir 工作区，
 *     合并期间 mediaDir 为空，成功后 canonical + 单一 merged 行、分段清理；
 *  3. 合并失败（ffmpeg 非零退出）：mediaDir 无 canonical/半成品，staged 分段与行
 *     保留、job failed 退避，修复后可重试成功；
 *  4. mediaDir 暂不可用：下载归档仍进暂存，合并发布失败且不创建本地目录，恢复后成功；
 *  5. 单段综艺 / TV 回归直接归档到 mediaDir；
 *  6. 暂存判定覆盖 date / 期号两种命名，单段综艺 / TV 不暂存；
 *  7. legacy（mediaDir 分段/合并行）+ 新 staged 分段 append 混合成功；
 *  8. `@staging/../` 逃逸被拒；deleteDrama(deleteFiles) 删除 staged 文件；
 *  9. 暂存 intent / published / adopt 恢复补写 `@staging/...` 行，sync 不误标 missing；
 * 10. QQ 状态「最近入库」过滤 staged 行，合并完成后出现。
 *
 * Run: node --test --test-concurrency=1 server/test/157-merge-staging-release.test.ts
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin } from '../src/auth/store.ts';
import { all, get, run } from '../src/db/index.ts';
import { nowIso, pathExists, sha256File } from '../src/lib/util.ts';
import { STAGED_MEDIA_PREFIX } from '../src/lib/media.ts';
import {
  buildMediaRelativePath,
  resolveMediaAbsolutePath,
  shouldStageBeforeMerge,
} from '../src/services/archive.ts';
import {
  adoptPublishedTarget,
  createArchiveIntent,
  finalizePublishedOperation,
  getArchiveOperation,
  publishArchiveOperation,
  resolveArchiveIntent,
  toMediaRelativePath,
} from '../src/services/publication.ts';
import { createTask, getTaskRow, startAttempt, type TaskRow } from '../src/services/task-queue.ts';
import { claimAndProcessOne, ensureEpisode, type DramaRow } from '../src/services/download.ts';
import { scanSubscriptionNow, type SubscriptionRow } from '../src/services/scheduler.ts';
import {
  computeDramaCoverage,
  deleteDrama,
  listEpisodes,
  replaceSubscriptionKeywords,
} from '../src/services/catalog.ts';
import { buildLibraryGroups, getTaskMediaFile } from '../src/services/media-file-read.ts';
import { runMergeTick } from '../src/services/media-merge.ts';
import { progressOf } from '../src/services/drama-progress.ts';
import { buildDailyAdditions, buildDailySummary } from '../src/services/daily-report.ts';
import { completeEpisodes, dateEpisodeKey } from '../src/services/units.ts';
import { missingUnits } from '../src/services/queueing.ts';
import { updateSettings } from '../src/services/settings.ts';
import { promoteWaitingTasks, syncMediaFileStates } from '../src/services/reconcile.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
} from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import {
  createTestApp,
  listFileFacts,
  makeMp4,
  seedSubscription,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const TITLE = '后会友期';
const YEAR = 2026;
const QUALITY = '2160p';
const AIR_DATE = '2026-11-05';
const PART_DOWN = 2;
const PASSWORD = 'test-password-123';

const FFMPEG_BIN = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
const HAS_FFMPEG = spawnSync(FFMPEG_BIN, ['-version'], { stdio: 'ignore' }).status === 0;
const SKIP_FFMPEG = HAS_FFMPEG ? false : `ffmpeg 不可用（${FFMPEG_BIN}）`;

/* ------------------------------------------------------------------ */
/* fixtures / helpers                                                 */
/* ------------------------------------------------------------------ */

interface SceneMessage {
  key: string;
  text: string;
  fileName: string;
  /** Optional real media bytes (merge tests need a playable MP4, not the ftyp stub). */
  content?: Buffer;
}

/** 2026-11-05 下 两段形态（与 68-variety-segment-pipeline 同源）。 */
const SEG_DOWN_1: SceneMessage = {
  key: 'stage-down-1',
  text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
  fileName: '后2026_11_05_第4期（下）_4K_00_00_00_000_00_24_52_808_seg1.mp4',
};
const SEG_DOWN_2: SceneMessage = {
  key: 'stage-down-2',
  text: '',
  fileName: '后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg2.mp4',
};
/** 2026-11-05 上 单段形态。 */
const SINGLE_UP: SceneMessage = {
  key: 'stage-single-up',
  text: '《后会友期》20261105期上 #4K #后会友期 #综艺',
  fileName: '后2026_11_05_第4期（上）_4K_seg1.mp4',
};
const TV_SEGMENT: SceneMessage = {
  key: 'stage-tv-5',
  text: '某剧 第5集 2160p',
  fileName: '某剧.S01E05.seg1.mp4',
};

interface StageScene {
  t: TestApp;
  mediaDir: string;
  dramaId: number;
  subscriptionId: number;
  sourceId: number;
  close(): Promise<void>;
}

let channelSequence = 0;

async function createStageScene(
  messages: SceneMessage[],
  options: {
    title?: string;
    year?: number | null;
    mediaType?: 'variety' | 'tv';
    telegram?: boolean;
  } = {},
): Promise<StageScene> {
  const title = options.title ?? TITLE;
  // No `initialized`: setup would pin mediaIdentityLabel to the default media dir,
  // making our custom mediaDir fail the identity probe. Admin + login keeps API
  // reads working without that side effect.
  const t = await createTestApp({ telegramReady: options.telegram !== false });
  const mediaDir = path.join(t.dataDir, 'staging-media');
  await mkdir(mediaDir, { recursive: true });
  updateSettings({ mediaDir, minDownloadSizeMb: 0 });
  const stamp = nowIso();
  createAdmin('admin', PASSWORD);
  channelSequence += 1;
  const channelKey = `merge-stage-channel-${channelSequence}`;
  if (messages.length > 0) {
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey, title: '分段中转测试频道', username: `@stage${channelSequence}` }],
      messages: {
        [channelKey]: messages.map((message) => ({
          messageKey: message.key,
          text: message.text,
          attachments: [
            {
              attachmentKey: `${message.key}-att`,
              fileName: message.fileName,
              content: message.content ?? makeMp4({ paddingBytes: 4096 }),
            },
          ],
        })),
      },
    });
  }
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
      channelKey,
      '分段中转测试频道',
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const dramaId = Number(
    run(
      `INSERT INTO dramas
         (title, year, total_episodes, aired_episodes, status, media_type, variety_format,
          created_at, updated_at)
       VALUES (?, ?, NULL, NULL, 'watching', ?, NULL, ?, ?)`,
      title,
      options.year === undefined ? YEAR : options.year,
      options.mediaType ?? 'variety',
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const subscriptionId = seedSubscription({ dramaId, sourceId, at: stamp });
  replaceSubscriptionKeywords(subscriptionId, 'include', [title]);
  const login = await t.client.login('admin', PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { t, mediaDir, dramaId, subscriptionId, sourceId, close: () => t.close() };
}

async function withoutInitialCatchup<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.INITIAL_CATCHUP_PAGES;
  process.env.INITIAL_CATCHUP_PAGES = '0';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.INITIAL_CATCHUP_PAGES;
    else process.env.INITIAL_CATCHUP_PAGES = previous;
  }
}

async function queueFromScan(scene: StageScene, expectedTasks: number): Promise<void> {
  const result = await withoutInitialCatchup(() =>
    scanSubscriptionNow(scene.subscriptionId, { queueMissing: true, fromLatest: true }),
  );
  assert.equal(result.tasksCreated, expectedTasks, JSON.stringify(result));
}

async function processAllQueued(): Promise<number> {
  let processed = 0;
  for (let index = 0; index < 12; index += 1) {
    const summary = await claimAndProcessOne({ owner: 'merge-staging-test-owner' });
    if (!summary) break;
    assert.equal(summary.finalState, 'completed', JSON.stringify(summary));
    processed += 1;
  }
  return processed;
}

function dateRelativePath(airDate: string, part: number, segment = 1): string {
  return buildMediaRelativePath({
    title: TITLE,
    year: YEAR,
    season: 1,
    episode: 0,
    quality: QUALITY,
    airDate,
    part,
    segment: segment,
  });
}

/** 首次合并产物的 canonical 路径：date 型综艺不带清晰度标签。 */
function mergedDateRelativePath(airDate: string, part: number): string {
  return buildMediaRelativePath({
    title: TITLE,
    year: YEAR,
    season: 1,
    episode: 0,
    quality: QUALITY,
    airDate,
    part,
    segment: 1,
    omitQuality: true,
  });
}

function episodeRelativePath(segment: number): string {
  return buildMediaRelativePath({
    title: TITLE,
    year: YEAR,
    season: 1,
    episode: 1,
    quality: QUALITY,
    segment,
  });
}

/** 首次合并产物的 canonical 路径：episode 型综艺不带清晰度标签。 */
function mergedEpisodeRelativePath(): string {
  return buildMediaRelativePath({
    title: TITLE,
    year: YEAR,
    season: 1,
    episode: 1,
    quality: QUALITY,
    segment: 1,
    omitQuality: true,
  });
}

interface MediaRowView {
  id: number;
  path: string;
  segment_index: number | null;
  merged_at: string | null;
  merged_segment_count: number | null;
  verify_state: string;
  size_bytes: number;
  sha256: string;
  task_id: number | null;
  duration_seconds: number | null;
}

function episodeMediaRows(episodeId: number): MediaRowView[] {
  return all<MediaRowView>(
    `SELECT id, path, segment_index, merged_at, merged_segment_count, verify_state,
            size_bytes, sha256, task_id, duration_seconds
       FROM media_files WHERE episode_id = ? ORDER BY id ASC`,
    episodeId,
  );
}

interface TaskView {
  id: number;
  state: string;
  target_path: string;
  segment_index: number | null;
}

function taskViews(dramaId: number): TaskView[] {
  return all<TaskView>(
    `SELECT id, state, target_path, segment_index
       FROM download_tasks WHERE drama_id = ? ORDER BY id ASC`,
    dramaId,
  );
}

function episodeIdForDate(scene: StageScene, airDate: string, part: number): number {
  const episodeKey = dateEpisodeKey(airDate, part);
  const row = get<{ id: number }>(
    'SELECT id FROM episodes WHERE drama_id = ? AND episode_number = ?',
    scene.dramaId,
    episodeKey,
  );
  assert.ok(row, 'episode row must exist');
  return row.id;
}

function sha256Of(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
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

const clipCache = new Map<string, Buffer>();

/** A real, ffprobe-able 1s MP4 clip (same codec/size for every fixture). */
function clipContent(key = 'clip'): Buffer {
  const cached = clipCache.get(key);
  if (cached) return cached;
  const dir = mkdtempSync(path.join(tmpdir(), 'merge-stage-clip-'));
  try {
    const target = path.join(dir, `${key}.mp4`);
    makeClip(target);
    const buffer = readFileSync(target);
    clipCache.set(key, buffer);
    return buffer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mergeMessages(): SceneMessage[] {
  const content = clipContent('merge-down');
  return [
    { ...SEG_DOWN_1, content },
    { ...SEG_DOWN_2, content },
  ];
}

/* ------------------------------------------------------------------ */
/* 1. 下载/归档全部分段进暂存，用户不可见，内部仍然齐全                 */
/* ------------------------------------------------------------------ */

test('多段综艺下载/归档：分段留在下载中转暂存、资源目录为空、用户读取隐藏、units/coverage 仍已齐', async () => {
  const scene = await createStageScene([SEG_DOWN_1, SEG_DOWN_2]);
  try {
    await queueFromScan(scene, 2);
    assert.equal(await processAllQueued(), 2);

    const episodeKey = dateEpisodeKey(AIR_DATE, PART_DOWN);
    const episodeId = episodeIdForDate(scene, AIR_DATE, PART_DOWN);
    const tasks = taskViews(scene.dramaId);
    assert.equal(tasks.length, 2);
    assert.deepEqual(
      tasks.map((task) => task.state),
      ['completed', 'completed'],
    );
    assert.deepEqual(
      tasks.map((task) => task.segment_index).sort((a, b) => Number(a) - Number(b)),
      [1, 2],
    );
    for (const task of tasks) {
      assert.equal(
        task.target_path,
        dateRelativePath(AIR_DATE, PART_DOWN, task.segment_index ?? 1),
        '任务 target_path 保持规范媒体相对路径不变',
      );
    }

    const rows = episodeMediaRows(episodeId);
    assert.equal(rows.length, 2, JSON.stringify(rows));
    const stagedRoot = path.resolve(scene.t.downloadsDir, '.merge-staging');
    for (const row of rows) {
      const task = tasks.find((candidate) => candidate.segment_index === row.segment_index);
      assert.ok(task, `segment ${row.segment_index} task`);
      assert.equal(row.path, `${STAGED_MEDIA_PREFIX}${task.target_path}`);
      assert.equal(row.verify_state, 'verified');
      assert.equal(row.merged_at, null);
      const absolute = resolveMediaAbsolutePath(row.path);
      assert.ok(absolute.startsWith(`${stagedRoot}${path.sep}`), absolute);
      assert.equal(await pathExists(absolute), true, '暂存分段文件必须存在');
      assert.equal((await stat(absolute)).size, row.size_bytes);
      assert.equal(await sha256File(absolute), row.sha256);
      assert.equal(
        await pathExists(path.join(scene.t.downloadsDir, `task-${task.id}`)),
        false,
        '任务 attempt 暂存必须在归档后清理',
      );
    }

    assert.deepEqual(await listFileFacts(scene.mediaDir), [], '资源目录不得出现该期分段/半成品');
    assert.equal(await pathExists(path.join(scene.mediaDir, `${TITLE} (${YEAR})`)), false);

    // 内部可用性：staged 行仍计入 usable，coverage/units 认为该期已齐，重扫不重排
    assert.equal(completeEpisodes(scene.dramaId, 1).has(episodeKey), true);
    assert.equal(computeDramaCoverage(scene.dramaId).have, 1);
    const subscription = get<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE id = ?',
      scene.subscriptionId,
    );
    const drama = get<DramaRow>('SELECT * FROM dramas WHERE id = ?', scene.dramaId);
    assert.ok(subscription && drama);
    assert.deepEqual(missingUnits(subscription, drama, 0), []);
    const rescanned = await withoutInitialCatchup(() =>
      scanSubscriptionNow(scene.subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(rescanned.tasksCreated, 0, '已齐的分段不得重新建任务');
    assert.equal(taskViews(scene.dramaId).length, 2);

    // 用户可见读取必须过滤 staged 行
    assert.deepEqual(buildLibraryGroups(), []);
    assert.deepEqual(buildLibraryGroups(scene.dramaId), []);
    for (const task of tasks) assert.equal(getTaskMediaFile(task.id), null);
    const episodes = listEpisodes(scene.dramaId);
    assert.ok(episodes.length > 0);
    assert.ok(episodes.every((episode) => !episode.hasMedia && episode.mediaFileId === null));
    for (const availability of ['usable', 'all'] as const) {
      const progress = progressOf([scene.dramaId], { availability }).get(scene.dramaId);
      assert.equal(progress?.have, 0, `progressOf(${availability}) 必须隐藏 staged`);
      assert.equal(progress?.latest, null);
    }
    assert.deepEqual(buildDailyAdditions('2000-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z'), []);
    const daily = buildDailySummary(new Date());
    assert.equal(daily.addedEpisodes, 0);
    assert.deepEqual(daily.additions, []);
    const home = await scene.t.client.get('/api/home/summary');
    assert.equal(home.status, 200, JSON.stringify(home.body));
    assert.equal((home.body as { completedToday: number }).completedToday, 0);
    const detail = await scene.t.client.get(`/api/tasks/${tasks[0]!.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal((detail.body as { mediaFile: unknown }).mediaFile, null);
    assert.equal((detail.body as { task: { state: string } }).task.state, 'completed');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. 合并成功：工作区在 downloadsDir，校验后 canonical 进 mediaDir     */
/* ------------------------------------------------------------------ */

test(
  '合并成功：ffmpeg list/临时输出只在下载中转工作区，合并期间 mediaDir 为空，完成后仅 canonical 合并行',
  { skip: SKIP_FFMPEG },
  async () => {
    const scene = await createStageScene(mergeMessages());
    try {
      await queueFromScan(scene, 2);
      assert.equal(await processAllQueued(), 2);
      const episodeId = episodeIdForDate(scene, AIR_DATE, PART_DOWN);
      const tasks = taskViews(scene.dramaId);
      const stagedFiles = episodeMediaRows(episodeId).map((row) => resolveMediaAbsolutePath(row.path));

      const realFfmpeg = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
      const logFile = path.join(scene.t.dataDir, 'ffmpeg-wrapper.log');
      const wrapper = path.join(scene.t.dataDir, 'ffmpeg-wrapper.sh');
      await writeFile(
        wrapper,
        [
          '#!/bin/sh',
          `LOG="${logFile}"`,
          'for a in "$@"; do printf "ARG=%s\\n" "$a" >> "$LOG"; done',
          `printf 'MEDIA_BEGIN\\n' >> "$LOG"`,
          `find "${scene.mediaDir}" -mindepth 1 >> "$LOG" 2>/dev/null || true`,
          `printf 'MEDIA_END\\n' >> "$LOG"`,
          `exec "${realFfmpeg}" "$@"`,
          '',
        ].join('\n'),
        'utf8',
      );
      await chmod(wrapper, 0o755);
      const previousFfmpeg = process.env.FFMPEG_PATH;
      process.env.FFMPEG_PATH = wrapper;
      try {
        const result = await runMergeTick();
        assert.equal(result.processed, true, JSON.stringify(result));
        assert.equal(result.outcome, 'merged', JSON.stringify(result));
        assert.equal(result.episodeId, episodeId);
      } finally {
        if (previousFfmpeg === undefined) delete process.env.FFMPEG_PATH;
        else process.env.FFMPEG_PATH = previousFfmpeg;
      }

      const log = await readFile(logFile, 'utf8');
      const args = log
        .split('\n')
        .filter((line) => line.startsWith('ARG='))
        .map((line) => line.slice(4));
      const workDir = path.join(scene.t.downloadsDir, '.merge-staging', '.work');
      assert.ok(
        args.some((arg) => arg.startsWith(workDir) && arg.endsWith('.txt')),
        `concat list 必须在下载中转工作区：${args.join('\n')}`,
      );
      assert.ok(
        args.some((arg) => arg.startsWith(workDir) && arg.endsWith('.mp4')),
        `ffmpeg 临时输出必须在下载中转工作区：${args.join('\n')}`,
      );
      assert.equal(
        args.some((arg) => arg.startsWith(path.join(scene.mediaDir, '.drama-merge'))),
        false,
        `mediaDir 不得出现 .drama-merge-*：${args.join('\n')}`,
      );
      assert.equal(
        args.some(
          (arg) => arg.startsWith(`${scene.mediaDir}${path.sep}`) && /\.(mp4|mkv|webm|mov)$/i.test(arg),
        ),
        false,
        `ffmpeg 不得直接写媒体目录文件：${args.join('\n')}`,
      );
      const sections = log
        .split('MEDIA_BEGIN\n')
        .slice(1)
        .map((part) => part.split('MEDIA_END')[0]!.trim());
      assert.ok(sections.length >= 1, 'wrapper 应至少记录一次 ffmpeg 调用的资源目录快照');
      for (const section of sections) {
        assert.equal(section, '', `ffmpeg 合并期间资源目录必须没有任何文件/目录：${section}`);
      }

      const canonicalRelative = mergedDateRelativePath(AIR_DATE, PART_DOWN);
      const canonicalAbs = resolveMediaAbsolutePath(canonicalRelative);
      const facts = await listFileFacts(scene.mediaDir);
      assert.deepEqual(
        facts.map((fact) => fact.relativePath),
        [canonicalRelative],
        '合并完成后资源目录只应出现 canonical 合并文件',
      );
      assert.ok((await stat(canonicalAbs)).size > 0);

      const rows = episodeMediaRows(episodeId);
      assert.equal(rows.length, 1, JSON.stringify(rows));
      const merged = rows[0]!;
      assert.equal(merged.path, canonicalRelative);
      assert.equal(merged.path.startsWith(STAGED_MEDIA_PREFIX), false);
      assert.equal(merged.segment_index, null);
      assert.ok(merged.merged_at);
      assert.equal(merged.merged_segment_count, 2);
      assert.equal(merged.task_id, null);
      assert.equal(merged.size_bytes, facts[0]!.size);
      assert.equal(merged.sha256, facts[0]!.sha256);
      assert.ok((merged.duration_seconds ?? 0) > 0);

      for (const stagedFile of stagedFiles) {
        assert.equal(await pathExists(stagedFile), false, '已合并的 staged 分段文件必须清理');
      }
      const stagedRoot = path.join(scene.t.downloadsDir, '.merge-staging');
      assert.deepEqual(
        await listFileFacts(stagedRoot),
        [],
        '暂存分段与 ffmpeg 工作临时文件（temp/list）都必须清理',
      );
      const mediaEntries = (await readdir(scene.mediaDir, { recursive: true })).map(String);
      assert.ok(
        !mediaEntries.some((entry) => entry.includes('.drama-')),
        `mediaDir 不得残留隐藏临时文件：${mediaEntries.join(',')}`,
      );

      const library = buildLibraryGroups(scene.dramaId);
      assert.equal(library.length, 1, JSON.stringify(library));
      const libraryEpisodes = library[0]?.seasons[0]?.episodes ?? [];
      assert.equal(libraryEpisodes.length, 1);
      assert.equal(libraryEpisodes[0]?.mediaFiles.length, 1);
      assert.equal(libraryEpisodes[0]?.mediaFiles[0]?.path, canonicalRelative);
      for (const task of tasks) assert.equal(getTaskMediaFile(task.id), null);
      const home = await scene.t.client.get('/api/home/summary');
      assert.equal(home.status, 200);
      assert.equal((home.body as { completedToday: number }).completedToday, 1);
    } finally {
      await scene.close();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 3. 合并失败：无半成品、分段保留、可重试                              */
/* ------------------------------------------------------------------ */

test(
  '合并失败：资源目录无 canonical/半成品，staged 分段与行保留、job failed 可重试，修复后成功',
  { skip: SKIP_FFMPEG },
  async () => {
    const scene = await createStageScene(mergeMessages());
    try {
      await queueFromScan(scene, 2);
      assert.equal(await processAllQueued(), 2);
      const episodeId = episodeIdForDate(scene, AIR_DATE, PART_DOWN);
      const before = episodeMediaRows(episodeId);
      assert.equal(before.length, 2);

      const failScript = path.join(scene.t.dataDir, 'ffmpeg-fail.sh');
      await writeFile(failScript, '#!/bin/sh\necho "simulated ffmpeg failure" >&2\nexit 1\n', 'utf8');
      await chmod(failScript, 0o755);
      const previousFfmpeg = process.env.FFMPEG_PATH;
      process.env.FFMPEG_PATH = failScript;
      let failedResult;
      try {
        failedResult = await runMergeTick();
      } finally {
        if (previousFfmpeg === undefined) delete process.env.FFMPEG_PATH;
        else process.env.FFMPEG_PATH = previousFfmpeg;
      }
      assert.equal(failedResult.processed, true, JSON.stringify(failedResult));
      assert.equal(failedResult.outcome, 'failed', JSON.stringify(failedResult));

      assert.deepEqual(await listFileFacts(scene.mediaDir), [], '失败合并不得留下 canonical 或半成品');
      assert.deepEqual(await readdir(scene.mediaDir), [], '资源目录不得创建该期目录/临时文件');
      const rowsAfterFailure = episodeMediaRows(episodeId);
      assert.equal(rowsAfterFailure.length, 2);
      for (const row of rowsAfterFailure) {
        assert.ok(row.path.startsWith(STAGED_MEDIA_PREFIX));
        assert.equal(row.verify_state, 'verified');
        assert.equal(await pathExists(resolveMediaAbsolutePath(row.path)), true, 'staged 分段文件必须保留');
      }
      const job = get<{ state: string; attempts: number; next_retry_at: string | null }>(
        'SELECT state, attempts, next_retry_at FROM media_merge_jobs WHERE episode_id = ?',
        episodeId,
      );
      assert.equal(job?.state, 'failed');
      assert.equal(job?.attempts, 1);
      assert.ok(job?.next_retry_at, '失败 job 必须带退避时间可重试');
      const leftoverWork = await listFileFacts(path.join(scene.t.downloadsDir, '.merge-staging'));
      assert.ok(
        leftoverWork.every((file) => !file.relativePath.includes('.drama-merge')),
        `失败后工作临时文件/list 必须清理：${leftoverWork.map((f) => f.relativePath).join(',')}`,
      );

      // 失败期间用户库仍隐藏
      assert.deepEqual(buildLibraryGroups(), []);
      const homeBefore = await scene.t.client.get('/api/home/summary');
      assert.equal((homeBefore.body as { completedToday: number }).completedToday, 0);

      // 修复（恢复真实 ffmpeg）并在退避时间后重试：成功
      const retry = await runMergeTick({ now: new Date(Date.now() + 2 * 60 * 60 * 1000) });
      assert.equal(retry.outcome, 'merged', JSON.stringify(retry));
      assert.deepEqual(
        (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
        [mergedDateRelativePath(AIR_DATE, PART_DOWN)],
      );
      assert.equal(episodeMediaRows(episodeId).length, 1);
    } finally {
      await scene.close();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 4. mediaDir 暂不可用：归档进暂存，发布才要求 mediaDir                 */
/* ------------------------------------------------------------------ */

test(
  'mediaDir 不可用：下载归档仍进暂存且不创建资源目录，合并发布失败，恢复后重试成功',
  { skip: SKIP_FFMPEG },
  async () => {
    const scene = await createStageScene(mergeMessages());
    try {
      await queueFromScan(scene, 2);
      const episodeId = episodeIdForDate(scene, AIR_DATE, PART_DOWN);
      // 资源目录暂时不可用（模拟挂载缺失）；归档预检只看 downloadsDir。
      await rm(scene.mediaDir, { recursive: true, force: true });
      assert.equal(await processAllQueued(), 2);
      assert.deepEqual(
        taskViews(scene.dramaId).map((task) => task.state),
        ['completed', 'completed'],
      );
      assert.equal(await pathExists(scene.mediaDir), false, '暂存归档不得创建缺失的资源目录');
      const rows = episodeMediaRows(episodeId);
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.path.startsWith(STAGED_MEDIA_PREFIX)));

      const blocked = await runMergeTick();
      assert.equal(blocked.processed, true, JSON.stringify(blocked));
      assert.equal(blocked.outcome, 'failed', JSON.stringify(blocked));
      assert.match(String(blocked.error), /媒体目录不可用/);
      assert.equal(await pathExists(scene.mediaDir), false, '合并失败不得本地回退创建资源目录');
      assert.equal(episodeMediaRows(episodeId).length, 2, '失败后 staged 分段行保留');

      await mkdir(scene.mediaDir, { recursive: true });
      const retry = await runMergeTick({ now: new Date(Date.now() + 2 * 60 * 60 * 1000) });
      assert.equal(retry.outcome, 'merged', JSON.stringify(retry));
      assert.deepEqual(
        (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
        [mergedDateRelativePath(AIR_DATE, PART_DOWN)],
      );
      assert.equal(episodeMediaRows(episodeId).length, 1);
    } finally {
      await scene.close();
    }
  },
);

test('staged waiting_storage 提升：只检查 downloadsDir 可用/空间，mediaDir 缺失也能恢复归档进暂存', async () => {
  const scene = await createStageScene([], { telegram: false });
  try {
    const stamp = nowIso();
    const episodeKey = dateEpisodeKey(AIR_DATE, PART_DOWN);
    const episode = ensureEpisode(scene.dramaId, 1, episodeKey, AIR_DATE, PART_DOWN);
    for (const segment of [1, 2]) {
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, air_date, part, segment_index, segment_base,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'matched', 'test', 'auto', 1, ?, ?, ?, ?, NULL, ?, ?)`,
        scene.subscriptionId,
        scene.sourceId,
        scene.dramaId,
        `stage-promote-${segment}`,
        `第 ${segment} 段`,
        QUALITY,
        `stage-promote-att-${segment}`,
        `seg${segment}.mp4`,
        episodeKey,
        AIR_DATE,
        PART_DOWN,
        segment,
        stamp,
        stamp,
      );
    }
    assert.equal(shouldStageBeforeMerge(episode.id), true);

    const targetPath = dateRelativePath(AIR_DATE, PART_DOWN, 1);
    const created = createTask({
      idempotencyKey: 'stage-promote-task',
      kind: 'download',
      episodeId: episode.id,
      dramaId: scene.dramaId,
      targetPath,
      targetQuality: QUALITY,
      segmentIndex: 1,
    });
    const taskId = created.task.id;
    const stagedPath = path.join(scene.t.downloadsDir, `task-${taskId}`, 'attempt-1', 'payload.tmp');
    const content = makeMp4({ paddingBytes: 2048 });
    await mkdir(path.dirname(stagedPath), { recursive: true });
    await writeFile(stagedPath, content);
    startAttempt(taskId, 1, stagedPath);
    run(
      `UPDATE task_attempts
          SET state = 'verified', bytes = ?, total_bytes = ?, sha256 = ?
        WHERE task_id = ?`,
      content.length,
      content.length,
      sha256Of(content),
      taskId,
    );
    run(
      `UPDATE download_tasks
          SET state = 'waiting_storage', attempts = 1, generation = 1, error_code = 'storage_full',
              lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ?`,
      stamp,
      taskId,
    );
    // 媒体卷缺失；提升判据必须只看 downloadsDir。
    await rm(scene.mediaDir, { recursive: true, force: true });

    const promoted = await promoteWaitingTasks({
      owner: 'stage-promote-owner',
      now: new Date(),
      freeBytes: async () => 10 ** 15,
    });
    assert.equal(promoted.storage, 1, JSON.stringify(promoted));
    const taskAfter = getTaskRow(taskId);
    assert.equal(taskAfter?.state, 'completed', JSON.stringify(taskAfter));
    const row = get<{ path: string }>(
      'SELECT path FROM media_files WHERE episode_id = ? ORDER BY id ASC LIMIT 1',
      episode.id,
    );
    assert.equal(row?.path, `${STAGED_MEDIA_PREFIX}${targetPath}`);
    assert.equal(await pathExists(resolveMediaAbsolutePath(row!.path)), true);
    assert.equal(await pathExists(scene.mediaDir), false, '暂存归档不得创建缺失的资源目录');
    assert.equal(await pathExists(path.dirname(stagedPath)), false, 'attempt 暂存清理');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. 单段综艺 / TV 回归                                                */
/* ------------------------------------------------------------------ */

test('单段综艺回归：直接归档到资源目录，无 @staging 前缀/无暂存遗留', async () => {
  const scene = await createStageScene([SINGLE_UP]);
  try {
    await queueFromScan(scene, 1);
    assert.equal(await processAllQueued(), 1);
    const relative = dateRelativePath(AIR_DATE, 1, 1);
    const tasks = taskViews(scene.dramaId);
    assert.equal(tasks[0]?.state, 'completed');
    const episode = get<{ id: number }>('SELECT id FROM episodes WHERE drama_id = ?', scene.dramaId);
    assert.ok(episode);
    const rows = episodeMediaRows(episode.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.path, relative);
    assert.equal(rows[0]?.path.startsWith(STAGED_MEDIA_PREFIX), false);
    assert.equal(await pathExists(resolveMediaAbsolutePath(relative)), true);
    assert.deepEqual(
      (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
      [relative],
    );
    assert.deepEqual(await listFileFacts(path.join(scene.t.downloadsDir, '.merge-staging')), []);
  } finally {
    await scene.close();
  }
});

test('TV 回归：TV 直接归档到资源目录，不因候选分段进入暂存', async () => {
  const scene = await createStageScene([TV_SEGMENT], { title: '某剧', year: null, mediaType: 'tv' });
  try {
    await queueFromScan(scene, 1);
    assert.equal(await processAllQueued(), 1);
    const relative = buildMediaRelativePath({
      title: '某剧',
      year: null,
      season: 1,
      episode: 5,
      quality: QUALITY,
      segment: 1,
    });
    const episode = get<{ id: number }>('SELECT id FROM episodes WHERE drama_id = ?', scene.dramaId);
    assert.ok(episode);
    assert.equal(shouldStageBeforeMerge(episode.id), false);
    const rows = episodeMediaRows(episode.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.path, relative);
    assert.equal(rows[0]?.path.startsWith(STAGED_MEDIA_PREFIX), false);
    assert.deepEqual(
      (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
      [relative],
    );
    assert.deepEqual(await listFileFacts(path.join(scene.t.downloadsDir, '.merge-staging')), []);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. 暂存判定覆盖 date / 期号 两种命名                                  */
/* ------------------------------------------------------------------ */

test('暂存判定：综艺 date/期号 多段 → 需要暂存；单段综艺/TV → 不暂存', async () => {
  const t = await createTestApp();
  try {
    const stamp = nowIso();
    const sourceId = Number(
      run(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES ('stage-decision', '判定测试', NULL, 'healthy', NULL, ?, ?)`,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    let sequence = 0;
    const addDrama = (mediaType: 'variety' | 'tv'): { dramaId: number; subscriptionId: number } => {
      const dramaId = Number(
        run(
          `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
           VALUES (?, ?, NULL, 'watching', ?, ?, ?)`,
          TITLE,
          YEAR,
          mediaType,
          stamp,
          stamp,
        ).lastInsertRowid,
      );
      return { dramaId, subscriptionId: seedSubscription({ dramaId, sourceId, at: stamp }) };
    };
    const addCandidate = (
      dramaId: number,
      subscriptionId: number,
      episodeNumber: number,
      segment: number,
      airDate: string | null = null,
      part: number | null = null,
    ): void => {
      sequence += 1;
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, air_date, part, segment_index, segment_base,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'matched', 'test', 'auto', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        subscriptionId,
        sourceId,
        dramaId,
        `stage-decision-${sequence}`,
        `第 ${segment} 段`,
        QUALITY,
        `stage-decision-att-${sequence}`,
        `seg${segment}.mp4`,
        1,
        episodeNumber,
        airDate,
        part,
        segment,
        stamp,
        stamp,
      );
    };

    // date 命名两段
    const dateDrama = addDrama('variety');
    const dateKey = dateEpisodeKeyOf(AIR_DATE, PART_DOWN);
    const dateEpisode = ensureEpisode(dateDrama.dramaId, 1, dateKey, AIR_DATE, PART_DOWN);
    addCandidate(dateDrama.dramaId, dateDrama.subscriptionId, dateKey, 1, AIR_DATE, PART_DOWN);
    addCandidate(dateDrama.dramaId, dateDrama.subscriptionId, dateKey, 2, AIR_DATE, PART_DOWN);
    assert.equal(shouldStageBeforeMerge(dateEpisode.id), true, 'date 命名多段综艺需要暂存');

    // 期号命名两段
    const episodeDrama = addDrama('variety');
    const episode = ensureEpisode(episodeDrama.dramaId, 1, 3);
    addCandidate(episodeDrama.dramaId, episodeDrama.subscriptionId, 3, 1);
    addCandidate(episodeDrama.dramaId, episodeDrama.subscriptionId, 3, 2);
    assert.equal(shouldStageBeforeMerge(episode.id), true, '期号命名多段综艺需要暂存');

    // 单段综艺
    const singleDrama = addDrama('variety');
    const singleEpisode = ensureEpisode(singleDrama.dramaId, 1, 4);
    addCandidate(singleDrama.dramaId, singleDrama.subscriptionId, 4, 1);
    assert.equal(shouldStageBeforeMerge(singleEpisode.id), false, '单段综艺不暂存');

    // TV 即使有 seg1/seg2 候选也不暂存
    const tvDrama = addDrama('tv');
    const tvEpisode = ensureEpisode(tvDrama.dramaId, 1, 5);
    addCandidate(tvDrama.dramaId, tvDrama.subscriptionId, 5, 1);
    addCandidate(tvDrama.dramaId, tvDrama.subscriptionId, 5, 2);
    assert.equal(shouldStageBeforeMerge(tvEpisode.id), false, 'TV 不暂存');
  } finally {
    await t.close();
  }
});

/** 本地别名避免与导入名冲突（dateEpisodeKey 已从 units 导入）。 */
function dateEpisodeKeyOf(airDate: string, part: number): number {
  return dateEpisodeKey(airDate, part);
}

/* ------------------------------------------------------------------ */
/* 7. legacy 合并行 + 新 staged 分段 append                              */
/* ------------------------------------------------------------------ */

test(
  'legacy 混合：已有 mediaDir 合并行 + 新 staged 分段 append 成功，最终仅 canonical 与一条合并行',
  { skip: SKIP_FFMPEG },
  async () => {
    const scene = await createStageScene([], { telegram: false });
    try {
      const stamp = nowIso();
      const episode = ensureEpisode(scene.dramaId, 1, 1);
      let messageSequence = 0;
      const addEpisodeCandidate = (segment: number): void => {
        messageSequence += 1;
        run(
          `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, air_date, part, segment_index, segment_base,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'matched', 'test', 'auto', 1, 1, NULL, NULL, ?, NULL, ?, ?)`,
          scene.subscriptionId,
          scene.sourceId,
          scene.dramaId,
          `stage-legacy-${messageSequence}`,
          `第 ${segment} 段`,
          QUALITY,
          `stage-legacy-att-${messageSequence}`,
          `seg${segment}.mp4`,
          segment,
          stamp,
          stamp,
        );
      };
      const addMediaRow = async (
        segment: number,
        staged: boolean,
      ): Promise<{ id: number; absolute: string; relative: string }> => {
        const relative = episodeRelativePath(segment);
        const pathValue = staged ? `${STAGED_MEDIA_PREFIX}${relative}` : relative;
        const absolute = resolveMediaAbsolutePath(pathValue);
        await mkdir(path.dirname(absolute), { recursive: true });
        makeClip(absolute);
        const info = await stat(absolute);
        const digest = await sha256File(absolute);
        const rowStamp = nowIso();
        const result = run(
          `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
            segment_index, merged_at, merged_segment_count, archived_at, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'verified', ?, NULL, NULL, ?, ?)`,
          scene.dramaId,
          episode.id,
          QUALITY,
          pathValue,
          info.size,
          digest,
          segment,
          rowStamp,
          rowStamp,
        );
        return { id: Number(result.lastInsertRowid), absolute, relative };
      };

      // 旧流程：seg1/seg2 已直接归档在 mediaDir（legacy 分段）
      addEpisodeCandidate(1);
      addEpisodeCandidate(2);
      await addMediaRow(1, false);
      await addMediaRow(2, false);
      const firstMerge = await runMergeTick();
      assert.equal(firstMerge.outcome, 'merged', JSON.stringify(firstMerge));
      const canonical = mergedEpisodeRelativePath();
      assert.deepEqual(
        (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
        [canonical],
      );
      assert.equal(episodeMediaRows(episode.id).length, 1);
      assert.equal(episodeMediaRows(episode.id)[0]?.merged_segment_count, 2);

      // 新分段按多段规则进入 staged 暂存，append 到已有 legacy 合并行
      addEpisodeCandidate(3);
      const staged3 = await addMediaRow(3, true);
      assert.equal(staged3.relative, episodeRelativePath(3));
      const appended = await runMergeTick();
      assert.equal(appended.outcome, 'merged', JSON.stringify(appended));

      const rows = episodeMediaRows(episode.id);
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.equal(rows[0]?.path, canonical);
      assert.equal(rows[0]?.merged_segment_count, 3);
      assert.ok(rows[0]?.merged_at);
      assert.equal(rows[0]?.segment_index, null);
      assert.deepEqual(
        (await listFileFacts(scene.mediaDir)).map((file) => file.relativePath),
        [canonical],
      );
      assert.equal(await pathExists(staged3.absolute), false, 'append 完成后 staged 分段文件必须删除');
      assert.deepEqual(await listFileFacts(path.join(scene.t.downloadsDir, '.merge-staging')), []);
    } finally {
      await scene.close();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 8. 路径安全 + deleteDrama(deleteFiles) 删除 staged 文件               */
/* ------------------------------------------------------------------ */

test('路径安全：@staging/../ 逃逸被拒；deleteDrama(deleteFiles) 删除 staged 文件与行', async () => {
  const scene = await createStageScene([SEG_DOWN_1, SEG_DOWN_2]);
  try {
    await queueFromScan(scene, 2);
    assert.equal(await processAllQueued(), 2);
    const episodeId = episodeIdForDate(scene, AIR_DATE, PART_DOWN);
    const rows = episodeMediaRows(episodeId);
    assert.equal(rows.length, 2);

    assert.throws(() => resolveMediaAbsolutePath('@staging/../escape.mp4'), /逃出/);
    assert.throws(() => resolveMediaAbsolutePath('@staging/后会友期 (2026)/../../escape.mp4'), /逃出/);
    assert.throws(() => resolveMediaAbsolutePath('@staging/..'), /逃出/);

    const stagedAbs = path.join(scene.t.downloadsDir, '.merge-staging', TITLE, 'x.mp4');
    assert.equal(toMediaRelativePath(stagedAbs), `@staging/${TITLE}/x.mp4`);
    const legacyAbs = path.join(scene.mediaDir, 'a', 'b.mp4');
    assert.equal(toMediaRelativePath(legacyAbs), 'a/b.mp4');
    const outsideAbs = path.resolve(scene.t.dataDir, '..', 'outside-stage.mp4');
    assert.equal(toMediaRelativePath(outsideAbs), outsideAbs);

    const summary = await deleteDrama(scene.dramaId, { deleteFiles: true });
    assert.equal(summary.mediaFiles, 2);
    assert.deepEqual(summary.leftovers, []);
    for (const row of rows) {
      assert.equal(await pathExists(resolveMediaAbsolutePath(row.path)), false, 'staged 文件必须被删除');
    }
    assert.equal(
      all<{ id: number }>('SELECT id FROM media_files WHERE drama_id = ?', scene.dramaId).length,
      0,
    );
    assert.deepEqual(await listFileFacts(path.join(scene.t.downloadsDir, '.merge-staging')), []);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 9. 暂存恢复：intent / published / adopt + syncMediaFileStates         */
/* ------------------------------------------------------------------ */

test('暂存恢复：intent / published / adopt 补写 @staging 行，syncMediaFileStates 不误标 missing', async () => {
  const t = await createTestApp();
  try {
    const stamp = nowIso();
    const dramaId = Number(
      run(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, variety_format, created_at, updated_at)
         VALUES (?, ?, NULL, 'watching', 'variety', 'episode', ?, ?)`,
        TITLE,
        YEAR,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const episode = ensureEpisode(dramaId, 1, 1);
    const sourceId = Number(
      run(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES ('stage-recovery', '恢复测试', NULL, 'healthy', NULL, ?, ?)`,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const subscriptionId = seedSubscription({ dramaId, sourceId, at: stamp });
    for (const segment of [1, 2]) {
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, air_date, part, segment_index, segment_base,
            first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, 'matched', 'test', 'auto', 1, 1, NULL, NULL, ?, NULL, ?, ?)`,
        subscriptionId,
        sourceId,
        dramaId,
        `stage-recovery-${segment}`,
        `第 ${segment} 段`,
        QUALITY,
        `stage-recovery-att-${segment}`,
        `seg${segment}.mp4`,
        segment,
        stamp,
        stamp,
      );
    }
    assert.equal(shouldStageBeforeMerge(episode.id), true);

    const seedArchivingTask = (key: string, targetPath: string, segmentIndex: number): TaskRow => {
      const created = createTask({
        idempotencyKey: key,
        kind: 'download',
        episodeId: episode.id,
        dramaId,
        targetPath,
        targetQuality: QUALITY,
        segmentIndex,
      });
      run(
        `UPDATE download_tasks
            SET state = 'archiving', attempts = 1, max_attempts = 3, generation = 1,
                result_unknown = 1, lease_owner = 'dead-worker', lease_expires_at = ?, updated_at = ?
          WHERE id = ?`,
        new Date(Date.now() - 60_000).toISOString(),
        nowIso(),
        created.task.id,
      );
      const row = getTaskRow(created.task.id);
      assert.ok(row);
      return row;
    };

    const seedStagedPublication = async (
      task: TaskRow,
      relativePath: string,
    ): Promise<{ opId: string; attemptPath: string; stagedTargetAbs: string }> => {
      const content = makeMp4({ paddingBytes: 900 + task.id });
      const stagedTargetAbs = resolveMediaAbsolutePath(`${STAGED_MEDIA_PREFIX}${relativePath}`);
      await mkdir(path.dirname(stagedTargetAbs), { recursive: true });
      await writeFile(stagedTargetAbs, content);
      const attemptDir = path.join(t.downloadsDir, `task-${task.id}`, 'attempt-1');
      const attemptPath = path.join(attemptDir, 'payload.tmp');
      await mkdir(attemptDir, { recursive: true });
      await writeFile(attemptPath, content);
      const opId = `stage-recovery-${task.id}`;
      const tempPath = path.join(path.dirname(stagedTargetAbs), `.drama-tmp-${opId}`);
      createArchiveIntent({
        id: opId,
        taskId: task.id,
        episodeId: episode.id,
        targetPath: stagedTargetAbs,
        tempPath,
        stagedPath: attemptPath,
        expectedSize: content.length,
        expectedSha256: sha256Of(content),
      });
      return { opId, attemptPath, stagedTargetAbs };
    };

    // (a) intent 存在、目标已在暂存根且哈希匹配 → 补写 @staging 行并完成任务
    const relA = 'staged-recovery/seg-1.mp4';
    const taskA = seedArchivingTask('stage-recovery-a', relA, 1);
    const seededA = await seedStagedPublication(taskA, relA);
    const resolved = await resolveArchiveIntent(getArchiveOperation(seededA.opId)!, getTaskRow(taskA.id)!);
    assert.equal(resolved, 'published');
    assert.equal(getTaskRow(taskA.id)?.state, 'completed');
    assert.equal(getArchiveOperation(seededA.opId)?.state, 'published');
    const rowA = episodeMediaRows(episode.id).find((row) => row.path === `${STAGED_MEDIA_PREFIX}${relA}`);
    assert.ok(rowA, 'intent 恢复必须写回 @staging 行');
    assert.equal(rowA?.segment_index, 1);
    assert.equal(await pathExists(seededA.attemptPath), false, 'attempt 暂存清理');

    // (b) published 状态但任务未完成 → 补写 @staging 行并完成任务
    const relB = 'staged-recovery/seg-2.mp4';
    const taskB = seedArchivingTask('stage-recovery-b', relB, 2);
    const seededB = await seedStagedPublication(taskB, relB);
    publishArchiveOperation(seededB.opId);
    const finalized = await finalizePublishedOperation(
      getArchiveOperation(seededB.opId)!,
      getTaskRow(taskB.id)!,
    );
    assert.equal(finalized, true);
    assert.equal(getTaskRow(taskB.id)?.state, 'completed');
    const rowB = episodeMediaRows(episode.id).find((row) => row.path === `${STAGED_MEDIA_PREFIX}${relB}`);
    assert.ok(rowB, 'published 恢复必须写回 @staging 行');
    assert.equal(rowB?.segment_index, 2);

    // (c) 过期租约认领：staged intent 的目标在 downloadsDir，不在 mediaDir
    const relC = 'staged-recovery/seg-3.mp4';
    const taskC = seedArchivingTask('stage-recovery-c', relC, 3);
    await seedStagedPublication(taskC, relC);
    const adopted = await adoptPublishedTarget(
      getTaskRow(taskC.id)!,
      resolveMediaAbsolutePath(taskC.target_path),
    );
    assert.equal(adopted, 'completed', '暂存 intent 目标必须能被认领');
    assert.equal(getTaskRow(taskC.id)?.state, 'completed');
    const rowC = episodeMediaRows(episode.id).find((row) => row.path === `${STAGED_MEDIA_PREFIX}${relC}`);
    assert.ok(rowC, 'adopt 必须写回 @staging 行');
    assert.equal(rowC?.segment_index, 3);

    // 暂存行不是 missing：resolver 指向 downloadsDir 暂存根
    const missing = await syncMediaFileStates();
    assert.equal(missing, 0);
    const rows = episodeMediaRows(episode.id);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.verify_state === 'verified'));
    assert.ok(rows.every((row) => row.path.startsWith(STAGED_MEDIA_PREFIX)));
    assert.deepEqual(await listFileFacts(t.mediaDir), []);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 10. QQ 状态「最近入库」过滤 staged 行                                */
/* ------------------------------------------------------------------ */

interface FakeQqTransport extends QqTransport {
  sent: Array<{ text: string }>;
}

function createFakeQqTransport(): FakeQqTransport {
  const handlers = new Set<QqMessageHandler>();
  const sent: Array<{ text: string }> = [];
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    async start() {
      /* fake */
    },
    async stop() {
      handlers.clear();
    },
    status() {
      return status;
    },
    onMessage(handler: QqMessageHandler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async reply(_target, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

let qqMessageSequence = 0;

function nextQqMessage(text: string): QqIncomingMessage {
  qqMessageSequence += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-main',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `stage-qq-${qqMessageSequence}`,
    text,
    receivedAt: nowIso(),
    raw: {},
  };
}

async function dispatchQqText(fake: FakeQqTransport, text: string): Promise<string> {
  const before = fake.sent.length;
  const dispatched = await enqueueIncomingMessage(nextQqMessage(text));
  const immediate = fake.sent.slice(before).map((item) => item.text);
  await drainQqQueueForTests();
  const row =
    dispatched.commandId === null
      ? null
      : get<{ final_reply_text: string | null }>(
          'SELECT final_reply_text FROM qq_commands WHERE id = ?',
          dispatched.commandId,
        );
  const finalText = row?.final_reply_text ?? '';
  return (finalText === '' ? immediate : [...immediate, finalText]).join('\n');
}

test('QQ 状态：staged 行不计入「最近入库」，合并完成后（无前缀）才出现', async () => {
  const t = await createTestApp({ initialized: true });
  resetQqWorkflowStateForTests();
  const fake = createFakeQqTransport();
  setQqTransportForTests(fake);
  try {
    updateSettings({
      qqBotEnabled: true,
      qqBotGroupAllowlist: [],
      qqDefaultSourceId: null,
      qqDefaultQuality: QUALITY,
      qqNotifyEnabled: true,
      qqRateLimitPerUserPerMinute: 5,
      qqRateLimitPerGroupPerMinute: 20,
    });
    const stamp = nowIso();
    const dramaId = Number(
      run(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, variety_format, created_at, updated_at)
         VALUES ('后会友期', 2026, 1, 'watching', 'variety', 'date', ?, ?)`,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const episode = ensureEpisode(dramaId, 1, dateEpisodeKey('2026-12-03', 2), '2026-12-03', 2);
    const stagedRelative = buildMediaRelativePath({
      title: '后会友期',
      year: 2026,
      season: 1,
      episode: 0,
      quality: QUALITY,
      airDate: '2026-12-03',
      part: 2,
      segment: 1,
    });
    const canonicalRelative = buildMediaRelativePath({
      title: '后会友期',
      year: 2026,
      season: 1,
      episode: 0,
      quality: QUALITY,
      airDate: '2026-12-03',
      part: 2,
      segment: 1,
      omitQuality: true,
    });
    run(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
          segment_index, merged_at, merged_segment_count, archived_at, created_at)
       VALUES (?, ?, NULL, ?, ?, 1024, ?, 'verified', 1, NULL, NULL, ?, ?)`,
      dramaId,
      episode.id,
      QUALITY,
      `${STAGED_MEDIA_PREFIX}${stagedRelative}`,
      'a'.repeat(64),
      stamp,
      stamp,
    );

    const stagedReply = await dispatchQqText(fake, '状态 后会友期');
    assert.match(stagedReply, /《后会友期》/);
    assert.match(stagedReply, /最近入库：暂无/, stagedReply);
    assert.ok(!stagedReply.includes('2026年12月3日'), `staged 行不得出现在最近入库：${stagedReply}`);

    // 合并完成后同一行变成无前缀 canonical（唯一合并行）
    run(
      `UPDATE media_files
          SET path = ?, segment_index = NULL, merged_at = ?, merged_segment_count = 2,
              duration_seconds = 1
        WHERE episode_id = ?`,
      canonicalRelative,
      stamp,
      episode.id,
    );
    const mergedReply = await dispatchQqText(fake, '状态 后会友期');
    assert.match(mergedReply, /最近入库：2026年12月3日（下）/, mergedReply);
  } finally {
    resetQqTransportForTests();
    resetQqWorkflowStateForTests();
    await t.close();
  }
});
