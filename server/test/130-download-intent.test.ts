/**
 * Slice c1 — the download-intent module.
 *
 * Three "点下载" entry points (one 集 / one candidate / one movie) used to keep
 * three copies of the same ladder: subscription + availability + candidate
 * argument checks → one optional source refresh → `requestUnits` / `queueUnit` /
 * `requestMovie` → `BlockedReason` → Chinese message → status code → `details`.
 * `services/download-intent.ts` is that ladder's owner now, so these tests drive
 * the seam directly (no HTTP) and pin exactly what the routes used to answer:
 *
 *  - every surface (`episode` / `candidate` / `movie`) has at least two refusals
 *    and one success;
 *  - `failure.status` / `failure.message` (full text, interpolations included)
 *    and the key `failure.details` fields are asserted verbatim — the routes only
 *    render them, and `scripts/e2e-controlled.mjs` keeps 108 Chinese assertions
 *    on the same bytes;
 *  - the episode size-floor rescue has both shapes: the rescue list names the
 *    resource (`；可强制下载该小体积资源`) or — when the list cannot offer it —
 *    the pinned candidate's own size is reported (`，已跳过`);
 *  - `not_aired` carries the boundary, `no_candidate` carries the refresh error
 *    when the scan failed.
 *
 * The two `BlockedReason`s this module cannot reach by construction are
 * `candidate_missing` and `rejected_candidate`: both are scan-mode refusals of
 * `queueing.ts` (a scheduled scan has no caller-pinned row), and every surface
 * here is a manual/forced click that validates its pinned candidate first. They
 * are still mapped in the module (defensively, exactly as the routes were).
 *
 * Run: node --test --test-concurrency=1 server/test/130-download-intent.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, getDb, run } from '../src/db/index.ts';
import { AppError } from '../src/lib/errors.ts';
import { nowIso } from '../src/lib/util.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { refusalError, requestDownload } from '../src/services/download-intent.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';

const SMALL_BYTES = 4096;
const BIG_BYTES = 2 * 1024 * 1024;
const FLOOR_BYTES = 1 * 1024 * 1024;

/** `formatBytes` renders 4096 bytes as `0 MiB` (one decimal place is GiB only). */
const SMALL_LABEL = '0 MiB';
const FLOOR_LABEL = '1 MiB';

interface DramaOptions {
  title?: string;
  mediaType?: 'tv' | 'variety' | 'movie';
  totalEpisodes?: number | null;
  /** `dramas.aired_episodes` (manual boundary); default `null`. */
  airedEpisodes?: number | null;
  /** Skip the subscription row (the "no rules saved" refusal). */
  noSubscription?: boolean;
  allowSmallFiles?: boolean;
}

interface CandidateOptions {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  /** `null` = a movie resource (no 集号). */
  episode?: number | null;
  season?: number | null;
  segment?: number | null;
  sizeBytes?: number | null;
  verdict?: string;
  reviewState?: string;
  reason?: string;
  quality?: string | null;
}

interface Scene {
  t: TestApp;
  addDrama(options?: DramaOptions): { dramaId: number; subscriptionId: number; sourceId: number };
  addCandidate(options: CandidateOptions): number;
  /** One archived (`verified`) media row for a TV episode. */
  archiveEpisode(dramaId: number, season: number, episode: number): void;
  close(): Promise<void>;
}

let sceneSeq = 0;

