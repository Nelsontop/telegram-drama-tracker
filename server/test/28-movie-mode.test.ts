/**
 * task-36: movie mode — matcher without episodes, single-resource scheduling,
 * coverage semantics, movie naming and the manual movie download endpoint.
 * Also covers the `?reviewState=` server-side candidate filter (frontend contract).
 *
 * Run: node --test server/test/28-movie-mode.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';
import { matchMessage, type MatchContext } from '../src/services/matcher.ts';
import { computeCoverage } from '../src/services/coverage.ts';
import { candidateRelativeTargetPath, movieRelativeTargetPath } from '../src/services/download.ts';
import { updateSettings } from '../src/services/settings.ts';
import type { DramaDTO } from '../src/services/catalog.ts';

const CHANNEL_KEY = 'moviechannel';
const PASSWORD = 'test-password-123';

function video(padding = 4096): Buffer {
  return makeMp4({ episode: 1, paddingBytes: padding });
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

function movieContext(overrides: Partial<MatchContext> = {}): MatchContext {
  return {
    dramaTitle: '尚公主',
    aliases: ['尚公主 电影版'],
    rules: {
      include: ['尚公主'],
      exclude: [],
      qualityPref: null,
      startEpisode: 1,
      totalEpisodes: 40,
    },
    knownSeasons: [1],
    otherDramaTitles: [],
    mediaType: 'movie',
    ...overrides,
  };
}

interface Scene {
  t: TestApp;
  sourceId: number;
  cookie: string;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  // Synthetic MP4 fixtures are a few KB; drop the production 500 MiB floor so the
  // E2E scenes exercise scanning/downloading instead of the size guard.
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: CHANNEL_KEY, title: '电影频道', username: '@moviechannel' }],
    messages: {
      [CHANNEL_KEY]: [
        {
          messageKey: 'm-101',
          text: '尚公主 2160p',
          attachments: [{ attachmentKey: 'm-101-a', fileName: 'shang-gongzhu.mp4', content: video() }],
        },
        {
          messageKey: 'm-102',
          text: '误杀 2160p',
          attachments: [{ attachmentKey: 'm-102-a', fileName: 'wusha.mp4', content: video(5000) }],
        },
        {
          messageKey: 'm-103',
          text: '测试剧 第1集',
          attachments: [{ attachmentKey: 'm-103-a', fileName: 'test-ep01.mp4', content: video(6000) }],
        },
      ],
    },
  });
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '电影频道', '@moviechannel', 'healthy', NULL, ?, ?)`,
    )
    .run(CHANNEL_KEY, now, now);
  const login = await t.client.login('admin', PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { t, sourceId: Number(result.lastInsertRowid), cookie: '' };
}

interface Api {
  get(url: string): Promise<{ status: number; body: any }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: any }>;
  put(url: string, body?: unknown): Promise<{ status: number; body: any }>;
}

function api(scene: Scene): Api {
  return {
    get: (url) => scene.t.client.get(url),
    post: (url, body) => scene.t.client.post(url, body),
    put: (url, body) => scene.t.client.put(url, body),
  };
}

async function createDrama(
  client: Api,
  payload: Record<string, unknown>,
): Promise<DramaDTO & { mediaType?: string }> {
  const response = await client.post('/api/dramas', payload);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { drama: DramaDTO & { mediaType?: string } }).drama;
}

async function saveSubscription(
  scene: Scene,
  dramaId: number,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const response = await api(scene).put(`/api/dramas/${dramaId}/subscription`, {
    sourceId: scene.sourceId,
    include: [],
    exclude: [],
    qualityPref: '2160p',
    startEpisode: 1,
    scheduleIntervalSeconds: 3600,
    timezone: 'Asia/Shanghai',
    enabled: true,
    ...overrides,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

/* ------------------------------------------------------------------ */
/* matcher / coverage / naming unit tests                             */
/* ------------------------------------------------------------------ */

