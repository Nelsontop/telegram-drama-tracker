import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { resolveMediaAbsolutePath } from '../src/services/archive.ts';
import { createDrama } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  buildLibraryGroups,
  getTaskMediaFile,
  mediaFileDto,
  type MediaFileDtoRow,
} from '../src/services/media-file-read.ts';
import type { MediaFileRow } from '../src/services/media-files.ts';
import { WIRE_MEDIA_FILE_KEYS, type WireMediaFile } from '../../shared/wire.ts';
import { createTestApp } from '../src/testing/harness.ts';

const ARCHIVED_AT = '2026-01-02T00:00:00.000Z';
const MERGED_AT = '2026-01-03T00:00:00.000Z';
const SHA = 'b'.repeat(64);

test('media-file read model: wire serialization, grouping, and task read share one projection', async (t) => {
  const app = await createTestApp({ initialized: true });
  try {
    const alpha = createDrama({
      title: 'Alpha 剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 4,
      status: 'watching',
      posterUrl: null,
      notes: null,
    }).id;
    const beta = createDrama({
      title: 'beta 剧',
      aliases: [],
      year: 2026,
      totalEpisodes: 2,
      status: 'watching',
      posterUrl: null,
      notes: null,
    }).id;

    const alphaS1E1 = ensureEpisode(alpha, 1, 1).id;
    run('UPDATE episodes SET title = ? WHERE id = ?', '第1集', alphaS1E1);
    const alphaS1E2 = ensureEpisode(alpha, 1, 2, '2026-01-05', 2).id;
    const alphaS2E1 = ensureEpisode(alpha, 2, 1).id;
    const betaS1E1 = ensureEpisode(beta, 1, 1, '2026-01-06', 1).id;

    function insertTask(key: string): number {
      const now = nowIso();
      return Number(
        run(
          `INSERT INTO download_tasks
             (idempotency_key, kind, target_path, state, created_at, updated_at)
           VALUES (?, 'download', ?, 'completed', ?, ?)`,
          `read-model-${key}`,
          `read-model/tasks/${key}.mp4`,
          now,
          now,
        ).lastInsertRowid,
      );
    }

    function insertMedia(input: {
      dramaId: number;
      episodeId: number;
      taskId: number | null;
      quality: string | null;
      filePath: string;
      sizeBytes: number;
      verifyState: string;
      segmentIndex?: number | null;
      mergedAt?: string | null;
      mergedSegmentCount?: number | null;
      durationSeconds?: number | null;
    }): number {
      return Number(
        run(
          `INSERT INTO media_files
             (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
              segment_index, merged_at, merged_segment_count, duration_seconds, archived_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.dramaId,
          input.episodeId,
          input.taskId,
          input.quality,
          input.filePath,
          input.sizeBytes,
          SHA,
          input.verifyState,
          input.segmentIndex ?? null,
          input.mergedAt ?? null,
          input.mergedSegmentCount ?? null,
          input.durationSeconds ?? null,
          ARCHIVED_AT,
          ARCHIVED_AT,
        ).lastInsertRowid,
      );
    }

    const taskWithMedia = insertTask('with-media');
    const taskWithoutMedia = insertTask('without-media');
    const taskEscape = insertTask('escape');

    const alphaPath1 = 'read-model/Alpha/Season 01/S01E01.mp4';
    const alphaPath2 = 'read-model/Alpha/Season 01/S01E01 - seg2.mp4';
    const alphaS1E2Path = 'read-model/Alpha/Season 01/S01E02.mp4';
    const alphaS2E1Path = 'read-model/Alpha/Season 02/S02E01.mp4';
    const escapePath = '../outside.mp4';

    const alpha1 = insertMedia({
      dramaId: alpha,
      episodeId: alphaS1E1,
      taskId: taskWithMedia,
      quality: '1080p',
      filePath: alphaPath1,
      sizeBytes: 2048,
      verifyState: 'verified',
      segmentIndex: 1,
      mergedAt: MERGED_AT,
      mergedSegmentCount: 2,
      durationSeconds: 1432.5,
    });
    const alpha2 = insertMedia({
      dramaId: alpha,
      episodeId: alphaS1E1,
      taskId: null,
      quality: null,
      filePath: alphaPath2,
      sizeBytes: 1024,
      verifyState: 'verified',
    });
    const alphaS1E2File = insertMedia({
      dramaId: alpha,
      episodeId: alphaS1E2,
      taskId: null,
      quality: '720p',
      filePath: alphaS1E2Path,
      sizeBytes: 512,
      verifyState: 'verified',
    });
    const alphaS2E1File = insertMedia({
      dramaId: alpha,
      episodeId: alphaS2E1,
      taskId: null,
      quality: '1080p',
      filePath: alphaS2E1Path,
      sizeBytes: 256,
      verifyState: 'missing',
    });
    const betaFile = insertMedia({
      dramaId: beta,
      episodeId: betaS1E1,
      taskId: taskEscape,
      quality: '1080p',
      filePath: escapePath,
      sizeBytes: 128,
      verifyState: 'conflict',
    });

    const wireOf = (
      id: number,
      dramaId: number,
      episodeId: number,
      taskId: number | null,
      quality: string | null,
      filePath: string,
      sizeBytes: number,
      verifyState: string,
      mergedAt: string | null,
      mergedSegmentCount: number | null,
      absolutePath: string | null = path.resolve(app.mediaDir, filePath),
    ): WireMediaFile => ({
      id,
      dramaId,
      episodeId,
      taskId,
      quality,
      path: filePath,
      absolutePath,
      sizeBytes,
      sha256: SHA,
      verifyState,
      mergedAt,
      mergedSegmentCount,
      archivedAt: ARCHIVED_AT,
    });

    const expectedAlpha1 = wireOf(
      alpha1,
      alpha,
      alphaS1E1,
      taskWithMedia,
      '1080p',
      alphaPath1,
      2048,
      'verified',
      MERGED_AT,
      2,
    );
    const expectedAlpha2 = wireOf(
      alpha2,
      alpha,
      alphaS1E1,
      null,
      null,
      alphaPath2,
      1024,
      'verified',
      null,
      null,
    );
    const expectedS1E2 = wireOf(
      alphaS1E2File,
      alpha,
      alphaS1E2,
      null,
      '720p',
      alphaS1E2Path,
      512,
      'verified',
      null,
      null,
    );
    const expectedS2E1 = wireOf(
      alphaS2E1File,
      alpha,
      alphaS2E1,
      null,
      '1080p',
      alphaS2E1Path,
      256,
      'missing',
      null,
      null,
    );
    const expectedBeta = wireOf(
      betaFile,
      beta,
      betaS1E1,
      taskEscape,
      '1080p',
      escapePath,
      128,
      'conflict',
      null,
      null,
      null,
    );

    const rowOf = (id: number): MediaFileRow =>
      get<MediaFileRow>('SELECT * FROM media_files WHERE id = ?', id)!;

    await t.test('mediaFileDto: 13 wire keys, exact values, no merge/segment internals', () => {
      const dto = mediaFileDto(rowOf(alpha1));
      assert.deepEqual(dto, expectedAlpha1);
      assert.deepEqual(Object.keys(dto), [...WIRE_MEDIA_FILE_KEYS]);
      assert.equal(Object.keys(dto).length, 13);
      // Stored-only columns never reach the wire.
      for (const internal of [
        'segment_index',
        'segmentIndex',
        'duration_seconds',
        'durationSeconds',
        'created_at',
        'createdAt',
      ]) {
        assert.equal(internal in dto, false, `${internal} must not be serialised`);
      }

      const plain = mediaFileDto(rowOf(alpha2));
      assert.deepEqual(plain, expectedAlpha2);
      assert.equal(plain.mergedAt, null);
      assert.equal(plain.mergedSegmentCount, null);
    });

    await t.test('mediaFileDto: 绝对路径越界返回 null，根内绝对路径保持原值', () => {
      const escaped = mediaFileDto(rowOf(betaFile));
      assert.deepEqual(escaped, expectedBeta);
      assert.equal(escaped.absolutePath, null);
      assert.equal(escaped.path, escapePath);

      assert.throws(() => resolveMediaAbsolutePath(escapePath));
      assert.throws(() => resolveMediaAbsolutePath(path.join(app.dataDir, 'outside.mp4')));

      const insideAbs = path.join(app.mediaDir, 'read-model/abs.mp4');
      assert.equal(resolveMediaAbsolutePath(insideAbs), insideAbs);
      assert.equal(resolveMediaAbsolutePath(alphaPath1), path.resolve(app.mediaDir, alphaPath1));
      const fromAbs = mediaFileDto({ ...(rowOf(alpha1) as MediaFileDtoRow), path: insideAbs });
      assert.equal(fromAbs.absolutePath, insideAbs);
    });

    const expectedAlphaGroup = {
      dramaId: alpha,
      title: 'Alpha 剧',
      seasons: [
        {
          season: 1,
          episodes: [
            {
              episodeNumber: 1,
              title: '第1集',
              airDate: null,
              part: null,
              mediaFiles: [expectedAlpha1, expectedAlpha2],
            },
            {
              episodeNumber: 2,
              title: null,
              airDate: '2026-01-05',
              part: 2,
              mediaFiles: [expectedS1E2],
            },
          ],
        },
        {
          season: 2,
          episodes: [
            {
              episodeNumber: 1,
              title: null,
              airDate: null,
              part: null,
              mediaFiles: [expectedS2E1],
            },
          ],
        },
      ],
    };
    const expectedBetaGroup = {
      dramaId: beta,
      title: 'beta 剧',
      seasons: [
        {
          season: 1,
          episodes: [
            {
              episodeNumber: 1,
              title: null,
              airDate: '2026-01-06',
              part: 1,
              mediaFiles: [expectedBeta],
            },
          ],
        },
      ],
    };

    await t.test('buildLibraryGroups: 按剧名/季/集排序并复用同一序列化结果', () => {
      assert.deepEqual(buildLibraryGroups(), [expectedAlphaGroup, expectedBetaGroup]);
      assert.deepEqual(buildLibraryGroups(alpha), [expectedAlphaGroup]);
      assert.deepEqual(buildLibraryGroups(beta), [expectedBetaGroup]);
      assert.deepEqual(buildLibraryGroups(999_999), []);
    });

    await t.test('getTaskMediaFile: 按 task_id 读出一行，无媒体返回 null', () => {
      assert.deepEqual(getTaskMediaFile(taskWithMedia), expectedAlpha1);
      assert.deepEqual(getTaskMediaFile(taskEscape), expectedBeta);
      assert.equal(getTaskMediaFile(taskWithoutMedia), null);
      assert.equal(getTaskMediaFile(999_999), null);
    });

    await t.test('HTTP: /api/library、/api/library/dramas/:id、/api/tasks/:id 与读模型逐键一致', async () => {
      assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

      const library = await app.client.get('/api/library');
      assert.equal(library.status, 200, JSON.stringify(library.body));
      assert.deepEqual(library.body, { groups: [expectedAlphaGroup, expectedBetaGroup] });

      const drama = await app.client.get(`/api/library/dramas/${alpha}`);
      assert.equal(drama.status, 200, JSON.stringify(drama.body));
      assert.deepEqual(drama.body, expectedAlphaGroup);
      assert.deepEqual(Object.keys(drama.body as Record<string, unknown>), ['dramaId', 'title', 'seasons']);

      const detail = await app.client.get(`/api/tasks/${taskWithMedia}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      const mediaFile = (detail.body as { mediaFile: WireMediaFile | null }).mediaFile;
      assert.deepEqual(mediaFile, expectedAlpha1);
      assert.deepEqual(Object.keys(mediaFile ?? {}), [...WIRE_MEDIA_FILE_KEYS]);

      const emptyDetail = await app.client.get(`/api/tasks/${taskWithoutMedia}`);
      assert.equal(emptyDetail.status, 200, JSON.stringify(emptyDetail.body));
      assert.equal((emptyDetail.body as { mediaFile: WireMediaFile | null }).mediaFile, null);

      const escapedDetail = await app.client.get(`/api/tasks/${taskEscape}`);
      assert.equal(escapedDetail.status, 200, JSON.stringify(escapedDetail.body));
      const escaped = (escapedDetail.body as { mediaFile: WireMediaFile | null }).mediaFile;
      assert.deepEqual(escaped, expectedBeta);
      assert.equal(escaped?.absolutePath, null);
      assert.ok(
        (
          library.body as { groups: { seasons: { episodes: { mediaFiles: WireMediaFile[] }[] }[] }[] }
        ).groups.some((group) =>
          group.seasons.some((season) =>
            season.episodes.some((episode) =>
              episode.mediaFiles.some((file) => file.path === escapePath && file.absolutePath === null),
            ),
          ),
        ),
        '库分组同样把越界路径的 absolutePath 置空',
      );
    });

    await t.test('getTaskMediaFile: 历史多行共享 task_id 时取最低 id（与原先全表扫描首行一致）', async () => {
      const extra = insertMedia({
        dramaId: alpha,
        episodeId: alphaS1E1,
        taskId: taskWithMedia,
        quality: '720p',
        filePath: 'read-model/Alpha/Season 01/S01E01 - extra.mp4',
        sizeBytes: 64,
        verifyState: 'verified',
      });
      assert.ok(extra > alpha1);
      assert.deepEqual(getTaskMediaFile(taskWithMedia), expectedAlpha1);
      const detail = await app.client.get(`/api/tasks/${taskWithMedia}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.deepEqual((detail.body as { mediaFile: WireMediaFile | null }).mediaFile, expectedAlpha1);
    });
  } finally {
    await app.close();
  }
});

test('结构守卫：读模型独占 media_files 列投影与序列化，路由不再互相依赖', () => {
  const source = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');
  const model = source('../src/services/media-file-read.ts');
  const library = source('../src/routes/library.ts');
  const tasks = source('../src/routes/tasks.ts');

  assert.ok(model.includes('const MEDIA_FILE_COLUMNS'), '列投影的 owner 是读模型');
  assert.ok(model.includes('export function mediaFileDto'));
  assert.ok(model.includes('export function buildLibraryGroups'));
  assert.ok(model.includes('export function getTaskMediaFile'));
  assert.equal(/from ['"][^'"]*routes\//.test(model), false, '读模型不得 import 路由');

  assert.ok(!tasks.includes("from './library.ts'"), '任务路由不再反向 import 库路由');
  assert.ok(!tasks.includes('FROM media_files'), '任务路由不再手写 media_files 列投影');
  assert.ok(!tasks.includes('mediaFileDto'), '任务路由不再保留序列化调用');
  assert.ok(tasks.includes("from '../services/media-file-read.ts'"));

  assert.ok(!library.includes('MEDIA_FILE_COLUMNS'), '库路由不持有列清单');
  assert.ok(!library.includes('FROM media_files'), '库路由不再查询 media_files');
  assert.ok(!library.includes('function mediaFileDto'), '库路由不保留第二份序列化实现');
  assert.ok(!library.includes('resolveMediaAbsolutePath'), '库路由不直接解析绝对路径');
  assert.ok(library.includes("from '../services/media-file-read.ts'"));
});
