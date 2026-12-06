/**
 * S6 — `coverageFor(dramaId, season?)` is the coverage module's only entry point.
 *
 * Before this slice every caller assembled its own 12-field `CoverageInput`
 * (catalog detail / recompute / scan, archive), so the same "missing" had four
 * assembly paths. These tests pin the new contract:
 *
 *  - `coverageFor` returns a DTO field-by-field identical to the old assembly
 *    (`computeCoverage` fed by `deriveAiredBoundary` + `usableEpisodeRefs`)
 *    for tv / variety-date / movie;
 *  - the aired boundary keeps all sources (manual / observed / cross_observed /
 *    auto_completed / completed);
 *  - ADR-0007: `verify_state='missing'` never counts as available (tv missing
 *    episode stays missing; a movie with only `missing` rows is not completed);
 *  - ADR-0006: a movie with a usable media row is completed;
 *  - no production caller assembles a `CoverageInput` any more (source check).
 *
 * Run: node --test server/test/94-coverage-entry.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { usableEpisodeRefs } from '../src/services/candidates.ts';
import { createDrama, saveSubscription } from '../src/services/catalog.ts';
import {
  computeCoverage,
  coverageFor,
  dateEpisodeKey,
  deriveAiredBoundary,
  formatAirDateLabel,
  queryObservedMaxEpisode,
  resolveDramaVarietyFormat,
  type CoverageDTO,
} from '../src/services/coverage.ts';
import {
  createTestApp,
  seedSubscription,
  type TestApp,
} from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ */
/* fixtures                                                           */
/* ------------------------------------------------------------------ */

interface Scene {
  t: TestApp;
  sourceId: number;
  addDrama(spec: {
    title: string;
    totalEpisodes: number | null;
    mediaType?: 'tv' | 'variety' | 'movie';
    varietyFormat?: 'date' | 'episode' | null;
    status?: string;
  }): { dramaId: number; subscriptionId: number };
  close(): Promise<void>;
}

let sequence = 0;

function uniqueKey(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    channelKey,
    title,
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  const sourceId = insertSource('s6-coverage', 'S6 覆盖频道');
  return {
    t,
    sourceId,
    addDrama(spec) {
      const drama = createDrama({
        title: spec.title,
        aliases: [],
        year: null,
        totalEpisodes: spec.totalEpisodes,
        status: spec.status ?? 'watching',
        posterUrl: null,
        notes: null,
      });
      if (spec.mediaType !== undefined || spec.varietyFormat !== undefined) {
        run(
          'UPDATE dramas SET media_type = ?, variety_format = ? WHERE id = ?',
          spec.mediaType ?? 'tv',
          spec.varietyFormat ?? null,
          drama.id,
        );
      }
      const subscription = saveSubscription(drama.id, {
        sourceId,
        include: [],
        exclude: [],
        qualityPref: null,
        startEpisode: 1,
        scheduleIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
        enabled: true,
      });
      return { dramaId: drama.id, subscriptionId: subscription.id };
    },
    async close() {
      await t.close();
    },
  };
}

function addEpisode(
  dramaId: number,
  episode: number,
  options: { airDate?: string | null; part?: number | null; season?: number } = {},
): number {
  return run(
    `INSERT INTO episodes (drama_id, season_number, episode_number, air_date, part)
     VALUES (?, ?, ?, ?, ?)`,
    dramaId,
    options.season ?? 1,
    episode,
    options.airDate ?? null,
    options.part ?? null,
  ).lastInsertRowid;
}

