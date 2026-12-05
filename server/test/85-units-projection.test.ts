/**
 * Slice arch-04 — one unit-coverage projection (`services/units.ts`).
 *
 * The projection "expected segments × archived segments × merged products" used
 * to be re-derived in coverage, scheduler, queueing and archive. These tests pin
 * the single owner:
 *
 *  - `identify()` — one identity rule with two adapters (`MatchDecision` for
 *    ingest, `CandidateRow` for every read path), including date-named 期 and
 *    multi-segment variety;
 *  - `expectedSegments` / `archivedSegments` / `unitState` / `isUnitCovered` with
 *    merge products folded in (`1..merged_segment_count`);
 *  - `verify_state = 'missing'` rows never count as archived (ADR 0006);
 *  - `queueing.missingUnits` and `coverage.computeCoverage` agree on the same
 *    fixture, before and after the last segment is archived.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  computeCoverage,
  isUnitArchived,
  queryArchivedEpisodeNumbers,
  queryUnitSegmentState,
} from '../src/services/coverage.ts';
import { ensureEpisode, type CandidateRow, type DramaRow } from '../src/services/download.ts';
import type { MatchDecision } from '../src/services/matcher.ts';
import { missingUnits } from '../src/services/queueing.ts';
import type { SubscriptionRow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  alreadyHave,
  archivedSegments,
  archivedSegmentsByUnit,
  completeEpisodes,
  dateEpisodeKey,
  expectedSegments,
  hasSegmentMedia,
  identify,
  isUnitCovered,
  multiSegmentUnits,
  segmentMaps,
  unitComplete,
  unitKey,
  unitState,
} from '../src/services/units.ts';

/* ---------------------------------------------------------------- fixtures */

interface SceneOptions {
  mediaType?: 'tv' | 'variety' | 'movie';
  varietyFormat?: 'date' | 'episode' | null;
  totalEpisodes?: number | null;
  airedEpisodes?: number | null;
}

interface CandidateOptions {
  episode: number;
  season?: number;
  segment?: number | null;
  airDate?: string | null;
  part?: number | null;
  segmentBase?: string | null;
  verdict?: string;
  reviewState?: string;
  subscriptionId?: number;
}

interface MediaOptions {
  episode: number;
  season?: number;
  /** Segment row number; `null` for a merge product. */
  segment?: number | null;
  airDate?: string | null;
  part?: number | null;
  verifyState?: string;
  /** Merge product marker: covers `1..mergedCount`. */
  mergedCount?: number | null;
}

interface Scene {
  dramaId: number;
  subscriptionId: number;
  sourceId: number;
  addCandidate(options: CandidateOptions): number;
  addMedia(options: MediaOptions): number;
  addSubscription(kind: 'primary' | 'fallback'): number;
  subscription(id?: number): SubscriptionRow;
  drama(): DramaRow;
  close(): Promise<void>;
}

let sceneSeq = 0;

