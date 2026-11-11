/**
 * 综艺「多段视频」slice S2 — tasks / archive / coverage / manual download.
 *
 * Real observed shape (docs/implementation/variety-multiseg-plan.md §1):
 *   《后会友期》20261105期下 #4K ... + 后2026_11_05_第4期（下）_4K_..._seg1.mp4
 *   (empty text)                    + ..._seg2.mp4
 *   (empty text)                    + ..._seg3.mp4
 *
 * Covers:
 *  - `missingUnits` returns one item per observed segment, 3 tasks are
 *    created (keys `:seg2/3`, names ` - seg2/3`), rescans create none;
 *  - coverage counts a 期 only when every observed segment is archived;
 *  - manual episode download after seg1 is archived only queues seg2/seg3;
 *  - 2-segment unit → 2 tasks, no seg3 demand;
 *  - 期号-mode 2-segment unit uses S01E.. naming + segment suffix;
 *  - TV `seg1` file name keeps segment columns NULL and the old path;
 *  - single-segment variety date unit keeps the exact test-64 path/key.
 *
 * Run: node --test --test-concurrency=1 server/test/68-variety-segment-pipeline.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  computeDramaCoverage,
  replaceSubscriptionKeywords,
} from '../src/services/catalog.ts';
import {
  computeCoverage,
  dateEpisodeKey,
  formatAirDateLabel,
  queryArchivedEpisodeNumbers,
} from '../src/services/coverage.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { missingUnits } from '../src/services/queueing.ts';
import {
  scanSubscriptionNow,
  type SubscriptionRow,
} from '../src/services/scheduler.ts';
import type { DramaRow } from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

const TITLE = '后会友期';
const AIR_DATE = '2026-11-05';
const PART_DOWN = 2;

/** 真实 2026-11-05 下三段文件（seg1 带正文，seg2/seg3 正文为空）。 */
const SEG1 = '后2026_11_05_第4期（下）_4K_00_00_00_000_00_24_52_808_seg1.mp4';
const SEG2 = '后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg2.mp4';
const SEG3 = '后2026_11_05_第4期（下）_4K_00_53_27_321_01_22_38_784_seg3.mp4';

const SEGMENT_MESSAGES = [
  {
    messageKey: 'seg-down-1',
    text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
    fileName: SEG1,
  },
  { messageKey: 'seg-down-2', text: '', fileName: SEG2 },
  { messageKey: 'seg-down-3', text: '', fileName: SEG3 },
];

/** 20261029 上 两段形态（第3期）。 */
const UP_DATE = '2026-10-29';
const UP_SEG1 = '后2026_10_29_第3期（上）_4K_00_00_00_000_00_25_00_000_seg1.mp4';
const UP_SEG2 = '后2026_10_29_第3期（上）_4K_00_25_00_000_00_50_00_000_seg2.mp4';
const UP_MESSAGES = [
  {
    messageKey: 'seg-up-1',
    text: '《后会友期》20261029期上 #4K #后会友期 #综艺',
    fileName: UP_SEG1,
  },
  { messageKey: 'seg-up-2', text: '', fileName: UP_SEG2 },
];

/**
 * 无日期期号形态：附件名只有 第1期，正文给期号（第1期）。
 *
 * The plan's real message text is `20261022期1`; the frozen S1 matcher parses
 * that compact 8-digit stamp as an air date (date unit), so this 期号-mode case
 * deliberately carries `第1期` without a date stamp to exercise S01E naming.
 */
const EP_SEG1 = '第1期：再见朋友！出发前采_00_00_00_000_00_57_13_131_seg1.mp4';
const EP_SEG2 = '第1期：再见朋友！出发前采_00_57_13_131_01_53_55_699_seg2.mp4';
const EPISODE_MESSAGES = [
  {
    messageKey: 'ep-1',
    text: '《后会友期》第1期 #4K #后会友期 #综艺',
    fileName: EP_SEG1,
  },
  { messageKey: 'ep-2', text: '', fileName: EP_SEG2 },
];

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

interface SchedulerScene {
  t: TestApp;
  sourceId: number;
  addVarietyDrama(
    title?: string,
    mediaType?: 'variety' | 'tv',
    year?: number | null,
  ): { dramaId: number; subscriptionId: number };
  close(): Promise<void>;
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, now, now);
  return Number(result.lastInsertRowid);
}

/** New subscriptions start with a 100-page catch-up; turn it off for the scan. */
async function withoutInitialCatchup<T>(runTask: () => Promise<T>): Promise<T> {
  const previous = process.env.INITIAL_CATCHUP_PAGES;
  process.env.INITIAL_CATCHUP_PAGES = '0';
  try {
    return await runTask();
  } finally {
    if (previous === undefined) delete process.env.INITIAL_CATCHUP_PAGES;
    else process.env.INITIAL_CATCHUP_PAGES = previous;
  }
}