function addMedia(
  dramaId: number,
  episodeId: number,
  options: { verifyState?: string; segmentIndex?: number | null } = {},
): number {
  const stamp = nowIso();
  const suffix = uniqueKey(`media-${dramaId}`);
  return run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
        verify_state, segment_index, archived_at, created_at)
     VALUES (?, ?, NULL, '1080p', ?, 1024, 'sha', ?, ?, ?, ?)`,
    dramaId,
    episodeId,
    `media/${suffix}.mp4`,
    options.verifyState ?? 'verified',
    options.segmentIndex ?? null,
    stamp,
    stamp,
  ).lastInsertRowid;
}

function addCandidate(
  dramaId: number,
  subscriptionId: number,
  sourceId: number,
  spec: {
    episode: number;
    verdict?: string;
    reviewState?: string;
    season?: number | null;
    airDate?: string | null;
    part?: number | null;
  },
): number {
  const now = nowIso();
  const key = uniqueKey(`cand-${dramaId}`);
  return run(
    `INSERT INTO candidates (
       subscription_id, source_id, drama_id, message_key, message_link, raw_text,
       quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
       season_number, episode_number, air_date, part, first_seen_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, ?, 'S6 测试', ?, ?, ?, ?, ?, ?, ?)`,
    subscriptionId,
    sourceId,
    dramaId,
    key,
    `第${spec.episode}集`,
    `${key}-att`,
    `ep-${spec.episode}.mp4`,
    spec.verdict ?? 'matched',
    spec.reviewState ?? 'auto',
    spec.season === undefined ? 1 : spec.season,
    spec.episode,
    spec.airDate ?? null,
    spec.part ?? null,
    now,
    now,
  ).lastInsertRowid;
}

/** Another source's subscription (models a source ahead of the subscribed one). */
function addOtherSourceSubscription(dramaId: number, label: string): { sourceId: number; subscriptionId: number } {
  const sourceId = insertSource(`s6-other-${label}`, `外来源 ${label}`);
  const now = nowIso();
  const subscriptionId = seedSubscription({
    dramaId,
    sourceId,
    startEpisode: 1,
    enabled: false,
    at: now,
  });
  return { sourceId, subscriptionId };
}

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

/**
 * The pre-S6 assembly, verbatim: what `catalog.computeDramaCoverage`,
 * `catalog.getDramaDetail` and `catalog.recomputeCoverage` used to pass.
 */
function legacyCoverage(dramaId: number, season?: number | null): CoverageDTO {
  const drama = get<{ total_episodes: number | null }>(
    'SELECT total_episodes FROM dramas WHERE id = ?',
    dramaId,
  );
  const subscription = get<{ start_episode: number | null }>(
    `SELECT start_episode FROM subscriptions
      WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  const boundary = deriveAiredBoundary(dramaId);
  return computeCoverage({
    dramaId,
    totalEpisodes: drama?.total_episodes ?? null,
    startEpisode: subscription?.start_episode ?? null,
    season: season ?? null,
    downloadableEpisodes: downloadableEpisodeRefs(dramaId, season ?? null),
    airedBoundary: boundary.boundary.boundary,
    airedBoundarySource: boundary.boundary.source,
    observedMaxEpisode: boundary.observedMaxEpisode,
    crossObservedMaxEpisode: boundary.crossObservedMaxEpisode,
  });
}

function episodes(items: CoverageDTO['missing']): number[] {
  return items.map((item) => item.episode);
}

/* ------------------------------------------------------------------ */
/* 1) tv: one algorithm for "missing", identical to the old assembly   */
/* ------------------------------------------------------------------ */

test('tv：coverageFor 与旧装配逐字段一致；missing 行不算可用（ADR-0007）', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: 'S6 剧', totalEpisodes: 12 });
    const episodeIds = new Map<number, number>();
    for (let episode = 1; episode <= 8; episode += 1) {
      episodeIds.set(episode, addEpisode(dramaId, episode));
      addCandidate(dramaId, subscriptionId, scene.sourceId, { episode });
    }
    addMedia(dramaId, episodeIds.get(1)!, { verifyState: 'verified' });
    addMedia(dramaId, episodeIds.get(2)!, { verifyState: 'verified' });
    // ADR-0007: a `missing` row is audit evidence, not "已入库".
    addMedia(dramaId, episodeIds.get(3)!, { verifyState: 'missing' });

    const coverage = coverageFor(dramaId);
    assert.deepEqual(coverage, legacyCoverage(dramaId), 'coverageFor 必须与旧装配逐字段一致');
    assert.equal(coverage.knownAiredEpisode, 8);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.equal(coverage.observedMaxEpisode, 8);
    assert.equal(coverage.have, 2);
    assert.equal(coverage.missingTotal, 6);
    assert.deepEqual(episodes(coverage.missing), [3, 4, 5, 6, 7, 8]);
    assert.equal(coverage.downloadableMissingCount, 6);
    assert.equal(coverage.unlocatedMissingCount, 0);
    assert.equal(coverage.upcomingCount, 4);
    assert.deepEqual(episodes(coverage.upcoming), [9, 10, 11, 12]);
    assert.equal(coverage.completedAutoDetected, false);
    assert.equal(coverage.mode, 'episode');

    // Explicit season is passed through, not re-derived by the caller.
    assert.deepEqual(coverageFor(dramaId, 1), legacyCoverage(dramaId, 1));
    assert.equal(coverageFor(dramaId, 1).season, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2) aired boundary: manual / auto_completed / completed              */