async function createScene(options: SceneOptions = {}): Promise<Scene> {
  const t = await createTestApp();
  updateSettings({ minDownloadSizeMb: 0 });
  const db = getDb();
  sceneSeq += 1;
  const tag = `units-${sceneSeq}`;
  const stamp = nowIso();
  let sequence = 0;

  const mediaType = options.mediaType ?? 'tv';
  const varietyFormat = options.varietyFormat ?? (mediaType === 'variety' ? 'episode' : null);

  const sourceId = Number(
    db
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
      )
      .run(`${tag}-src`, '单元投影测试频道', stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas
           (title, year, total_episodes, aired_episodes, status, media_type, variety_format,
            created_at, updated_at)
         VALUES (?, 2026, ?, ?, 'watching', ?, ?, ?, ?)`,
      )
      .run(
        '单元投影测试剧',
        options.totalEpisodes ?? null,
        options.airedEpisodes ?? null,
        mediaType,
        varietyFormat,
        stamp,
        stamp,
      ).lastInsertRowid,
  );

  const addSubscription = (kind: 'primary' | 'fallback'): number => {
    // `UNIQUE(drama_id, source_id)` — a second subscription needs its own source.
    sequence += 1;
    const subscriptionSourceId =
      kind === 'primary'
        ? sourceId
        : Number(
            db
              .prepare(
                `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
                 VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
              )
              .run(`${tag}-src-${sequence}`, '单元投影测试备用频道', stamp, stamp).lastInsertRowid,
          );
    return Number(
      db
        .prepare(
          `INSERT INTO subscriptions
             (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
              timezone, enabled, rule_version, last_scan_at, next_run_at, kind, created_at, updated_at)
           VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?, ?)`,
        )
        .run(dramaId, subscriptionSourceId, kind, stamp, stamp).lastInsertRowid,
    );
  };

  const primarySubscriptionId = addSubscription('primary');

  const addCandidate = (input: CandidateOptions): number => {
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
           VALUES (?, ?, ?, ?, NULL, '单元投影测试', '1080p', 1048576, ?, 'ep.mp4', ?, '测试候选', ?,
                  ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.subscriptionId ?? primarySubscriptionId,
          sourceId,
          dramaId,
          key,
          `att-${key}`,
          input.verdict ?? 'matched',
          input.reviewState ?? 'auto',
          input.season ?? 1,
          input.episode,
          input.airDate ?? null,
          input.part ?? null,
          input.segment ?? null,
          input.segmentBase ?? null,
          stamp,
          stamp,
        ).lastInsertRowid,
    );
  };

  const addMedia = (input: MediaOptions): number => {
    sequence += 1;
    const season = input.season ?? 1;
    const episode = ensureEpisode(dramaId, season, input.episode, input.airDate ?? null, input.part ?? null);
    const merged = input.mergedCount !== undefined && input.mergedCount !== null;
    return Number(
      db
        .prepare(
          `INSERT INTO media_files
             (drama_id, episode_id, quality, path, size_bytes, sha256, verify_state,
              segment_index, merged_at, merged_segment_count, archived_at, created_at)
           VALUES (?, ?, '1080p', ?, 1024, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          dramaId,
          episode.id,
          `${tag}/${sequence}.mp4`,
          `sha-${tag}-${sequence}`,
          input.verifyState ?? 'verified',
          merged ? null : (input.segment ?? null),
          merged ? nowIso() : null,
          merged ? (input.mergedCount ?? null) : null,
          stamp,
          stamp,
        ).lastInsertRowid,
    );
  };

  return {
    dramaId,
    subscriptionId: primarySubscriptionId,
    sourceId,
    addCandidate,
    addMedia,
    addSubscription,
    subscription(id = primarySubscriptionId) {
      const row = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as
        | SubscriptionRow
        | undefined;
      assert.ok(row, 'subscription row');
      return row;
    },
    drama() {
      const row = db.prepare('SELECT * FROM dramas WHERE id = ?').get(dramaId) as
        | DramaRow
        | undefined;
      assert.ok(row, 'drama row');
      return row;
    },
    async close() {
      await t.close();
    },
  };
}

/** Complete `MatchDecision` (the ingest adapter's input). */
function decision(overrides: Partial<MatchDecision> = {}): MatchDecision {
  return {
    verdict: 'matched',
    reason: '测试决定',
    seasonNumber: 1,
    episodeNumber: 5,
    quality: '1080p',
    airDate: null,
    part: null,
    segment: null,
    parsed: {
      season: 1,
      episode: 5,
      episodeRange: null,
      quality: '1080p',
      collection: false,
      airDate: null,
      part: null,
      segment: null,
    },
    ...overrides,
  };
}

/** Complete `CandidateRow` (the read-path adapter's input). */
function candidateRow(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: 1,
    subscription_id: 1,
    source_id: 1,
    drama_id: 1,
    message_key: 'fixture',
    message_link: null,
    raw_text: '单元投影测试',
    parsed_season: 1,
    parsed_episode: 5,
    parsed_range_from: null,
    parsed_range_to: null,
    parsed_quality: '1080p',
    parsed_collection: 0,
    quality: '1080p',
    size_bytes: 1024,
    width: null,
    height: null,
    duration_seconds: null,
    video_codec: null,
    attachment_key: 'att',
    attachment_name: 'ep.mp4',
    verdict: 'matched',
    reason: '测试候选',
    review_state: 'auto',
    season_number: 1,
    episode_number: 5,
    air_date: null,
    part: null,
    segment_index: null,
    segment_base: null,
    first_seen_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

/* --------------------------------------------------------------- identity */

test('85: identify（decision）— 普通剧集沿用季/期号与分段', () => {
  const identity = identify(
    decision({ seasonNumber: 2, episodeNumber: 7, segment: 3 }),
  );
  assert.deepEqual(identity, {
    season: 2,
    episode: 7,
    airDate: null,
    part: null,
    segment: 3,
    segmentBase: null,
  });
  // No episode number at all (movie / unparsable): the single-resource anchor.
  assert.equal(identify(decision({ episodeNumber: null, seasonNumber: null })).episode, 1);
  assert.equal(identify(decision({ episodeNumber: null, seasonNumber: null })).season, 1);
});

test('85: identify（decision）— 日期期号成 season 1 + 合成键，上/下分开', () => {
  const part1 = identify(decision({ airDate: '2026-11-05', part: 1, episodeNumber: null }), {
    variety: true,
  });
  const part2 = identify(decision({ airDate: '2026-11-05', part: 2, episodeNumber: null }), {
    variety: true,
  });
  assert.deepEqual(part1, {
    season: 1,
    episode: dateEpisodeKey('2026-11-05', 1),
    airDate: '2026-11-05',
    part: 1,
    segment: 1,
    segmentBase: null,
  });
  assert.equal(part1.episode, 202611051);
  assert.equal(part2.episode, 202611052);
  assert.equal(unitKey(part1.season, part1.episode), '1x202611051');
  assert.equal(unitKey(part2.season, part2.episode), '1x202611052');
  assert.notEqual(part1.episode, part2.episode, '上/下 are two independent units');

  // 期号 + date (not a date unit): the parsed 期号 stays the episode identity,
  // the air date is still carried (what the ingest stores for a variety row).
  const numbered = identify(
    decision({ episodeNumber: 5, airDate: '2026-11-05', part: 2 }),
    { variety: true },
  );
  assert.equal(numbered.season, 1);
  assert.equal(numbered.episode, 5);
  assert.equal(numbered.airDate, '2026-11-05');
  assert.equal(numbered.part, 2);

  // Non-variety drama: a date in the text is never identity (defence in depth).
  const tv = identify(decision({ episodeNumber: 5, airDate: '2026-11-05', part: 2 }));
  assert.equal(tv.airDate, null);
  assert.equal(tv.part, null);
  assert.equal(tv.episode, 5);
});

test('85: identify（candidate row）— 照抄行内身份，只有综艺保留日期与分段组', () => {
  const variety = identify(
    candidateRow({
      season_number: 1,
      episode_number: 202611052,
      air_date: '2026-11-05',
      part: 2,
      segment_index: 3,
      segment_base: '2026-11-05_1080p',
    }),
    { variety: true },
  );
  assert.deepEqual(variety, {
    season: 1,
    episode: 202611052,
    airDate: '2026-11-05',
    part: 2,
    segment: 3,
    segmentBase: '2026-11-05_1080p',
  });

  // Legacy NULL segment / season rows read as segment 1 / season 1.
  const legacy = identify(candidateRow({ season_number: null, segment_index: null }));
  assert.equal(legacy.season, 1);
  assert.equal(legacy.segment, 1);

  // A stray air_date on a tv drama is not identity.
  const tv = identify(
    candidateRow({ season_number: 2, episode_number: 8, air_date: '2026-11-05', part: 1 }),
  );
  assert.equal(tv.season, 2);
  assert.equal(tv.episode, 8);
  assert.equal(tv.airDate, null);
  assert.equal(tv.part, null);
});

test('85: identify（candidate row）— 日期行缺合成键时从 air_date 补出', () => {
  const identity = identify(
    candidateRow({ episode_number: null, air_date: '2026-11-06', part: null }),
    { variety: true },
  );
  assert.equal(identity.season, 1);
  assert.equal(identity.episode, dateEpisodeKey('2026-11-06', null));
  assert.equal(identity.episode, 202611060);
});

/* ------------------------------------------------------------- projection */

test('85: expected/archived/missing — 缺段与 missing 态媒体都不算入库', async () => {
  const scene = await createScene({ totalEpisodes: 1, airedEpisodes: 1 });
  try {
    for (const segment of [1, 2, 3]) {
      scene.addCandidate({ episode: 1, segment });
    }
    // seg2 exists but is flagged missing: not archived (ADR 0006).
    scene.addMedia({ episode: 1, segment: 1 });
    scene.addMedia({ episode: 1, segment: 2, verifyState: 'missing' });

    assert.deepEqual(expectedSegments({ dramaId: scene.dramaId, season: 1, episode: 1 }), [1, 2, 3]);
    assert.deepEqual(
      [...archivedSegments(scene.dramaId, 1, 1)].sort((left, right) => left - right),
      [1],
      'a missing-state row is not archived',
    );
    assert.deepEqual(unitState({ dramaId: scene.dramaId, season: 1, episode: 1 }), {
      expected: [1, 2, 3],
      archived: [1],
      missing: [2, 3],
      owner: 'none',
    });
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), false);

    scene.addMedia({ episode: 1, segment: 2 });
    scene.addMedia({ episode: 1, segment: 3 });
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), true);
    assert.deepEqual(unitState({ dramaId: scene.dramaId, season: 1, episode: 1 }).missing, []);
  } finally {
    await scene.close();
  }
});

test('85: 合并产物覆盖 1..N，部分合并仍缺分段', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 2, airedEpisodes: 2 });
  try {
    // Episode 1: fully merged (rows deleted, one merge product covering 1..3).
    for (const segment of [1, 2, 3]) {
      scene.addCandidate({ episode: 1, segment });
    }
    scene.addMedia({ episode: 1, mergedCount: 3 });
    // Episode 2: merge product only reaches segment 2 of 3.
    for (const segment of [1, 2, 3]) {
      scene.addCandidate({ episode: 2, segment });
    }
    scene.addMedia({ episode: 2, mergedCount: 2 });

    assert.deepEqual(
      [...archivedSegments(scene.dramaId, 1, 1)].sort((left, right) => left - right),
      [1, 2, 3],
      'a merge product covers 1..merged_segment_count',
    );
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), true);
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 2 }), false);
    assert.deepEqual(unitState({ dramaId: scene.dramaId, season: 1, episode: 2 }).missing, [3]);

    // Bulk map (queueing's read half) folds merges in the same way.
    const byUnit = archivedSegmentsByUnit(scene.dramaId);
    assert.deepEqual(
      [...(byUnit.get(unitKey(1, 1)) ?? [])].sort((left, right) => left - right),
      [1, 2, 3],
    );
    assert.deepEqual(
      [...(byUnit.get(unitKey(1, 2)) ?? [])].sort((left, right) => left - right),
      [1, 2],
    );

    // A merge product answers only for segment 1 in the existence check; its
    // reach (`1..N`) is the projection's business.
    assert.equal(hasSegmentMedia(scene.dramaId, 1, 1, 1), true);
    assert.equal(hasSegmentMedia(scene.dramaId, 1, 1, 3), false);

    assert.deepEqual(multiSegmentUnits(scene.dramaId), new Set([unitKey(1, 1), unitKey(1, 2)]));
    assert.deepEqual([...completeEpisodes(scene.dramaId, 1)], [1]);
  } finally {
    await scene.close();
  }
});

test('85: 合并态媒体标 missing 时不覆盖任何分段', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 1, airedEpisodes: 1 });
  try {
    for (const segment of [1, 2]) {
      scene.addCandidate({ episode: 1, segment });
    }
    scene.addMedia({ episode: 1, mergedCount: 2, verifyState: 'missing' });

    assert.deepEqual([...archivedSegments(scene.dramaId, 1, 1)], []);
    assert.deepEqual(unitState({ dramaId: scene.dramaId, season: 1, episode: 1 }), {
      expected: [1, 2],
      archived: [],
      missing: [1, 2],
      owner: 'none',
    });
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), false);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------ alreadyHave */

test('85: unitComplete（media-merge 的完成判定）— 空 key 与空 expected 与投影一致', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 3, airedEpisodes: 3 });
  try {
    const maps = () => segmentMaps({ dramaId: scene.dramaId });

    // A key no query knows about: media-merge must not treat it as mergeable.
    assert.equal(unitComplete(maps(), unitKey(1, 99)), false, 'unknown key is not complete');

    // Expected segments without any media: incomplete.
    scene.addCandidate({ episode: 1, segment: 1 });
    scene.addCandidate({ episode: 1, segment: 2 });
    assert.equal(unitComplete(maps(), unitKey(1, 1)), false);

    // No expected segment (single-file unit): only segment 1 counts. A naive
    // "any archived row" check would wrongly call segment 2 complete.
    scene.addMedia({ episode: 2, segment: 1 });
    assert.equal(unitComplete(maps(), unitKey(1, 2)), true);
    scene.addMedia({ episode: 3, segment: 2 });
    assert.equal(unitComplete(maps(), unitKey(1, 3)), false, 'segment 2 alone is not the unit');

    // A merge product covering 1..N is complete without any expected/archived row.
    scene.addMedia({ episode: 4, mergedCount: 3 });
    assert.equal(unitComplete(maps(), unitKey(1, 4)), true);
    assert.equal(unitComplete(maps(), unitKey(1, 5)), false, 'empty key stays incomplete');
  } finally {
    await scene.close();
  }
});

test('85: alreadyHave — tv 已入库为 true，只有 missing 行时为 false', async () => {
  const scene = await createScene({ totalEpisodes: 3, airedEpisodes: 3 });
  try {
    const tv = (episode: number, segment?: number | null) =>
      alreadyHave({ dramaId: scene.dramaId, mediaType: 'tv', season: 1, episode, segment });

    // Nothing archived yet.
    assert.equal(tv(1), false);

    scene.addMedia({ episode: 1, segment: 1 });
    assert.equal(tv(1), true, 'a usable media row answers for the unit');

    // ADR 0007: the single-row `missing` case is *not* had — this is the fix.
    scene.addMedia({ episode: 2, segment: 1, verifyState: 'missing' });
    assert.equal(tv(2), false, 'a missing-state row is audit evidence, not availability');
    assert.equal(tv(2, 1), false);

    // …and it becomes had again as soon as a usable row lands.
    scene.addMedia({ episode: 2, segment: 1 });
    assert.equal(tv(2), true);
  } finally {
    await scene.close();
  }
});

test('85: alreadyHave — 电影只看可用媒体行，与集号/分段无关', async () => {
  const scene = await createScene({ mediaType: 'movie' });
  try {
    const movie = () => alreadyHave({ dramaId: scene.dramaId, mediaType: 'movie' });

    assert.equal(movie(), false, 'no media at all');
    // A missing row must not answer "already archived" (ADR 0006/0007).
    scene.addMedia({ episode: 1, segment: 1, verifyState: 'missing' });
    assert.equal(movie(), false, 'only a missing row');
    // No season/episode/segment input is involved: one usable row is enough.
    scene.addMedia({ episode: 1, segment: 1 });
    assert.equal(movie(), true);
  } finally {
    await scene.close();
  }
});

test('85: alreadyHave — 部分分段仍可补，合并产物覆盖 1..N', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 2, airedEpisodes: 2 });
  try {
    const variety = (episode: number, segment?: number | null) =>
      alreadyHave({ dramaId: scene.dramaId, mediaType: 'variety', season: 1, episode, segment });

    // Episode 1: seg1 archived only → the 期 is had per segment, not as a whole.
    for (const segment of [1, 2]) scene.addCandidate({ episode: 1, segment });
    scene.addMedia({ episode: 1, segment: 1 });
    assert.equal(variety(1, 1), true);
    assert.equal(variety(1, 2), false, 'the unarchived segment is still downloadable');
    assert.equal(variety(1), true, 'segment defaults to 1');
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), false);

    // Episode 2: a merge product covering 1..3 (no segment rows left).
    for (const segment of [1, 2, 3]) scene.addCandidate({ episode: 2, segment });
    scene.addMedia({ episode: 2, mergedCount: 3 });
    assert.equal(variety(2, 1), true, 'a merge product answers for segment 1');
    assert.equal(variety(2, 2), true, 'and the unit coverage folds 1..N in');
    assert.equal(variety(2, 3), true);

    // Episode 3: the merge stops at segment 2 of 3 → the unit is not covered.
    for (const segment of [1, 2, 3]) scene.addCandidate({ episode: 3, segment });
    scene.addMedia({ episode: 3, mergedCount: 2 });
    assert.equal(variety(3, 1), true, 'the merge still answers for segment 1');
    assert.equal(variety(3, 2), false, 'neither a segment row nor a complete unit');
    assert.equal(variety(3, 3), false);
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------- coverage ↔ queueing */

test('85: coverage 与 queueing.missingUnits 在同一 fixture 上一致', async () => {
  const scene = await createScene({ totalEpisodes: 6, airedEpisodes: 3 });
  try {
    for (const episode of [1, 2, 3]) {
      scene.addCandidate({ episode, segment: 1 });
      scene.addMedia({ episode, segment: 1 });
    }
    // Episode 3 is a split 期: seg2 was never archived.
    scene.addCandidate({ episode: 3, segment: 2 });

    const coverage = computeCoverage({
      dramaId: scene.dramaId,
      totalEpisodes: 6,
      startEpisode: 1,
      airedBoundary: 3,
      airedBoundarySource: 'manual',
    });
    const queueGaps = missingUnits(scene.subscription(), scene.drama(), 3);

    assert.deepEqual(coverage.missing.map((ref) => ref.episode), [3]);
    assert.equal(coverage.missingTotal, 1);
    assert.equal(coverage.have, 2);
    assert.deepEqual(queueGaps, [{ season: 1, episode: 3, segment: 2 }]);
    assert.deepEqual(
      [...new Set(queueGaps.map((unit) => unit.episode))],
      coverage.missing.map((ref) => ref.episode),
      'both halves report the same missing unit',
    );
    assert.deepEqual(unitState({ dramaId: scene.dramaId, season: 1, episode: 3 }), {
      expected: [1, 2],
      archived: [1],
      missing: [2],
      owner: 'none',
    });

    // Archive the remaining segment: both halves agree on "nothing missing".
    scene.addMedia({ episode: 3, segment: 2 });
    const afterCoverage = computeCoverage({
      dramaId: scene.dramaId,
      totalEpisodes: 6,
      startEpisode: 1,
      airedBoundary: 3,
      airedBoundarySource: 'manual',
    });
    assert.deepEqual(afterCoverage.missing, []);
    assert.equal(afterCoverage.have, 3);
    assert.deepEqual(missingUnits(scene.subscription(), scene.drama(), 3), []);
  } finally {
    await scene.close();
  }
});

test('85: 合并覆盖后 coverage 记 1 集、queueing 不再排队', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 1, airedEpisodes: 1 });
  try {
    for (const segment of [1, 2, 3]) {
      scene.addCandidate({ episode: 1, segment });
    }
    // Merge products replace the segment rows; no segment media is left.
    scene.addMedia({ episode: 1, mergedCount: 3 });

    const coverage = computeCoverage({
      dramaId: scene.dramaId,
      totalEpisodes: 1,
      startEpisode: 1,
      airedBoundary: 1,
      airedBoundarySource: 'manual',
    });
    assert.equal(coverage.have, 1);
    assert.equal(coverage.missingTotal, 0);
    assert.deepEqual(missingUnits(scene.subscription(), scene.drama(), 1), []);
    assert.equal(isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }), true);
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------- subscription scoping */

test('85: expected 的订阅维度——订阅只看自己的候选，coverage 看全剧', async () => {
  const scene = await createScene({ totalEpisodes: 1, airedEpisodes: 1 });
  try {
    scene.addCandidate({ episode: 1, segment: 1 });
    scene.addCandidate({ episode: 1, segment: 2 });
    const fallbackId = scene.addSubscription('fallback');
    scene.addCandidate({ episode: 1, segment: 3, subscriptionId: fallbackId });

    assert.deepEqual(
      expectedSegments({ dramaId: scene.dramaId, season: 1, episode: 1 }),
      [1, 2, 3],
      'coverage sees every subscription of the drama',
    );
    assert.deepEqual(
      expectedSegments({ subscriptionId: fallbackId, dramaId: scene.dramaId, season: 1, episode: 1 }),
      [3],
      'the manual download route only demands its own subscription segments',
    );
    assert.deepEqual(
      unitState({ subscriptionId: scene.subscriptionId, dramaId: scene.dramaId, season: 1, episode: 1 })
        .missing,
      [1, 2],
      'a fallback-only segment is not demanded by the primary subscription',
    );

    scene.addMedia({ episode: 1, segment: 1 });
    scene.addMedia({ episode: 1, segment: 2 });
    assert.equal(isUnitArchived(scene.dramaId, 1, 1), false, 'seg3 (fallback) still missing');
    scene.addMedia({ episode: 1, segment: 3 });
    assert.equal(isUnitArchived(scene.dramaId, 1, 1), true);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------- delegations */

test('85: 委派壳与投影同源（queryUnitSegmentState / isUnitArchived / unitState）', async () => {
  const scene = await createScene({ mediaType: 'variety', totalEpisodes: 2, airedEpisodes: 2 });
  try {
    for (const segment of [1, 2]) {
      scene.addCandidate({ episode: 1, segment });
    }
    scene.addCandidate({ episode: 2, segment: 1 });
    scene.addMedia({ episode: 1, segment: 1 });
    scene.addMedia({ episode: 2, segment: 1 });

    const state = unitState({ dramaId: scene.dramaId, season: 1, episode: 1 });
    assert.deepEqual(queryUnitSegmentState(scene.dramaId, 1, 1), {
      expected: state.expected,
      archived: state.archived,
    });
    assert.deepEqual(
      unitState({ subscriptionId: scene.subscriptionId, dramaId: scene.dramaId, season: 1, episode: 1 }),
      state,
    );
    assert.equal(
      isUnitArchived(scene.dramaId, 1, 1),
      isUnitCovered({ dramaId: scene.dramaId, season: 1, episode: 1 }),
    );
    assert.deepEqual(queryArchivedEpisodeNumbers(scene.dramaId), [2]);
    assert.deepEqual([...completeEpisodes(scene.dramaId, 1)].sort((left, right) => left - right), [2]);
  } finally {
    await scene.close();
  }
});