async function createScene(): Promise<Scene> {
  const t = await createTestApp();
  updateSettings({ minDownloadSizeMb: 0 });
  const db = getDb();
  sceneSeq += 1;
  const sceneTag = `intent-${sceneSeq}`;

  const addDrama: Scene['addDrama'] = (options = {}) => {
    const stamp = nowIso();
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(`${sceneTag}-src-${Math.random()}`, '下载意图频道', stamp, stamp).lastInsertRowid,
    );
    const dramaId = Number(
      db
        .prepare(
          `INSERT INTO dramas
             (title, year, total_episodes, aired_episodes, status, media_type, created_at, updated_at)
           VALUES (?, 2026, ?, ?, 'watching', ?, ?, ?)`,
        )
        .run(
          options.title ?? '下载意图剧',
          options.totalEpisodes ?? null,
          options.airedEpisodes ?? null,
          options.mediaType ?? 'tv',
          stamp,
          stamp,
        ).lastInsertRowid,
    );
    const subscriptionId = options.noSubscription
      ? 0
      : seedSubscription({
          dramaId,
          sourceId,
          allowSmallFiles: options.allowSmallFiles === true,
          at: stamp,
        });
    return { dramaId, subscriptionId, sourceId };
  };

  const addCandidate: Scene['addCandidate'] = (options) => {
    const stamp = nowIso();
    const key = `${sceneTag}-${Math.random()}`;
    const episode = options.episode === undefined ? 1 : options.episode;
    return Number(
      db
        .prepare(
          `INSERT INTO candidates
             (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
              quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
              season_number, episode_number, first_seen_at, updated_at, segment_index)
           VALUES (?, ?, ?, ?, ?, '下载意图', ?, ?, ?, 'ep.mp4', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          options.subscriptionId,
          options.sourceId,
          options.dramaId,
          key,
          `https://t.me/intent/${key}`,
          options.quality === undefined ? '1080p' : options.quality,
          options.sizeBytes === undefined ? BIG_BYTES : options.sizeBytes,
          `att-${key}`,
          options.verdict ?? 'matched',
          options.reason ?? '测试候选',
          options.reviewState ?? 'auto',
          options.season === undefined ? 1 : options.season,
          episode,
          stamp,
          stamp,
          options.segment ?? null,
        ).lastInsertRowid,
    );
  };

  return {
    t,
    addDrama,
    addCandidate,
    archiveEpisode(dramaId, season, episode) {
      const episodeRow = ensureEpisode(dramaId, season, episode);
      const stamp = nowIso();
      run(
        `INSERT INTO media_files
           (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state, archived_at, created_at)
         VALUES (?, ?, '1080p', ?, 1024, 'abc', 'verified', ?, ?)`,
        dramaId,
        episodeRow.id,
        `下载意图剧/下载意图剧 - S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}.mp4`,
        stamp,
        stamp,
      );
    },
    async close() {
      updateSettings({ minDownloadSizeMb: 0 });
      await t.close();
    },
  };
}

function countTasks(): number {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM download_tasks');
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------------ */
/* 1. episode — argument validation before any queueing decision       */
/* ------------------------------------------------------------------ */

test('130: episode 剧集不存在 → 404 剧集不存在', async () => {
  const scene = await createScene();
  try {
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId: 999_999,
      season: 1,
      episode: 1,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 404);
    assert.equal(outcome.message, '剧集不存在');
    assert.equal(outcome.details, undefined);
  } finally {
    await scene.close();
  }
});

test('130: episode 未保存订阅规则 → 409 请先保存该剧的订阅规则…', async () => {
  const scene = await createScene();
  try {
    const { dramaId } = scene.addDrama({ noSubscription: true });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '请先保存该剧的订阅规则（来源与匹配规则）后再手动下载');
  } finally {
    await scene.close();
  }
});

test('130: episode 整集已入库 → 409 该集已入库，无需重复下载', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    scene.archiveEpisode(dramaId, 1, 1);
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '该集已入库，无需重复下载');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: episode 显式候选：不存在 / 不属于订阅 / 集号不符 / 待核对', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    const other = scene.addDrama({ title: '别的剧', totalEpisodes: 12 });

    const missing = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId: 999_999,
      allowScan: false,
    });
    assert.equal(missing.ok, false);
    if (missing.ok) return;
    assert.equal(missing.status, 404);
    assert.equal(missing.message, '候选资源不存在');

    const foreign = scene.addCandidate({
      subscriptionId: other.subscriptionId,
      sourceId: other.sourceId,
      dramaId: other.dramaId,
      episode: 1,
    });
    const notMine = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId: foreign,
      allowScan: false,
    });
    assert.equal(notMine.ok, false);
    if (notMine.ok) return;
    assert.equal(notMine.status, 409);
    assert.equal(notMine.message, '该候选不属于这部剧的订阅');

    const episodeFive = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 5 });
    const mismatch = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 4,
      candidateId: episodeFive,
      allowScan: false,
    });
    assert.equal(mismatch.ok, false);
    if (mismatch.ok) return;
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.message, '候选的集号与请求不一致');

    const pending = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      verdict: 'needs_review',
    });
    const needsReview = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId: pending,
      allowScan: false,
    });
    assert.equal(needsReview.ok, false);
    if (needsReview.ok) return;
    assert.equal(needsReview.status, 409);
    assert.equal(needsReview.message, '该候选处于待核对状态，请先在详情页确认后再下载');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: episode ignoreSizeFloor 但候选体积合格 → 409 该候选不是被下限挡住…', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    updateSettings({ minDownloadSizeMb: 1 });
    const big = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      sizeBytes: BIG_BYTES,
    });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId: big,
      ignoreSizeFloor: true,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '该候选不是被体积下限挡住的小体积资源，无法强制下载');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. episode — the queueing outcome, both success and refusals         */
