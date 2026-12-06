/**
 * Per-episode automatic source fallback (docs/implementation/episode-fallback-plan.md).
 *
 * User policy: the primary subscription source never changes. When one episode's
 * task exhausts its retries, other configured sources are used to fill *just that
 * episode*; already-archived quality is untouched and future episodes keep using
 * the primary source.
 *
 * Covers:
 *  - retiring a primary TV task creates `kind='fallback'` subscriptions for the
 *    other sources with the target episode, primary row unchanged, event written;
 *  - a fallback source finds the episode → task built from its candidate, primary
 *    unchanged, fallback disabled once the target has a live task;
 *  - a fallback task can itself be retired → the next source is tried, the failed
 *    fallback stays disabled, and the chain stops with `无可用的备用源`;
 *  - fallback `subscription_missing` stays empty and the home/list missing total is not
 *    double-counted;
 *  - primary lookups keep returning the primary row; fallback candidates still
 *    count as downloadable;
 *  - a fallback only queues the episodes recorded on it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  getSubscriptionForDrama,
  listDramas,
  replaceSubscriptionKeywords,
  saveSubscription,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
  subscriptionMissing,
} from '../src/services/catalog.ts';
import { usableEpisodeRefs } from '../src/services/candidates.ts';
import { ensureEpisode, type DramaRow } from '../src/services/download.ts';
import { missingUnits } from '../src/services/queueing.ts';
import {
  findSubscriptionByDrama,
  tickScheduler,
  type SubscriptionRow,
} from '../src/services/scheduler.ts';
import { REBUILD_HARD_CAP } from '../src/services/task-queue.ts';
import { updateSettings } from '../src/services/settings.ts';
import { fallbackTargets } from '../src/services/subscriptions.ts';
import { liveOwner } from '../src/services/units.ts';
/**
 * Seed the persisted gap projection directly. The production write entry is
 * `progress.refreshProgress()` (recompute + write); a test that only needs rows
 * to exist writes them here instead of calling a production path out of context.
 */
function seedMissingProjection(
  subscriptionId: number,
  refs: readonly { season: number; episode: number }[],
): void {
  const db = getDb();
  db.prepare('DELETE FROM subscription_missing WHERE subscription_id = ?').run(subscriptionId);
  const insert = db.prepare(
    'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
  );
  for (const ref of refs) insert.run(subscriptionId, ref.season, ref.episode);
}

import {
  createTestApp,
  makeMp4,
  seedSubscription,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const PRIMARY = 'fb-primary';
const ALT_B = 'fb-alt-b';
const ALT_C = 'fb-alt-c';

const SOURCE_TITLES: Record<string, string> = {
  [PRIMARY]: '主源频道',
  [ALT_B]: '备用B频道',
  [ALT_C]: '备用C频道',
};

interface MessageSpec {
  messageKey: string;
  text: string;
  attachment?: { key: string; fileName: string };
}

interface Scene {
  t: TestApp;
  sources: Record<string, number>;
  addDrama(title: string, totalEpisodes?: number, mediaType?: 'tv' | 'variety'): number;
  addSubscription(
    dramaId: number,
    sourceId: number,
    options?: {
      include?: string[];
      kind?: 'primary' | 'fallback';
      fallback?: { season: number; episode: number }[];
      enabled?: boolean;
      missing?: { season: number; episode: number }[];
    },
  ): number;
  setNextRun(subscriptionId: number, at: Date): void;
  tick(now: Date): Promise<void>;
  close(): Promise<void>;
}

function fixtureSpec(messages: Record<string, MessageSpec[]>) {
  return {
    channels: Object.keys(SOURCE_TITLES).map((channelKey) => ({
      channelKey,
      title: SOURCE_TITLES[channelKey]!,
      accessible: true,
    })),
    messages: Object.fromEntries(
      Object.keys(SOURCE_TITLES).map((channelKey) => [
        channelKey,
        (messages[channelKey] ?? []).map((message) => ({
          messageKey: message.messageKey,
          text: message.text,
          attachments: message.attachment
            ? [
                {
                  attachmentKey: message.attachment.key,
                  fileName: message.attachment.fileName,
                  content: makeMp4({ episode: 1, paddingBytes: 4096 }),
                },
              ]
            : [],
        })),
      ]),
    ),
  };
}

async function createScene(messages: Record<string, MessageSpec[]>): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, fixtureSpec(messages));
  const stamp = nowIso();
  const sources: Record<string, number> = {};
  for (const channelKey of Object.keys(SOURCE_TITLES)) {
    sources[channelKey] = Number(
      getDb()
        .prepare(
          `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
           VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
        )
        .run(channelKey, SOURCE_TITLES[channelKey], stamp, stamp).lastInsertRowid,
    );
  }
  return {
    t,
    sources,
    addDrama: (title, totalEpisodes = 1, mediaType = 'tv') => {
      const now = nowIso();
      return Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, variety_format, created_at, updated_at)
             VALUES (?, 2026, ?, 'watching', ?, ?, ?, ?)`,
          )
          .run(
            title,
            totalEpisodes,
            mediaType,
            mediaType === 'variety' ? 'episode' : null,
            now,
            now,
          ).lastInsertRowid,
      );
    },
    addSubscription: (dramaId, sourceId, subOptions = {}) => {
      const now = nowIso();
      const subscriptionId = seedSubscription({
        dramaId,
        sourceId,
        enabled: subOptions.enabled !== false,
        kind: subOptions.kind ?? 'primary',
        at: now,
      });
      replaceSubscriptionKeywords(subscriptionId, 'include', subOptions.include ?? []);
      seedMissingProjection(subscriptionId, subOptions.missing ?? []);
      fallbackTargets(subscriptionId, subOptions.fallback ?? []);
      return subscriptionId;
    },
    setNextRun: (subscriptionId, at) => {
      getDb()
        .prepare('UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?')
        .run(at.toISOString(), nowIso(), subscriptionId);
    },
    tick: async (now) => {
      await tickScheduler({ now: () => now });
    },
    close: () => t.close(),
  };
}