/* ------------------------------------------------------------------ */

test('aired boundary：manual / auto_completed / completed 三种来源都由 coverageFor 自己算', async () => {
  const scene = await createScene();
  try {
    // manual: `aired_episodes` wins over the observed max.
    const manual = scene.addDrama({ title: 'S6 人工边界', totalEpisodes: 12 });
    for (let episode = 1; episode <= 8; episode += 1) {
      addEpisode(manual.dramaId, episode);
      addCandidate(manual.dramaId, manual.subscriptionId, scene.sourceId, { episode });
    }
    run('UPDATE dramas SET aired_episodes = 5 WHERE id = ?', manual.dramaId);
    const manualCoverage = coverageFor(manual.dramaId);
    assert.deepEqual(manualCoverage, legacyCoverage(manual.dramaId));
    assert.equal(manualCoverage.knownAiredEpisode, 5);
    assert.equal(manualCoverage.airedBoundarySource, 'manual');
    assert.deepEqual(episodes(manualCoverage.upcoming), [6, 7, 8, 9, 10, 11, 12]);

    // auto_completed: observed max reaches `total_episodes`.
    const auto = scene.addDrama({ title: 'S6 自动完结', totalEpisodes: 8 });
    for (let episode = 1; episode <= 8; episode += 1) {
      addEpisode(auto.dramaId, episode);
      addCandidate(auto.dramaId, auto.subscriptionId, scene.sourceId, { episode });
    }
    const autoCoverage = coverageFor(auto.dramaId);
    assert.deepEqual(autoCoverage, legacyCoverage(auto.dramaId));
    assert.equal(autoCoverage.airedBoundarySource, 'auto_completed');
    assert.equal(autoCoverage.knownAiredEpisode, 8);
    assert.equal(autoCoverage.completedAutoDetected, true);
    assert.equal(autoCoverage.upcomingCount, 0);
    // The read path derives, it never persists.
    assert.equal(
      get<{ status: string }>('SELECT status FROM dramas WHERE id = ?', auto.dramaId)?.status,
      'watching',
    );

    // completed: a manual completion keeps `total` as the boundary.
    const done = scene.addDrama({
      title: 'S6 人工完结',
      totalEpisodes: 8,
      status: 'completed',
    });
    for (let episode = 1; episode <= 4; episode += 1) addEpisode(done.dramaId, episode);
    const doneCoverage = coverageFor(done.dramaId);
    assert.deepEqual(doneCoverage, legacyCoverage(done.dramaId));
    assert.equal(doneCoverage.airedBoundarySource, 'completed');
    assert.equal(doneCoverage.knownAiredEpisode, 8);
    assert.equal(doneCoverage.completedAutoDetected, false);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3) cross-source observation marker                                  */
/* ------------------------------------------------------------------ */

test('cross_observed：外来源领先时 coverageFor 自己算标记与边界', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: 'S6 跨来源', totalEpisodes: 40 });
    for (let episode = 1; episode <= 8; episode += 1) {
      addEpisode(dramaId, episode);
      addCandidate(dramaId, subscriptionId, scene.sourceId, { episode });
    }
    const other = addOtherSourceSubscription(dramaId, 'ahead');
    addCandidate(dramaId, other.subscriptionId, other.sourceId, { episode: 2 });
    // First pass: cross evidence (2) is below the owned max (8) → still observed.
    const below = coverageFor(dramaId);
    assert.deepEqual(below, legacyCoverage(dramaId));
    assert.equal(below.airedBoundarySource, 'observed');
    assert.equal(below.crossObservedMaxEpisode, 2);

    addCandidate(dramaId, other.subscriptionId, other.sourceId, { episode: 9 });
    const ahead = coverageFor(dramaId);
    assert.deepEqual(ahead, legacyCoverage(dramaId));
    assert.equal(ahead.airedBoundarySource, 'cross_observed');
    assert.equal(ahead.knownAiredEpisode, 9);
    assert.equal(ahead.crossObservedMaxEpisode, 9);
    assert.equal(ahead.observedMaxEpisode, 9);
    assert.ok(!ahead.upcoming.some((ref) => ref.episode === 9), JSON.stringify(ahead.upcoming));
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4) variety: date units                                             */
/* ------------------------------------------------------------------ */