/* ------------------------------------------------------------------ */

test('130: episode 成功建任务 → created/duplicate，adopt 钉住的候选', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });

    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId,
      allowScan: false,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    if (!outcome.ok || outcome.surface !== 'episode') return;
    assert.equal(outcome.created, true);
    assert.equal(outcome.duplicate, false);
    assert.equal(outcome.task.candidateId, candidateId);
    assert.equal(outcome.task.automated, false);
    assert.equal(outcome.candidate.id, candidateId);
    assert.equal(outcome.candidate.episode_number, 1);
    assert.equal(outcome.scan, null, 'allowScan=false 时不应刷新来源');
    assert.equal(outcome.tasks.length, 1);
    assert.equal(outcome.tasks[0]?.id, outcome.task.id);
    assert.equal(countTasks(), 1);

    const repeat = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      candidateId,
      allowScan: false,
    });
    assert.equal(repeat.ok, true, JSON.stringify(repeat));
    if (!repeat.ok || repeat.surface !== 'episode') return;
    assert.equal(repeat.created, false, '重复点击不再建任务（200）');
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.task.id, outcome.task.id);
    assert.equal(countTasks(), 1);
  } finally {
    await scene.close();
  }
});

test('130: episode size_floor 救援命中 → 409 + sizeFloorDetails（season/episode 覆写）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    updateSettings({ minDownloadSizeMb: 1 });
    // Matcher-shaped below-floor row: excluded *only* because of the floor.
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(
      outcome.message,
      `文件仅 ${SMALL_LABEL}，小于最小下载限制 ${FLOOR_LABEL}；可强制下载该小体积资源`,
    );
    const details = outcome.details as Record<string, unknown>;
    assert.equal(details.reason, 'size_floor');
    assert.equal(details.candidateId, candidateId);
    assert.equal(details.season, 1);
    assert.equal(details.episode, 1);
    assert.equal(details.airDate, null);
    assert.equal(details.part, null);
    assert.equal(details.sizeBytes, SMALL_BYTES);
    assert.equal(details.minSizeBytes, FLOOR_BYTES);
    assert.equal(details.quality, '1080p');
    assert.match(String(details.messageLink), /^https:\/\/t\.me\/intent\//);
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: episode size_floor 救援未命中 → 用 pinned 体积回话（，已跳过）', async () => {
  const scene = await createScene();
  try {
    // aired_episodes=1 is a manual boundary (authoritative): the rescue list
    // filters `episode > boundary`, so the pinned 2 集 resource is not offered
    // there and the module reports its own size instead.
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      totalEpisodes: 12,
      airedEpisodes: 1,
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      sizeBytes: SMALL_BYTES,
    });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 2,
      candidateId,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, `文件仅 ${SMALL_LABEL}，小于最小下载限制 ${FLOOR_LABEL}，已跳过`);
    assert.deepEqual(outcome.details, { sizeBytes: SMALL_BYTES, minSizeBytes: FLOOR_BYTES });
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: pinned 候选小体积判定使用订阅口径 floor（allow_small_files=1 豁免）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      totalEpisodes: 12,
      airedEpisodes: 2,
      allowSmallFiles: true,
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      sizeBytes: SMALL_BYTES,
    });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 2,
      candidateId,
      allowScan: false,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  } finally {
    await scene.close();
  }
});

test('130: episode not_aired → 409 带已播边界与集号', async () => {
  const scene = await createScene();
  try {
    const { dramaId } = scene.addDrama({ totalEpisodes: 12, airedEpisodes: 1 });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 3,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(
      outcome.message,
      '第 3 集尚未在来源中出现（可能尚未播出），已跳过（已播边界=1）；未找到第 3 集可下载候选',
    );
    assert.equal(outcome.details, undefined);
  } finally {
    await scene.close();
  }
});