function episodeMessage(messageKey: string, title: string, episode: number): MessageSpec {
  return {
    messageKey,
    text: `${title} 第${episode}集 1080p`,
    attachment: { key: `att-${messageKey}`, fileName: `att-${messageKey}.mp4` },
  };
}

function failTask(taskId: number, rebuilds: number): void {
  getDb()
    .prepare(
      `UPDATE download_tasks
          SET state = 'failed', scheduler_rebuilds = ?, hard_failures = max_attempts,
              next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(rebuilds, nowIso(), taskId);
}

interface TaskSubset {
  id: number;
  state: string;
  candidate_id: number | null;
}

interface SubscriptionSubset {
  id: number;
  source_id: number;
  kind: string;
  enabled: number;
  missing: { season: number; episode: number }[];
  fallback: { season: number; episode: number }[];
  include: string[];
  quality_pref: string | null;
  rule_version: number;
}

function rows<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

function row<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number(row<{ n: number }>(sql, ...params)?.n ?? 0);
}

function subscriptionRows(dramaId: number): SubscriptionSubset[] {
  return rows<{
    id: number;
    source_id: number;
    kind: string;
    enabled: number;
    quality_pref: string | null;
    rule_version: number;
  }>(
    `SELECT id, source_id, kind, enabled, quality_pref, rule_version
       FROM subscriptions WHERE drama_id = ? ORDER BY id ASC`,
    dramaId,
  ).map((item) => ({
    ...item,
    include: subscriptionKeywords(item.id, 'include'),
    missing: subscriptionMissing(item.id),
    fallback: subscriptionFallbackEpisodes(item.id),
  }));
}

function fallbackRows(dramaId: number): SubscriptionSubset[] {
  return subscriptionRows(dramaId).filter((item) => item.kind === 'fallback');
}

function taskRows(dramaId: number): TaskSubset[] {
  return rows<TaskSubset>(
    'SELECT id, state, candidate_id FROM download_tasks WHERE drama_id = ? ORDER BY id ASC',
    dramaId,
  );
}

function fallbackEvents(): { severity: string; message: string; data_json: string | null }[] {
  return rows<{ severity: string; message: string; data_json: string | null }>(
    "SELECT severity, message, data_json FROM events WHERE category = 'episode.fallback' ORDER BY id ASC",
  );
}

function insertCandidate(input: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  episode: number;
  messageKey: string;
  /** Split 期 segment; omitted = single-file unit (segment 1). */
  segment?: number;
}): number {
  const stamp = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, segment_index, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, '1080p', 8192, ?, ?, 'matched', 'test', 'auto', 1, ?, ?, ?, ?)`,
      )
      .run(
        input.subscriptionId,
        input.sourceId,
        input.dramaId,
        input.messageKey,
        `${input.messageKey} raw`,
        `att-${input.messageKey}`,
        `att-${input.messageKey}.mp4`,
        input.episode,
        input.segment ?? null,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
}

/** Archive one usable media row for a unit segment (split 期 fixture). */
function archiveSegment(
  dramaId: number,
  season: number,
  episode: number,
  segment: number,
): number {
  const episodeRow = ensureEpisode(dramaId, season, episode);
  const stamp = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
            verify_state, segment_index, archived_at, created_at)
         VALUES (?, ?, NULL, '1080p', ?, 4096, ?, 'verified', ?, ?, ?)`,
      )
      .run(
        dramaId,
        episodeRow.id,
        `media/${dramaId}-${season}x${episode}-seg${segment}.mp4`,
        `sha-${dramaId}-${season}x${episode}-${segment}`,
        segment,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
}

/** A live (not revivable) task anchored to one unit segment. */
function insertLiveTask(input: {
  dramaId: number;
  season: number;
  episode: number;
  segment?: number;
}): number {
  const episodeRow = ensureEpisode(input.dramaId, input.season, input.episode);
  const stamp = nowIso();
  const segment = input.segment ?? null;
  return Number(
    getDb()
      .prepare(
        `INSERT INTO download_tasks
           (idempotency_key, candidate_id, drama_id, episode_id, segment_index,
            target_path, state, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, 'switch/live.mp4', 'queued', ?, ?)`,
      )
      .run(
        `test-live-${input.dramaId}-${input.season}x${input.episode}-seg${segment ?? 1}`,
        input.dramaId,
        episodeRow.id,
        segment,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
}

function insertTask(input: {
  idempotencyKey: string;
  candidateId: number;
  dramaId: number;
}): number {
  const stamp = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO download_tasks
           (idempotency_key, candidate_id, drama_id, target_path, state, created_at, updated_at)
         VALUES (?, ?, ?, 'switch/task.mp4', 'queued', ?, ?)`,
      )
      .run(input.idempotencyKey, input.candidateId, input.dramaId, stamp, stamp).lastInsertRowid,
  );
}