test('variety 日期单元：mode=date，observed/missing/downloadable/archived 都由 coverageFor 算', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({
      title: 'S6 综艺',
      totalEpisodes: null,
      mediaType: 'variety',
      varietyFormat: 'date',
    });
    const up = { airDate: '2026-11-05', part: 1 };
    const down = { airDate: '2026-11-05', part: 2 };
    const whole = { airDate: '2026-11-06', part: null };
    const upEpisode = addEpisode(dramaId, dateEpisodeKey(up.airDate, up.part), up);
    addEpisode(dramaId, dateEpisodeKey(down.airDate, down.part), down);
    addEpisode(dramaId, dateEpisodeKey(whole.airDate, whole.part), whole);
    for (const unit of [up, down, whole]) {
      addCandidate(dramaId, subscriptionId, scene.sourceId, {
        episode: dateEpisodeKey(unit.airDate, unit.part ?? null),
        airDate: unit.airDate,
        part: unit.part,
      });
    }
    addMedia(dramaId, upEpisode, { verifyState: 'verified' });

    const coverage = coverageFor(dramaId);
    assert.deepEqual(coverage, legacyCoverage(dramaId), '日期模式也必须逐字段一致');
    const upLabel = formatAirDateLabel(up.airDate, up.part);
    const downLabel = formatAirDateLabel(down.airDate, down.part);
    const wholeLabel = formatAirDateLabel(whole.airDate, whole.part);
    assert.equal(coverage.mode, 'date');
    assert.equal(coverage.mediaType, 'variety');
    assert.equal(coverage.special, null);
    assert.equal(coverage.knownAiredEpisode, 0);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.deepEqual(coverage.observedDates, [upLabel, downLabel, wholeLabel]);
    assert.deepEqual(coverage.archivedDates, [upLabel]);
    assert.deepEqual(coverage.missingDates, [downLabel, wholeLabel]);
    assert.deepEqual(coverage.downloadableMissingDates, [downLabel, wholeLabel]);
    assert.equal(coverage.have, 1);
    assert.equal(coverage.total, 3);
    assert.equal(coverage.missingTotal, 2);
    assert.deepEqual(coverage.upcoming, []);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4b) variety_format 未判定：读时兜底 + 合成键不参与集号统计           */
/* ------------------------------------------------------------------ */

function varietyFormatColumn(dramaId: number): string | null {
  const row = get<{ variety_format: string | null }>(
    'SELECT variety_format FROM dramas WHERE id = ?',
    dramaId,
  );
  return row?.variety_format ?? null;
}

