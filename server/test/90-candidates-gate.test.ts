/**
 * Slice S1 — one owner of "may this candidate be downloaded?" (`services/candidates.ts`).
 *
 * The gate `verdict='matched' OR review_state='confirmed'` used to be copied into
 * coverage, queueing, media-merge, scheduler, size-blocked and the units
 * projection. These tests pin the single owner and prove the rewritten call sites
 * still answer what they answered before:
 *
 *  - `isUsable` truth table (matched / needs_review+confirmed / excluded /
 *    needs_review+auto / rejected);
 *  - `usableCandidates` scope (subscription, unit, date-only, episodes-only);
 *  - `usableEpisodeRefs` — a date-named 期 whose season column is NULL keeps its
 *    unit (season falls back to 1), and one 期 with several segments folds into
 *    one ref;
 *  - `maxUsableEpisode` — highest usable episode, season/subscription/source
 *    narrowing, `0` when nothing qualifies;
 *  - coverage (`downloadableMissing` / `observedMaxEpisode`) and the size-floor
 *    rescue list (`listSizeBlockedResources`) give the same answers as before the
 *    predicate moved.
 *
 * Run: node --test server/test/90-candidates-gate.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  isUsable,
  maxUsableEpisode,
  usableCandidates,
  usableEpisodeRefs,
} from '../src/services/candidates.ts';
import { computeCoverage, queryObservedMaxEpisode } from '../src/services/coverage.ts';
import { listSizeBlockedResources } from '../src/services/size-blocked.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, seedSubscription } from '../src/testing/harness.ts';

/* ---------------------------------------------------------------- fixtures */

/**
 * Readable set of the drama's matched/confirmed candidates: exactly what
 * `computeCoverage` takes as `downloadableEpisodes`. The candidate id and the
 * date-unit part stay candidate-side facts, so only season/episode cross over.
 */
function downloadableEpisodeRefs(
  dramaId: number,
  season?: number | null,
): { season: number; episode: number }[] {
  return usableEpisodeRefs(dramaId, season === undefined ? {} : { season }).map((ref) => ({
    season: ref.season,
    episode: ref.episode,
  }));
}

const DAY = '2026-11-05';
/** `2026-11-05 上` — the synthetic date key of the unit (`units.dateEpisodeKey`). */
const DAY_PART_1 = 202611051;
const BIG_BYTES = 2 * 1024 * 1024;
const SMALL_BYTES = 4096;

interface CandidateOptions {
  subscriptionId?: number;
  season?: number | null;
  episode?: number | null;
  airDate?: string | null;
  part?: number | null;
  segment?: number | null;
  sourceId?: number;
  verdict?: string;
  reviewState?: string;
  reason?: string;
  sizeBytes?: number | null;
  updatedAt?: string;
}

interface Scene {
  dramaId: number;
  subscriptionId: number;
  sourceId: number;
  addCandidate(options?: CandidateOptions): number;
  addSubscription(sourceId?: number): number;
  addSource(tag: string): number;
  close(): Promise<void>;
}

let sceneSeq = 0;

