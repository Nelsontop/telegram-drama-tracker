/**
 * Size-floor rescue flow on the drama/movie detail pages.
 *
 * Contract (docs/implementation/api-contract.md §4):
 *  - `POST /api/dramas/:id/scan` additionally returns `sizeBlocked` +
 *    `sizeFloorBytes` for resources the matcher skipped only because they are
 *    below the download floor;
 *  - `POST /api/dramas/:id/episodes/:season/:episode/download` answers 409
 *    `{reason:'size_floor', ...}` instead of a generic "no candidate", and
 *    `ignoreSizeFloor=true` forces the blocked candidate;
 *  - `POST /api/dramas/:id/movie/download` mirrors that for the single movie
 *    resource (season/episode are null).
 *
 * Fixtures are a few KB, so the settings floor is set to 1 MiB. No manual aired
 * count is set: `airedBoundary` stays `0` (nothing matched/confirmed), which is
 * exactly the case the rescue list must recover from.
 *
 * Run: node --test --test-concurrency=1 server/test/59-size-blocked-prompt.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/index.ts';
import { createTestApp, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';

const PASSWORD = 'test-password-123';
const SMALL_PADDING_BYTES = 4096;
/** makeMp4 adds a 32-byte ftyp header, so the stored size is 4128. */
const SMALL_FILE_BYTES = SMALL_PADDING_BYTES + 32;
const MIN_SIZE_BYTES = 1 * 1024 * 1024;
const BIG_PADDING_BYTES = 2 * 1024 * 1024;

interface SizeBlockedBody {
  candidateId: number;
  mediaType: 'tv' | 'movie';
  season: number | null;
  episode: number | null;
  sizeBytes: number;
  minSizeBytes: number;
  quality: string | null;
  fileName: string | null;
  messageLink: string | null;
}

interface ScanBody {
  scan: {
    scanned: number;
    tasksCreated: number;
    airedBoundary: number;
    mediaType: 'tv' | 'movie';
  };
  subscription: { id: number; enabled: boolean };
  sizeBlocked: SizeBlockedBody[];
  sizeFloorBytes: number;
  hint?: unknown;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

async function boot(): Promise<TestApp> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; a 1 MiB floor makes them "below floor".
  updateSettings({ minDownloadSizeMb: 1 });
  const login = await t.client.login('admin', PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return t;
}

interface EpisodeFixture {
  messageKey: string;
  text: string;
  fileName: string;
  sizeBytes: number;
}

async function seedEpisodes(
  t: TestApp,
  channelKey: string,
  episodes: EpisodeFixture[],
): Promise<void> {
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey, title: '体积门槛频道', username: `@${channelKey}` }],
    messages: {
      [channelKey]: episodes.map((episode) => ({
        messageKey: episode.messageKey,
        text: episode.text,
        attachments: [
          {
            attachmentKey: `${episode.messageKey}-att`,
            fileName: episode.fileName,
            sizeBytes: episode.sizeBytes,
          },
        ],
      })),
    },
  });
}

async function createDramaWithRules(
  t: TestApp,
  input: {
    title: string;
    channelKey: string;
    totalEpisodes?: number;
    mediaType?: 'tv' | 'movie';
    qualityPref?: string;
  },
): Promise<{ dramaId: number; sourceId: number }> {
  const source = await t.client.post('/api/sources', { channel: `@${input.channelKey}` });
  assert.equal(source.status, 201, JSON.stringify(source.body));
  const sourceId = (source.body as { source: { id: number } }).source.id;
  const drama = await t.client.post('/api/dramas', {
    title: input.title,
    ...(input.totalEpisodes === undefined ? {} : { totalEpisodes: input.totalEpisodes }),
    ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
  });
  assert.equal(drama.status, 201, JSON.stringify(drama.body));
  const dramaId = (drama.body as { drama: { id: number } }).drama.id;
  const rules = await t.client.put(`/api/dramas/${dramaId}/subscription`, {
    sourceId,
    include: [input.title],
    exclude: [],
    qualityPref: input.qualityPref ?? '1080p',
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: false,
  });
  assert.equal(rules.status, 200, JSON.stringify(rules.body));
  return { dramaId, sourceId };
}