test('variety_format 为 NULL 时按 episodes 读时兜底：日期行 → date，纯集号 → 仍未判定', async () => {
  const scene = await createScene();
  try {
    // (1) vf NULL + air_date 非空 → 兜底推断为 date，且只读不写库。
    const dated = scene.addDrama({
      title: 'S6 未判定日期综艺',
      totalEpisodes: null,
      mediaType: 'variety',
    });
    addEpisode(dated.dramaId, dateEpisodeKey('2026-12-03', 2), { airDate: '2026-12-03', part: 2 });
    assert.equal(resolveDramaVarietyFormat(dated.dramaId), 'date');
    assert.equal(varietyFormatColumn(dated.dramaId), null, '读时兜底不得写 variety_format');

    // (2) vf NULL + 只有普通集号（无 air_date、≤9999）→ 保持未判定。
    const plain = scene.addDrama({
      title: 'S6 未判定集号综艺',
      totalEpisodes: null,
      mediaType: 'variety',
    });
    addEpisode(plain.dramaId, 3);
    assert.equal(resolveDramaVarietyFormat(plain.dramaId), null);

    // (3) 已定为 episode 的剧即使有遗留 air_date 行，也不被兜底改写。
    const fixed = scene.addDrama({
      title: 'S6 集号综艺',
      totalEpisodes: null,
      mediaType: 'variety',
      varietyFormat: 'episode',
    });
    addEpisode(fixed.dramaId, 3, { airDate: '2026-11-01' });
    assert.equal(resolveDramaVarietyFormat(fixed.dramaId), 'episode');

    // (4) tv 剧的遗留 air_date 行不参与兜底。
    const tv = scene.addDrama({ title: 'S6 普通剧', totalEpisodes: null, mediaType: 'tv' });
    addEpisode(tv.dramaId, 3, { airDate: '2026-11-01' });
    assert.equal(resolveDramaVarietyFormat(tv.dramaId), null);
  } finally {
    await scene.close();
  }
});

test('queryObservedMaxEpisode：合成日期键不计入集号，候选侧也被钳到 ≤9999', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({
      title: 'S6 混合键综艺',
      totalEpisodes: null,
      mediaType: 'variety',
      varietyFormat: 'episode',
    });
    addEpisode(dramaId, 3);
    const syntheticDown = addEpisode(dramaId, dateEpisodeKey('2026-12-03', 2));
    addEpisode(dramaId, dateEpisodeKey('2026-12-03', 1));
    // media_files 分支同样必须排除合成键（否则 MAX 会拿到 202612032）。
    const fifth = addEpisode(dramaId, 5);
    addMedia(dramaId, fifth, { verifyState: 'verified' });
    addMedia(dramaId, syntheticDown, { verifyState: 'verified' });
    assert.equal(queryObservedMaxEpisode(dramaId), 5, '集号统计只认 ≤9999 的行');

    // 候选侧（`maxUsableEpisode`）即使给出合成键，返回值也必须恒 ≤9999。
    addCandidate(dramaId, subscriptionId, scene.sourceId, {
      episode: dateEpisodeKey('2026-12-04', 0),
    });
    assert.equal(queryObservedMaxEpisode(dramaId), 9999);
  } finally {
    await scene.close();
  }
});

test(
  'computeCoverage：variety_format=NULL + total 未知 + 合成键行不再产生上万条 airedMissing',
  { timeout: 5000 },
  async () => {
    const scene = await createScene();
    try {
      const { dramaId } = scene.addDrama({
        title: 'S6 合成键防御',
        totalEpisodes: null,
        mediaType: 'variety',
      });
      // 网页确认的日期候选会留下合成键 episode 行，而 variety_format 仍是 NULL。
      addEpisode(dramaId, dateEpisodeKey('2026-12-03', 2));

      const coverage = coverageFor(dramaId);
      assert.equal(coverage.mode, 'date', '兜底推断后按期统计，不再掉回集模式');
      assert.deepEqual(coverage.airedMissing, []);
      assert.equal(coverage.airedMissingCount, 0);
      assert.equal(coverage.knownAiredEpisode, 0);

      // 强行走集模式：合成键既不计入 observed，也不产生巨大的 airedMissing。
      const episodeMode = computeCoverage({
        dramaId,
        mediaType: 'tv',
        totalEpisodes: null,
        startEpisode: null,
      });
      assert.equal(episodeMode.mode, 'episode');
      assert.equal(episodeMode.observedMaxEpisode, 0);
      assert.ok(episodeMode.knownAiredEpisode <= 9999, `边界需钳制：${episodeMode.knownAiredEpisode}`);
      assert.deepEqual(episodeMode.airedMissing, []);

      // 预计算边界即使被塞进合成键，也必须在 computeCoverage 里钳到 ≤9999。
      const clamped = computeCoverage({
        dramaId,
        mediaType: 'tv',
        totalEpisodes: null,
        startEpisode: null,
        airedBoundary: dateEpisodeKey('2026-12-03', 2),
        airedBoundarySource: 'observed',
      });
      assert.ok(clamped.knownAiredEpisode <= 9999, `边界需钳制：${clamped.knownAiredEpisode}`);
      assert.ok(
        clamped.airedMissing.length <= 9999,
        `airedMissing 需钳制：${clamped.airedMissing.length}`,
      );
    } finally {
      await scene.close();
    }
  },
);