test('电影匹配：无集号仍 matched（说明电影资源），大小/集数区间/画质规则正确', () => {
  const message = { messageKey: 'm1', link: null, text: '尚公主 2160p', attachments: [] };
  const attachment = { attachmentKey: 'a1', fileName: 'shang-gongzhu.mp4', sizeBytes: 6 * 1024 ** 4 };

  const matched = matchMessage(movieContext(), message, attachment);
  assert.equal(matched.verdict, 'matched', JSON.stringify(matched));
  assert.equal(matched.episodeNumber, null);
  assert.match(matched.reason, /电影资源/);
  assert.equal(matched.quality, '2160p');

  const downgrade = matchMessage(
    movieContext({ rules: { ...movieContext().rules, qualityPref: '2160p' } }),
    { ...message, text: '尚公主 1080p' },
    { ...attachment, fileName: 'shang-gongzhu-1080p.mp4' },
  );
  assert.equal(downgrade.verdict, 'matched');
  assert.equal(downgrade.quality, '1080p');
  assert.match(downgrade.reason, /1080p/);
  assert.match(downgrade.reason, /2160p/);
  assert.match(downgrade.reason, /低于偏好|降级/);

  const pack = matchMessage(movieContext(), { ...message, text: '尚公主 电影合集 2160p' }, attachment);
  assert.equal(pack.verdict, 'needs_review');
  assert.match(pack.reason, /电影合集包/);

  // TV mode keeps requiring an episode number.
  const tv = matchMessage(movieContext({ mediaType: 'tv' }), message, attachment);
  assert.equal(tv.verdict, 'excluded');
});