function countTasks(sql = 'SELECT COUNT(*) AS n FROM download_tasks'): number {
  const row = get<{ n: number }>(sql);
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------------ */
/* 1. scan exposes the blocked TV episode (aired boundary = 0)        */
/* ------------------------------------------------------------------ */

test('剧集扫描：边界 0 时 sizeBlocked 仍返回被体积下限挡住的集，且不建任务', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'sizechannel', [
      { messageKey: 's-1', text: '体积门槛剧 第01集 1080p', fileName: 'ep01.mp4', sizeBytes: SMALL_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '体积门槛剧',
      channelKey: 'sizechannel',
      totalEpisodes: 2,
    });

    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as ScanBody;
    assert.equal(body.scan.tasksCreated, 0, '体积不足的候选不应创建任务');
    assert.equal(body.scan.airedBoundary, 0, '没有 matched/confirmed 候选时边界为 0');
    assert.equal(body.sizeFloorBytes, MIN_SIZE_BYTES);
    assert.equal(body.sizeBlocked.length, 1, JSON.stringify(body.sizeBlocked));

    const blocked = body.sizeBlocked[0] as SizeBlockedBody;
    assert.ok(blocked.candidateId > 0);
    assert.equal(blocked.mediaType, 'tv');
    assert.equal(blocked.season, 1);
    assert.equal(blocked.episode, 1);
    assert.equal(blocked.sizeBytes, SMALL_FILE_BYTES);
    assert.equal(blocked.minSizeBytes, MIN_SIZE_BYTES);
    assert.equal(blocked.quality, '1080p');
    assert.equal(blocked.fileName, 'ep01.mp4');
    assert.equal(blocked.messageLink, 'https://t.me/sizechannel/s-1');
    assert.equal(countTasks(), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. plain episode download → actionable 409                          */
/* ------------------------------------------------------------------ */

test('单集下载：边界 0 且只有小体积候选时返回 409 reason=size_floor', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'sizechannel', [
      { messageKey: 's-1', text: '体积门槛剧 第01集 1080p', fileName: 'ep01.mp4', sizeBytes: SMALL_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '体积门槛剧',
      channelKey: 'sizechannel',
      totalEpisodes: 2,
    });
    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: false });
    const scanBody = scan.body as ScanBody;
    assert.equal(scanBody.scan.airedBoundary, 0);
    const blocked = scanBody.sizeBlocked[0] as SizeBlockedBody;

    const download = await t.client.post(`/api/dramas/${dramaId}/episodes/1/1/download`);
    assert.equal(download.status, 409, JSON.stringify(download.body));
    assert.doesNotMatch(
      (download.body as ErrorBody).error.message,
      /尚未在来源中出现/,
      '边界 0 不应吞掉 size_floor 提示',
    );
    const details = (download.body as ErrorBody).error.details;
    assert.ok(details, '409 must carry details');
    assert.equal(details.reason, 'size_floor');
    assert.equal(details.candidateId, blocked.candidateId);
    assert.equal(details.season, 1);
    assert.equal(details.episode, 1);
    assert.equal(details.sizeBytes, SMALL_FILE_BYTES);
    assert.equal(details.minSizeBytes, MIN_SIZE_BYTES);
    assert.equal(details.quality, '1080p');
    assert.equal(details.messageLink, 'https://t.me/sizechannel/s-1');
    assert.equal(countTasks(), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. force download works at boundary 0 and is idempotent            */
/* ------------------------------------------------------------------ */

test('强制下载：边界 0 时 ignoreSizeFloor 仍建任务且幂等（candidate 幂等键）', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'sizechannel', [
      { messageKey: 's-1', text: '体积门槛剧 第01集 1080p', fileName: 'ep01.mp4', sizeBytes: SMALL_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '体积门槛剧',
      channelKey: 'sizechannel',
      totalEpisodes: 2,
    });
    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    const scanBody = scan.body as ScanBody;
    assert.equal(scanBody.scan.airedBoundary, 0);
    const blocked = scanBody.sizeBlocked[0] as SizeBlockedBody;

    const forced = await t.client.post(`/api/dramas/${dramaId}/episodes/1/1/download`, {
      candidateId: blocked.candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(forced.status, 201, JSON.stringify(forced.body));
    const forcedBody = forced.body as {
      task: { id: number };
      duplicate: boolean;
      candidate: { id: number };
    };
    assert.equal(forcedBody.duplicate, false);
    assert.equal(forcedBody.candidate.id, blocked.candidateId);

    const task = get<{
      id: number;
      candidate_id: number | null;
      automated: number;
      idempotency_key: string;
    }>(
      'SELECT id, candidate_id, automated, idempotency_key FROM download_tasks WHERE id = ?',
      forcedBody.task.id,
    );
    assert.ok(task);
    assert.equal(task.candidate_id, blocked.candidateId);
    assert.equal(task.automated, 0);
    assert.match(task.idempotency_key, new RegExp(`^candidate:${blocked.candidateId}:`));

    const repeat = await t.client.post(`/api/dramas/${dramaId}/episodes/1/1/download`, {
      candidateId: blocked.candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    const repeatBody = repeat.body as { task: { id: number }; duplicate: boolean };
    assert.equal(repeatBody.duplicate, true);
    assert.equal(repeatBody.task.id, forcedBody.task.id);
    assert.equal(countTasks(), 1);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. a qualifying candidate hides the small one                      */
/* ------------------------------------------------------------------ */

test('同一集已有体积合格的 matched 候选时不返回 sizeBlocked', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'sizechannel', [
      { messageKey: 's-small', text: '体积门槛剧 第01集 1080p', fileName: 'ep01-small.mp4', sizeBytes: SMALL_PADDING_BYTES },
      { messageKey: 's-big', text: '体积门槛剧 第01集 1080p', fileName: 'ep01-big.mp4', sizeBytes: BIG_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '体积门槛剧',
      channelKey: 'sizechannel',
      totalEpisodes: 2,
    });

    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: false });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as ScanBody;
    assert.equal(body.scan.airedBoundary, 1);
    assert.deepEqual(body.sizeBlocked, [], JSON.stringify(body.sizeBlocked));

    // One candidate is downloadable at/above the floor, the other stays excluded.
    const matched = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND verdict = 'matched'",
      dramaId,
    );
    assert.equal(Number(matched?.n ?? 0), 1);
    const excluded = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ? AND verdict = 'excluded'",
      dramaId,
    );
    assert.equal(Number(excluded?.n ?? 0), 1);
    assert.equal(countTasks(), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. mixed: earlier matched episode, later blocked episode           */
/* ------------------------------------------------------------------ */

test('混合场景：第 1 集正常 matched、第 2 集仅小体积时仍进入 sizeBlocked 并可强制下载', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'mixchannel', [
      { messageKey: 'mix-1', text: '混合剧 第01集 1080p', fileName: 'ep01.mp4', sizeBytes: BIG_PADDING_BYTES },
      { messageKey: 'mix-2', text: '混合剧 第02集 1080p', fileName: 'ep02.mp4', sizeBytes: SMALL_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '混合剧',
      channelKey: 'mixchannel',
      totalEpisodes: 3,
    });

    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as ScanBody;
    // Only episode 1 is matched, so the observed boundary stops at 1.
    assert.equal(body.scan.airedBoundary, 1);
    assert.equal(body.sizeBlocked.length, 1, JSON.stringify(body.sizeBlocked));
    const blocked = body.sizeBlocked[0] as SizeBlockedBody;
    assert.equal(blocked.episode, 2);
    assert.equal(blocked.season, 1);
    assert.equal(blocked.sizeBytes, SMALL_FILE_BYTES);
    assert.equal(blocked.minSizeBytes, MIN_SIZE_BYTES);

    // `scan:false`: no refresh may hide the fact that the boundary was 1.
    const normal = await t.client.post(`/api/dramas/${dramaId}/episodes/1/2/download`, {
      scan: false,
    });
    assert.equal(normal.status, 409, JSON.stringify(normal.body));
    const normalError = (normal.body as ErrorBody).error;
    assert.doesNotMatch(normalError.message, /尚未在来源中出现/);
    assert.ok(normalError.details, '409 must carry details');
    assert.equal(normalError.details.reason, 'size_floor');
    assert.equal(normalError.details.candidateId, blocked.candidateId);
    assert.equal(normalError.details.episode, 2);

    const forced = await t.client.post(`/api/dramas/${dramaId}/episodes/1/2/download`, {
      candidateId: blocked.candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(forced.status, 201, JSON.stringify(forced.body));
    const forcedBody = forced.body as { task: { id: number } };
    const task = get<{ candidate_id: number | null; automated: number }>(
      'SELECT candidate_id, automated FROM download_tasks WHERE id = ?',
      forcedBody.task.id,
    );
    assert.ok(task);
    assert.equal(task.candidate_id, blocked.candidateId);
    assert.equal(task.automated, 0);
    // Episode 1's scan task + episode 2's forced task.
    assert.equal(countTasks(), 2);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. movie: scan + 409 + forced 201 (and idempotent force)           */
/* ------------------------------------------------------------------ */

test('电影：扫描返回 sizeBlocked，未强制 409，强制后建电影任务', async () => {
  const t = await boot();
  try {
    await seedEpisodes(t, 'moviechannel-size', [
      { messageKey: 'm-1', text: '体积电影 2160p', fileName: 'movie.mp4', sizeBytes: SMALL_PADDING_BYTES },
    ]);
    const { dramaId } = await createDramaWithRules(t, {
      title: '体积电影',
      channelKey: 'moviechannel-size',
      mediaType: 'movie',
      qualityPref: '2160p',
    });

    const scan = await t.client.post(`/api/dramas/${dramaId}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    const body = scan.body as ScanBody;
    assert.equal(body.scan.mediaType, 'movie');
    assert.equal(body.scan.tasksCreated, 0);
    assert.equal(body.sizeBlocked.length, 1, JSON.stringify(body.sizeBlocked));
    const blocked = body.sizeBlocked[0] as SizeBlockedBody;
    assert.equal(blocked.mediaType, 'movie');
    assert.equal(blocked.season, null);
    assert.equal(blocked.episode, null);
    assert.equal(blocked.sizeBytes, SMALL_FILE_BYTES);
    assert.equal(blocked.minSizeBytes, MIN_SIZE_BYTES);
    assert.equal(countTasks(), 0);

    const normal = await t.client.post(`/api/dramas/${dramaId}/movie/download`);
    assert.equal(normal.status, 409, JSON.stringify(normal.body));
    const details = (normal.body as ErrorBody).error.details;
    assert.ok(details, '409 must carry details');
    assert.equal(details.reason, 'size_floor');
    assert.equal(details.candidateId, blocked.candidateId);
    assert.equal(details.season, null);
    assert.equal(details.episode, null);
    assert.equal(details.sizeBytes, SMALL_FILE_BYTES);
    assert.equal(details.minSizeBytes, MIN_SIZE_BYTES);
    assert.equal(countTasks(), 0);

    const forced = await t.client.post(`/api/dramas/${dramaId}/movie/download`, {
      candidateId: blocked.candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(forced.status, 201, JSON.stringify(forced.body));
    const forcedBody = forced.body as {
      taskId: number;
      created: boolean;
      targetPath: string;
      task: { id: number };
    };
    assert.equal(forcedBody.created, true);
    assert.equal(forcedBody.taskId, forcedBody.task.id);
    assert.equal(forcedBody.targetPath, '体积电影/体积电影 - 2160p.mp4');

    const task = get<{
      candidate_id: number | null;
      automated: number;
      idempotency_key: string;
    }>(
      'SELECT candidate_id, automated, idempotency_key FROM download_tasks WHERE id = ?',
      forcedBody.taskId,
    );
    assert.ok(task);
    assert.equal(task.candidate_id, blocked.candidateId);
    assert.equal(task.automated, 0);
    assert.equal(task.idempotency_key, `movie:${dramaId}:${blocked.candidateId}`);

    // Repeating the exact force request is idempotent, not an "active task" 409.
    const repeat = await t.client.post(`/api/dramas/${dramaId}/movie/download`, {
      candidateId: blocked.candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    const repeatBody = repeat.body as {
      taskId: number;
      created: boolean;
      targetPath: string;
      task: { id: number };
    };
    assert.equal(repeatBody.created, false);
    assert.equal(repeatBody.taskId, forcedBody.taskId);
    assert.equal(repeatBody.task.id, forcedBody.taskId);
    assert.equal(repeatBody.targetPath, forcedBody.targetPath);
    assert.equal(countTasks(), 1);
  } finally {
    await t.close();
  }
});