async function createScene(options: {
  mediaType?: 'tv' | 'variety';
  varietyFormat?: 'date' | 'episode' | null;
  totalEpisodes?: number | null;
  airedEpisodes?: number | null;
} = {}): Promise<Scene> {
  const t = await createTestApp();
  const db = getDb();
  sceneSeq += 1;
  const tag = `candidates-${sceneSeq}`;
  const stamp = nowIso();
  let sequence = 0;

  const mediaType = options.mediaType ?? 'tv';
  const varietyFormat = options.varietyFormat ?? (mediaType === 'variety' ? 'episode' : null);

  const addSource = (name: string): number =>
    Number(
      db
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(name, '候选闸门测试频道', stamp, stamp).lastInsertRowid,
    );

  const sourceId = addSource(`${tag}-src`);
  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas
           (title, year, total_episodes, aired_episodes, status, media_type, variety_format,
            created_at, updated_at)
         VALUES (?, 2026, ?, ?, 'watching', ?, ?, ?, ?)`,
      )
      .run(
        '候选闸门测试剧',
        options.totalEpisodes ?? null,
        options.airedEpisodes ?? null,
        mediaType,
        varietyFormat,
        stamp,
        stamp,
      ).lastInsertRowid,
  );

  const addSubscription = (subSourceId = sourceId): number =>
    seedSubscription({ dramaId, sourceId: subSourceId, startEpisode: 1, at: stamp });

  const subscriptionId = addSubscription();

  const addCandidate = (input: CandidateOptions = {}): number => {
    sequence += 1;
    const key = `${tag}-cand-${sequence}`;
    return Number(
      db
        .prepare(
          `INSERT INTO candidates
             (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
              quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
              season_number, episode_number, air_date, part, segment_index, segment_base,
              first_seen_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, '候选闸门测试', '1080p', ?, ?, 'ep.mp4', ?, ?, ?,
                  ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          input.subscriptionId ?? subscriptionId,
          input.sourceId ?? sourceId,
          dramaId,
          key,
          input.sizeBytes === undefined ? BIG_BYTES : input.sizeBytes,
          `att-${key}`,
          input.verdict ?? 'matched',
          input.reason ?? '测试候选',
          input.reviewState ?? 'auto',
          input.season === undefined ? 1 : input.season,
          input.episode === undefined ? null : input.episode,
          input.airDate ?? null,
          input.part ?? null,
          input.segment ?? null,
          stamp,
          input.updatedAt ?? stamp,
        ).lastInsertRowid,
    );
  };

  return { dramaId, subscriptionId, sourceId, addCandidate, addSubscription, addSource, close: () => t.close() };
}

/* ------------------------------------------------------------- isUsable */

test('90: isUsable — matched / needs_review+confirmed 可用，其余不可用', () => {
  const table: [string, string, boolean][] = [
    ['matched', 'auto', true],
    ['needs_review', 'confirmed', true],
    ['needs_review', 'auto', false],
    ['excluded', 'auto', false],
    // `isUsable` takes plain strings: a value outside `CANDIDATE_VERDICTS`
    // (`rejected` is a review state, `unknown` a legacy placeholder) must still be
    // judged by the same rule — only `matched` or a human confirmation is usable.
    ['rejected', 'rejected', false],
    // A human confirmation is what counts, whatever verdict the matcher left.
    ['unknown', 'confirmed', true],
  ];
  for (const [verdict, reviewState, expected] of table) {
    assert.equal(
      isUsable({ verdict, review_state: reviewState }),
      expected,
      `${verdict}/${reviewState}`,
    );
  }
});

/* -------------------------------------------------------- usableCandidates */