test('电影覆盖：missing/upcoming 为空、special=movie；tv 口径不变', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    const now = nowIso();
    const insert = (title: string, mediaType: string, total: number, aired: number): number =>
      Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, aired_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, ?, ?, 'watching', ?, ?, ?)`,
          )
          .run(title, total, aired, mediaType, now, now).lastInsertRowid,
      );
    const movieId = insert('电影甲', 'movie', 40, 0);
    const tvId = insert('电视甲', 'tv', 4, 2);

    const movieCoverage = computeCoverage({ dramaId: movieId, totalEpisodes: 40, startEpisode: 1 });
    assert.equal(movieCoverage.mediaType, 'movie');
    assert.equal(movieCoverage.special, 'movie');
    assert.deepEqual(movieCoverage.missing, []);
    assert.deepEqual(movieCoverage.upcoming, []);
    assert.equal(movieCoverage.missingTotal, 0);
    assert.equal(movieCoverage.upcomingCount, 0);
    assert.equal(movieCoverage.totalKnown, false);

    const tvCoverage = computeCoverage({
      dramaId: tvId,
      totalEpisodes: 4,
      airedEpisodes: 2,
      startEpisode: 1,
    });
    assert.equal(tvCoverage.special, null);
    assert.equal(tvCoverage.mediaType, 'tv');
    assert.ok(tvCoverage.airedMissing.length > 0, 'tv 仍按已播边界计算缺集');
  } finally {
    await t.close();
  }
});

test('电影命名：没有画质就不写画质段（null / 空串 / 全空白）', () => {
  const drama = {
    id: 1,
    title: '不汗党',
    year: 2017,
    total_episodes: null,
    status: 'watching',
    poster_url: null,
    notes: null,
    created_at: '',
    updated_at: '',
    media_type: 'movie',
    // 正典 `DramaRow` 的两列（`dramas` 真实列，这里的手写字面量需补齐）。
    aired_episodes: null,
    variety_format: null,
  };
  // 机器人来源的电影没有发布标签（`candidates.quality = NULL`）：旧实现把
  // `quality ?? 'unknown'` 写进文件名，产出 `不汗党 (2017) - unknown.mp4`。
  assert.equal(
    movieRelativeTargetPath(drama, null, 'bu-han-dang.mp4'),
    '不汗党 (2017)/不汗党 (2017).mp4',
    'quality=null 不留画质段',
  );
  assert.equal(
    movieRelativeTargetPath(drama, '', 'bu-han-dang.mp4'),
    '不汗党 (2017)/不汗党 (2017).mp4',
    "quality='' 与 null 同义",
  );
  assert.equal(
    movieRelativeTargetPath(drama, '   ', 'bu-han-dang.mp4'),
    '不汗党 (2017)/不汗党 (2017).mp4',
    '全空白按没有画质处理（不能折成 untitled）',
  );
  // 其它扩展名走同一规则。
  assert.equal(
    movieRelativeTargetPath({ ...drama, year: null }, null, 'bu-han-dang.mkv'),
    '不汗党/不汗党.mkv',
  );
  // 有画质时逐字不变。
  assert.equal(
    movieRelativeTargetPath(drama, '2160p', 'bu-han-dang.mp4'),
    '不汗党 (2017)/不汗党 (2017) - 2160p.mp4',
  );
});

test('电影命名：剧名 (年份)/剧名 (年份) - 2160p.ext，无 SxxEyy', () => {
  const drama = {
    id: 1,
    title: '尚公主',
    year: 2026,
    total_episodes: null,
    status: 'watching',
    poster_url: null,
    notes: null,
    created_at: '',
    updated_at: '',
    media_type: 'movie',
    // 正典 `DramaRow` 的两列（`dramas` 真实列，这里的手写字面量需补齐）。
    aired_episodes: null,
    variety_format: null,
  };
  assert.equal(
    movieRelativeTargetPath(drama, '2160p', 'shang.mp4'),
    '尚公主 (2026)/尚公主 (2026) - 2160p.mp4',
  );
  assert.equal(
    movieRelativeTargetPath({ ...drama, year: null }, '1080p', 'shang.mkv'),
    '尚公主/尚公主 - 1080p.mkv',
  );
  const candidate = {
    id: 1,
    subscription_id: 1,
    source_id: 1,
    drama_id: 1,
    message_key: 'm',
    message_link: null,
    raw_text: '',
    parsed_season: null,
    parsed_episode: null,
    parsed_range_from: null,
    parsed_range_to: null,
    parsed_quality: null,
    parsed_collection: 0,
    quality: '2160p',
    size_bytes: null,
    width: null,
    height: null,
    duration_seconds: null,
    video_codec: null,
    attachment_key: 'a',
    attachment_name: 'shang.mp4',
    verdict: 'matched',
    reason: '',
    review_state: 'auto',
    season_number: null,
    episode_number: null,
    air_date: null,
    part: null,
    first_seen_at: '',
    updated_at: '',
  };
  assert.equal(
    candidateRelativeTargetPath(candidate, drama as never, 1, 1),
    '尚公主 (2026)/尚公主 (2026) - 2160p.mp4',
    'movie 不生成 SxxEyy',
  );
});

/* ------------------------------------------------------------------ */
/* scheduler / download E2E                                           */
/* ------------------------------------------------------------------ */

test('电影订阅扫描：只建 1 个幂等任务（无集数任务）、电影命名、入库后不重复', async () => {
  const scene = await createScene();
  const client = api(scene);
  try {
    const drama = await createDrama(client, {
      title: '尚公主',
      year: 2026,
      totalEpisodes: 40,
      mediaType: 'movie',
    });
    await saveSubscription(scene, drama.id);

    const firstScan = await client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(firstScan.status, 200, JSON.stringify(firstScan.body));
    const scan = firstScan.body.scan;
    assert.equal(scan.mediaType, 'movie');
    assert.equal(scan.tasksCreated, 1);
    assert.equal(firstScan.body.hint, undefined);

    const tasks = all<{ id: number; idempotency_key: string; target_path: string; episode_id: number | null; state: string }>(
      'SELECT id, idempotency_key, target_path, episode_id, state FROM download_tasks',
    );
    assert.equal(tasks.length, 1);
    assert.match(tasks[0]!.idempotency_key, /^subscription:\d+:movie$/);
    assert.equal(tasks[0]!.target_path, '尚公主 (2026)/尚公主 (2026) - 2160p.mp4');
    assert.equal(tasks[0]!.state, 'queued');
    assert.ok(tasks[0]!.episode_id !== null, '内部锚点行用于 media_files.episode_id');

    // Repeated scan is idempotent (no second task).
    const secondScan = await client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(secondScan.body.scan.tasksCreated, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);

    // One worker tick completes the movie download; coverage stays movie-shaped.
    const tick = await scene.t.client.post('/api/_test/tick');
    assert.equal(tick.status, 200);
    assert.equal(count("SELECT COUNT(*) AS n FROM media_files WHERE verify_state != 'missing'"), 1);

    const detail = await client.get(`/api/dramas/${drama.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.mediaType, 'movie');
    assert.equal(detail.body.coverage.special, 'movie');
    assert.equal(detail.body.coverage.missingTotal, 0);
    assert.equal(detail.body.coverage.upcomingCount, 0);
    assert.equal(detail.body.coverage.have, 1);
    // Single-resource semantics: no season/episode aggregates are exposed.
    assert.deepEqual(detail.body.episodes, []);
    assert.deepEqual(detail.body.seasons, []);
    const episodes = await client.get(`/api/dramas/${drama.id}/episodes`);
    assert.equal(episodes.status, 200);
    assert.deepEqual(episodes.body.episodes, []);

    const thirdScan = await client.post(`/api/dramas/${drama.id}/scan`, { queueMissing: true });
    assert.equal(thirdScan.body.scan.tasksCreated, 0, '已入库后不再建任务');
  } finally {
    await scene.t.close();
  }
});