/* ------------------------------------------------ creation / download */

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

test('补源: 主任务退休 → 为其他源创建 fallback 订阅，主订阅不变', async () => {
  const scene = await createScene({
    [PRIMARY]: [episodeMessage('p1', '补源剧', 1)],
    [ALT_B]: [episodeMessage('b1', '补源剧', 1)],
    [ALT_C]: [episodeMessage('c1', '补源剧', 1)],
  });
  try {
    const dramaId = scene.addDrama('补源剧');
    const primaryId = scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['补源剧'],
    });
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(primaryId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRows(dramaId)[0];
    assert.ok(task, 'the first scan must create the primary task');

    failTask(task.id, REBUILD_HARD_CAP);
    const retireAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(primaryId, new Date(retireAt.getTime() - 60_000));
    await scene.tick(retireAt);

    const rowsAfter = subscriptionRows(dramaId);
    const primary = rowsAfter.find((item) => item.id === primaryId);
    assert.ok(primary);
    assert.equal(primary.kind, 'primary');
    assert.equal(primary.source_id, scene.sources[PRIMARY]);
    assert.equal(primary.enabled, 1, 'the primary subscription keeps scanning');

    const fallbacks = fallbackRows(dramaId);
    assert.equal(fallbacks.length, 2, 'both alternate sources become fallbacks');
    assert.deepEqual(
      fallbacks.map((item) => item.source_id).sort((a, b) => a - b),
      [scene.sources[ALT_B]!, scene.sources[ALT_C]!].sort((a, b) => a - b),
    );
    for (const fallback of fallbacks) {
      assert.equal(fallback.enabled, 1);
      assert.deepEqual(fallback.fallback, [{ season: 1, episode: 1 }]);
      assert.deepEqual(subscriptionFallbackEpisodes(fallback.id), [{ season: 1, episode: 1 }]);
      assert.deepEqual(fallback.include, ['补源剧'], 'rules are copied from the primary');
      assert.deepEqual(subscriptionKeywords(fallback.id, 'include'), ['补源剧']);
      assert.deepEqual(subscriptionKeywords(fallback.id, 'exclude'), []);
    }

    const events = fallbackEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.severity, 'warning');
    assert.match(events[0]!.message, /已自动开启备用源补集：来源 备用B频道\/备用C频道，目标 S01E01/);
    const data = JSON.parse(events[0]!.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.dramaId, dramaId);
    assert.equal(data.season, 1);
    assert.equal(data.episode, 1);
    assert.equal(data.primarySourceId, scene.sources[PRIMARY]);
    assert.deepEqual(
      data.fallbackSourceIds,
      [scene.sources[ALT_B]!, scene.sources[ALT_C]!],
    );
    assert.equal(taskRows(dramaId).length, 0, 'the retired task is gone');
  } finally {
    await scene.close();
  }
});

test('补源: fallback 源回补建任务，主源不变，目标有任务后备用订阅停用', async () => {
  const scene = await createScene({
    [PRIMARY]: [episodeMessage('p1', '下载补源剧', 1)],
    [ALT_B]: [episodeMessage('b1', '下载补源剧', 1)],
    [ALT_C]: [episodeMessage('c1', '下载补源剧', 1)],
  });
  try {
    const dramaId = scene.addDrama('下载补源剧');
    const primaryId = scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['下载补源剧'],
    });
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(primaryId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const firstTask = taskRows(dramaId)[0];
    assert.ok(firstTask);

    failTask(firstTask.id, REBUILD_HARD_CAP);
    const retireAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(primaryId, new Date(retireAt.getTime() - 60_000));
    await scene.tick(retireAt);

    // Fallbacks have `next_run_at = NULL`, so the very next tick scans them.
    const scanAt = new Date(base.getTime() + 120_000);
    await scene.tick(scanAt);

    const tasks = taskRows(dramaId);
    assert.equal(tasks.length, 1, 'exactly one fallback task is built');
    const task = tasks[0]!;
    assert.equal(task.state, 'queued');
    const candidate = row<{ subscription_id: number; source_id: number }>(
      'SELECT subscription_id, source_id FROM candidates WHERE id = ?',
      task.candidate_id,
    );
    assert.ok(candidate);
    assert.ok(
      candidate.source_id === scene.sources[ALT_B] || candidate.source_id === scene.sources[ALT_C],
      'the task candidate must come from an alternate source',
    );
    const usedFallback = subscriptionRows(dramaId).find(
      (item) => item.id === candidate.subscription_id,
    );
    assert.equal(usedFallback?.kind, 'fallback');

    const primary = subscriptionRows(dramaId).find((item) => item.id === primaryId);
    assert.equal(primary?.kind, 'primary');
    assert.equal(primary?.source_id, scene.sources[PRIMARY], 'the primary source never changes');

    const fallbacks = fallbackRows(dramaId);
    assert.equal(fallbacks.length, 2);
    for (const fallback of fallbacks) {
      assert.equal(fallback.enabled, 0, 'a fallback stops scanning once the target has a task');
      assert.deepEqual(fallback.fallback, []);
      assert.deepEqual(fallback.missing, []);
      assert.deepEqual(
        subscriptionFallbackEpisodes(fallback.id),
        [],
        'retirement/disable clears subscription_fallback_episodes',
      );
    }
    assert.ok(
      fallbackEvents().some((event) => /已自动停用/.test(event.message)),
      'disabling a fallback is recorded',
    );
  } finally {
    await scene.close();
  }
});

