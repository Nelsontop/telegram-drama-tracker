import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { createTestApp } from '../src/testing/harness.ts';
import { getDb } from '../src/db/index.ts';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { sha256File } from '../src/lib/util.ts';
import { buildLegacyPlan, toLegacyPreview } from '../src/services/import.ts';

/**
 * VS08: legacy import (contract §6, plan §11).
 *
 * Fixtures reuse the old project's JSON shapes; the media bytes are small
 * stand-ins. The tests assert that a media file is only claimed when the old
 * JSON carries a trustworthy SHA-256 that matches the bytes on disk, that the
 * import is idempotent, and that the legacy JSON/videos are never modified.
 */

interface FixtureMedia {
  episode: number;
  absolutePath: string;
  relativePath: string;
  size: number;
  sha256: string;
}

interface LegacyFixture {
  legacyDir: string;
  media: FixtureMedia[];
  jsonHashes: Record<string, string>;
}

function mp4Buffer(size: number, seed: number): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(24, 0);
  header.write('ftyp', 4, 'ascii');
  header.write('isom', 8, 'ascii');
  header.writeUInt32BE(0x200, 12);
  header.write('isomiso2avc1mp41', 16, 'ascii');
  const payload = Buffer.alloc(Math.max(0, size - 32), seed);
  return Buffer.concat([header, payload]);
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function legacyUncPath(fileName: string): string {
  return `\\\\legacy-nas\\影视\\电视剧\\尚公主\\${fileName}`;
}

interface EpisodeSpec {
  episode: number;
  size: number;
  /** Written under the new media dir and named like the legacy file. */
  fileName: string;
  inSubdirectory: boolean;
}