/* ------------------------------------------------------------------ */
/* manual movie endpoint + reviewState filter                         */
/* ------------------------------------------------------------------ */

test('手动电影下载接口：成功/重复/非电影/无候选 的错误语义', async () => {
  const scene = await createScene();
  const client = api(scene);
  try {
    const movie = await createDrama(client, { title: '误杀', year: 2026, mediaType: 'movie' });
    await saveSubscription(scene, movie.id);
    // Ingest candidates without queueing so the manual endpoint is the one creating the task.
    const scan = await client.post(`/api/dramas/${movie.id}/scan`, { queueMissing: false });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates WHERE verdict = ?', 'matched'), 1);

    const first = await client.post(`/api/dramas/${movie.id}/movie/download`);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(typeof first.body.taskId, 'number');
    assert.match(first.body.message, /已创建电影下载任务/);
    assert.equal(first.body.task.targetPath, '误杀 (2026)/误杀 (2026) - 2160p.mp4');

    const again = await client.post(`/api/dramas/${movie.id}/movie/download`);
    assert.equal(again.status, 409);
    assert.match(again.body.error.message, /进行中的下载任务/);

    const tv = await createDrama(client, { title: '测试剧', mediaType: 'tv' });
    const notMovie = await client.post(`/api/dramas/${tv.id}/movie/download`);
    assert.equal(notMovie.status, 400);
    assert.match(notMovie.body.error.message, /不是电影类型/);

    const emptyMovie = await createDrama(client, { title: '没有资源的电影', year: 2025, mediaType: 'movie' });
    await saveSubscription(scene, emptyMovie.id);
    await client.post(`/api/dramas/${emptyMovie.id}/scan`, { queueMissing: false });
    const noCandidate = await client.post(`/api/dramas/${emptyMovie.id}/movie/download`);
    assert.equal(noCandidate.status, 409);
    assert.match(noCandidate.body.error.message, /未找到可下载的电影资源/);
  } finally {
    await scene.t.close();
  }
});

test('候选 reviewState 服务端过滤（needs_review|confirmed|rejected），非法值 400', async () => {
  const scene = await createScene();
  const client = api(scene);
  try {
    const tv = await createDrama(client, { title: '测试剧', year: 2026, mediaType: 'tv' });
    await saveSubscription(scene, tv.id, { include: ['测试剧'], qualityPref: '2160p' });
    const scan = await client.post(`/api/dramas/${tv.id}/scan`, { queueMissing: true });
    assert.equal(scan.status, 200, JSON.stringify(scan.body));
    // Unlabelled quality + 2160p preference → needs_review candidate.
    assert.equal(
      count("SELECT COUNT(*) AS n FROM candidates WHERE verdict = 'needs_review'"),
      1,
    );

    const needsReview = await client.get(
      `/api/dramas/${tv.id}/candidates?reviewState=needs_review`,
    );
    assert.equal(needsReview.status, 200);
    assert.equal(needsReview.body.candidates.length, 1);
    assert.equal(needsReview.body.candidates[0].reviewState, 'needs_review');

    const confirmed = await client.get(`/api/dramas/${tv.id}/candidates?reviewState=confirmed`);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.candidates.length, 0);

    const allCandidates = await client.get(`/api/dramas/${tv.id}/candidates`);
    assert.equal(allCandidates.body.candidates.length, 3, '不传参数返回全部候选');

    const invalid = await client.get(`/api/dramas/${tv.id}/candidates?reviewState=auto`);
    assert.equal(invalid.status, 400);
  } finally {
    await scene.t.close();
  }
});