/* ----------------------------------------------------- fallback chain */

test('补源: fallback 任务再退休 → 尝试下一个源；全部失败后不再创建', async () => {
  const scene = await createScene({
    [PRIMARY]: [episodeMessage('p1', '链式补源剧', 1)],
    [ALT_B]: [episodeMessage('b1', '链式补源剧', 1)],
    [ALT_C]: [episodeMessage('c1', '链式补源剧', 1)],
  });
  const previousMax = process.env.FALLBACK_MAX_SOURCES;
  try {
    const dramaId = scene.addDrama('链式补源剧');
    const primaryId = scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['链式补源剧'],
    });
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(primaryId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const firstTask = taskRows(dramaId)[0];
    assert.ok(firstTask);

    process.env.FALLBACK_MAX_SOURCES = '1';
    failTask(firstTask.id, REBUILD_HARD_CAP);
    const retireAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(primaryId, new Date(retireAt.getTime() - 60_000));
    await scene.tick(retireAt);

    let fallbacks = fallbackRows(dramaId);
    assert.equal(fallbacks.length, 1, 'only one alternative source is tried first');
    const firstFallback = fallbacks[0]!;
    assert.equal(firstFallback.source_id, scene.sources[ALT_B]);

    await scene.tick(new Date(base.getTime() + 120_000));
    let task = taskRows(dramaId)[0];
    assert.ok(task);
    const failedCandidate = row<{ subscription_id: number; source_id: number }>(
      'SELECT subscription_id, source_id FROM candidates WHERE id = ?',
      task.candidate_id,
    );
    assert.equal(failedCandidate?.source_id, scene.sources[ALT_B]);
    assert.equal(subscriptionRows(dramaId).find((item) => item.id === firstFallback.id)?.enabled, 0);

    // The fallback task fails for good: the sweep retires it and the chain moves
    // to the next source even though the owning subscription no longer scans.
    failTask(task.id, REBUILD_HARD_CAP);
    await scene.tick(new Date(base.getTime() + 180_000));

    fallbacks = fallbackRows(dramaId);
    assert.equal(fallbacks.length, 2, 'the next source is added');
    const secondFallback = fallbacks.find((item) => item.source_id === scene.sources[ALT_C]);
    assert.ok(secondFallback, 'the untried source becomes the next fallback');
    assert.equal(secondFallback.enabled, 1);
    assert.deepEqual(secondFallback.fallback, [{ season: 1, episode: 1 }]);
    assert.equal(
      subscriptionRows(dramaId).find((item) => item.id === firstFallback.id)?.enabled,
      0,
      'the failed fallback stays disabled',
    );
    assert.match(
      fallbackEvents()
        .filter((event) => /已自动开启备用源补集/.test(event.message))
        .at(-1)!.message,
      /备用C频道，目标 S01E01/,
    );

    // The second fallback downloads too, then also fails for good.
    await scene.tick(new Date(base.getTime() + 240_000));
    task = taskRows(dramaId)[0];
    assert.ok(task);
    const secondCandidate = row<{ source_id: number }>(
      'SELECT source_id FROM candidates WHERE id = ?',
      task.candidate_id,
    );
    assert.equal(secondCandidate?.source_id, scene.sources[ALT_C]);

    failTask(task.id, REBUILD_HARD_CAP);
    await scene.tick(new Date(base.getTime() + 300_000));

    assert.equal(taskRows(dramaId).length, 0, 'the exhausted fallback task is retired');
    assert.equal(fallbackRows(dramaId).length, 2, 'no source is tried again');
    const exhausted = fallbackEvents().filter((event) => /无可用的备用源/.test(event.message));
    assert.equal(exhausted.length, 1);
    assert.match(exhausted[0]!.message, /任务 #\d+ 退休（S01E01）无可用的备用源/);

    // No loop: further ticks neither create tasks nor more fallbacks/events.
    await scene.tick(new Date(base.getTime() + 360_000));
    await scene.tick(new Date(base.getTime() + 420_000));
    assert.equal(taskRows(dramaId).length, 0);
    assert.equal(fallbackRows(dramaId).length, 2);
    assert.equal(
      fallbackEvents().filter((event) => /无可用的备用源/.test(event.message)).length,
      1,
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId), 0);
  } finally {
    if (previousMax === undefined) delete process.env.FALLBACK_MAX_SOURCES;
    else process.env.FALLBACK_MAX_SOURCES = previousMax;
    await scene.close();
  }
});