async function createSchedulerScene(
  messages: Array<{ messageKey: string; text: string; fileName: string }>,
  options: { initialized?: boolean } = {},
): Promise<SchedulerScene> {
  const t = await createTestApp({
    initialized: options.initialized === true,
    telegramReady: true,
  });
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: 'segment-pipe', title: '综艺分段频道', username: '@segment-pipe' }],
    messages: {
      'segment-pipe': messages.map((item) => ({
        messageKey: item.messageKey,
        text: item.text,
        attachments: [
          {
            attachmentKey: `${item.messageKey}-att`,
            fileName: item.fileName,
            content: makeMp4({ episode: 1, paddingBytes: 4096 }),
          },
        ],
      })),
    },
  });
  const sourceId = insertSource('segment-pipe', '综艺分段频道');
  return {
    t,
    sourceId,
    addVarietyDrama: (title = TITLE, mediaType: 'variety' | 'tv' = 'variety', year: number | null = 2026) => {
      const now = nowIso();
      const dramaId = Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, ?, NULL, 'watching', ?, ?, ?)`,
          )
          .run(title, year, mediaType, now, now).lastInsertRowid,
      );
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                created_at, updated_at)
             VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
          )
          .run(dramaId, sourceId, now, now).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', [title]);
      return { dramaId, subscriptionId };
    },
    close: () => t.close(),
  };
}

interface TaskRowView {
  id: number;
  idempotency_key: string;
  target_path: string;
  segment_index: number | null;
  episode_number: number;
}

function taskRows(): TaskRowView[] {
  return all<TaskRowView>(
    `SELECT t.id, t.idempotency_key, t.target_path, t.segment_index,
            e.episode_number AS episode_number
       FROM download_tasks t
       JOIN episodes e ON e.id = t.episode_id
      ORDER BY t.id ASC`,
  );
}

interface CandidateView {
  verdict: string;
  segment_index: number | null;
}

function candidateRows(dramaId: number): CandidateView[] {
  return all<CandidateView>(
    `SELECT verdict, segment_index FROM candidates WHERE drama_id = ?
      ORDER BY segment_index ASC, id ASC`,
    dramaId,
  );
}

/** Insert one usable archived media row for a unit/segment. */
function archiveSegment(
  dramaId: number,
  episodeNumber: number,
  segment: number,
  airDate: string | null = null,
  part: number | null = null,
): number {
  const episode = ensureEpisode(dramaId, 1, episodeNumber, airDate, part);
  const stamp = nowIso();
  const path = `media/${dramaId}-${episodeNumber}-seg${segment}.mp4`;
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
        verify_state, segment_index, archived_at, created_at)
     VALUES (?, ?, NULL, '2160p', ?, 1, ?, 'verified', ?, ?, ?)`,
    dramaId,
    episode.id,
    path,
    `sha-${segment}`,
    segment,
    stamp,
    stamp,
  );
  return episode.id;
}

function subscriptionRow(subscriptionId: number): SubscriptionRow {
  const row = get<SubscriptionRow>('SELECT * FROM subscriptions WHERE id = ?', subscriptionId);
  assert.ok(row);
  return row;
}

function dramaRow(dramaId: number): DramaRow {
  const row = get<DramaRow>('SELECT * FROM dramas WHERE id = ?', dramaId);
  assert.ok(row);
  return row;
}

const DOWN_LABEL = formatAirDateLabel(AIR_DATE, PART_DOWN);

/* ------------------------------------------------------------------ */
/* 1. 3 segments → missing items → 3 tasks → idempotent rescan         */
/* ------------------------------------------------------------------ */

test('三段综艺：missingUnits 返回 1/2/3，建 3 个任务，重扫幂等', async () => {
  const scene = await createSchedulerScene(SEGMENT_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: false, fromLatest: true }),
    );

    assert.deepEqual(
      candidateRows(dramaId).map((row) => [row.verdict, row.segment_index]),
      [
        ['matched', 1],
        ['matched', 2],
        ['matched', 3],
      ],
    );

    const missing = missingUnits(
      subscriptionRow(subscriptionId),
      dramaRow(dramaId),
      0,
    );
    const episodeKey = dateEpisodeKey(AIR_DATE, PART_DOWN);
    assert.deepEqual(
      missing.map((item) => [item.episode, item.airDate, item.part, item.segment ?? 1]),
      [
        [episodeKey, AIR_DATE, PART_DOWN, 1],
        [episodeKey, AIR_DATE, PART_DOWN, 2],
        [episodeKey, AIR_DATE, PART_DOWN, 3],
      ],
    );

    const scanned = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(scanned.tasksCreated, 3, JSON.stringify(scanned));

    const tasks = taskRows();
    assert.equal(tasks.length, 3);
    assert.deepEqual(tasks.map((row) => row.segment_index), [1, 2, 3]);
    const baseKey = `subscription:${subscriptionId}:date:${AIR_DATE}:${PART_DOWN}`;
    assert.deepEqual(tasks.map((row) => row.idempotency_key), [
      baseKey,
      `${baseKey}:seg2`,
      `${baseKey}:seg3`,
    ]);
    const basePath = `${TITLE} (2026)/Season 01/${AIR_DATE} 下 - 2160p`;
    assert.deepEqual(tasks.map((row) => row.target_path), [
      `${basePath}.mp4`,
      `${basePath} - seg2.mp4`,
      `${basePath} - seg3.mp4`,
    ]);

    const rescanned = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(rescanned.tasksCreated, 0);
    assert.equal(taskRows().length, 3, '重扫不得重复建任务');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. coverage: only a complete unit counts as 已入库                   */
