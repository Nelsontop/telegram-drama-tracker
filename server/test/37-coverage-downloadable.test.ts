/**
 * Task B — coverage 区分「可补 / 未定位」。
 *
 * `missing` 只表示「已播范围内未入库」；本测试保证：
 *  - 只有 matched 或 review_state='confirmed' 的候选算「可补」；
 *  - needs_review / auto 候选不计入；
 *  - total_episodes 未知与 movie 模式不发明缺口（全 0）；
 *  - GET /api/dramas/:id 与 service 层返回同一口径。
 *
 * Run: node --test server/test/37-coverage-downloadable.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  computeDramaCoverage,
  createDrama,
  getDramaDetail,
  recomputeCoverage,
  saveSubscription,
  type DramaDTO,
} from '../src/services/catalog.ts';
import { usableEpisodeRefs } from '../src/services/candidates.ts';
import { computeCoverage, type CoverageDTO } from '../src/services/coverage.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

interface Scene {
  t: TestApp;
  sourceId: number;
  addDrama(spec: { title: string; totalEpisodes: number | null }): {
    dramaId: number;
    subscriptionId: number;
  };
  addCandidate(spec: {
    subscriptionId: number;
    dramaId: number;
    episode: number;
    verdict: string;
    reviewState: string;
    season?: number;
  }): void;
  close(): Promise<void>;
}

function insertSource(): number {
  const now = nowIso();
  return run(
    'INSERT INTO sources (channel_key, title, health, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    'coverage-downloadable',
    '可补测试频道',
    'healthy',
    now,
    now,
  ).lastInsertRowid;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const sourceId = insertSource();
  let sequence = 0;
  return {
    t,
    sourceId,
    addDrama(spec) {
      const drama: DramaDTO = createDrama({
        title: spec.title,
        aliases: [],
        year: null,
        totalEpisodes: spec.totalEpisodes,
        status: 'watching',
        posterUrl: null,
        notes: null,
      });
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
    addCandidate(spec) {
      sequence += 1;
      const now = nowIso();
      run(
        `INSERT INTO candidates (
           subscription_id, source_id, drama_id, message_key, message_link, raw_text,
           quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
           season_number, episode_number, first_seen_at, updated_at
         ) VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, ?, '测试', ?, ?, ?, ?, ?)`,
        spec.subscriptionId,
        sourceId,
        spec.dramaId,
        `msg-${sequence}`,
        `测试 第${spec.episode}集`,
        `att-${sequence}`,
        `ep${spec.episode}.mp4`,
        spec.verdict,
        spec.reviewState,
        spec.season ?? 1,
        spec.episode,
        now,
        now,
      );
    },
    async close() {
      await t.close();
    },
  };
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

function episodeNumbers(items: CoverageDTO['downloadableMissing']): number[] {
  return items.map((item) => item.episode);
}

test('coverage：8 集缺全部，仅 7/8 有候选 → 可补 2、未定位 6', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '可补八集剧', totalEpisodes: 8 });
    scene.addCandidate({ subscriptionId, dramaId, episode: 7, verdict: 'matched', reviewState: 'auto' });
    scene.addCandidate({ subscriptionId, dramaId, episode: 8, verdict: 'matched', reviewState: 'auto' });

    assert.deepEqual(downloadableEpisodeRefs(dramaId), [
      { season: 1, episode: 7 },
      { season: 1, episode: 8 },
    ]);

    const coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.missingTotal, 8);
    assert.equal(coverage.downloadableMissingCount, 2);
    assert.equal(coverage.unlocatedMissingCount, 6);
    assert.deepEqual(episodeNumbers(coverage.downloadableMissing), [7, 8]);

    // Detail (read path) and recompute (write path) use the same accounting.
    const detail = getDramaDetail(dramaId);
    assert.equal(detail.coverage.downloadableMissingCount, 2);
    assert.equal(detail.coverage.unlocatedMissingCount, 6);
    const recomputed = recomputeCoverage(dramaId);
    assert.equal(recomputed.coverage.downloadableMissingCount, 2);

    // HTTP route exposes the flat coverage object.
    const response = await scene.t.client.get(`/api/dramas/${dramaId}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { coverage: CoverageDTO };
    assert.equal(body.coverage.missingTotal, 8);
    assert.equal(body.coverage.downloadableMissingCount, 2);
    assert.equal(body.coverage.unlocatedMissingCount, 6);
    assert.deepEqual(episodeNumbers(body.coverage.downloadableMissing), [7, 8]);
  } finally {
    await scene.close();
  }
});

test('coverage：needs_review 不算可补，review_state=confirmed 算', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '核对态剧', totalEpisodes: 8 });
    scene.addCandidate({ subscriptionId, dramaId, episode: 5, verdict: 'needs_review', reviewState: 'needs_review' });
    scene.addCandidate({ subscriptionId, dramaId, episode: 6, verdict: 'matched', reviewState: 'auto' });
    // A non-matched verdict is still downloadable once a human confirms it.
    scene.addCandidate({ subscriptionId, dramaId, episode: 7, verdict: 'unknown', reviewState: 'confirmed' });
    // Observed max = 8 keeps the aired boundary at the known total.
    scene.addCandidate({ subscriptionId, dramaId, episode: 8, verdict: 'matched', reviewState: 'auto' });

    assert.deepEqual(episodeNumbers(downloadableEpisodeRefs(dramaId)), [6, 7, 8]);

    const coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.missingTotal, 8);
    assert.equal(coverage.downloadableMissingCount, 3);
    assert.equal(coverage.unlocatedMissingCount, 5);
    assert.deepEqual(episodeNumbers(coverage.downloadableMissing), [6, 7, 8]);
  } finally {
    await scene.close();
  }
});

test('coverage：总集数未知 / movie 模式 → 可补与未定位均为 0', async () => {
  const scene = await createScene();
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '未知总集数剧', totalEpisodes: null });
    scene.addCandidate({ subscriptionId, dramaId, episode: 1, verdict: 'matched', reviewState: 'auto' });

    const unknown = computeDramaCoverage(dramaId);
    assert.equal(unknown.totalKnown, false);
    assert.equal(unknown.missingTotal, 0);
    assert.equal(unknown.downloadableMissingCount, 0);
    assert.equal(unknown.unlocatedMissingCount, 0);
    assert.deepEqual(unknown.downloadableMissing, []);

    // Even with downloadable episodes supplied, an unknown total invents no gaps.
    const injected = computeCoverage({
      dramaId,
      totalEpisodes: null,
      startEpisode: 1,
      downloadableEpisodes: [{ season: 1, episode: 1 }],
    });
    assert.equal(injected.downloadableMissingCount, 0);
    assert.equal(injected.unlocatedMissingCount, 0);

    const { dramaId: movieId } = scene.addDrama({ title: '电影模式剧', totalEpisodes: 8 });
    const movie = computeCoverage({
      dramaId: movieId,
      totalEpisodes: 8,
      startEpisode: 1,
      mediaType: 'movie',
      downloadableEpisodes: [{ season: 1, episode: 1 }],
    });
    assert.equal(movie.special, 'movie');
    assert.equal(movie.downloadableMissingCount, 0);
    assert.equal(movie.unlocatedMissingCount, 0);
    assert.deepEqual(movie.downloadableMissing, []);
  } finally {
    await scene.close();
  }
});
