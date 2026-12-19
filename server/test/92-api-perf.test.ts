import assert from 'node:assert/strict';
import path from 'node:path';
import { StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { all, get, run, transaction } from '../src/db/index.ts';
import { mediaFileDto } from '../src/services/media-file-read.ts';
import {
  CANDIDATE_OFFSET_MAX,
  CANDIDATE_PAGE_DEFAULT,
  CANDIDATE_PAGE_MAX,
  candidateDto,
  clampCandidateLimit,
  getDramaDetail,
} from '../src/services/catalog.ts';
import type { CandidateRow } from '../src/services/download.ts';
import type { MediaFileRow } from '../src/services/archive.ts';
import type {
  WireCandidate,
  WireCoverage,
  WireLibraryGroup,
  WireSubscription,
} from '../../shared/wire.ts';
import { createTestApp, seedSubscription } from '../src/testing/harness.ts';

/**
 * 92 — read-path performance work: the wire contract must not move.
 *
 * The optimisations under test (`routes/library.ts`, `routes/home.ts`,
 * `routes/tasks.ts`, `services/catalog.ts`, `services/coverage.ts`,
 * `services/units.ts`) changed *how* the rows are read, never *what* is
 * returned:
 *
 *  - candidate lists read an explicit projection instead of `SELECT *` and order
 *    by `id` in memory instead of leaving SQLite's sorter to do it;
 *  - the drama detail derives the aired boundary once and reuses it for the
 *    coverage DTO instead of deriving it twice;
 *  - the library groups through a keyed index instead of `Array.find`;
 *  - the dashboard counters are one statement with scalar sub-selects;
 *  - `media_files` reads name the columns the DTO serialises;
 *  - `GET /api/dramas/:id` no longer embeds the subscription's whole candidate
 *    list unless the caller asks for it (`?include=candidates`), and the read is
 *    *skipped*, not filtered after the fact (counted below).
 *
 * So every assertion here compares the *response* against a literal built from a
 * fixed fixture (and against a `SELECT *`-based reference DTO, which is what the
 * old code produced). A field that the new projection forgot shows up as a
 * missing/undefined key and fails the deep equal.
 *
 * The fixture is written with fixed timestamps and ids, so nothing below depends
 * on the clock except `completedToday`, which is asserted by the same UTC-day
 * rule the route documents.
 */

const AT = '2026-01-01T00:00:00.000Z';
const ARCHIVED_AT = '2026-01-02T00:00:00.000Z';
const SHA = 'a'.repeat(64);

const CANDIDATE_KEYS = [
  'airDate',
  'attachmentKey',
  'attachmentName',
  'dramaId',
  'episode',
  'episodeNumber',
  'firstSeenAt',
  'id',
  'messageKey',
  'messageLink',
  'parsed',
  'part',
  'quality',
  'rawText',
  'reason',
  'reviewState',
  'season',
  'seasonNumber',
  'sizeBytes',
  'sourceId',
  'subscriptionId',
  'updatedAt',
  'verdict',
].sort();

const MEDIA_FILE_KEYS = [
  'absolutePath',
  'archivedAt',
  'dramaId',
  'episodeId',
  'id',
  'mergedAt',
  'mergedSegmentCount',
  'path',
  'quality',
  'sha256',
  'sizeBytes',
  'taskId',
  'verifyState',
].sort();

/**
 * Executed statements while `body` runs, with the number of rows each returned.
 *
 * `StatementSync.prototype.all` / `.get` are patched around the call only (the
 * same instrument `129-queueing-availability-snapshot.test.ts` uses), and
 * everything is restored in `finally`. The point of this test is the *read*:
 * with the default detail response the candidate-history statement must not run
 * at all, and with `?include=candidates` it must run once and return every row.
 */
function statementsDuring(body: () => Promise<void>): Promise<{ sql: string; rows: number }[]> {
  const proto = StatementSync.prototype as unknown as Record<string, unknown>;
  const originalAll = proto.all as (this: { sourceSQL: string }, ...args: unknown[]) => unknown[];
  const originalGet = proto.get as (this: { sourceSQL: string }, ...args: unknown[]) => unknown;
  const seen: { sql: string; rows: number }[] = [];
  const record = (self: { sourceSQL: string }, rows: number): void => {
    seen.push({ sql: typeof self.sourceSQL === 'string' ? self.sourceSQL : '', rows });
  };
  proto.all = function patchedAll(this: { sourceSQL: string }, ...args: unknown[]): unknown[] {
    const rows = originalAll.call(this, ...args);
    record(this, Array.isArray(rows) ? rows.length : 0);
    return rows;
  };
  proto.get = function patchedGet(this: { sourceSQL: string }, ...args: unknown[]): unknown {
    const row = originalGet.call(this, ...args);
    record(this, row === undefined ? 0 : 1);
    return row;
  };
  return Promise.resolve()
    .then(body)
    .then(
      () => seen,
      (error: unknown) => {
        throw error;
      },
    )
    .finally(() => {
      proto.all = originalAll;
      proto.get = originalGet;
    });
}

/**
 * The candidate-history reads of one request.
 *
 * The history statement is the only candidate query that selects `raw_text`
 * (the DTO projection); the coverage/units reads select availability columns and
 * an aggregate returns one row. Matching on the projection keeps this check
 * about "was the list read", not about how many statements a request runs.
 */
function candidateHistoryReads(statements: readonly { sql: string; rows: number }[]): {
  sql: string;
  rows: number;
}[] {
  return statements.filter(
    (statement) => /\bFROM candidates\b/.test(statement.sql) && /\braw_text\b/.test(statement.sql),
  );
}

/** Largest row count any statement returned while reading `candidates`. */
function maxCandidateRows(statements: readonly { sql: string; rows: number }[]): number {
  return statements
    .filter((statement) => /\bFROM candidates\b/.test(statement.sql))
    .reduce((max, statement) => Math.max(max, statement.rows), 0);
}

interface SeedIds {
  sourceId: number;
  dramaA: number;
  dramaB: number;
  subscriptionA: number;
  subscriptionB: number;
  taskId: number;
  mediaIds: number[];
  candidateIds: number[];
}

function seedFixture(): SeedIds {
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, created_at, updated_at)
       VALUES ('perf-src', '性能来源', '@perf', 'healthy', ?, ?)`,
      AT,
      AT,
    ).lastInsertRowid,
  );
  const insertDrama = (title: string, year: number, total: number): number =>
    Number(
      run(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES (?, ?, ?, 'watching', 'tv', ?, ?)`,
        title,
        year,
        total,
        AT,
        AT,
      ).lastInsertRowid,
    );
  const dramaA = insertDrama('A 剧', 2026, 6);
  const dramaB = insertDrama('B 剧', 2025, 2);
  run('INSERT INTO drama_aliases (drama_id, alias, sort_order) VALUES (?, ?, 0)', dramaA, 'A别名');
  run('INSERT INTO drama_aliases (drama_id, alias, sort_order) VALUES (?, ?, 1)', dramaA, 'A second');
  // A season row without episodes must still be reported by `seasonSummaries`.
  run('INSERT INTO seasons (drama_id, number) VALUES (?, 1)', dramaA);
  run('INSERT INTO seasons (drama_id, number) VALUES (?, 2)', dramaA);
  run('INSERT INTO seasons (drama_id, number) VALUES (?, 1)', dramaB);

  const insertEpisode = (dramaId: number, episode: number, title: string): number =>
    Number(
      run(
        `INSERT INTO episodes (drama_id, season_number, episode_number, title)
         VALUES (?, 1, ?, ?)`,
        dramaId,
        episode,
        title,
      ).lastInsertRowid,
    );
  const episodeA1 = insertEpisode(dramaA, 1, '第1集');
  const episodeA2 = insertEpisode(dramaA, 2, '第2集');
  const episodeB1 = insertEpisode(dramaB, 1, 'B第1集');

  const subscriptionA = seedSubscription({
    dramaId: dramaA,
    sourceId,
    startEpisode: 1,
    include: ['A'],
    at: AT,
  });
  // One subscription per drama: the detail payload lists the candidates of *its*
  // subscription, so drama B's row must not ride on drama A's rule.
  const subscriptionB = seedSubscription({
    dramaId: dramaB,
    sourceId,
    startEpisode: 1,
    include: ['B'],
    at: AT,
  });

  const insertMedia = (
    dramaId: number,
    episodeId: number,
    file: string,
    task: number | null,
    archivedAt = ARCHIVED_AT,
  ): number =>
    Number(
      run(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
            archived_at, created_at)
         VALUES (?, ?, ?, '1080p', ?, 2048, ?, 'verified', ?, ?)`,
        dramaId,
        episodeId,
        task,
        file,
        SHA,
        archivedAt,
        AT,
      ).lastInsertRowid,
    );
  // Two files for episode 1: the episode DTO must expose both, ordered by media id.
  const mediaIds = [
    insertMedia(dramaA, episodeA1, 'A 剧/S01E01.mp4', null),
    insertMedia(dramaA, episodeA1, 'A 剧/S01E01.seg2.mp4', null),
    insertMedia(dramaA, episodeA2, 'A 剧/S01E02.mp4', null),
    // Archived "now" so `completedToday` (UTC day boundary) is deterministic.
    insertMedia(dramaB, episodeB1, 'B 剧/S01E01.mp4', null, new Date().toISOString()),
  ];

  const insertCandidate = (spec: {
    dramaId: number;
    subscriptionId?: number;
    episode: number;
    verdict: string;
    reviewState: string;
    key: string;
    parsed?: boolean;
    media?: boolean;
  }): number =>
    Number(
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
            parsed_quality, parsed_collection, quality, size_bytes, width, height,
            duration_seconds, video_codec, attachment_key, attachment_name, verdict,
            reason, review_state, season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        spec.subscriptionId ?? subscriptionA,
        sourceId,
        spec.dramaId,
        spec.key,
        `https://t.me/perf-src/${spec.key}`,
        `消息 ${spec.key}`,
        spec.parsed ? 1 : null,
        spec.parsed ? spec.episode : null,
        spec.parsed ? spec.episode : null,
        spec.parsed ? spec.episode : null,
        spec.parsed ? '1080p' : null,
        spec.parsed ? 0 : 0,
        '1080p',
        2048,
        spec.media ? 1920 : null,
        spec.media ? 1080 : null,
        spec.media ? 1432.5 : null,
        spec.media ? 'h264' : null,
        spec.key,
        `${spec.key}.mp4`,
        spec.verdict,
        spec.verdict === 'matched' ? '匹配成功' : '未匹配',
        spec.reviewState,
        spec.episode,
        AT,
        AT,
      ).lastInsertRowid,
    );
  const candidateIds = [
    insertCandidate({ dramaId: dramaA, episode: 1, verdict: 'matched', reviewState: 'auto', key: 'm1', parsed: true, media: true }),
    insertCandidate({ dramaId: dramaA, episode: 2, verdict: 'matched', reviewState: 'auto', key: 'm2' }),
    insertCandidate({ dramaId: dramaA, episode: 3, verdict: 'matched', reviewState: 'auto', key: 'm3' }),
    insertCandidate({ dramaId: dramaA, episode: 4, verdict: 'excluded', reviewState: 'auto', key: 'm4' }),
    insertCandidate({ dramaId: dramaA, episode: 5, verdict: 'needs_review', reviewState: 'needs_review', key: 'm5' }),
    insertCandidate({
      dramaId: dramaB,
      subscriptionId: subscriptionB,
      episode: 1,
      verdict: 'matched',
      reviewState: 'auto',
      key: 'b1',
    }),
  ];
  // The task references the first candidate and the first episode (FK order).
  const taskId = Number(
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, state,
          created_at, updated_at)
       VALUES ('perf-task-1', 'download', ?, ?, ?, 'A 剧/S01E01.mp4', 'completed', ?, ?)`,
      candidateIds[0],
      episodeA1,
      dramaA,
      AT,
      AT,
    ).lastInsertRowid,
  );
  // Attach the first media row to the task (the task detail reads it back).
  run('UPDATE media_files SET task_id = ? WHERE id = ?', taskId, mediaIds[0]);

  return { sourceId, dramaA, dramaB, subscriptionA, subscriptionB, taskId, mediaIds, candidateIds };
}

test('92 读路径优化后：候选/详情/媒体库/首页/任务的返回结构与固定 fixture 一致', async (t) => {
  const app = await createTestApp({ initialized: true });
  try {
    const ids = seedFixture();
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    /** The pre-optimisation reference: full rows through the same serialiser. */
    const referenceCandidates = (dramaId: number): WireCandidate[] =>
      all<CandidateRow>('SELECT * FROM candidates WHERE drama_id = ? ORDER BY id ASC', dramaId).map(
        candidateDto,
      );

    await t.test('GET /api/dramas/:id/candidates 与 SELECT * 参考结果逐字段相同', async () => {
      const response = await app.client.get(`/api/dramas/${ids.dramaA}/candidates`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body as {
        candidates: WireCandidate[];
        total: number;
        limit: number;
        offset: number;
        truncated: boolean;
      };
      // Additive envelope: the list keeps its place, the page facts are new.
      assert.deepEqual(Object.keys(body).sort(), [
        'candidates',
        'limit',
        'offset',
        'total',
        'truncated',
      ]);
      assert.equal(body.total, 5);
      assert.equal(body.limit, 1000, '默认页大小 1000');
      assert.equal(body.offset, 0);
      assert.equal(body.truncated, false, '5 行 < 1000，不截断');

      const expected = referenceCandidates(ids.dramaA);
      assert.equal(expected.length, 5);
      assert.deepEqual(body.candidates, expected, '窄列投影 + 内存排序必须与整行读取等价');
      // Ordering: `ORDER BY id ASC`, now applied in memory.
      assert.deepEqual(
        body.candidates.map((row) => row.id),
        ids.candidateIds.slice(0, 5),
      );
      for (const candidate of body.candidates) {
        assert.deepEqual(Object.keys(candidate).sort(), CANDIDATE_KEYS);
      }
      // The wide-only columns must not leak into the wire shape.
      const first = body.candidates[0] as WireCandidate & Record<string, unknown>;
      for (const column of ['width', 'height', 'duration_seconds', 'video_codec', 'segment_base', 'segment_index']) {
        assert.equal(column in first, false, `${column} 不属于候选 DTO`);
      }
    });

    await t.test('过滤参数仍是服务端过滤，且与参考结果一致', async () => {
      const confirmed = await app.client.get(
        `/api/dramas/${ids.dramaA}/candidates?reviewState=confirmed`,
      );
      assert.equal(confirmed.status, 200);
      assert.deepEqual((confirmed.body as { candidates: WireCandidate[] }).candidates, []);

      const matched = await app.client.get(`/api/dramas/${ids.dramaA}/candidates?verdict=matched`);
      assert.equal(matched.status, 200);
      const matchedIds = (matched.body as { candidates: WireCandidate[] }).candidates.map((c) => c.id);
      assert.deepEqual(matchedIds, ids.candidateIds.slice(0, 3));

      const excluded = await app.client.get(
        `/api/dramas/${ids.dramaA}/candidates?verdict=excluded`,
      );
      assert.deepEqual(
        (excluded.body as { candidates: WireCandidate[] }).candidates.map((c) => c.id),
        [ids.candidateIds[3]],
      );
      // `rejected` is a review state, not a stored verdict.
      assert.equal(
        (await app.client.get(`/api/dramas/${ids.dramaA}/candidates?verdict=rejected`)).status,
        400,
      );
      assert.equal(
        (await app.client.get('/api/dramas/9999/candidates')).status,
        404,
        '存在性校验仍是 404（改为单次主键探测后语义不变）',
      );
    });

    await t.test('GET /api/dramas/:id?include=candidates 详情：字段、集数、季汇总、覆盖度完全不变', async () => {
      const response = await app.client.get(`/api/dramas/${ids.dramaA}?include=candidates`);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body as Record<string, unknown> & {
        seasons: unknown;
        episodes: unknown;
        coverage: WireCoverage;
        subscription: WireSubscription;
        candidates: WireCandidate[];
      };

      const episodeIdA1 = get<{ id: number }>(
        'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 1',
        ids.dramaA,
      )!.id;
      const episodeIdA2 = get<{ id: number }>(
        'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 2',
        ids.dramaA,
      )!.id;

      const expectedEpisodes = [
        {
          id: episodeIdA1,
          dramaId: ids.dramaA,
          season: 1,
          episode: 1,
          title: '第1集',
          airDate: null,
          part: null,
          hasMedia: true,
          mediaFileId: ids.mediaIds[0],
        },
        {
          id: episodeIdA2,
          dramaId: ids.dramaA,
          season: 1,
          episode: 2,
          title: '第2集',
          airDate: null,
          part: null,
          hasMedia: true,
          mediaFileId: ids.mediaIds[2],
        },
      ];
      assert.deepEqual(body.episodes, expectedEpisodes);
      assert.deepEqual(body.seasons, [
        { number: 1, episodeCount: 2 },
        { number: 2, episodeCount: 0 },
      ]);
      // The detail embeds the same candidate list the dedicated endpoint serves.
      assert.deepEqual(body.candidates, referenceCandidates(ids.dramaA));

      const expectedCoverage: WireCoverage = {
        have: 2,
        missing: [{ season: 1, episode: 3 }],
        missingTotal: 1,
        downloadableMissing: [{ season: 1, episode: 3 }],
        downloadableMissingCount: 1,
        unlocatedMissingCount: 0,
        total: 6,
        totalKnown: true,
        season: 1,
        missingEpisodes: [{ season: 1, episode: 3 }],
        knownAiredEpisode: 3,
        airedBoundarySource: 'observed',
        observedMaxEpisode: 3,
        crossObservedMaxEpisode: 0,
        completedAutoDetected: false,
        upcoming: [
          { season: 1, episode: 4 },
          { season: 1, episode: 5 },
          { season: 1, episode: 6 },
        ],
        upcomingCount: 3,
        airedMissing: [{ season: 1, episode: 3 }],
        airedMissingCount: 1,
        mediaType: 'tv',
        special: null,
        mode: 'episode',
        missingDates: [],
        downloadableMissingDates: [],
        observedDates: [],
        archivedDates: [],
      };
      assert.deepEqual(body.coverage, expectedCoverage);

      assert.equal(body.id, ids.dramaA);
      assert.equal(body.title, 'A 剧');
      assert.deepEqual(body.aliases, ['A别名', 'A second']);
      assert.equal(body.totalEpisodes, 6);
      assert.equal(body.airedEpisodes, null);
      assert.equal(body.status, 'watching');
      assert.equal(body.varietyFormat, null);
      assert.equal(body.progress, null);
      assert.equal(body.createdAt, AT);
      assert.equal(body.updatedAt, AT);
      assert.equal(body.mediaType, 'tv');
      assert.deepEqual(body.cast, []);
      assert.deepEqual(body.directors, []);
      assert.deepEqual(body.genres, []);
      assert.deepEqual(body.subscription, {
        id: ids.subscriptionA,
        dramaId: ids.dramaA,
        sourceId: ids.sourceId,
        include: ['A'],
        exclude: [],
        qualityPref: null,
        startEpisode: 1,
        scheduleIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
        enabled: true,
        ruleVersion: 1,
        lastScanAt: null,
        nextRunAt: null,
        missing: [],
        backfillDone: false,
        backfillPages: 0,
        initialCatchupRemaining: 0,
        allowSmallFiles: false,
        createdAt: AT,
        updatedAt: AT,
      });

      // Two identical requests must serialise identically (no hidden state).
      const again = await app.client.get(`/api/dramas/${ids.dramaA}?include=candidates`);
      assert.equal(JSON.stringify(again.body), JSON.stringify(body));
    });

    await t.test('GET /api/library：按剧/季/集分组与排序不变（键控索引）', async () => {
      const response = await app.client.get('/api/library');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body as { groups: WireLibraryGroup[] };
      assert.deepEqual(Object.keys(body), ['groups']);
      assert.deepEqual(
        body.groups.map((group) => group.dramaId),
        [ids.dramaA, ids.dramaB],
        '按剧名 COLLATE NOCASE 排序',
      );

      const mediaById = new Map(
        all<MediaFileRow>('SELECT * FROM media_files').map((row) => [row.id, mediaFileDto(row)]),
      );
      const groupA = body.groups[0]!;
      assert.equal(groupA.title, 'A 剧');
      assert.deepEqual(
        groupA.seasons.map((season) => season.season),
        [1],
      );
      const seasonA = groupA.seasons[0]!;
      assert.deepEqual(
        seasonA.episodes.map((episode) => episode.episodeNumber),
        [1, 2],
      );
      assert.deepEqual(seasonA.episodes[0]!.mediaFiles, [
        mediaById.get(ids.mediaIds[0]),
        mediaById.get(ids.mediaIds[1]),
      ]);
      assert.equal(seasonA.episodes[0]!.title, '第1集');
      assert.equal(seasonA.episodes[0]!.airDate, null);
      assert.equal(seasonA.episodes[0]!.part, null);
      assert.deepEqual(seasonA.episodes[1]!.mediaFiles, [mediaById.get(ids.mediaIds[2])]);
      for (const mediaFile of seasonA.episodes[0]!.mediaFiles) {
        assert.deepEqual(Object.keys(mediaFile).sort(), MEDIA_FILE_KEYS);
        assert.equal(
          mediaFile.absolutePath,
          path.resolve(app.config.mediaDir, mediaFile.path),
        );
      }
      assert.deepEqual(
        body.groups[1]!.seasons[0]!.episodes[0]!.mediaFiles,
        [mediaById.get(ids.mediaIds[3])],
      );
    });

    await t.test('GET /api/home/summary：计数仍是同一组数字（单条 SQL 聚合）', async () => {
      const response = await app.client.get('/api/home/summary');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body as Record<string, unknown> & {
        storage: { mediaOk: boolean; reason: string | null };
        telegram: { state: string };
      };
      const { storage, telegram, ...counters } = body;
      assert.deepEqual(counters, {
        tracking: 2,
        // The fixture archives one file "now", the rest in the past.
        completedToday: 1,
        downloading: 0,
        needsAttention: 0,
        sources: { count: 1, healthy: 1 },
        missingTotal: 0,
      });
      assert.equal(storage.mediaOk, true);
      assert.equal(storage.reason, null);
      assert.equal(typeof telegram.state, 'string');
      assert.deepEqual(Object.keys(body).sort(), [
        'completedToday',
        'downloading',
        'missingTotal',
        'needsAttention',
        'sources',
        'storage',
        'telegram',
        'tracking',
      ]);
    });

    await t.test('GET /api/dramas：列表顺序、进度与别名不随窄列读取改变', async () => {
      const response = await app.client.get('/api/dramas');
      assert.equal(response.status, 200);
      const body = response.body as {
        dramas: { id: number; title: string; aliases: string[]; mediaType: string; progress: unknown }[];
      };
      assert.deepEqual(
        body.dramas.map((drama) => drama.id),
        [ids.dramaB, ids.dramaA],
        '按 updated_at DESC, id DESC',
      );
      const dramaA = body.dramas.find((drama) => drama.id === ids.dramaA)!;
      assert.deepEqual(dramaA.aliases, ['A别名', 'A second']);
      assert.equal(dramaA.mediaType, 'tv');
      // `availability: 'all'` — three media rows on drama A, two of them count as
      // distinct episodes.
      assert.deepEqual(dramaA.progress, {
        have: 2,
        total: 6,
        latestArchivedAt: ARCHIVED_AT,
        missing: 0,
      });
    });

    await t.test('GET /api/tasks 与 /api/tasks/:id：媒体文件窄列不丢字段', async () => {
      const list = await app.client.get('/api/tasks');
      assert.equal(list.status, 200);
      const page = list.body as {
        tasks: { id: number; dramaTitle: string | null; source: unknown }[];
        total: number;
      };
      assert.equal(page.total, 1);
      assert.deepEqual(Object.keys(page.tasks[0]!).includes('dramaTitle'), true);
      assert.equal(page.tasks[0]!.dramaTitle, 'A 剧');
      assert.deepEqual(page.tasks[0]!.source, {
        kind: 'channel',
        title: '性能来源',
        username: '@perf',
      });

      const detail = await app.client.get(`/api/tasks/${ids.taskId}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      const body = detail.body as {
        task: { id: number; dramaTitle: string | null };
        mediaFile: Record<string, unknown> | null;
        candidate: WireCandidate | null;
        episode: { id: number; season: number; episode: number } | null;
        attempts: unknown[];
      };
      assert.equal(body.task.id, ids.taskId);
      assert.deepEqual(body.attempts, []);
      assert.deepEqual(
        body.episode && { id: body.episode.id, season: body.episode.season, episode: body.episode.episode },
        { id: get<{ id: number }>('SELECT id FROM episodes WHERE drama_id = ? AND episode_number = 1', ids.dramaA)!.id, season: 1, episode: 1 },
      );
      assert.equal(body.candidate?.id, ids.candidateIds[0]);
      assert.deepEqual(body.mediaFile, mediaFileDto(
        all<MediaFileRow>('SELECT * FROM media_files WHERE task_id = ?', ids.taskId)[0]!,
      ));
      assert.deepEqual(Object.keys(body.mediaFile ?? {}).sort(), MEDIA_FILE_KEYS);
    });

    await t.test('GET /api/dramas/:id/episodes：存在性校验与返回结构不变', async () => {
      const response = await app.client.get(`/api/dramas/${ids.dramaA}/episodes`);
      assert.equal(response.status, 200);
      const body = response.body as { episodes: { id: number; episode: number }[] };
      assert.deepEqual(Object.keys(body), ['episodes']);
      assert.deepEqual(
        body.episodes.map((episode) => episode.episode),
        [1, 2],
      );
      assert.equal((await app.client.get('/api/dramas/9999/episodes')).status, 404);
    });

    await t.test('默认详情不含候选，且 SQL 层根本不查候选历史', async () => {
      // Service level: the statement counter sees exactly what the read does.
      const plain = await statementsDuring(async () => {
        const detail = getDramaDetail(ids.dramaA);
        assert.deepEqual(detail.candidates, []);
      });
      assert.deepEqual(
        candidateHistoryReads(plain),
        [],
        '默认详情不得执行候选列表查询（不是查了再丢掉）',
      );

      const included = await statementsDuring(async () => {
        const detail = getDramaDetail(ids.dramaA, { includeCandidates: true });
        assert.equal(detail.candidates.length, 5);
      });
      assert.equal(candidateHistoryReads(included).length, 1, '显式要求时只查一次');
      assert.equal(
        candidateHistoryReads(included)[0]!.rows,
        5,
        '显式要求时返回全部候选（不裁剪）',
      );
      assert.ok(
        maxCandidateRows(plain) < maxCandidateRows(included),
        '默认读的候选行数必须远小于全量读',
      );

      // HTTP level: the default payload carries the same object without the list.
      const response = await app.client.get(`/api/dramas/${ids.dramaA}`);
      assert.equal(response.status, 200);
      const body = response.body as {
        candidates: WireCandidate[];
        candidatesTotal: number;
        candidatesTruncated: boolean;
      };
      assert.deepEqual(body.candidates, []);
      // Present-but-zero, never `undefined`: the field must decode on the client.
      assert.equal(body.candidatesTotal, 0);
      assert.equal(body.candidatesTruncated, false);
      assert.equal('candidatesTotal' in body, true);
      assert.equal('candidatesTruncated' in body, true);
      assert.deepEqual(
        Object.keys(body).sort(),
        [
          'airedEpisodes',
          'aliases',
          'candidates',
          'candidatesTotal',
          'candidatesTruncated',
          'cast',
          'coverage',
          'createdAt',
          'directors',
          'episodeRuntime',
          'episodes',
          'firstAirDate',
          'genres',
          'id',
          'language',
          'mediaType',
          'metadataConfidence',
          'metadataFetchedAt',
          'metadataNote',
          'metadataProvider',
          'notes',
          'posterUrl',
          'progress',
          'region',
          'seasons',
          'status',
          'subscription',
          'synopsis',
          'title',
          'totalEpisodes',
          'updatedAt',
          'varietyFormat',
          'year',
        ],
        '除候选列表外，详情字段集合未变',
      );
    });

    await t.test('?include=all 与 ?include=candidates 等价，非法值 400', async () => {
      const byCandidates = await app.client.get(
        `/api/dramas/${ids.dramaA}?include=candidates`,
      );
      const byAll = await app.client.get(`/api/dramas/${ids.dramaA}?include=all`);
      assert.equal(byAll.status, 200);
      assert.equal(
        JSON.stringify(byAll.body),
        JSON.stringify(byCandidates.body),
        'include=all 必须与 include=candidates 完全相同',
      );
      assert.equal(
        (await app.client.get(`/api/dramas/${ids.dramaA}?include=bogus`)).status,
        400,
        '封闭词表：未知 include 值是客户端错误',
      );
      assert.equal(
        (byCandidates.body as { candidates: WireCandidate[] }).candidates.length,
        5,
      );
    });

    await t.test('metadata 路由不再顺带查候选', async () => {
      // `POST /metadata/refresh` and `PUT /metadata` only read `detail.drama`; both
      // used to pay for the full candidate list. They must not even read it now.
      const statements = await statementsDuring(async () => {
        const patched = await app.client.put(`/api/dramas/${ids.dramaA}/metadata`, {
          synopsis: '一句简介',
        });
        assert.equal(patched.status, 200, JSON.stringify(patched.body));
      });
      assert.deepEqual(
        candidateHistoryReads(statements),
        [],
        'metadata 写入路径也不得读候选列表',
      );
      const patched = await app.client.put(`/api/dramas/${ids.dramaA}/metadata`, {
        synopsis: '一句简介',
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.deepEqual(Object.keys(patched.body as Record<string, unknown>).sort(), [
        'drama',
        'metadata',
      ]);
      assert.equal('candidates' in (patched.body as Record<string, unknown>), false);
      const drama = (patched.body as { drama: Record<string, unknown> }).drama;
      assert.equal(drama.synopsis, '一句简介');
      assert.equal(drama.id, ids.dramaA);
    });

    await t.test('写入后立即读取仍是新值（读路径没有缓存）', async () => {
      const before = await app.client.get(`/api/dramas/${ids.dramaA}`);
      assert.equal((before.body as { totalEpisodes: number }).totalEpisodes, 6);
      assert.deepEqual((before.body as { candidates: unknown[] }).candidates, [], '默认详情无候选');
      const patched = await app.client.patch(`/api/dramas/${ids.dramaA}`, { totalEpisodes: 8 });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      const after = await app.client.get(`/api/dramas/${ids.dramaA}`);
      assert.equal((after.body as { totalEpisodes: number }).totalEpisodes, 8);
    });
    await t.test('响应体实测：默认 < 64KB，include 时为整页（405 条 < 1000 上限，未截断）', async () => {
      // A detail response is "small" only if the history is big enough to matter:
      // 400 extra rows with a 200-char body make the include variant ~100 KB.
      for (let index = 0; index < 400; index += 1) {
        run(
          `INSERT INTO candidates
             (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
              attachment_key, attachment_name, verdict, reason, review_state,
              season_number, episode_number, first_seen_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'excluded', '体积样本', 'auto', 1, ?, ?, ?)`,
          ids.subscriptionA,
          ids.sourceId,
          ids.dramaA,
          `bulk-${index}`,
          `https://t.me/perf-src/bulk-${index}`,
          `体积样本 ${index} ${'x'.repeat(200)}`,
          `bulk-${index}`,
          `bulk-${index}.mp4`,
          1000 + index,
          AT,
          AT,
        );
      }

      const plain = await app.client.get(`/api/dramas/${ids.dramaA}`);
      const included = await app.client.get(`/api/dramas/${ids.dramaA}?include=candidates`);
      assert.equal(plain.status, 200);
      assert.equal(included.status, 200);
      const plainBytes = Buffer.byteLength(JSON.stringify(plain.body));
      const includedBytes = Buffer.byteLength(JSON.stringify(included.body));
      assert.deepEqual((plain.body as { candidates: WireCandidate[] }).candidates, []);
      assert.equal(
        (included.body as { candidates: WireCandidate[] }).candidates.length,
        5 + 400,
        'include 时一条不少',
      );
      assert.ok(plainBytes < 64 * 1024, `默认详情 ${plainBytes}B 必须 < 64KB`);
      assert.ok(
        includedBytes > 100 * 1024,
        `include 详情 ${includedBytes}B 应展示全量（> 100KB）`,
      );
      assert.ok(
        includedBytes > plainBytes * 5,
        `include/默认 体积比 ${(includedBytes / plainBytes).toFixed(1)}× 应显著`,
      );
    });

    await t.test('detail 的 include 与 /candidates 共用同一页窗口（两个出口逐元素相同）', async () => {
      // One drama, two outlets: the embedded list must be the very page the
      // dedicated endpoint serves — for the default window and for explicit ones.
      // (Earlier subtests already added rows to this drama, so the expected size
      // comes from the database, not from a literal.)
      const total = Number(
        get<{ n: number }>('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', ids.dramaA)!.n,
      );
      assert.ok(total > 3, 'compare窗口需要至少几条候选');

      const windows = [
        { label: '(默认)', detail: '', dedicated: '', offset: 0 },
        { label: 'limit=2&offset=1', detail: '&candidateLimit=2&candidateOffset=1', dedicated: '?limit=2&offset=1', offset: 1 },
        { label: 'limit=2&offset=' + (total - 1), detail: `&candidateLimit=2&candidateOffset=${total - 1}`, dedicated: `?limit=2&offset=${total - 1}`, offset: total - 1 },
      ];
      for (const window of windows) {
        const embedded = await app.client.get(
          `/api/dramas/${ids.dramaA}?include=candidates${window.detail}`,
        );
        assert.equal(embedded.status, 200, `${window.label}: ${JSON.stringify(embedded.body)}`);
        const embeddedBody = embedded.body as {
          candidates: WireCandidate[];
          candidatesTotal: number;
          candidatesTruncated: boolean;
        };
        const dedicated = await app.client.get(
          `/api/dramas/${ids.dramaA}/candidates${window.dedicated}`,
        );
        assert.equal(dedicated.status, 200);
        const dedicatedBody = dedicated.body as { candidates: WireCandidate[]; total: number };

        assert.equal(
          JSON.stringify(embeddedBody.candidates),
          JSON.stringify(dedicatedBody.candidates),
          `${window.label}：两个出口的候选数组必须逐元素相同`,
        );
        assert.equal(embeddedBody.candidatesTotal, dedicatedBody.total, `${window.label}：total 一致`);
        if (window.offset === 0 && total < CANDIDATE_PAGE_DEFAULT) {
          assert.equal(
            embeddedBody.candidatesTotal,
            embeddedBody.candidates.length,
            '候选数 < 默认页大小时，include 返回整份列表',
          );
          assert.equal(embeddedBody.candidatesTruncated, false);
        }
        assert.equal(embeddedBody.candidatesTotal, total, `${window.label}：total 是过滤后的真实总数`);
        assert.equal(
          embeddedBody.candidatesTruncated,
          window.offset + embeddedBody.candidates.length < total,
          `${window.label}：truncated = offset + returned < total`,
        );
      }
    });

    await t.test('candidates 端点上限与分页：默认 1000、total 真实、越界如实告知', async () => {
      // A dedicated drama keeps the numbers exact (the other fixture already holds
      // hundreds of rows from the byte test above).
      const created = await app.client.post('/api/dramas', {
        title: '分页样本剧',
        totalEpisodes: 2000,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const pagedDramaId = (created.body as { drama: { id: number } }).drama.id;
      const pagedSubscriptionId = seedSubscription({
        dramaId: pagedDramaId,
        sourceId: ids.sourceId,
        startEpisode: 1,
        at: AT,
      });
      transaction(() => {
        for (let index = 0; index < 1200; index += 1) {
          run(
            `INSERT INTO candidates
               (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
                attachment_key, attachment_name, verdict, reason, review_state,
                season_number, episode_number, first_seen_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'excluded', '分页样本', 'auto', 1, ?, ?, ?)`,
            pagedSubscriptionId,
            ids.sourceId,
            pagedDramaId,
            `paged-${index}`,
            `https://t.me/perf-src/paged-${index}`,
            `分页样本 ${index}`,
            `paged-${index}`,
            `paged-${index}.mp4`,
            index + 1,
            AT,
            AT,
          );
        }
      });

      // 1) The default request is capped, and says so.
      const first = await app.client.get(`/api/dramas/${pagedDramaId}/candidates`);
      assert.equal(first.status, 200);
      const firstBody = first.body as {
        candidates: WireCandidate[];
        total: number;
        limit: number;
        offset: number;
        truncated: boolean;
      };
      assert.equal(firstBody.candidates.length, 1000, '默认返回 1000 条');
      assert.ok(firstBody.candidates.length <= 1000);
      assert.equal(firstBody.total, 1200, 'total 是过滤后的真实总数，不受 limit 影响');
      assert.equal(firstBody.limit, 1000);
      assert.equal(firstBody.offset, 0);
      assert.equal(firstBody.truncated, true);
      assert.deepEqual(
        firstBody.candidates.map((row) => row.id),
        Array.from({ length: 1000 }, (_, index) => firstBody.candidates[0]!.id + index),
        'ORDER BY id ASC 且从第一条开始',
      );

      // 2) A page that ends exactly at the last row is not truncated.
      const tail = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?limit=100&offset=1150`,
      );
      assert.equal(tail.status, 200);
      const tailBody = tail.body as typeof firstBody;
      assert.equal(tailBody.candidates.length, 50);
      assert.equal(tailBody.total, 1200);
      assert.equal(tailBody.limit, 100);
      assert.equal(tailBody.offset, 1150);
      assert.equal(tailBody.truncated, false);
      assert.equal(
        tailBody.candidates[49]!.id,
        firstBody.candidates[999]!.id + 200,
        'offset 在 SQL 层生效（不是查完再切）',
      );

      // 3) `limit` is a cap: it is clamped to 5000 and the effective value is echoed.
      const huge = await app.client.get(`/api/dramas/${pagedDramaId}/candidates?limit=99999`);
      assert.equal(huge.status, 200);
      const hugeBody = huge.body as typeof firstBody;
      assert.equal(hugeBody.limit, 5000, 'limit 截到 5000（不是 400）');
      assert.ok(hugeBody.candidates.length <= 5000);

      // 4) A negative offset is a client error.
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}/candidates?offset=-1`)).status,
        400,
      );
      // 5) A non-integer limit is a client error too.
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}/candidates?limit=abc`)).status,
        400,
      );

      // 6) A small list keeps answering in full (no behaviour change for today's callers).
      const small = await app.client.get(`/api/dramas/${ids.dramaA}/candidates`);
      const smallBody = small.body as typeof firstBody;
      assert.equal(smallBody.total, smallBody.candidates.length);
      assert.equal(smallBody.truncated, false);

      // 7) The detail's include path is capped by the same rule, and reports it.
      const detailDefault = await app.client.get(
        `/api/dramas/${pagedDramaId}?include=candidates`,
      );
      assert.equal(detailDefault.status, 200);
      const detailDefaultBody = detailDefault.body as {
        candidates: WireCandidate[];
        candidatesTotal: number;
        candidatesTruncated: boolean;
      };
      assert.equal(detailDefaultBody.candidates.length, 1000, 'detail 默认也只发 1000 条');
      assert.equal(detailDefaultBody.candidatesTotal, 1200);
      assert.equal(detailDefaultBody.candidatesTruncated, true);

      const detailTail = await app.client.get(
        `/api/dramas/${pagedDramaId}?include=candidates&candidateLimit=100&candidateOffset=1150`,
      );
      assert.equal(detailTail.status, 200);
      const detailTailBody = detailTail.body as typeof detailDefaultBody;
      assert.equal(detailTailBody.candidates.length, 50);
      assert.equal(detailTailBody.candidatesTotal, 1200);
      assert.equal(detailTailBody.candidatesTruncated, false);
      assert.equal(detailTailBody.candidates[49]!.id, firstBody.candidates[999]!.id + 200);

      const detailHuge = await app.client.get(
        `/api/dramas/${pagedDramaId}?include=candidates&candidateLimit=99999`,
      );
      assert.equal(detailHuge.status, 200);
      assert.equal(
        (detailHuge.body as typeof detailDefaultBody).candidates.length,
        1200,
        '1200 条 < 上限，全部返回',
      );
      // The clamp is the same rule for both outlets (one exported function).
      assert.equal(clampCandidateLimit(undefined), CANDIDATE_PAGE_DEFAULT);
      assert.equal(CANDIDATE_PAGE_DEFAULT, 1000);
      assert.equal(clampCandidateLimit(99999), 5000);
      assert.equal(clampCandidateLimit(99999), CANDIDATE_PAGE_MAX);
      assert.equal(clampCandidateLimit(0), 1);
      // `/candidates` echoes the clamped value for the same ask.
      assert.equal(hugeBody.limit, 5000);
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}/candidates?limit=99999`)).status,
        200,
      );

      // 8) `offset` beyond the ceiling is a 400 naming the keyset alternative, so a
      // deep page can never turn into a multi-second sort-and-skip.
      const deep = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?offset=${CANDIDATE_OFFSET_MAX + 1}`,
      );
      assert.equal(deep.status, 400);
      assert.match(
        JSON.stringify(deep.body),
        /afterId/,
        '错误信息必须指向 keyset 翻页（afterId）',
      );
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}/candidates?offset=${CANDIDATE_OFFSET_MAX}`))
          .status,
        200,
        '上限本身仍可用',
      );
      // Both ways to move the window at once is a client bug, not a precedence rule.
      assert.equal(
        (await app.client.get(
          `/api/dramas/${pagedDramaId}/candidates?offset=1&afterId=${firstBody.candidates[0]!.id}`,
        )).status,
        400,
      );
      // Same ceiling on the detail's own candidate page knobs.
      assert.equal(
        (await app.client.get(
          `/api/dramas/${pagedDramaId}?include=candidates&candidateOffset=${CANDIDATE_OFFSET_MAX + 1}`,
        )).status,
        400,
      );

      // 9) Keyset paging: ids strictly after the cursor, same window as `offset`
      //    inside the ceiling, and it keeps working past the offset cap.
      const cursor = firstBody.candidates[99]!.id; // rows 0..99 returned above
      const keyset = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?afterId=${cursor}&limit=100`,
      );
      assert.equal(keyset.status, 200);
      const keysetBody = keyset.body as {
        candidates: WireCandidate[];
        limit: number;
        offset: number;
        total: number;
        truncated: boolean;
      };
      assert.equal(keysetBody.candidates.length, 100);
      assert.ok(
        keysetBody.candidates.every((row) => row.id > cursor),
        'afterId 之后的行：id 全部大于游标',
      );
      assert.equal(keysetBody.offset, 0);
      const offsetWindow = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?offset=100&limit=100`,
      );
      assert.deepEqual(
        keysetBody.candidates.map((row) => row.id),
        (offsetWindow.body as { candidates: WireCandidate[] }).candidates.map((row) => row.id),
        'afterId 与 offset 窗口必须返回同一批行',
      );
      // Past the offset cap the keyset still answers: that is the whole point.
      const beyond = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?afterId=${keysetBody.candidates[99]!.id}&limit=50`,
      );
      assert.equal(beyond.status, 200);
      assert.equal((beyond.body as { candidates: WireCandidate[] }).candidates.length, 50);

      // 10) A large-but-allowed offset stays self-consistent with total/truncated.
      const deepPage = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?offset=1000&limit=100`,
      );
      assert.equal(deepPage.status, 200);
      const deepBody = deepPage.body as typeof keysetBody;
      assert.equal(deepBody.candidates.length, 100);
      assert.equal(deepBody.total, 1200);
      assert.equal(deepBody.truncated, true, '1000 + 100 < 1200，后面还有，故截断标记为真');
      assert.equal(deepBody.candidates[0]!.id, firstBody.candidates[0]!.id + 1000);

      // 10b) keyset `truncated` must converge: the tail is a short/empty page, and
      //      `truncated` there is false. (It used to be `offset + len < total`, which
      //      is true for almost every keyset page because a keyset page reports
      //      offset 0 — a client walking `truncated` would never stop.)
      const allIds = all<{ id: number }>(
        'SELECT id FROM candidates WHERE drama_id = ? ORDER BY id ASC',
        pagedDramaId,
      ).map((row) => row.id);
      assert.equal(allIds.length, 1200);
      const lastId = allIds[allIds.length - 1]!;

      // (a) afterId = last row → empty page, not truncated.
      const atEnd = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?afterId=${lastId}`,
      );
      assert.equal(atEnd.status, 200);
      const atEndBody = atEnd.body as typeof keysetBody;
      assert.equal(atEndBody.candidates.length, 0, '游标在最后一行时没有下一页');
      assert.equal(atEndBody.truncated, false, '末尾必须收敛到 false（否则客户端死循环）');
      assert.equal(atEndBody.total, 1200);

      // (b) 50 rows left, limit 100 → short page, not truncated.
      const rest50 = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?afterId=${allIds[1149]}&limit=100`,
      );
      const rest50Body = rest50.body as typeof keysetBody;
      assert.equal(rest50Body.candidates.length, 50);
      assert.equal(rest50Body.truncated, false, '不满一页 ⇒ 已是末尾');

      // (c) 150 rows left, limit 100 → full page, truncated.
      const rest150 = await app.client.get(
        `/api/dramas/${pagedDramaId}/candidates?afterId=${allIds[1049]}&limit=100`,
      );
      const rest150Body = rest150.body as typeof keysetBody;
      assert.equal(rest150Body.candidates.length, 100);
      assert.equal(rest150Body.truncated, true, '满页 ⇒ 可能还有下一页');

      // 10c) Walk the whole history page by page and prove it terminates.
      // The first page has no cursor; every following page uses the last id it saw.
      const walk = async (url: string): Promise<typeof keysetBody> => {
        const response = await app.client.get(url);
        assert.equal(response.status, 200, JSON.stringify(response.body));
        return response.body as typeof keysetBody;
      };
      let walkCursor: number | null = null;
      let pages = 0;
      let rowsSeen = 0;
      let more = true;
      const seenIds: number[] = [];
      while (more) {
        const url =
          walkCursor === null
            ? `/api/dramas/${pagedDramaId}/candidates?limit=100`
            : `/api/dramas/${pagedDramaId}/candidates?afterId=${walkCursor}&limit=100`;
        const body = await walk(url);
        pages += 1;
        rowsSeen += body.candidates.length;
        if (body.candidates.length > 0) {
          walkCursor = body.candidates[body.candidates.length - 1]!.id;
        }
        seenIds.push(...body.candidates.map((row) => row.id));
        more = body.truncated;
        assert.ok(pages <= Math.ceil(1200 / 100) + 1, `翻页必须收敛，已翻 ${pages} 页`);
      }
      assert.equal(rowsSeen, 1200, '逐页翻完必须正好覆盖全部候选');
      assert.deepEqual(seenIds, allIds, '逐页翻的 id 序列必须与整表顺序一致');
      // 1200 / 100 = 12 个满页 + 1 次空页（正好整除时 keyset 多一次空请求，已在
      // `CandidatePageResult.truncated` 的注释里写明这是已知取舍）。
      assert.equal(pages, 13);

      // 11) The detail's `candidateAfterId` is the same cursor on the embedded list.
      const detailKeyset = await app.client.get(
        `/api/dramas/${pagedDramaId}?include=candidates&candidateAfterId=${cursor}&candidateLimit=100`,
      );
      assert.equal(detailKeyset.status, 200);
      const detailKeysetBody = detailKeyset.body as {
        candidates: WireCandidate[];
        candidatesTotal: number;
        candidatesTruncated: boolean;
      };
      assert.equal(detailKeysetBody.candidatesTotal, 1200);
      assert.deepEqual(
        detailKeysetBody.candidates.map((row) => row.id),
        keysetBody.candidates.map((row) => row.id),
        'detail 的 candidateAfterId 与端点的 afterId 是同一个游标',
      );
      // The detail's own `candidatesTruncated` converges at the tail as well (it used
      // the offset formula before, which is always true for a keyset page).
      const detailAtEnd = await app.client.get(
        `/api/dramas/${pagedDramaId}?include=candidates&candidateAfterId=${lastId}`,
      );
      assert.equal(detailAtEnd.status, 200);
      const detailAtEndBody = detailAtEnd.body as {
        candidates: WireCandidate[];
        candidatesTotal: number;
        candidatesTruncated: boolean;
      };
      assert.equal(detailAtEndBody.candidates.length, 0);
      assert.equal(detailAtEndBody.candidatesTruncated, false, 'detail 末尾也必须收敛到 false');
      assert.equal(detailAtEndBody.candidatesTotal, 1200);

      // 8) A bad page knob on the detail is the same client error as on the endpoint.
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}?include=candidates&candidateLimit=abc`))
          .status,
        400,
      );
      assert.equal(
        (await app.client.get(`/api/dramas/${pagedDramaId}?include=candidates&candidateOffset=-1`))
          .status,
        400,
      );
    });
    await t.test('分页 SQL 的执行计划：内层 covering 索引无 temp b-tree，外层 rowid 查找', async () => {
      // The P0 regression was a plan, not a number: `ORDER BY id` over a
      // `drama_id`-filtered scan used to build a temp B-tree of the whole 26-column
      // row. Migration 034 + the two-stage statement must keep the sorter out of
      // the plan; if a future index/query edit brings it back, this fails first.
      const planOf = (sql: string, ...params: (string | number)[]): string =>
        all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .map((row) => row.detail)
          .join(' | ');
      const innerPlan = planOf(
        'SELECT id FROM candidates WHERE drama_id = ? ORDER BY id ASC LIMIT ? OFFSET ?',
        1,
        1000,
        0,
      );
      assert.match(innerPlan, /COVERING INDEX idx_candidates_drama_id/, innerPlan);
      assert.doesNotMatch(innerPlan, /TEMP B-TREE/, '内层不得再排序（P0 根因）');

      const outerPlan = planOf(
        'SELECT id FROM candidates WHERE id IN (1, 2, 3) ORDER BY id ASC',
      );
      assert.match(outerPlan, /INTEGER PRIMARY KEY \(rowid=\?\)/, outerPlan);

      const twoStagePlan = planOf(
        `SELECT id FROM candidates
          WHERE id IN (SELECT id FROM candidates WHERE drama_id = ? ORDER BY id ASC LIMIT ? OFFSET ?)
          ORDER BY id ASC`,
        1,
        1000,
        0,
      );
      assert.match(twoStagePlan, /COVERING INDEX idx_candidates_drama_id/, twoStagePlan);
      assert.match(twoStagePlan, /INTEGER PRIMARY KEY \(rowid=\?\)/, twoStagePlan);
      assert.doesNotMatch(twoStagePlan, /TEMP B-TREE/, '两段式也不得排序');

      // The keyset form keeps the same covering seek and adds the range term.
      const keysetPlan = planOf(
        `SELECT id FROM candidates
          WHERE id IN (SELECT id FROM candidates WHERE drama_id = ? AND id > ? ORDER BY id ASC LIMIT ?)
          ORDER BY id ASC`,
        1,
        1,
        1000,
      );
      assert.match(keysetPlan, /idx_candidates_drama_id \(drama_id=\? AND id>\?\)/, keysetPlan);
      assert.doesNotMatch(keysetPlan, /TEMP B-TREE/, keysetPlan);
    });
  } finally {
    await app.close();
  }
});