test('130: episode 无候选（未刷新） → 409 兜底文案', async () => {
  const scene = await createScene();
  try {
    const { dramaId } = scene.addDrama({ totalEpisodes: 12, airedEpisodes: 10 });
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
      allowScan: false,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '未找到第 1 集可下载候选：请确认频道中存在该集，或稍后重试');
  } finally {
    await scene.close();
  }
});

test('130: episode 刷新来源失败 → 409 文案带 scanError', async () => {
  const scene = await createScene();
  try {
    const { dramaId } = scene.addDrama({ totalEpisodes: 12, airedEpisodes: 5 });
    // services/backup.ts beginMaintenance(): the manual scan refuses while set.
    const stamp = nowIso();
    run(
      `INSERT INTO maintenance_state (id, active, reason, started_at, updated_at)
       VALUES (1, 1, 'backup', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         active = excluded.active, reason = excluded.reason,
         started_at = excluded.started_at, updated_at = excluded.updated_at`,
      stamp,
      stamp,
    );
    const outcome = await requestDownload({
      surface: 'episode',
      dramaId,
      season: 1,
      episode: 1,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '未找到第 1 集可下载候选，且刷新来源失败：备份维护中，暂不能手动扫描');
  } finally {
    run('UPDATE maintenance_state SET active = 0, reason = NULL WHERE id = 1');
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. candidate — one candidate click                                  */
/* ------------------------------------------------------------------ */

test('130: candidate 候选不存在 → 404 候选资源不存在', async () => {
  const scene = await createScene();
  try {
    const outcome = await requestDownload({ surface: 'candidate', candidateId: 999_999 });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 404);
    assert.equal(outcome.message, '候选资源不存在');
  } finally {
    await scene.close();
  }
});

test('130: candidate 缺少季集号 → 409 + {seasonNumber, episodeNumber}', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '电影位',
      mediaType: 'movie',
      totalEpisodes: null,
    });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
    });
    const outcome = await requestDownload({ surface: 'candidate', candidateId });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '候选资源缺少可用的季集号，请先确认候选');
    assert.deepEqual(outcome.details, { seasonNumber: null, episodeNumber: null });
  } finally {
    await scene.close();
  }
});

test('130: candidate 被排除 / 待人工确认 → 409 + verdict（+reviewState）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });

    const excluded = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 1,
      verdict: 'excluded',
    });
    const excludedOutcome = await requestDownload({ surface: 'candidate', candidateId: excluded });
    assert.equal(excludedOutcome.ok, false);
    if (excludedOutcome.ok) return;
    assert.equal(excludedOutcome.status, 409);
    assert.equal(excludedOutcome.message, '候选资源已被排除，不能下载');
    assert.deepEqual(excludedOutcome.details, { verdict: 'excluded' });

    const pending = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      verdict: 'needs_review',
      reviewState: 'needs_review',
    });
    const pendingOutcome = await requestDownload({ surface: 'candidate', candidateId: pending });
    assert.equal(pendingOutcome.ok, false);
    if (pendingOutcome.ok) return;
    assert.equal(pendingOutcome.status, 409);
    assert.equal(pendingOutcome.message, '候选资源需要人工确认季集映射后才能下载');
    assert.deepEqual(pendingOutcome.details, {
      verdict: 'needs_review',
      reviewState: 'needs_review',
    });
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: candidate 体积下限 → 409 …，已跳过 + details', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: 2,
      sizeBytes: SMALL_BYTES,
    });
    const outcome = await requestDownload({ surface: 'candidate', candidateId });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, `文件仅 ${SMALL_LABEL}，小于最小下载限制 ${FLOOR_LABEL}，已跳过`);
    assert.deepEqual(outcome.details, {
      sizeBytes: SMALL_BYTES,
      minSizeBytes: FLOOR_BYTES,
    });
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: candidate 该集已入库 → 409 该集已入库，无需重复下载', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 3 });
    scene.archiveEpisode(dramaId, 1, 3);
    const outcome = await requestDownload({ surface: 'candidate', candidateId });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '该集已入库，无需重复下载');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: candidate 成功 → created/duplicate，body season/episode 是身份覆写', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 5 });

    const outcome = await requestDownload({
      surface: 'candidate',
      candidateId,
      season: 1,
      episode: 7,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    if (!outcome.ok || outcome.surface !== 'candidate') return;
    assert.equal(outcome.created, true);
    assert.equal(outcome.duplicate, false);
    assert.equal(outcome.task.automated, false);
    const taskRow = get<{ episode_id: number; idempotency_key: string }>(
      'SELECT episode_id, idempotency_key FROM download_tasks WHERE id = ?',
      outcome.task.id,
    );
    assert.ok(taskRow);
    assert.equal(taskRow.idempotency_key, `subscription:${subscriptionId}:episode:1x7`);
    assert.equal(
      get<{ episode_number: number }>('SELECT episode_number FROM episodes WHERE id = ?', taskRow.episode_id)
        ?.episode_number,
      7,
    );

    const repeat = await requestDownload({
      surface: 'candidate',
      candidateId,
      season: 1,
      episode: 7,
    });
    assert.equal(repeat.ok, true, JSON.stringify(repeat));
    if (!repeat.ok || repeat.surface !== 'candidate') return;
    assert.equal(repeat.created, false);
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.task.id, outcome.task.id);
    assert.equal(countTasks(), 1);
  } finally {
    await scene.close();
  }
});