test('90: usableCandidates — 闸门 + scope（订阅/单元/日期行/有集号），无候选返回空数组', async () => {
  const scene = await createScene();
  try {
    const matched = scene.addCandidate({ episode: 1 });
    const confirmed = scene.addCandidate({
      episode: 2,
      verdict: 'needs_review',
      reviewState: 'confirmed',
    });
    const auto = scene.addCandidate({ episode: 3, verdict: 'needs_review' });
    const excluded = scene.addCandidate({ episode: 4, verdict: 'excluded' });
    // Matcher-excluded **and** human-rejected: both halves of the gate say no.
    const rejected = scene.addCandidate({ episode: 5, verdict: 'excluded', reviewState: 'rejected' });
    // A second subscription's row: narrowed away by `subscriptionId`.
    const otherSource = scene.addSource('candidates-other-src');
    const otherSubscription = scene.addSubscription(otherSource);
    const otherCandidate = scene.addCandidate({
      episode: 6,
      subscriptionId: otherSubscription,
      sourceId: otherSource,
    });

    const all = usableCandidates(scene.dramaId);
    assert.deepEqual(
      all.map((row) => row.id),
      [matched, confirmed, otherCandidate],
      'only matched / confirmed rows, in unit order',
    );
    assert.deepEqual(
      usableCandidates(scene.dramaId, { subscriptionId: scene.subscriptionId }).map((row) => row.id),
      [matched, confirmed],
    );
    assert.deepEqual(
      usableCandidates(scene.dramaId, { episode: 2 }).map((row) => row.id),
      [confirmed],
      'unit scope',
    );
    assert.equal(
      usableCandidates(scene.dramaId, { dateOnly: true }).length,
      0,
      'no date rows in an episode-named drama',
    );
    // `episodesOnly` drops the single-resource anchor (movie / un-numbered post).
    const movieLike = scene.addCandidate({ episode: null });
    assert.equal(
      usableCandidates(scene.dramaId).some((row) => row.id === movieLike),
      true,
      'the anchor row is usable',
    );
    assert.equal(
      usableCandidates(scene.dramaId, { episodesOnly: true }).some((row) => row.id === movieLike),
      false,
      'but it is not an episode unit',
    );
    for (const id of [auto, excluded, rejected]) {
      assert.equal(all.some((row) => row.id === id), false, `row ${id} is not usable`);
    }
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ usableEpisodeRefs */

test('90: usableEpisodeRefs — variety 日期期（season_number 为 null）取到 refs', async () => {
  const scene = await createScene({ mediaType: 'variety', varietyFormat: 'date' });
  try {
    // Ingest stores the synthetic key; a legacy/hand-written row may lose the
    // season column. Season must fall back to 1 so the 期 still has a unit.
    const part1 = scene.addCandidate({
      season: null,
      episode: DAY_PART_1,
      airDate: DAY,
      part: 1,
    });
    const part2 = scene.addCandidate({
      season: null,
      episode: DAY_PART_1 + 1,
      airDate: DAY,
      part: 2,
    });

    assert.deepEqual(usableEpisodeRefs(scene.dramaId), [
      { season: 1, episode: DAY_PART_1, part: 1, candidateId: part1 },
      { season: 1, episode: DAY_PART_1 + 1, part: 2, candidateId: part2 },
    ]);
    assert.equal(
      usableCandidates(scene.dramaId, { dateOnly: true }).length,
      2,
      'date rows are the same usable set',
    );
  } finally {
    await scene.close();
  }
});

test('90: 分段折叠 — 同 unit 多个 segment 只给一个 ref，maxUsableEpisode 取集号', async () => {
  const scene = await createScene({ mediaType: 'variety', varietyFormat: 'episode' });
  try {
    scene.addCandidate({ episode: 5, segment: 1 });
    scene.addCandidate({ episode: 5, segment: 2 });
    scene.addCandidate({ episode: 5, segment: 3 });
    // Second season gives the season filter something to distinguish.
    scene.addCandidate({ season: 2, episode: 3 });

    assert.deepEqual(
      usableCandidates(scene.dramaId, { episode: 5 }).map((row) => row.segment_index),
      [1, 2, 3],
      'the rows stay per-segment',
    );
    const refs = usableEpisodeRefs(scene.dramaId);
    assert.deepEqual(
      refs.map((ref) => `${ref.season}x${ref.episode}`),
      ['1x5', '2x3'],
      'one ref per unit, not per segment',
    );
    assert.equal(maxUsableEpisode(scene.dramaId), 5, 'the episode number, not the segment count');
    assert.equal(maxUsableEpisode(scene.dramaId, { season: 1 }), 5);
    assert.equal(maxUsableEpisode(scene.dramaId, { season: 2 }), 3);
    assert.deepEqual(
      usableEpisodeRefs(scene.dramaId, { season: 2 }).map((ref) => `${ref.season}x${ref.episode}`),
      ['2x3'],
      'season narrows the refs',
    );
  } finally {
    await scene.close();
  }
});

test('90: maxUsableEpisode — 订阅/来源收窄，无候选为 0 且不抛错', async () => {
  const scene = await createScene();
  try {
    // An empty drama answers both "nothing" questions without touching a cursor.
    assert.deepEqual(usableEpisodeRefs(scene.dramaId), []);
    assert.deepEqual(usableCandidates(scene.dramaId), []);
    assert.equal(maxUsableEpisode(scene.dramaId), 0);

    scene.addCandidate({ episode: 4 });
    scene.addCandidate({ episode: 9, verdict: 'needs_review' });
    const otherSource = scene.addSource('candidates-source-b');
    const otherSubscription = scene.addSubscription(otherSource);
    scene.addCandidate({ episode: 7, subscriptionId: otherSubscription, sourceId: otherSource });

    assert.equal(maxUsableEpisode(scene.dramaId), 7, 'usable across the drama, needs_review excluded');
    assert.equal(maxUsableEpisode(scene.dramaId, { subscriptionId: scene.subscriptionId }), 4);
    assert.equal(maxUsableEpisode(scene.dramaId, { subscriptionId: otherSubscription }), 7);
    assert.equal(
      maxUsableEpisode(scene.dramaId, { subscriptionId: scene.subscriptionId, sourceId: otherSource }),
      0,
      'a source that has no usable row of that subscription',
    );
    assert.deepEqual(
      usableEpisodeRefs(scene.dramaId, { subscriptionId: scene.subscriptionId }).map(
        (ref) => ref.episode,
      ),
      [4],
      'refs honour the subscription scope',
    );
    assert.deepEqual(
      usableEpisodeRefs(scene.dramaId, { subscriptionId: otherSubscription }).map(
        (ref) => ref.episode,
      ),
      [7],
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- rewritten call sites */

test('90: coverage — 可补与观测最大集沿用同一闸门（改写前后同值）', async () => {
  const scene = await createScene({ totalEpisodes: 8, airedEpisodes: 8 });
  try {
    scene.addCandidate({ episode: 1 }); // matched
    scene.addCandidate({ episode: 2, verdict: 'unknown', reviewState: 'confirmed' });
    scene.addCandidate({ episode: 3, verdict: 'needs_review' }); // auto → not usable
    scene.addCandidate({ episode: 4, verdict: 'excluded' }); // size floor
    // Human-rejected row (verdict excluded, not a size-floor exclusion).
    scene.addCandidate({ episode: 5, verdict: 'excluded', reviewState: 'rejected' });

    assert.deepEqual(downloadableEpisodeRefs(scene.dramaId), [
      { season: 1, episode: 1 },
      { season: 1, episode: 2 },
    ]);
    assert.equal(queryObservedMaxEpisode(scene.dramaId), 2, 'an excluded row never raises the boundary');

    const coverage = computeCoverage({
      dramaId: scene.dramaId,
      totalEpisodes: 8,
      startEpisode: 1,
      // The caller derives the boundary (manual `aired_episodes` = 8 here).
      airedBoundary: 8,
      airedBoundarySource: 'manual',
      downloadableEpisodes: downloadableEpisodeRefs(scene.dramaId),
    });
    assert.equal(coverage.missingTotal, 8);
    assert.equal(coverage.downloadableMissingCount, 2);
    assert.equal(coverage.unlocatedMissingCount, 6);
    assert.deepEqual(
      coverage.downloadableMissing.map((ref) => ref.episode),
      [1, 2],
    );
  } finally {
    await scene.close();
  }
});

test('90: size-blocked — 救护清单只收可用（或仅被体积挡下）的候选', async () => {
  const scene = await createScene({ totalEpisodes: 9 });
  try {
    // Synthetic files are a few KB: a 1 MiB floor puts every row below it.
    updateSettings({ minDownloadSizeMb: 1 });

    const matchedSmall = scene.addCandidate({ episode: 5, sizeBytes: SMALL_BYTES });
    const excludedSmall = scene.addCandidate({
      episode: 6,
      verdict: 'excluded',
      sizeBytes: SMALL_BYTES,
      reason: '文件体积 4 KiB 小于最小下载限制 1 MiB，已跳过',
    });
    // Not usable and not "only below the floor": never offered.
    scene.addCandidate({ episode: 7, verdict: 'needs_review', sizeBytes: SMALL_BYTES });
    // Human-rejected: excluded for a reason that is *not* the size floor, so it is
    // not a rescue resource even though it is small.
    scene.addCandidate({
      episode: 8,
      verdict: 'excluded',
      reviewState: 'rejected',
      sizeBytes: SMALL_BYTES,
      reason: '人工排除，与体积无关',
    });
    // Usable through the human confirmation half of the gate.
    const confirmedSmall = scene.addCandidate({
      episode: 9,
      verdict: 'needs_review',
      reviewState: 'confirmed',
      sizeBytes: SMALL_BYTES,
    });

    const resources = listSizeBlockedResources({
      dramaId: scene.dramaId,
      subscriptionId: scene.subscriptionId,
      airedBoundary: 9,
      boundarySource: 'manual',
    });
    assert.deepEqual(
      resources.map((resource) => resource.candidateId),
      [matchedSmall, excludedSmall, confirmedSmall],
      'matched / confirmed / size-excluded only — needs_review(auto) and human-rejected are not offered',
    );
    assert.deepEqual(
      resources.map((resource) => resource.episode),
      [5, 6, 9],
    );
    assert.ok(resources.every((resource) => resource.sizeBytes < resource.minSizeBytes));
  } finally {
    await scene.close();
  }
});