async function createLegacyFixture(root: string, mediaDir: string): Promise<LegacyFixture> {
  const legacyDir = path.join(root, 'legacy-project');
  await mkdir(legacyDir, { recursive: true });

  const title = '尚公主';
  const specs: EpisodeSpec[] = [
    { episode: 1, size: 4096, fileName: '尚公主.E01.4K.mp4', inSubdirectory: true },
    { episode: 4, size: 4200, fileName: '尚公主.E04.4K.mp4', inSubdirectory: true },
    { episode: 5, size: 4400, fileName: '尚公主.E05.4K.mp4', inSubdirectory: true },
    { episode: 7, size: 4600, fileName: '尚公主.E07.4K.mp4', inSubdirectory: true },
    { episode: 8, size: 4800, fileName: '尚公主.E08.4K.mp4', inSubdirectory: false },
  ];

  const media: FixtureMedia[] = [];
  const hashes = new Map<number, string>();
  for (const spec of specs) {
    const relativePath = spec.inSubdirectory
      ? path.join(title, spec.fileName)
      : spec.fileName;
    const absolutePath = path.join(mediaDir, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    const content = mp4Buffer(spec.size, spec.episode);
    await writeFile(absolutePath, content);
    const hash = sha256(content);
    hashes.set(spec.episode, hash);
    media.push({ episode: spec.episode, absolutePath, relativePath, size: content.length, sha256: hash });
  }
  const sizeOf = (episode: number): number =>
    specs.find((spec) => spec.episode === episode)?.size ?? 0;
  const fileOf = (episode: number): string =>
    specs.find((spec) => spec.episode === episode)?.fileName ?? '';

  const configDoc = {
    title,
    query: '#尚公主 第二季',
    channel: 'tengxun4k',
    quality: '4k',
    dailyTime: '22:30',
    downloadDir: 'D:\\电视剧\\尚公主',
    nasDir: '\\\\legacy-nas\\影视\\电视剧\\尚公主',
  };

  const sourceEntries = [1, 2, 3, 4, 5, 6, 8].map((episode) => {
    const size = episode === 2 ? 5000 : episode === 3 ? 4100 : episode === 6 ? 4150 : sizeOf(episode);
    return {
      mid: 4294977200 + episode,
      id: 10030 + episode,
      text: `#尚公主     第${episode}集    #电视剧   #4k     需要其他集数点击 蓝色剧名  评论区网盘`,
      date: 1792750000 + episode,
      documentId: `62580618647${episode}9431288`,
      size,
      video: true,
      width: 3840,
      height: 2160,
      episode,
    };
  });

  const stateCompleted: Record<string, Record<string, unknown>> = {};
  const archiveCompleted: Record<string, Record<string, unknown>> = {};

  // ep1: consistent records + matching file → claim.
  stateCompleted['1'] = {
    filename: legacyUncPath(fileOf(1)),
    size: sizeOf(1),
    documentId: '6258061864719431288',
    messageUrl: 'https://t.me/tengxun4k/10031',
    completedAt: '2026-10-25T14:51:27.160Z',
    sha256: hashes.get(1),
    archivedAt: '2026-10-25T15:07:10.534Z',
  };
  archiveCompleted['1'] = {
    filename: legacyUncPath(fileOf(1)),
    size: sizeOf(1),
    sha256: hashes.get(1),
    archivedAt: '2026-10-25T15:07:10.534Z',
  };

  // ep2: records look complete but the file does not exist on the new volume.
  stateCompleted['2'] = {
    filename: legacyUncPath('尚公主.E02.4K.mp4'),
    size: 5000,
    documentId: '6258061864719431291',
    messageUrl: 'https://t.me/tengxun4k/10032',
    completedAt: '2026-10-25T14:58:40.287Z',
    sha256: 'a'.repeat(64),
    archivedAt: '2026-10-25T15:09:06.462Z',
  };
  archiveCompleted['2'] = {
    filename: legacyUncPath('尚公主.E02.4K.mp4'),
    size: 5000,
    sha256: 'a'.repeat(64),
    archivedAt: '2026-10-25T15:09:06.462Z',
  };

  // ep4: trustworthy-looking but wrong SHA-256 → hash mismatch, needs review.
  stateCompleted['4'] = {
    filename: legacyUncPath(fileOf(4)),
    size: sizeOf(4),
    documentId: '6258061864719431335',
    messageUrl: 'https://t.me/tengxun4k/10034',
    completedAt: '2026-10-25T15:22:40.175Z',
    sha256: 'b'.repeat(64),
    archivedAt: '2026-10-25T15:24:38.312Z',
  };
  archiveCompleted['4'] = {
    filename: legacyUncPath(fileOf(4)),
    size: sizeOf(4),
    sha256: 'b'.repeat(64),
    archivedAt: '2026-10-25T15:24:38.312Z',
  };

  // ep5: state.json and archive-state.json disagree about the size → conflict.
  stateCompleted['5'] = {
    filename: legacyUncPath(fileOf(5)),
    size: sizeOf(5),
    documentId: '6260350425208202124',
    messageUrl: 'https://t.me/tengxun4k/10057',
    completedAt: '2026-10-25T15:30:45.362Z',
    sha256: hashes.get(5),
    archivedAt: '2026-10-25T15:32:53.908Z',
  };
  archiveCompleted['5'] = {
    filename: legacyUncPath(fileOf(5)),
    size: sizeOf(5) + 100,
    sha256: hashes.get(5),
    archivedAt: '2026-10-25T15:32:53.908Z',
  };

  // ep7: completed record without any SHA-256 → size-only, needs review.
  stateCompleted['7'] = {
    filename: legacyUncPath(fileOf(7)),
    size: sizeOf(7),
    documentId: '6264854024835572993',
    messageUrl: 'https://t.me/tengxun4k/10082',
    completedAt: '2026-10-25T15:40:24.401Z',
    archivedAt: '2026-10-25T15:42:14.166Z',
  };

  // ep8: archive-state.json only; file matches → claim.
  archiveCompleted['8'] = {
    filename: legacyUncPath(fileOf(8)),
    size: sizeOf(8),
    sha256: hashes.get(8),
    archivedAt: '2026-10-25T15:51:05.844Z',
  };

  const episodesDoc = {
    checkedAt: '2026-10-25T14:45:52.044Z',
    channel: 'tengxun4k',
    query: '#尚公主',
    entries: sourceEntries,
  };

  const jsonDocs: Record<string, unknown> = {
    'config.json': configDoc,
    'episodes.json': episodesDoc,
    'state.json': { completed: stateCompleted },
    'archive-state.json': { completed: archiveCompleted },
  };
  const jsonHashes: Record<string, string> = {};
  for (const [name, doc] of Object.entries(jsonDocs)) {
    const raw = `${JSON.stringify(doc, null, 2)}\n`;
    await writeFile(path.join(legacyDir, name), raw, 'utf8');
    jsonHashes[name] = sha256(raw);
  }

  return { legacyDir, media, jsonHashes };
}

async function hashDirectoryTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      result[path.relative(root, absolute).split(path.sep).join('/')] = await sha256File(absolute);
    }
  }
  await walk(root);
  return result;
}

