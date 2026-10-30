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
  replaceSubscriptionFallbackEpisodes,
  replaceSubscriptionKeywords,
  replaceSubscriptionMissing,
  saveSubscription,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
  subscriptionMissing,
} from '../src/services/catalog.ts';
import { queryDownloadableEpisodes } from '../src/services/coverage.ts';
import type { DramaRow } from '../src/services/download.ts';
import {
  computeMissingEpisodes,
  findSubscriptionByDrama,
  SCHEDULER_REBUILD_HARD_CAP,
  tickScheduler,
  type SubscriptionRow,
} from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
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
  addDrama(title: string, totalEpisodes?: number): number;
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
    addDrama: (title, totalEpisodes = 1) => {
      const now = nowIso();
      return Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, ?, 'watching', 'tv', ?, ?)`,
          )
          .run(title, totalEpisodes, now, now).lastInsertRowid,
      );
    },
    addSubscription: (dramaId, sourceId, subOptions = {}) => {
      const now = nowIso();
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                kind, created_at, updated_at)
             VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', ?, 1, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            dramaId,
            sourceId,
            subOptions.enabled === false ? 0 : 1,
            subOptions.kind ?? 'primary',
            now,
            now,
          ).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', subOptions.include ?? []);
      replaceSubscriptionMissing(subscriptionId, subOptions.missing ?? []);
      replaceSubscriptionFallbackEpisodes(subscriptionId, subOptions.fallback ?? []);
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
}): number {
  const stamp = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text, parsed_json,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, '{}', '1080p', 8192, ?, ?, 'matched', 'test', 'auto', 1, ?, ?, ?)`,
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

    failTask(task.id, SCHEDULER_REBUILD_HARD_CAP);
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

    failTask(firstTask.id, SCHEDULER_REBUILD_HARD_CAP);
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
    failTask(firstTask.id, SCHEDULER_REBUILD_HARD_CAP);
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
    failTask(task.id, SCHEDULER_REBUILD_HARD_CAP);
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

    failTask(task.id, SCHEDULER_REBUILD_HARD_CAP);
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
    const downloadable = queryDownloadableEpisodes(dramaId).map((item) => item.episode);
    assert.deepEqual(downloadable, [1, 2, 3], 'fallback candidates count as downloadable');

    const subscription = row<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE id = ?',
      fallbackId,
    );
    const drama = row<DramaRow>('SELECT * FROM dramas WHERE id = ?', dramaId);
    assert.ok(subscription);
    assert.ok(drama);
    assert.deepEqual(
      computeMissingEpisodes(subscription, drama, 3, new Date('2026-10-29T00:00:00.000Z')),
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