test('130: candidate 拒绝次序：候选查找(404)/季集号(409) 先于 body 解析(400)', async () => {
  const scene = await createScene();
  try {
    // 候选不存在时，非法 season/quality 仍必须是 404（HEAD 的次序）。
    for (const body of [{ season: 0 }, { season: 'abc' }, { quality: 'q'.repeat(40) }]) {
      const outcome = await requestDownload({
        surface: 'candidate',
        candidateId: 999_999,
        ...body,
      });
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.status, 404);
      assert.equal(outcome.message, '候选资源不存在');
    }

    // 候选存在但季集号不可解析：超长 quality 仍必须是 409 + 完整 details。
    const movie = scene.addDrama({ title: '电影位', mediaType: 'movie' });
    const noNumbers = scene.addCandidate({
      subscriptionId: movie.subscriptionId,
      sourceId: movie.sourceId,
      dramaId: movie.dramaId,
      episode: null,
      season: null,
    });
    const beforeNumbers = await requestDownload({
      surface: 'candidate',
      candidateId: noNumbers,
      quality: 'q'.repeat(40),
    });
    assert.equal(beforeNumbers.ok, false);
    if (beforeNumbers.ok) return;
    assert.equal(beforeNumbers.status, 409);
    assert.equal(beforeNumbers.message, '候选资源缺少可用的季集号，请先确认候选');
    assert.deepEqual(beforeNumbers.details, { seasonNumber: null, episodeNumber: null });

    // 季集号可解析时，超长 quality 才是 400（label / 文案与旧实现一致）。
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({ totalEpisodes: 12 });
    const candidateId = scene.addCandidate({ subscriptionId, sourceId, dramaId, episode: 1 });
    const badQuality = await requestDownload({
      surface: 'candidate',
      candidateId,
      quality: 'q'.repeat(40),
    });
    assert.equal(badQuality.ok, false);
    if (badQuality.ok) return;
    assert.equal(badQuality.status, 400);
    assert.equal(badQuality.message, 'quality 长度不能超过 32');

    const badSeason = await requestDownload({
      surface: 'candidate',
      candidateId,
      season: 0,
    });
    assert.equal(badSeason.ok, false);
    if (badSeason.ok) return;
    assert.equal(badSeason.status, 400);
    assert.equal(badSeason.message, 'season 不能小于 1');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. movie — forced (ignoreSizeFloor) and the historical wrapper      */
/* ------------------------------------------------------------------ */

test('130: movie 剧不存在/非电影 → 400（forced 与普通两条同文案）', async () => {
  const scene = await createScene();
  try {
    const missingAuto = await requestDownload({ surface: 'movie', dramaId: 999_999 });
    assert.equal(missingAuto.ok, false);
    if (missingAuto.ok) return;
    assert.equal(missingAuto.status, 400, '普通入口的「剧集不存在」历史上是 400');
    assert.equal(missingAuto.message, '剧集不存在');
    assert.equal(refusalError(missingAuto).code, 'bad_request');

    const missingForced = await requestDownload({
      surface: 'movie',
      dramaId: 999_999,
      ignoreSizeFloor: true,
    });
    assert.equal(missingForced.ok, false);
    if (missingForced.ok) return;
    assert.equal(missingForced.status, 400);
    assert.equal(missingForced.message, '剧集不存在');

    const { dramaId } = scene.addDrama({ mediaType: 'tv', totalEpisodes: 12 });
    for (const ignoreSizeFloor of [false, true]) {
      const outcome = await requestDownload({ surface: 'movie', dramaId, ignoreSizeFloor });
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.status, 400);
      assert.equal(outcome.message, '该剧不是电影类型（mediaType=movie），请使用剧集下载接口');
    }
  } finally {
    await scene.close();
  }
});

test('130: movie forced 无订阅/无被下限挡住的资源/候选不属于或未挡住', async () => {
  const scene = await createScene();
  try {
    const noRules = scene.addDrama({
      title: '没规则的电影',
      mediaType: 'movie',
      noSubscription: true,
    });
    const noSubscription = await requestDownload({
      surface: 'movie',
      dramaId: noRules.dramaId,
      ignoreSizeFloor: true,
    });
    assert.equal(noSubscription.ok, false);
    if (noSubscription.ok) return;
    assert.equal(noSubscription.status, 409);
    assert.equal(noSubscription.message, '请先保存该剧的订阅规则（来源与匹配规则）');

    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '被挡住的电影',
      mediaType: 'movie',
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const none = await requestDownload({ surface: 'movie', dramaId, ignoreSizeFloor: true });
    assert.equal(none.ok, false);
    if (none.ok) return;
    assert.equal(none.status, 409);
    assert.equal(none.message, '未找到被体积下限挡住的小体积电影资源');

    const otherMovie = scene.addDrama({ title: '别的电影', mediaType: 'movie' });
    const foreign = scene.addCandidate({
      subscriptionId: otherMovie.subscriptionId,
      sourceId: otherMovie.sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const notMine = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId: foreign,
      ignoreSizeFloor: true,
    });
    assert.equal(notMine.ok, false);
    if (notMine.ok) return;
    assert.equal(notMine.status, 409);
    assert.equal(notMine.message, '该候选不属于这部电影的订阅');

    const big = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: BIG_BYTES,
    });
    const notBlocked = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId: big,
      ignoreSizeFloor: true,
    });
    assert.equal(notBlocked.ok, false);
    if (notBlocked.ok) return;
    assert.equal(notBlocked.status, 409);
    assert.equal(notBlocked.message, '该候选不是被体积下限挡住的小体积资源，无法强制下载');
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: movie forced 成功 → created/message/targetPath，重复点击是 duplicate', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '被挡住的电影',
      mediaType: 'movie',
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const outcome = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    if (!outcome.ok || outcome.surface !== 'movie') return;
    assert.equal(outcome.created, true);
    assert.equal(outcome.message, '已创建电影下载任务，开始下载');
    assert.equal(outcome.task.candidateId, candidateId);
    assert.equal(outcome.task.automated, false);
    assert.ok(outcome.targetPath.length > 0, 'targetPath 必须非空');
    assert.equal(outcome.targetPath, outcome.task.targetPath);

    const repeat = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(repeat.ok, true, JSON.stringify(repeat));
    if (!repeat.ok || repeat.surface !== 'movie') return;
    assert.equal(repeat.created, false);
    assert.equal(repeat.message, '该电影已有下载任务');
    assert.equal(repeat.task.id, outcome.task.id);
    assert.equal(countTasks(), 1);
  } finally {
    await scene.close();
  }
});