/* -------------------------------------------- split 期 (multi-segment) */

/**
 * ADR-0007: a split 期 is only "already had" when every expected segment is
 * archived. Asking about segment 1 alone disabled the fallback after the first
 * segment landed, so the remaining segments never got another source.
 */
test('补源: 分段期只归档 seg1 时备用订阅保持启用，补到 seg2 才停用', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('分段补源剧', 1, 'variety');
    const sourceB = scene.sources[ALT_B]!;
    const fallbackId = scene.addSubscription(dramaId, sourceB, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 1 }],
    });
    for (const segment of [1, 2]) {
      insertCandidate({
        subscriptionId: fallbackId,
        sourceId: sourceB,
        dramaId,
        episode: 1,
        messageKey: `split-b-${segment}`,
        segment,
      });
    }
    archiveSegment(dramaId, 1, 1, 1);

    await scene.tick(new Date('2026-10-29T01:00:00.000Z'));

    let fallback = fallbackRows(dramaId)[0];
    assert.ok(fallback);
    assert.equal(fallback.enabled, 1, 'seg2 仍缺，备用订阅不得停用');
    assert.deepEqual(fallback.fallback, [{ season: 1, episode: 1 }], '目标集必须保留');
    assert.equal(
      fallbackEvents().filter((event) => /已自动停用/.test(event.message)).length,
      0,
      '半归档的期不得记录“已全部有任务/媒体”',
    );

    archiveSegment(dramaId, 1, 1, 2);
    await scene.tick(new Date('2026-10-29T03:00:00.000Z'));

    fallback = fallbackRows(dramaId)[0];
    assert.ok(fallback);
    assert.equal(fallback.enabled, 0, '两段齐全后才停用');
    assert.deepEqual(fallback.fallback, []);
    const disabled = fallbackEvents().filter((event) => /已自动停用/.test(event.message));
    assert.equal(disabled.length, 1);
    assert.match(disabled[0]!.message, /目标集已全部有任务\/媒体/);
  } finally {
    await scene.close();
  }
});

test('补源: 分段期两段都归档时备用订阅扫描后立即停用', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('整段补源剧', 1, 'variety');
    const sourceC = scene.sources[ALT_C]!;
    const fallbackId = scene.addSubscription(dramaId, sourceC, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 1 }],
    });
    for (const segment of [1, 2]) {
      insertCandidate({
        subscriptionId: fallbackId,
        sourceId: sourceC,
        dramaId,
        episode: 1,
        messageKey: `whole-c-${segment}`,
        segment,
      });
      archiveSegment(dramaId, 1, 1, segment);
    }

    await scene.tick(new Date('2026-10-29T01:00:00.000Z'));

    const fallback = fallbackRows(dramaId)[0];
    assert.ok(fallback);
    assert.equal(fallback.enabled, 0, '全部段已归档，备用订阅完成交接');
    assert.deepEqual(fallback.fallback, []);
    assert.equal(
      fallbackEvents().filter((event) => /已自动停用/.test(event.message)).length,
      1,
    );
  } finally {
    await scene.close();
  }
});

test('补源: 分段期有存活任务时备用订阅仍按交接停用', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('任务补源剧', 1, 'variety');
    const sourceB = scene.sources[ALT_B]!;
    const fallbackId = scene.addSubscription(dramaId, sourceB, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 1 }],
    });
    for (const segment of [1, 2]) {
      insertCandidate({
        subscriptionId: fallbackId,
        sourceId: sourceB,
        dramaId,
        episode: 1,
        messageKey: `live-b-${segment}`,
        segment,
      });
    }
    insertLiveTask({ dramaId, season: 1, episode: 1, segment: 1 });

    await scene.tick(new Date('2026-10-29T01:00:00.000Z'));

    const fallback = fallbackRows(dramaId)[0];
    assert.ok(fallback);
    assert.equal(fallback.enabled, 0, '有任务在跑就是完整交接，媒体缺席不阻塞');
    assert.deepEqual(fallback.fallback, []);
    assert.equal(
      fallbackEvents().filter((event) => /已自动停用/.test(event.message)).length,
      1,
    );
  } finally {
    await scene.close();
  }
});

/**
 * The retirement half of the same question: a retired seg2 task must still open
 * the fallback chain when seg1 is already archived.
 */