/* ------------------------------------------------------------------ */

test('覆盖：只归档 seg1 仍是缺期，seg2/seg3 补齐后 have=1', async () => {
  const scene = await createSchedulerScene(SEGMENT_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    const episodeKey = dateEpisodeKey(AIR_DATE, PART_DOWN);

    let coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.mode, 'date');
    assert.equal(coverage.have, 0);
    assert.deepEqual(coverage.observedDates, [DOWN_LABEL]);
    assert.deepEqual(coverage.missingDates, [DOWN_LABEL]);
    assert.deepEqual(coverage.archivedDates, []);

    archiveSegment(dramaId, episodeKey, 1, AIR_DATE, PART_DOWN);
    coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.have, 0, '部分分段不得算已入库');
    assert.deepEqual(coverage.missingDates, [DOWN_LABEL]);
    assert.deepEqual(coverage.archivedDates, []);
    assert.deepEqual(queryArchivedEpisodeNumbers(dramaId), []);

    archiveSegment(dramaId, episodeKey, 2, AIR_DATE, PART_DOWN);
    coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.have, 0, '两段仍不完整');
    assert.deepEqual(coverage.missingDates, [DOWN_LABEL]);

    archiveSegment(dramaId, episodeKey, 3, AIR_DATE, PART_DOWN);
    coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.have, 1);
    assert.equal(coverage.missingTotal, 0);
    assert.deepEqual(coverage.missingDates, []);
    assert.deepEqual(coverage.archivedDates, [DOWN_LABEL]);
    assert.deepEqual(queryArchivedEpisodeNumbers(dramaId), [episodeKey]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. manual episode download after seg1 archived → seg2/seg3 only      */
/* ------------------------------------------------------------------ */

test('手动下载：seg1 已归档后只补 seg2/seg3，响应带 tasks 数组', async () => {
  const scene = await createSchedulerScene(SEGMENT_MESSAGES, { initialized: true });
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: false, fromLatest: true }),
    );
    const episodeKey = dateEpisodeKey(AIR_DATE, PART_DOWN);
    archiveSegment(dramaId, episodeKey, 1, AIR_DATE, PART_DOWN);

    const login = await scene.t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const response = await scene.t.client.post(
      `/api/dramas/${dramaId}/episodes/1/${episodeKey}/download`,
      { scan: false },
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const body = response.body as {
      task: { id: number; segmentIndex: number | null };
      tasks: Array<{ id: number; idempotencyKey: string; targetPath: string; segmentIndex: number | null }>;
    };
    assert.equal(body.tasks.length, 2, JSON.stringify(body));
    assert.deepEqual(body.tasks.map((task) => task.segmentIndex), [2, 3]);
    const baseKey = `subscription:${subscriptionId}:date:${AIR_DATE}:${PART_DOWN}`;
    assert.deepEqual(body.tasks.map((task) => task.idempotencyKey).sort(), [
      `${baseKey}:seg2`,
      `${baseKey}:seg3`,
    ]);
    assert.ok(body.tasks.every((task) => / - seg[23]\.mp4$/.test(task.targetPath)));

    const tasks = taskRows();
    assert.equal(tasks.length, 2, '不得为已归档的 seg1 再建任务');
    assert.deepEqual(tasks.map((row) => row.segment_index), [2, 3]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 2-segment unit → 2 tasks, no seg3 demand                         */
/* ------------------------------------------------------------------ */

test('两段综艺：20261029 上只有 seg1/seg2 → 2 个任务，无 seg3', async () => {
  const scene = await createSchedulerScene(UP_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.tasksCreated, 2, JSON.stringify(outcome));

    assert.deepEqual(candidateRows(dramaId).map((row) => row.segment_index), [1, 2]);
    const tasks = taskRows();
    assert.deepEqual(tasks.map((row) => row.segment_index), [1, 2]);
    const baseKey = `subscription:${subscriptionId}:date:${UP_DATE}:1`;
    assert.deepEqual(tasks.map((row) => row.idempotency_key), [baseKey, `${baseKey}:seg2`]);
    assert.ok(tasks.every((row) => !row.idempotency_key.includes(':seg3')));
    assert.ok(tasks[0]?.target_path.endsWith(' - 2160p.mp4'));
    assert.ok(tasks[1]?.target_path.endsWith(' - 2160p - seg2.mp4'));

    // 覆盖：两段齐全才算完成。
    const episodeKey = dateEpisodeKey(UP_DATE, 1);
    archiveSegment(dramaId, episodeKey, 1, UP_DATE, 1);
    assert.equal(computeDramaCoverage(dramaId).have, 0);
    archiveSegment(dramaId, episodeKey, 2, UP_DATE, 1);
    const coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.have, 1);
    assert.deepEqual(coverage.archivedDates, [formatAirDateLabel(UP_DATE, 1)]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. 期号-mode 2 segments → S01E.. naming + segment suffix            */
/* ------------------------------------------------------------------ */

test('期号模式两段：20261022期1 用 S01E01 命名并追加 seg2', async () => {
  const scene = await createSchedulerScene(EPISODE_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.tasksCreated, 2, JSON.stringify(outcome));
    assert.equal(
      get<{ variety_format: string | null }>('SELECT variety_format FROM dramas WHERE id = ?', dramaId)
        ?.variety_format,
      'episode',
    );

    assert.deepEqual(candidateRows(dramaId).map((row) => row.segment_index), [1, 2]);
    const tasks = taskRows();
    assert.deepEqual(tasks.map((row) => row.segment_index), [1, 2]);
    const baseKey = `subscription:${subscriptionId}:episode:1x1`;
    assert.deepEqual(tasks.map((row) => row.idempotency_key), [baseKey, `${baseKey}:seg2`]);
    const basePath = `${TITLE} (2026)/Season 01/S01E01 - 2160p`;
    assert.deepEqual(tasks.map((row) => row.target_path), [
      `${basePath}.mp4`,
      `${basePath} - seg2.mp4`,
    ]);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. TV regression: seg1 in a TV file name stays single-file          */
/* ------------------------------------------------------------------ */

test('TV 回归：某剧.S01E05.seg1.mp4 仍只建 1 个任务且 segment 为 NULL', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 'tv-5', text: '某剧 第5集 2160p', fileName: '某剧.S01E05.seg1.mp4' },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama('某剧', 'tv', null);
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.tasksCreated, 1, JSON.stringify(outcome));

    const candidates = candidateRows(dramaId);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.segment_index, null, 'tv 候选不写 segment');

    const tasks = taskRows();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.segment_index, null, 'tv 任务不写 segment');
    assert.equal(tasks[0]?.target_path, '某剧/Season 01/S01E05 - 2160p.mp4');
    assert.equal(tasks[0]?.idempotency_key, `subscription:${subscriptionId}:episode:1x5`);

    // 覆盖语义不变：一条可用媒体即该集已入库。
    archiveSegment(dramaId, 5, 1);
    const coverage = computeCoverage({
      dramaId,
      totalEpisodes: null,
      startEpisode: 1,
      airedBoundary: 5,
    });
    assert.equal(coverage.mode, 'episode');
    assert.equal(coverage.have, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 7. single-segment variety date unit keeps the test-64 path          */
/* ------------------------------------------------------------------ */

test('单段回归：日期综艺单文件保持旧路径与旧幂等键（无 - seg1）', async () => {
  const scene = await createSchedulerScene([
    {
      messageKey: 'single-up',
      text: '《后会友期》20261105期上 #4K #后会友期 #综艺',
      fileName: '后2026_11_05_第4期（上）_4K_seg1.mp4',
    },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.tasksCreated, 1, JSON.stringify(outcome));

    const tasks = taskRows();
    assert.equal(tasks.length, 1);
    assert.equal(
      tasks[0]?.target_path,
      `${TITLE} (2026)/Season 01/${AIR_DATE} 上 - 2160p.mp4`,
      '单段/seg1 文件名必须与 test 64 完全一致',
    );
    assert.equal(
      tasks[0]?.idempotency_key,
      `subscription:${subscriptionId}:date:${AIR_DATE}:1`,
      'seg1 保持旧幂等键',
    );

    archiveSegment(dramaId, dateEpisodeKey(AIR_DATE, 1), 1, AIR_DATE, 1);
    const coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.have, 1);
    assert.deepEqual(coverage.archivedDates, [formatAirDateLabel(AIR_DATE, 1)]);
  } finally {
    await scene.close();
  }
});