test('130: movie forced 已有在跑的其它任务 → 409 live_task 文案', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '被挡住的电影',
      mediaType: 'movie',
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const first = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const created = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId: first,
      ignoreSizeFloor: true,
    });
    assert.equal(created.ok, true, JSON.stringify(created));

    // A different below-floor resource while the first task is still live: the
    // forced key is candidate-scoped, so this is a liveness conflict, not a
    // duplicate.
    const second = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES + 1024,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const conflict = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId: second,
      ignoreSizeFloor: true,
    });
    assert.equal(conflict.ok, false);
    if (conflict.ok) return;
    assert.equal(conflict.status, 409);
    assert.equal(conflict.message, '该电影已有进行中的下载任务');
    assert.equal(countTasks(), 1);
  } finally {
    await scene.close();
  }
});

test('130: movie forced 已入库 → 409 该电影已入库，无需重复下载', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '被挡住的电影',
      mediaType: 'movie',
    });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    scene.archiveEpisode(dramaId, 1, 1);
    const outcome = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId,
      ignoreSizeFloor: true,
    });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.status, 409);
    assert.equal(outcome.message, '该电影已入库，无需重复下载');
  } finally {
    await scene.close();
  }
});

test('130: movie 普通入口：无候选 409 兜底；仅有小体积 409 救援详情', async () => {
  const scene = await createScene();
  try {
    const none = scene.addDrama({ title: '空电影', mediaType: 'movie' });
    const noCandidate = await requestDownload({ surface: 'movie', dramaId: none.dramaId });
    assert.equal(noCandidate.ok, false);
    if (noCandidate.ok) return;
    assert.equal(noCandidate.status, 409);
    assert.equal(noCandidate.message, '未找到可下载的电影资源：请先在详情页「扫描电影资源」或稍后重试');
    assert.equal(noCandidate.details, undefined);

    const blockedDrama = scene.addDrama({ title: '小体积电影', mediaType: 'movie' });
    updateSettings({ minDownloadSizeMb: 1 });
    const candidateId = scene.addCandidate({
      subscriptionId: blockedDrama.subscriptionId,
      sourceId: blockedDrama.sourceId,
      dramaId: blockedDrama.dramaId,
      episode: null,
      season: null,
      sizeBytes: SMALL_BYTES,
      verdict: 'excluded',
      reason: '最小下载限制 1 MiB',
    });
    const rescue = await requestDownload({ surface: 'movie', dramaId: blockedDrama.dramaId });
    assert.equal(rescue.ok, false);
    if (rescue.ok) return;
    assert.equal(rescue.status, 409);
    assert.equal(
      rescue.message,
      `文件仅 ${SMALL_LABEL}，小于最小下载限制 ${FLOOR_LABEL}；可强制下载该小体积资源`,
    );
    const details = rescue.details as Record<string, unknown>;
    assert.equal(details.reason, 'size_floor');
    assert.equal(details.candidateId, candidateId);
    assert.equal(details.season, null, '电影没有集号');
    assert.equal(details.episode, null);
    assert.equal(details.sizeBytes, SMALL_BYTES);
    assert.equal(details.minSizeBytes, FLOOR_BYTES);
    assert.equal(countTasks(), 0);
  } finally {
    await scene.close();
  }
});