test('补源: seg2 任务退休时 seg1 已归档仍开启备用源补集', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('分段退休剧', 1, 'variety');
    const sourceA = scene.sources[PRIMARY]!;
    const primaryId = scene.addSubscription(dramaId, sourceA, { include: ['分段退休剧'] });
    for (const segment of [1, 2]) {
      insertCandidate({
        subscriptionId: primaryId,
        sourceId: sourceA,
        dramaId,
        episode: 1,
        messageKey: `split-retire-${segment}`,
        segment,
      });
    }
    // The alternate channels carry the missing segment: that is what the
    // fallback chain is supposed to reach for.
    for (const [channelKey, key] of [
      [ALT_B, 'split-alt-b'],
      [ALT_C, 'split-alt-c'],
    ] as const) {
      const sourceId = scene.sources[channelKey]!;
      const fallbackSubscriptionId = scene.addSubscription(dramaId, sourceId, {
        kind: 'fallback',
        enabled: false,
      });
      for (const segment of [1, 2]) {
        insertCandidate({
          subscriptionId: fallbackSubscriptionId,
          sourceId,
          dramaId,
          episode: 1,
          messageKey: `${key}-${segment}`,
          segment,
        });
      }
    }
    archiveSegment(dramaId, 1, 1, 1);

    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(primaryId, new Date(base.getTime() - 60_000));
    await scene.tick(base);

    const tasks = taskRows(dramaId);
    assert.equal(tasks.length, 1, '只补未归档的 seg2');
    const seg2Candidate = row<{ segment_index: number | null }>(
      'SELECT segment_index FROM candidates WHERE id = ?',
      tasks[0]!.candidate_id,
    );
    assert.equal(seg2Candidate?.segment_index, 2);

    failTask(tasks[0]!.id, REBUILD_HARD_CAP);
    const retireAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(primaryId, new Date(retireAt.getTime() - 60_000));
    await scene.tick(retireAt);

    const fallbacks = fallbackRows(dramaId);
    assert.equal(fallbacks.length, 2, '其余分段仍缺，必须继续换源');
    for (const fallback of fallbacks) {
      assert.equal(fallback.enabled, 1);
      assert.deepEqual(fallback.fallback, [{ season: 1, episode: 1 }]);
    }
    assert.match(
      fallbackEvents()
        .filter((event) => /已自动开启备用源补集/.test(event.message))
        .at(-1)!.message,
      /备用B频道\/备用C频道，目标 S01E01/,
    );
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------- accounting / primary lookups */

test('补源: fallback 的无缺集行不参与首页/列表缺集统计', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('统计剧', 3);
    const primaryId = scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['统计剧'],
      missing: [
        { season: 1, episode: 2 },
        { season: 1, episode: 3 },
      ],
    });
    scene.addSubscription(dramaId, scene.sources[ALT_B]!, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 2 }],
      missing: [{ season: 1, episode: 9 }],
    });

    const admin = createAdmin('admin', 'test-password-123');
    const session = createSession(admin.id);
    const cookie = `drama_session=${encodeURIComponent(session.token)}`;
    const summary = await scene.t.client.get('/api/home/summary', { cookie });
    assert.equal(summary.status, 200);
    const summaryBody = summary.body as { missingTotal: number };
    assert.equal(summaryBody.missingTotal, 2, 'only the primary subscription counts');

    const listed = listDramas().find((item) => item.id === dramaId);
    assert.ok(listed);
    assert.equal(listed.progress?.missing, 2);

    // Both rows are still enabled; the filter is on kind, not on fallback bookkeeping.
    assert.equal(subscriptionRows(dramaId).filter((item) => item.enabled === 1).length, 2);
    assert.ok(primaryId);
  } finally {
    await scene.close();
  }
});

test('补源: 主订阅查找仍返回 primary；备用候选计入可补；只补目标集', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('查找剧', 3);
    const primaryId = scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['查找剧'],
    });
    const fallbackId = scene.addSubscription(dramaId, scene.sources[ALT_B]!, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 2 }],
    });

    const viaScheduler = findSubscriptionByDrama(dramaId);
    assert.equal(viaScheduler?.id, primaryId);
    assert.equal(viaScheduler?.source_id, scene.sources[PRIMARY]);
    assert.equal(viaScheduler?.kind, 'primary');

    for (const episode of [1, 2, 3]) {
      insertCandidate({
        subscriptionId: fallbackId,
        sourceId: scene.sources[ALT_B]!,
        dramaId,
        episode,
        messageKey: `f-${episode}`,
      });
    }
    const downloadable = downloadableEpisodeRefs(dramaId).map((item) => item.episode);
    assert.deepEqual(downloadable, [1, 2, 3], 'fallback candidates count as downloadable');

    const subscription = row<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE id = ?',
      fallbackId,
    );
    const drama = row<DramaRow>('SELECT * FROM dramas WHERE id = ?', dramaId);
    assert.ok(subscription);
    assert.ok(drama);
    assert.deepEqual(
      missingUnits(subscription, drama, 3, new Date('2026-10-29T00:00:00.000Z')),
      [{ season: 1, episode: 2 }],
      'a fallback only queues the episode recorded on it',
    );
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------- primary source switch */