function sessionCookie(app: FastifyInstance): string {
  void app;
  try {
    createAdmin('admin', 'test-password-123');
  } catch {
    /* admin already exists in this database */
  }
  const { token } = createSession();
  return `drama_session=${encodeURIComponent(token)}`;
}

interface InjectResult {
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | number | undefined>;
}

async function inject(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  options: { body?: unknown; cookie?: string } = {},
): Promise<InjectResult> {
  const headers: Record<string, string> = { 'x-dsh-client': 'web' };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.inject({
    method,
    url,
    headers,
    payload: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let parsed: unknown = null;
  if (response.body) {
    try {
      parsed = JSON.parse(response.body);
    } catch {
      parsed = response.body;
    }
  }
  return { status: response.statusCode, body: parsed, headers: response.headers };
}

function scalar(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function dbCounts(): Record<string, number> {
  return {
    batches: scalar('SELECT COUNT(*) AS n FROM import_batches'),
    dramas: scalar('SELECT COUNT(*) AS n FROM dramas'),
    sources: scalar('SELECT COUNT(*) AS n FROM sources'),
    episodes: scalar('SELECT COUNT(*) AS n FROM episodes'),
    subscriptions: scalar('SELECT COUNT(*) AS n FROM subscriptions'),
    media: scalar('SELECT COUNT(*) AS n FROM media_files'),
    tasks: scalar('SELECT COUNT(*) AS n FROM download_tasks'),
  };
}

interface PreviewBody {
  dryRun: boolean;
  summary: {
    sources: number;
    dramas: number;
    episodes: number;
    subscriptions: number;
    mediaClaimed: number;
    mediaNeedsReview: number;
    conflicts: number;
  };
  media: { legacyPath: string; decision: string; verified: boolean; reason: string; episode: number }[];
  conflicts: { kind: string; message: string }[];
  warnings: string[];
  sources: unknown[];
  dramas: unknown[];
  legacyFiles: { name: string; present: boolean; sha256: string | null }[];
  scan: {
    mediaRoots: string[];
    derivedRoots: string[];
    skippedRoots: string[];
    filesSeen: number;
    maxFiles: number;
    truncated: boolean;
    skippedDirNames: string[];
    durationMs: number;
  };
}

interface RunBody {
  dryRun: boolean;
  batchId: number;
  duplicate: boolean;
  summary: PreviewBody['summary'];
  mappings: { kind: string; legacyKey: string; decision: string; newId: string | null }[];
  conflicts: { kind: string; message: string }[];
  warnings: string[];
}

test('legacy preview is a real dry-run that never writes to the database', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-fixture-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    const cookie = sessionCookie(t.app);
    const preview = await inject(
      t.app,
      'GET',
      `/api/import/legacy/preview?dir=${encodeURIComponent(fixture.legacyDir)}`,
      { cookie },
    );
    assert.equal(preview.status, 200);
    const body = preview.body as PreviewBody;
    assert.equal(body.dryRun, true);
    assert.equal(body.summary.sources, 1);
    assert.equal(body.summary.dramas, 1);
    assert.equal(body.summary.episodes, 8);
    assert.equal(body.summary.subscriptions, 1);
    assert.equal(body.summary.mediaClaimed, 2);
    assert.equal(body.summary.mediaNeedsReview, 4);
    assert.equal(body.media.length, 6);
    assert.equal(body.sources.length, 1);
    assert.equal(body.dramas.length, 1);
    assert.equal(body.legacyFiles.filter((file) => file.present).length, 4);
    assert.ok(body.conflicts.length >= 3, 'expected hash/size/missing-file conflicts');
    assert.ok(body.warnings.some((warning) => warning.includes('Windows/UNC')));
    assert.deepEqual(dbCounts(), {
      batches: 0,
      dramas: 0,
      sources: 0,
      episodes: 0,
      subscriptions: 0,
      media: 0,
      tasks: 0,
    });

    // dryRun=true on the run endpoint is also a no-write preview.
    const dryRun = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: fixture.legacyDir, dryRun: true },
    });
    assert.equal(dryRun.status, 200);
    assert.equal((dryRun.body as PreviewBody).dryRun, true);
    assert.equal(dbCounts().batches, 0);
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('formal import claims only trustworthy media, keeps review items and never touches old files', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-fixture-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    const cookie = sessionCookie(t.app);
    const before = await hashDirectoryTree(fixture.legacyDir);
    const mediaBefore = await hashDirectoryTree(t.mediaDir);

    const run = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: fixture.legacyDir, confirm: true },
    });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    const body = run.body as RunBody;
    assert.equal(body.duplicate, false);
    assert.ok(body.batchId > 0);
    assert.equal(body.summary.mediaClaimed, 2);
    assert.equal(body.summary.mediaNeedsReview, 4);
    assert.equal(body.summary.episodes, 8);

    const counts = dbCounts();
    assert.equal(counts.batches, 1);
    assert.equal(counts.dramas, 1);
    assert.equal(counts.sources, 1);
    assert.equal(counts.episodes, 8);
    assert.equal(counts.subscriptions, 1);
    assert.equal(counts.media, 2);
    assert.equal(counts.tasks, 0, 'import must not queue downloads');

    const drama = getDb().prepare('SELECT * FROM dramas').get() as {
      id: number;
      title: string;
      total_episodes: number | null;
    };
    assert.equal(drama.title, '尚公主');
    assert.equal(drama.total_episodes, null, 'unknown total episodes must not be fabricated');
    assert.deepEqual(
      (
        getDb()
          .prepare('SELECT alias FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order')
          .all(drama.id) as { alias: string }[]
      ).map((row) => row.alias),
      ['尚公主 第二季'],
      'imported aliases land in drama_aliases',    );
    const legacyDramaColumns = (
      getDb().prepare("SELECT name FROM pragma_table_info('dramas')").all() as { name: string }[]
    ).map((row) => row.name);
    assert.equal(legacyDramaColumns.includes('aliases_json'), false);

    const source = getDb().prepare('SELECT * FROM sources').get() as {
      channel_key: string;
      health: string;
    };
    assert.equal(source.channel_key, 'tengxun4k');
    assert.equal(source.health, 'unknown');

    const subscription = getDb().prepare('SELECT * FROM subscriptions').get() as {
      id: number;
      enabled: number;
      quality_pref: string | null;
      start_episode: number;
    };
    assert.equal(subscription.enabled, 0, 'imported subscription stays disabled until reviewed');
    assert.deepEqual(
      (
        getDb()
          .prepare(
            'SELECT keyword FROM subscription_include WHERE subscription_id = ? ORDER BY sort_order',
          )
          .all(subscription.id) as { keyword: string }[]
      ).map((row) => row.keyword),
      ['#尚公主 第二季'],
      'imported include keywords land in subscription_include',
    );
    assert.equal(
      (
        getDb()
          .prepare('SELECT COUNT(*) AS n FROM subscription_missing WHERE subscription_id = ?')
          .get(subscription.id) as { n: number }
      ).n,
      0,
      'a fresh import has no coverage gaps',
    );
    assert.equal(subscription.quality_pref, '2160p');
    assert.equal(subscription.start_episode, 1);

    const mediaRows = getDb()
      .prepare(
        `SELECT m.path, m.size_bytes, m.sha256, m.verify_state, e.episode_number
         FROM media_files m JOIN episodes e ON e.id = m.episode_id ORDER BY e.episode_number`,
      )
      .all() as { path: string; size_bytes: number; sha256: string; verify_state: string; episode_number: number }[];
    assert.deepEqual(
      mediaRows.map((row) => row.episode_number),
      [1, 8],
    );
    for (const row of mediaRows) {
      const expected = fixture.media.find((item) => item.episode === row.episode_number);
      assert.ok(expected);
      assert.equal(row.path, path.resolve(expected.absolutePath));
      assert.equal(row.size_bytes, expected.size);
      assert.equal(row.sha256, expected.sha256);
      assert.equal(row.verify_state, 'verified');
      assert.equal(await sha256File(row.path), row.sha256);
    }

    const reviewMappings = body.mappings.filter(
      (mapping) => mapping.kind === 'media' && mapping.decision === 'needs_review',
    );
    assert.equal(reviewMappings.length, 4);
    for (const mapping of reviewMappings) {
      assert.equal(mapping.newId, null, 'review items must not create media_files rows');
    }
    const conflictsText = body.conflicts.map((conflict) => conflict.message).join('\n');
    assert.match(conflictsText, /SHA-256/);
    assert.match(conflictsText, /大小/);
    assert.match(conflictsText, /不存在/);

    // Old JSON + old videos are byte-identical after import.
    const after = await hashDirectoryTree(fixture.legacyDir);
    assert.deepEqual(after, before, 'legacy JSON files must not be modified');
    const mediaAfter = await hashDirectoryTree(t.mediaDir);
    assert.deepEqual(mediaAfter, mediaBefore, 'old video files must not be moved or modified');

    // Recorded mappings are traceable.
    const pathMapping = body.mappings.find((mapping) => mapping.kind === 'path');
    assert.ok(pathMapping);
    assert.equal(pathMapping.decision, 'mapped');
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('repeated import of the same legacy state is idempotent', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-fixture-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    const cookie = sessionCookie(t.app);
    const first = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: fixture.legacyDir, confirm: true },
    });
    assert.equal(first.status, 200);
    const firstBody = first.body as RunBody;
    const countsAfterFirst = dbCounts();

    const second = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: fixture.legacyDir, confirm: true },
    });
    assert.equal(second.status, 200);
    const secondBody = second.body as RunBody;
    assert.equal(secondBody.duplicate, true);
    assert.equal(secondBody.batchId, firstBody.batchId);
    assert.deepEqual(dbCounts(), countsAfterFirst);
    assert.equal(dbCounts().batches, 1);

    const batches = await inject(t.app, 'GET', '/api/import/batches', { cookie });
    assert.equal(batches.status, 200);
    const list = (batches.body as { batches: { id: number; state: string }[] }).batches;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.state, 'completed');
    assert.equal(list[0]?.id, firstBody.batchId);
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('run endpoint requires confirm and rejects a missing legacy directory', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-fixture-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    const cookie = sessionCookie(t.app);
    const noConfirm = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: fixture.legacyDir },
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(dbCounts().batches, 0);

    const missing = await inject(t.app, 'POST', '/api/import/legacy/run', {
      cookie,
      body: { dir: path.join(root, 'does-not-exist'), confirm: true },
    });
    assert.equal(missing.status, 400);
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('malformed legacy JSON is tolerated and reported instead of crashing', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-fixture-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    await writeFile(path.join(fixture.legacyDir, 'state.json'), '{ this is not json', 'utf8');
    const cookie = sessionCookie(t.app);
    const preview = await inject(
      t.app,
      'GET',
      `/api/import/legacy/preview?dir=${encodeURIComponent(fixture.legacyDir)}`,
      { cookie },
    );
    assert.equal(preview.status, 200);
    const body = preview.body as PreviewBody;
    assert.ok(body.conflicts.some((conflict) => conflict.kind === 'json'));
    // Without state.json records only archive-state remains: ep1/ep8 still claimable,
    // ep5 falls back to the archive size and is therefore inconsistent (review).
    assert.equal(body.summary.mediaClaimed, 2);
    assert.ok(body.media.some((item) => item.episode === 5 && item.decision === 'review'));

    const empty = await mkdtemp(path.join(tmpdir(), 'legacy-empty-'));
    const emptyPreview = await inject(
      t.app,
      'GET',
      `/api/import/legacy/preview?dir=${encodeURIComponent(empty)}`,
      { cookie },
    );
    assert.equal(emptyPreview.status, 422);
    await rm(empty, { recursive: true, force: true });
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('preview skips dependency/code noise directories and stays fast', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-noise-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    // Noise trees inside the configured media root: dependency caches, IDE dirs and
    // repository code/doc/build directories must never be walked for media files.
    const noiseDirs = [
      'node_modules/pkg',
      '.venv/lib',
      '.git/objects',
      '__pycache__',
      'research',
      'artifacts',
      'public',
      'data',
      'docs',
      'web',
      'server',
      'tools',
      'scripts',
    ];
    for (const dir of noiseDirs) {
      const target = path.join(t.mediaDir, dir);
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, 'noise-episode.mp4'), mp4Buffer(1024, 250));
    }
    // A same-name file that only exists inside the noise tree must not be resolved.
    await writeFile(
      path.join(t.mediaDir, 'node_modules', 'pkg', '尚公主.E02.4K.mp4'),
      mp4Buffer(5000, 251),
    );

    const cookie = sessionCookie(t.app);
    const startedAt = Date.now();
    const preview = await inject(
      t.app,
      'GET',
      `/api/import/legacy/preview?dir=${encodeURIComponent(fixture.legacyDir)}`,
      { cookie },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(preview.status, 200);
    const body = preview.body as PreviewBody;

    assert.ok(elapsedMs < 2000, `preview must not walk noise directories (took ${elapsedMs}ms)`);
    // Only the 5 fixture media files are indexed; every noise .mp4 is skipped.
    assert.equal(body.scan.filesSeen, 5);
    assert.equal(body.scan.truncated, false);
    for (const name of [
      'node_modules',
      '.venv',
      '.git',
      '__pycache__',
      'research',
      'artifacts',
      'public',
      'data',
      'docs',
      'web',
      'server',
      'tools',
      'scripts',
    ]) {
      assert.ok(body.scan.skippedDirNames.includes(name), `expected skipped dir ${name}`);
    }
    // Claims are unchanged and the episode whose only same-name file lives in
    // node_modules stays "needs review" instead of being mistaken as archived.
    assert.equal(body.summary.mediaClaimed, 2);
    const episodeTwo = body.media.find((item) => item.episode === 2);
    assert.equal(episodeTwo?.decision, 'review');
    assert.match(episodeTwo?.reason ?? '', /不存在/);
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('default legacy dir preview is bounded (APP_LEGACY_DIR; repository no longer ships samples)', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-default-dir-'));
  const previousLegacyDir = process.env.APP_LEGACY_DIR;
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    await writeFile(path.join(t.mediaDir, '尚公主.E01.4K.mp4'), mp4Buffer(2048, 77));
    const cookie = sessionCookie(t.app);

    process.env.APP_LEGACY_DIR = fixture.legacyDir;
    const startedAt = Date.now();
    const preview = await inject(t.app, 'GET', '/api/import/legacy/preview', { cookie });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(preview.status, 200);
    const body = preview.body as PreviewBody;
    assert.ok(elapsedMs < 2000, `default preview took ${elapsedMs}ms`);
    // The configured media root is scanned; the repository itself is never walked
    // recursively for media files. (Locally resolvable old media roots may be
    // added from config.json/state.json, which is why this is a containment check.)
    assert.ok(body.scan.mediaRoots.includes(path.resolve(t.mediaDir)), 'media root must be scanned');
    assert.ok(!body.scan.mediaRoots.includes(path.resolve(process.cwd())), 'repository root must not be scanned');
    assert.ok(body.scan.filesSeen >= 1 && body.scan.filesSeen <= body.scan.maxFiles);
    assert.equal(body.scan.truncated, false);
    assert.ok(body.scan.maxFiles > 0);

    // 2026-10-27 cleanup removed the repository-root legacy JSON samples: the
    // fallback default directory now has nothing importable and must fail loudly
    // instead of reporting a fake empty success.
    delete process.env.APP_LEGACY_DIR;
    const repoDefault = await inject(t.app, 'GET', '/api/import/legacy/preview', { cookie });
    assert.equal(repoDefault.status, 422);
    assert.match(
      String((repoDefault.body as { error?: { message?: string } }).error?.message ?? ''),
      /没有可识别/,
    );
  } finally {
    if (previousLegacyDir === undefined) delete process.env.APP_LEGACY_DIR;
    else process.env.APP_LEGACY_DIR = previousLegacyDir;
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('media scan truncates at the configured file cap and explains it in warnings', async () => {
  const t = await createTestApp();
  const root = await mkdtemp(path.join(tmpdir(), 'legacy-cap-'));
  try {
    const fixture = await createLegacyFixture(root, t.mediaDir);
    for (let index = 0; index < 12; index += 1) {
      await writeFile(path.join(t.mediaDir, `noise-${index}.mp4`), mp4Buffer(256, index));
    }
    const plan = await buildLegacyPlan({
      dir: fixture.legacyDir,
      mediaDir: t.mediaDir,
      scanLimits: { maxFiles: 3 },
    });
    assert.equal(plan.scan.truncated, true);
    assert.equal(plan.scan.filesSeen, 3);
    assert.equal(plan.scan.maxFiles, 3);
    assert.ok(plan.warnings.some((warning) => warning.includes('上限')));
    const preview = toLegacyPreview(plan);
    assert.equal(preview.scan.truncated, true);
    assert.ok(preview.scan.durationMs >= 0);

    const unbounded = await buildLegacyPlan({ dir: fixture.legacyDir, mediaDir: t.mediaDir });
    assert.equal(unbounded.scan.truncated, false);
    assert.equal(unbounded.scan.filesSeen, 5 + 12);
    assert.equal(unbounded.scan.maxFiles, 5000);
  } finally {
    await t.close();
    await rm(root, { recursive: true, force: true });
  }
});