test('130: movie 普通入口成功 → created/message/targetPath', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId, sourceId } = scene.addDrama({
      title: '普通电影',
      mediaType: 'movie',
    });
    const candidateId = scene.addCandidate({
      subscriptionId,
      sourceId,
      dramaId,
      episode: null,
      season: null,
    });
    const outcome = await requestDownload({ surface: 'movie', dramaId });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    if (!outcome.ok || outcome.surface !== 'movie') return;
    assert.equal(outcome.created, true);
    assert.equal(outcome.message, '已创建电影下载任务，开始下载');
    assert.equal(outcome.task.candidateId, candidateId);
    assert.ok(outcome.targetPath.length > 0);

    // The plain route asks `startMovieDownload()`: a live task outranks the
    // duplicate answer, so the second click is the historical 409 (409 文案
    // 「进行中的下载任务」), while the forced route keys on the candidate and can
    // still answer duplicate.
    const repeat = await requestDownload({ surface: 'movie', dramaId });
    assert.equal(repeat.ok, false);
    if (repeat.ok) return;
    assert.equal(repeat.status, 409);
    assert.equal(repeat.message, '该电影已有进行中的下载任务');
    assert.equal(countTasks(), 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. refusalError — the only thing the routes do with a refusal       */
/* ------------------------------------------------------------------ */

test('130: refusalError 三种状态映射到 errors.badRequest/notFound/conflict', () => {
  const badRequest = refusalError({ ok: false, status: 400, message: '参数', details: { a: 1 } });
  assert.ok(badRequest instanceof AppError);
  assert.equal(badRequest.statusCode, 400);
  assert.equal(badRequest.code, 'bad_request');
  assert.equal(badRequest.message, '参数');
  assert.deepEqual(badRequest.details, { a: 1 });

  const notFound = refusalError({ ok: false, status: 404, message: '不存在' });
  assert.equal(notFound.statusCode, 404);
  assert.equal(notFound.code, 'not_found');
  assert.equal(notFound.message, '不存在');
  assert.equal(notFound.details, undefined, '没有 details 时不得出现该键');

  const conflict = refusalError({ ok: false, status: 409, message: '冲突', details: [1] });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.code, 'conflict');
  assert.deepEqual(conflict.details, [1]);
});