test('补源: 主订阅切换到已有 fallback 源 → 事务内换位不 500，并可切回', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('切换剧', 3);
    const sourceA = scene.sources[PRIMARY]!;
    const sourceB = scene.sources[ALT_B]!;
    const primaryId = scene.addSubscription(dramaId, sourceA, { include: ['切换剧'] });
    const fallbackId = scene.addSubscription(dramaId, sourceB, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 2 }],
      include: ['旧规则'],
    });
    const primaryCandidateId = insertCandidate({
      subscriptionId: primaryId,
      sourceId: sourceA,
      dramaId,
      episode: 1,
      messageKey: 'swap-p1',
    });
    const fallbackCandidateId = insertCandidate({
      subscriptionId: fallbackId,
      sourceId: sourceB,
      dramaId,
      episode: 2,
      messageKey: 'swap-b2',
    });
    const taskId = insertTask({
      idempotencyKey: `subscription:${fallbackId}:episode:1x2`,
      candidateId: fallbackCandidateId,
      dramaId,
    });

    // Before the fix this hit UNIQUE(drama_id, source_id) and threw a 500.
    const switched = saveSubscription(dramaId, {
      sourceId: sourceB,
      include: ['切换剧新规则'],
      exclude: ['预告'],
      qualityPref: '1080p',
      startEpisode: 1,
      scheduleIntervalSeconds: 1800,
      timezone: 'UTC',
      enabled: true,
    });
    assert.equal(switched.id, fallbackId, 'the fallback row is promoted in place');
    assert.equal(switched.sourceId, sourceB);
    assert.deepEqual(switched.include, ['切换剧新规则']);
    assert.deepEqual(switched.exclude, ['预告']);
    assert.equal(switched.qualityPref, '1080p');
    assert.equal(switched.startEpisode, 1);
    assert.equal(switched.scheduleIntervalSeconds, 1800);
    assert.equal(switched.timezone, 'UTC');
    assert.equal(switched.enabled, true);

    const rowsAfter = subscriptionRows(dramaId);
    assert.equal(rowsAfter.length, 2, 'both rows are kept');
    assert.equal(rowsAfter.filter((item) => item.kind === 'primary').length, 1);
    const newPrimary = rowsAfter.find((item) => item.kind === 'primary');
    assert.ok(newPrimary);
    assert.equal(newPrimary.id, fallbackId);
    assert.equal(newPrimary.source_id, sourceB);
    const oldPrimary = rowsAfter.find((item) => item.id === primaryId);
    assert.ok(oldPrimary);
    assert.equal(oldPrimary.kind, 'fallback');
    assert.equal(oldPrimary.source_id, sourceA);
    assert.equal(oldPrimary.enabled, 0);
    assert.deepEqual(oldPrimary.fallback, []);

    assert.equal(findSubscriptionByDrama(dramaId)?.id, fallbackId);
    assert.equal(findSubscriptionByDrama(dramaId)?.source_id, sourceB);
    assert.equal(getSubscriptionForDrama(dramaId)?.id, fallbackId);
    assert.equal(getSubscriptionForDrama(dramaId)?.sourceId, sourceB);

    // Candidates and the task stay with their original subscription rows.
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', dramaId), 2);
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM candidates WHERE id = ? AND subscription_id = ?',
        primaryCandidateId,
        primaryId,
      ),
      1,
    );
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM candidates WHERE id = ? AND subscription_id = ?',
        fallbackCandidateId,
        fallbackId,
      ),
      1,
    );
    const task = row<{ id: number; candidate_id: number; state: string }>(
      'SELECT id, candidate_id, state FROM download_tasks WHERE id = ?',
      taskId,
    );
    assert.ok(task);
    assert.equal(task.candidate_id, fallbackCandidateId);
    assert.equal(task.state, 'queued');

    // The promoted row's changed rules bump its version and add a revision.
    assert.equal(newPrimary.rule_version, 2);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM subscription_revisions WHERE subscription_id = ?', fallbackId),
      1,
    );

    // Switching back to the old primary source swaps roles again (no 500).
    const switchedBack = saveSubscription(dramaId, {
      sourceId: sourceA,
      include: ['切换剧'],
      exclude: [],
      qualityPref: null,
      startEpisode: null,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    assert.equal(switchedBack.id, primaryId);
    assert.equal(switchedBack.sourceId, sourceA);
    assert.equal(findSubscriptionByDrama(dramaId)?.id, primaryId);
    assert.equal(getSubscriptionForDrama(dramaId)?.sourceId, sourceA);
    const finalRows = subscriptionRows(dramaId);
    assert.equal(finalRows.filter((item) => item.kind === 'primary').length, 1);
    const demotedB = finalRows.find((item) => item.id === fallbackId);
    assert.equal(demotedB?.kind, 'fallback');
    assert.equal(demotedB?.enabled, 0);
    assert.deepEqual(demotedB?.fallback, []);
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', dramaId), 2);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', taskId), 1);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------- S1b: unit-level hand-off (S1 I3) */

/**
 * The fallback hand-off is asked at **unit** level (`units.liveOwner`), not at
 * segment 1. Since S1 the question is "does anything still work on this 期",
 * which is what `unitState().owner` answers for coverage; the old
 * `hasLiveTask(segment = 1)` check answered a different question, so a split 期
 * whose seg1 had been retired while seg2 was still downloading kept the fallback
 * scanning forever.
 *
 * This combination — seg1 with no live task, seg2 with one — is the behaviour
 * change listed as uncovered risk in `docs/implementation/deepening-2026-12.md`
 * §4 (S1 decision 4).
 */