/* ------------------------------------------------------------------ */
/* 5) movie: usable media = completed (ADR-0006), `missing` is not     */
/* ------------------------------------------------------------------ */

test('电影：有可用媒体即完结；只有 missing 行不算（ADR-0006/0007）', async () => {
  const scene = await createScene();
  try {
    const { dramaId } = scene.addDrama({
      title: 'S6 电影',
      totalEpisodes: null,
      mediaType: 'movie',
    });
    const anchor = addEpisode(dramaId, 1, { season: 1 });
    addMedia(dramaId, anchor, { verifyState: 'missing' });

    const before = coverageFor(dramaId);
    assert.deepEqual(before, legacyCoverage(dramaId));
    assert.equal(before.special, 'movie');
    assert.equal(before.mediaType, 'movie');
    assert.equal(before.completedAutoDetected, false, 'only a missing row must not complete the movie');
    assert.equal(before.airedBoundarySource, 'observed');
    assert.equal(before.knownAiredEpisode, 0);
    assert.deepEqual(before.missing, []);
    assert.deepEqual(before.upcoming, []);

    addMedia(dramaId, anchor, { verifyState: 'verified' });
    const after = coverageFor(dramaId);
    assert.deepEqual(after, legacyCoverage(dramaId));
    assert.equal(after.completedAutoDetected, true, 'a usable media row completes the movie');
    assert.equal(after.airedBoundarySource, 'auto_completed');
    // Movie coverage has no episode semantics: the boundary anchor is the
    // archived resource, so the episode counters stay zero (unchanged).
    assert.equal(after.knownAiredEpisode, 0);
    assert.deepEqual(after.missing, []);
    assert.deepEqual(after.upcoming, []);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6) no caller assembles a CoverageInput any more                     */
/* ------------------------------------------------------------------ */

test('调用点不再拼装 CoverageInput：catalog/scheduler/archive/scan-run 只调 coverageFor', () => {
  // `drama-progress.ts` (c7) is the projection owner: it reads coverage through
  // `coverageFor` and must not assemble a `CoverageInput` either.
  const modules = ['catalog.ts', 'scheduler.ts', 'archive.ts', 'scan-run.ts', 'drama-progress.ts'];
  for (const module of modules) {
    const source = readFileSync(new URL(`../src/services/${module}`, import.meta.url), 'utf8');
    assert.equal(
      /(?<![A-Za-z_])computeCoverage\s*\(/.test(source),
      false,
      `${module} 不得直接调用 computeCoverage`,
    );
    // The two fields the old assembly had to pre-compute and hand in.
    for (const field of ['archivedEpisodes', 'downloadableEpisodes']) {
      assert.equal(
        source.includes(field),
        false,
        `${module} 不得再拼装 CoverageInput 字段 ${field}`,
      );
    }
  }
  for (const module of ['catalog.ts', 'scan-run.ts', 'drama-progress.ts']) {
    const source = readFileSync(new URL(`../src/services/${module}`, import.meta.url), 'utf8');
    assert.ok(source.includes('coverageFor('), `${module} 应通过 coverageFor 取覆盖`);
  }
  // `archive` no longer reads coverage itself: after an archive it refreshes the
  // persisted gap projection through its only write entry (c7).
  const archive = readFileSync(new URL('../src/services/archive.ts', import.meta.url), 'utf8');
  assert.equal(
    archive.includes('coverageFor('),
    false,
    'archive 不得自己取覆盖；缺集投影由 drama-progress.refreshProgress 刷新',
  );
  assert.ok(archive.includes('refreshProgress('), 'archive 应通过缺集投影的唯一写入口刷新');
});