test('补源: seg1 无活任务、seg2 有活任务 → 备用订阅仍按 unit 级交接停用', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('分段交接剧', 1, 'variety');
    const sourceB = scene.sources[ALT_B]!;
    const fallbackId = scene.addSubscription(dramaId, sourceB, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 1 }],
    });
    // Only seg2 was observed, and its task is the only live work of the unit.
    insertCandidate({
      subscriptionId: fallbackId,
      sourceId: sourceB,
      dramaId,
      episode: 1,
      messageKey: 'handoff-b-2',
      segment: 2,
    });
    insertLiveTask({ dramaId, season: 1, episode: 1, segment: 2 });

    // The two answers the rule changed between, asserted side by side:
    // segment 1 alone has nothing (what the old check asked), the unit has a task.
    assert.equal(
      liveOwner({ dramaId, season: 1, episode: 1, segment: 1 }).owner,
      'none',
      'seg1 上没有活任务 —— 旧规则（只看 seg1）的输入',
    );
    assert.equal(
      liveOwner({ dramaId, season: 1, episode: 1 }).owner,
      'live',
      'unit 级：seg2 的任务占着整个期（S1 I3 的答案）',
    );

    await scene.tick(new Date('2026-10-29T01:00:00.000Z'));

    const fallback = fallbackRows(dramaId).find((item) => item.id === fallbackId);
    assert.ok(fallback);
    assert.equal(fallback.enabled, 0, 'unit 级已交接：备用订阅必须停用，而不是继续扫');
    assert.deepEqual(subscriptionFallbackEpisodes(fallbackId), [], '交接同时清空目标集');
    assert.equal(taskRows(dramaId).length, 1, 'seg1 没有被新建任务（只有手工插的 seg2 任务）');
    const disabled = fallbackEvents().filter((event) => /已自动停用/.test(event.message));
    assert.equal(disabled.length, 1);
    assert.match(disabled[0]!.message, /目标集已全部有任务\/媒体/);
  } finally {
    await scene.close();
  }
});

/** A task of a candidate that already spent its automatic rebuild budget. */
function insertExhaustedTask(input: {
  dramaId: number;
  season: number;
  episode: number;
  candidateId: number;
  idempotencyKey: string;
}): number {
  const episodeRow = ensureEpisode(input.dramaId, input.season, input.episode);
  const stamp = nowIso();
  const taskId = Number(
    getDb()
      .prepare(
        `INSERT INTO download_tasks
           (idempotency_key, candidate_id, drama_id, episode_id, segment_index,
            target_path, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'switch/exhausted.mp4', 'failed', ?, ?)`,
      )
      .run(
        input.idempotencyKey,
        input.candidateId,
        input.dramaId,
        episodeRow.id,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
  failTask(taskId, REBUILD_HARD_CAP);
  return taskId;
}

/**
 * The `failed` half of `ensureFallbackSubscriptions`: a fallback whose own task
 * exhausted its budget is retired — disabled **and** stripped of its targets, so
 * the next retirement can never re-enable the source that already failed.
 *
 * The existing chain test only asserts `enabled = 0` for this branch; target
 * clearing was reachable only by reading `subscriptions.applyFallbackSubscription`.
 */
test('补源: 失败的备用源在退休分支被停用并清空目标集', async () => {
  const scene = await createScene({});
  try {
    const dramaId = scene.addDrama('退休清空剧', 1);
    // The chain anchors on the drama's primary row; it need not scan here.
    scene.addSubscription(dramaId, scene.sources[PRIMARY]!, {
      include: ['退休清空剧'],
      enabled: false,
    });
    const sourceB = scene.sources[ALT_B]!;
    const fallbackId = scene.addSubscription(dramaId, sourceB, {
      kind: 'fallback',
      fallback: [{ season: 1, episode: 1 }],
    });
    const candidateId = insertCandidate({
      subscriptionId: fallbackId,
      sourceId: sourceB,
      dramaId,
      episode: 1,
      messageKey: 'retire-b-1',
    });
    // The fallback was still enabled when its own task failed for good, so the
    // next scan retires the task and then retires the failing fallback.
    insertExhaustedTask({
      dramaId,
      season: 1,
      episode: 1,
      candidateId,
      idempotencyKey: `subscription:${fallbackId}:episode:1x1`,
    });

    await scene.tick(new Date('2026-10-29T01:00:00.000Z'));

    const failedFallback = fallbackRows(dramaId).find((item) => item.id === fallbackId);
    assert.ok(failedFallback);
    assert.equal(failedFallback.enabled, 0, '失败的备用源必须停用');
    assert.deepEqual(
      subscriptionFallbackEpisodes(fallbackId),
      [],
      'failed 路径的 retire 分支必须清空目标集（否则下一次退休会把它重新武装）',
    );
    assert.equal(taskRows(dramaId).length, 0, '重试用尽的任务被删除');
    assert.ok(
      fallbackEvents().some((event) => /补集失败，已停用/.test(event.message)),
      '退休分支记录了自己的事件',
    );
    // The chain moved on to the one source that has not failed for this episode.
    const next = fallbackRows(dramaId).filter((item) => item.id !== fallbackId);
    assert.equal(next.length, 1);
    assert.equal(next[0]!.source_id, scene.sources[ALT_C]);
    assert.equal(next[0]!.enabled, 1);
    assert.deepEqual(next[0]!.fallback, [{ season: 1, episode: 1 }]);
  } finally {
    await scene.close();
  }
});
