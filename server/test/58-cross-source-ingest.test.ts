/**
 * Cross-subscription message reuse (docs/implementation/cross-source-refresh-plan.md §C).
 *
 * Real case: `尚公主` E22 only exists on source 1, where another drama's scan
 * stored it as `excluded`. The target subscription (source 3, head at E21) must
 * reuse that stored message as its own `matched` candidate, so E22 becomes a
 * downloadable missing episode without waiting for the 6h source-switch cooldown
 * and without touching Telegram.
 *
 * Covered here:
 *  1. the foreign `excluded` message is reused (`source_id` = foreign source,
 *     episode 22, `matched`), raises the boundary to E22 and yields an E22 task;
 *  2. every existing rule still applies (include/exclude/start/total/quality/size);
 *  3. repeated refreshes are idempotent and never overwrite an existing row /
 *     human review decision;
 *  4. the kill switch, the lookback window and the row cap behave;
 *  5. movies are never processed;
 *  6. exactly one event is written when something was reused, none otherwise.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { refreshCrossSourceCandidates, scanSubscriptionNow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TestApp,
} from '../src/testing/harness.ts';

const FOREIGN_CHANNEL = 'cross-source-foreign';
const OWN_CHANNEL = 'cross-source-own';
const EMPTY_CHANNEL = 'cross-source-empty';

const CHANNELS = [
  { channelKey: FOREIGN_CHANNEL, title: '外来源' },
  { channelKey: OWN_CHANNEL, title: '本来源' },
  { channelKey: EMPTY_CHANNEL, title: '空来源' },
];

type DbValue = string | number | null;

function row<T>(sql: string, ...params: DbValue[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: DbValue[]): number {
  return Number(row<{ n: number }>(sql, ...params)?.n ?? 0);
}

function insertSource(channelKey: string, title: string): number {
  const stamp = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, ?, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, `@${channelKey}`, stamp, stamp);
  return Number(result.lastInsertRowid);
}

/** One message with a real (tiny) MP4 attachment. */
function message(key: string, text: string, sizeBytes = 4096): MockMessageSpec {
  return {
    messageKey: key,
    text,
    attachments: [
      {
        attachmentKey: `att-${key}`,
        fileName: `${key}.mp4`,
        content: makeMp4({ episode: 1, paddingBytes: sizeBytes }),
      },
    ],
  };
}

interface SubscriptionRules {
  include?: string[];
  exclude?: string[];
  qualityPref?: string | null;
  startEpisode?: number | null;
}

interface Scene {
  t: TestApp;
  foreignSource: number;
  ownSource: number;
  emptySource: number;
  setMessages(channelKey: string, messages: MockMessageSpec[]): Promise<void>;
  addDrama(spec: {
    title: string;
    totalEpisodes?: number | null;
    mediaType?: string;
  }): number;
  subscribe(dramaId: number, sourceId: number, rules?: SubscriptionRules): number;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const login = await t.client.login('admin', 'test-password-123');
  assert.equal(login.status, 200, JSON.stringify(login.body));
  updateSettings({ minDownloadSizeMb: 0 });
  const messages: Record<string, MockMessageSpec[]> = {};
  for (const channel of CHANNELS) messages[channel.channelKey] = [];
  const reseed = (): Promise<void> =>
    seedTelegramFixtures(t.dataDir, {
      channels: CHANNELS.map((channel) => ({
        channelKey: channel.channelKey,
        title: channel.title,
        username: `@${channel.channelKey}`,
        accessible: true,
      })),
      messages,
    });
  await reseed();
  const foreignSource = insertSource(FOREIGN_CHANNEL, '外来源');
  const ownSource = insertSource(OWN_CHANNEL, '本来源');
  const emptySource = insertSource(EMPTY_CHANNEL, '空来源');
  return {
    t,
    foreignSource,
    ownSource,
    emptySource,
    async setMessages(channelKey, items) {
      messages[channelKey] = items;
      await reseed();
    },
    addDrama(spec) {
      const stamp = nowIso();
      return Number(
        getDb()
          .prepare(
            `INSERT INTO dramas
               (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, ?, 'watching', ?, ?, ?)`,
          )
          .run(
            spec.title,
            spec.totalEpisodes ?? null,
            spec.mediaType ?? 'tv',
            stamp,
            stamp,
          ).lastInsertRowid,
      );
    },
    subscribe(dramaId, sourceId, rules = {}) {
      const stamp = nowIso();
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version,
                last_scan_at, next_run_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
          )
          .run(
            dramaId,
            sourceId,
            rules.qualityPref === undefined ? '2160p' : rules.qualityPref,
            rules.startEpisode === undefined ? 1 : rules.startEpisode,
            stamp,
            stamp,
          ).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', rules.include ?? []);
      replaceSubscriptionKeywords(subscriptionId, 'exclude', rules.exclude ?? []);
      return subscriptionId;
    },
    close: () => t.close(),
  };
}

/** Scan a subscription once (the foreign drama only needs its messages stored). */
async function scan(subscriptionId: number, queueMissing = false): Promise<void> {
  await scanSubscriptionNow(subscriptionId, { queueMissing });
}

function candidateRows(subscriptionId: number): Array<{
  id: number;
  source_id: number;
  episode_number: number | null;
  verdict: string;
  review_state: string;
  reason: string;
  raw_text: string;
  attachment_key: string;
}> {
  return getDb()
    .prepare(
      `SELECT id, source_id, episode_number, verdict, review_state, reason, raw_text, attachment_key
         FROM candidates WHERE subscription_id = ? ORDER BY id ASC`,
    )
    .all(subscriptionId) as Array<{
    id: number;
    source_id: number;
    episode_number: number | null;
    verdict: string;
    review_state: string;
    reason: string;
    raw_text: string;
    attachment_key: string;
  }>;
}

/** Inserts a foreign `excluded` candidate directly (avoids a channel scan). */
function insertForeignCandidate(input: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  text: string;
  attachmentKey: string;
  fileName?: string;
  sizeBytes?: number;
  firstSeenAt: string;
}): number {
  const result = getDb()
    .prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection, quality, size_bytes, attachment_key,
          attachment_name, verdict, reason, review_state, season_number, episode_number,
          first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?,
               ?, ?, 'excluded', '命中排除词「其它剧」', 'auto', NULL, NULL, ?, ?)`,
    )
    .run(
      input.subscriptionId,
      input.sourceId,
      input.dramaId,
      input.messageKey,
      input.text,
      input.sizeBytes ?? 4096,
      input.attachmentKey,
      input.fileName ?? `${input.messageKey}.mp4`,
      input.firstSeenAt,
      input.firstSeenAt,
    );
  return Number(result.lastInsertRowid);
}

/** Episode messages on the target's own channel (E1..E21 in the real case). */
function ownEpisodes(title: string, from: number, to: number): MockMessageSpec[] {
  const messages: MockMessageSpec[] = [];
  for (let episode = from; episode <= to; episode += 1) {
    messages.push(message(`own-${episode}`, `${title} 第${episode}集 2160p`));
  }
  return messages;
}

/* ------------------------------------------------ 1. the real case (E22) */

test('跨来源复用：另一剧已入库的 excluded 消息复用于本订阅，E22 变可下载缺集并建任务', async () => {
  const scene = await createScene();
  try {
    const targetTitle = '尚公主';
    const foreignTitle = '嫁金钗';
    await scene.setMessages(OWN_CHANNEL, ownEpisodes(targetTitle, 1, 21));
    // The foreign scan stores it as `excluded` for the other drama.
    await scene.setMessages(FOREIGN_CHANNEL, [
      message('foreign-e22', `#${targetTitle} 第22集 #电视剧 #4k`),
    ]);

    const targetDramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const targetSub = scene.subscribe(targetDramaId, scene.ownSource, {
      include: [targetTitle],
    });
    const foreignDramaId = scene.addDrama({ title: foreignTitle, totalEpisodes: 24 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: [foreignTitle],
    });

    // The target scans its own source first: only E1..E21 are observed.
    await scan(targetSub, false);
    let coverage = (await scene.t.client.post(`/api/dramas/${targetDramaId}/coverage/recompute`, {}))
      .body as { coverage: { knownAiredEpisode: number } };
    assert.equal(coverage.coverage.knownAiredEpisode, 21, 'own source stops at E21');

    // The other drama's scan stores the E22 message as `excluded`.
    await scan(foreignSub, false);
    const stored = row<{ id: number; verdict: string; drama_id: number; episode_number: number | null }>(
      `SELECT id, verdict, drama_id, episode_number FROM candidates
        WHERE subscription_id = ? AND raw_text LIKE ?`,
      foreignSub,
      '%第22集%',
    );
    assert.ok(stored, 'the foreign message is stored');
    assert.equal(stored?.verdict, 'excluded', 'it is excluded for the other drama');
    assert.equal(stored?.drama_id, foreignDramaId);

    // Manual recompute is a trigger point: reuse first, then coverage.
    const recompute = (
      await scene.t.client.post(`/api/dramas/${targetDramaId}/coverage/recompute`, {})
    ).body as {
      coverage: {
        knownAiredEpisode: number;
        airedBoundarySource: string;
        crossObservedMaxEpisode: number;
        downloadableMissing: Array<{ season: number; episode: number }>;
      };
      crossIngested: number;
    };
    assert.equal(recompute.crossIngested, 1, 'the recompute reuses one stored message');
    assert.equal(recompute.coverage.knownAiredEpisode, 22, 'the boundary rises to E22');
    assert.equal(
      recompute.coverage.airedBoundarySource,
      'cross_observed',
      'slice B marks the boundary as cross-observed',
    );
    assert.equal(recompute.coverage.crossObservedMaxEpisode, 22);
    assert.ok(
      recompute.coverage.downloadableMissing.some(
        (item) => item.season === 1 && item.episode === 22,
      ),
      'E22 becomes a downloadable missing episode',
    );

    const reused = candidateRows(targetSub).filter((item) => item.episode_number === 22);
    assert.equal(reused.length, 1, 'exactly one reused E22 candidate');
    assert.deepEqual(
      {
        source: reused[0]?.source_id,
        verdict: reused[0]?.verdict,
        review: reused[0]?.review_state,
      },
      { source: scene.foreignSource, verdict: 'matched', review: 'auto' },
      'the candidate keeps the foreign source (download resolves the channel from it)',
    );
    assert.equal(reused[0]?.raw_text, `#${targetTitle} 第22集 #电视剧 #4k`);

    // A manual scan then queues E22 from the reused candidate.
    const scanned = (await scene.t.client.post(`/api/dramas/${targetDramaId}/scan`, {
      queueMissing: true,
    })).body as { scan: { crossIngested: number; tasksCreated: number } };
    assert.equal(scanned.scan.crossIngested, 0, 'the second refresh is a no-op');
    assert.ok(scanned.scan.tasksCreated >= 1);

    const task = row<{ candidate_id: number; source_id: number }>(
      `SELECT t.candidate_id AS candidate_id, c.source_id AS source_id
         FROM download_tasks t
         JOIN candidates c ON c.id = t.candidate_id
         JOIN episodes e ON e.id = t.episode_id
        WHERE t.drama_id = ? AND e.season_number = 1 AND e.episode_number = 22`,
      targetDramaId,
    );
    assert.ok(task, 'E22 gets a download task');
    assert.equal(task?.candidate_id, reused[0]?.id);
    assert.equal(task?.source_id, scene.foreignSource);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------- 2. rule matrix */

test('跨来源复用：include/exclude/起始集/总集数/画质/体积任一不满足时都不写入', async () => {
  const scene = await createScene();
  try {
    const foreignTitle = '异频剧';
    const foreignDramaId = scene.addDrama({ title: foreignTitle, totalEpisodes: 99 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: [foreignTitle],
    });

    const scenarios = [
      {
        name: 'include',
        title: '规则包含剧',
        text: '规则包含剧 第3集 2160p',
        totalEpisodes: 30,
        rules: { include: ['必须包含词'] } as SubscriptionRules,
      },
      {
        name: 'exclude',
        title: '规则排除剧',
        text: '规则排除剧 第3集 2160p 枪版',
        totalEpisodes: 30,
        rules: { exclude: ['枪版'] } as SubscriptionRules,
      },
      {
        name: 'start',
        title: '规则起始剧',
        text: '规则起始剧 第5集 2160p',
        totalEpisodes: 30,
        rules: { startEpisode: 10 } as SubscriptionRules,
      },
      {
        name: 'total',
        title: '规则总集剧',
        text: '规则总集剧 第22集 2160p',
        totalEpisodes: 10,
        rules: {} as SubscriptionRules,
      },
      {
        name: 'quality',
        title: '规则画质剧',
        text: '规则画质剧 第3集 2160p',
        totalEpisodes: 30,
        rules: { qualityPref: '1080p' } as SubscriptionRules,
      },
      {
        name: 'size',
        title: '规则体积剧',
        text: '规则体积剧 第3集 1080p',
        totalEpisodes: 30,
        rules: { qualityPref: '1080p' } as SubscriptionRules,
      },
    ];
    for (const [index, scenario] of scenarios.entries()) {
      insertForeignCandidate({
        subscriptionId: foreignSub,
        sourceId: scene.foreignSource,
        dramaId: foreignDramaId,
        messageKey: `rule-${scenario.name}`,
        text: scenario.text,
        attachmentKey: `rule-att-${index}`,
        firstSeenAt: nowIso(),
      });
    }

    for (const scenario of scenarios) {
      const dramaId = scene.addDrama({
        title: scenario.title,
        totalEpisodes: scenario.totalEpisodes,
      });
      const subscriptionId = scene.subscribe(dramaId, scene.ownSource, scenario.rules);
      if (scenario.name === 'size') {
        // 4 KB synthetic files are below a 1 MiB floor.
        updateSettings({ minDownloadSizeMb: 1 });
      }
      try {
        const result = refreshCrossSourceCandidates(dramaId);
        assert.equal(result.ingested, 0, `${scenario.name}: rule violation must not write`);
        assert.equal(candidateRows(subscriptionId).length, 0, `${scenario.name}: no row`);
      } finally {
        if (scenario.name === 'size') updateSettings({ minDownloadSizeMb: 0 });
      }
    }

    // Positive control: the same pipeline accepts a compliant message.
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'rule-pass',
      text: '规则通过剧 第3集 2160p',
      attachmentKey: 'rule-att-pass',
      firstSeenAt: nowIso(),
    });
    const passDrama = scene.addDrama({ title: '规则通过剧', totalEpisodes: 30 });
    const passSub = scene.subscribe(passDrama, scene.ownSource, {
      include: ['规则通过剧'],
    });
    const pass = refreshCrossSourceCandidates(passDrama);
    assert.equal(pass.ingested, 1, 'a compliant message is reused');
    assert.equal(candidateRows(passSub).length, 1);
    assert.equal(candidateRows(passSub)[0]?.verdict, 'matched');
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------- 3. idempotency / no overwrite */

test('跨来源复用：重复调用幂等，且绝不覆盖已有行或人工 review 状态', async () => {
  const scene = await createScene();
  try {
    const targetTitle = '幂等剧';
    const foreignTitle = '幂等外剧';
    const foreignDramaId = scene.addDrama({ title: foreignTitle, totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: [foreignTitle],
    });
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'idem-e22',
      text: `${targetTitle} 第22集 2160p`,
      attachmentKey: 'idem-att',
      firstSeenAt: nowIso(),
    });
    const dramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    const first = refreshCrossSourceCandidates(dramaId);
    assert.equal(first.ingested, 1);
    assert.equal(first.scrutinized, 1);
    const second = refreshCrossSourceCandidates(dramaId);
    assert.equal(second.ingested, 0, 'the same message is not inserted twice');
    assert.equal(second.scrutinized, 1, 'it is still examined');
    assert.equal(candidateRows(subscriptionId).length, 1);

    const existing = candidateRows(subscriptionId)[0]!;
    getDb()
      .prepare(
        `UPDATE candidates
            SET verdict = 'excluded', review_state = 'confirmed', reason = '人工确认保留',
                quality = '1080p', updated_at = '2026-01-01T00:00:00.000Z'
          WHERE id = ?`,
      )
      .run(existing.id);

    const third = refreshCrossSourceCandidates(dramaId);
    assert.equal(third.ingested, 0);
    const after = row<{
      verdict: string;
      review_state: string;
      reason: string;
      quality: string | null;
      updated_at: string;
    }>('SELECT verdict, review_state, reason, quality, updated_at FROM candidates WHERE id = ?', existing.id);
    assert.deepEqual({ ...after }, {
      verdict: 'excluded',
      review_state: 'confirmed',
      reason: '人工确认保留',
      quality: '1080p',
      updated_at: '2026-01-01T00:00:00.000Z',
    });
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------ 4. kill switch / window / cap */

test('跨来源复用：CROSS_SOURCE_INGEST=0 关闭复用，恢复后重新生效', async () => {
  const scene = await createScene();
  const previous = process.env.CROSS_SOURCE_INGEST;
  try {
    const targetTitle = '开关复用剧';
    const foreignDramaId = scene.addDrama({ title: '开关外剧', totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: ['开关外剧'],
    });
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'switch-off',
      text: `${targetTitle} 第3集 2160p`,
      attachmentKey: 'switch-off-att',
      firstSeenAt: nowIso(),
    });
    const dramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    process.env.CROSS_SOURCE_INGEST = '0';
    const off = refreshCrossSourceCandidates(dramaId);
    assert.deepEqual(off, { ingested: 0, scrutinized: 0 });
    assert.equal(candidateRows(subscriptionId).length, 0);

    delete process.env.CROSS_SOURCE_INGEST;
    const on = refreshCrossSourceCandidates(dramaId);
    assert.equal(on.ingested, 1, 'the same rows are reused once the switch is on');
    assert.equal(candidateRows(subscriptionId).length, 1);
  } finally {
    if (previous === undefined) delete process.env.CROSS_SOURCE_INGEST;
    else process.env.CROSS_SOURCE_INGEST = previous;
    await scene.close();
  }
});

test('跨来源复用：lookback 窗口外的旧消息不复用，窗口内可复用', async () => {
  const scene = await createScene();
  const previous = process.env.CROSS_SOURCE_LOOKBACK_HOURS;
  try {
    const targetTitle = '回看剧';
    const foreignDramaId = scene.addDrama({ title: '回看外剧', totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: ['回看外剧'],
    });
    const now = new Date();
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'lookback-old',
      text: `${targetTitle} 第3集 2160p`,
      attachmentKey: 'lookback-old-att',
      firstSeenAt: new Date(now.getTime() - 2 * 3600_000).toISOString(),
    });
    const dramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    process.env.CROSS_SOURCE_LOOKBACK_HOURS = '1';
    const outside = refreshCrossSourceCandidates(dramaId, now);
    assert.equal(outside.ingested, 0, 'a 2h-old row is outside a 1h window');
    assert.equal(outside.scrutinized, 0);
    assert.equal(candidateRows(subscriptionId).length, 0);

    process.env.CROSS_SOURCE_LOOKBACK_HOURS = '3';
    const inside = refreshCrossSourceCandidates(dramaId, now);
    assert.equal(inside.ingested, 1, 'the same row is inside a 3h window');
    assert.equal(candidateRows(subscriptionId).length, 1);
  } finally {
    if (previous === undefined) delete process.env.CROSS_SOURCE_LOOKBACK_HOURS;
    else process.env.CROSS_SOURCE_LOOKBACK_HOURS = previous;
    await scene.close();
  }
});

test('跨来源复用：CROSS_SOURCE_MAX_ROWS 限制每轮读取的行数', async () => {
  const scene = await createScene();
  const previous = process.env.CROSS_SOURCE_MAX_ROWS;
  try {
    const targetTitle = '上限剧';
    const foreignDramaId = scene.addDrama({ title: '上限外剧', totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: ['上限外剧'],
    });
    const stamp = nowIso();
    for (let episode = 1; episode <= 15; episode += 1) {
      insertForeignCandidate({
        subscriptionId: foreignSub,
        sourceId: scene.foreignSource,
        dramaId: foreignDramaId,
        messageKey: `cap-${episode}`,
        text: `${targetTitle} 第${episode}集 2160p`,
        attachmentKey: `cap-att-${episode}`,
        firstSeenAt: stamp,
      });
    }
    const dramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    process.env.CROSS_SOURCE_MAX_ROWS = '10';
    const capped = refreshCrossSourceCandidates(dramaId);
    assert.equal(capped.scrutinized, 10, 'only 10 stored rows are read');
    assert.equal(capped.ingested, 10);
    assert.equal(candidateRows(subscriptionId).length, 10);

    process.env.CROSS_SOURCE_MAX_ROWS = '20';
    const more = refreshCrossSourceCandidates(dramaId);
    assert.equal(more.ingested, 5, 'the remaining rows are picked up by the next refresh');
    assert.equal(candidateRows(subscriptionId).length, 15);
  } finally {
    if (previous === undefined) delete process.env.CROSS_SOURCE_MAX_ROWS;
    else process.env.CROSS_SOURCE_MAX_ROWS = previous;
    await scene.close();
  }
});

/* ------------------------------------------------------------ 5. movies */

test('跨来源复用：电影剧集不处理', async () => {
  const scene = await createScene();
  try {
    const targetTitle = '电影复用';
    const foreignDramaId = scene.addDrama({ title: '电影复用外', totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: ['电影复用外'],
    });
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'movie-target',
      text: `${targetTitle} 2160p`,
      attachmentKey: 'movie-target-att',
      firstSeenAt: nowIso(),
    });
    const dramaId = scene.addDrama({ title: targetTitle, mediaType: 'movie' });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    const result = refreshCrossSourceCandidates(dramaId);
    assert.deepEqual(result, { ingested: 0, scrutinized: 0 });
    assert.equal(candidateRows(subscriptionId).length, 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------ 6. events */

test('跨来源复用：ingested>0 只写一条事件，ingested=0 不写事件', async () => {
  const scene = await createScene();
  try {
    const targetTitle = '事件剧';
    const foreignDramaId = scene.addDrama({ title: '事件外剧', totalEpisodes: 30 });
    const foreignSub = scene.subscribe(foreignDramaId, scene.foreignSource, {
      include: ['事件外剧'],
    });
    insertForeignCandidate({
      subscriptionId: foreignSub,
      sourceId: scene.foreignSource,
      dramaId: foreignDramaId,
      messageKey: 'event-e7',
      text: `${targetTitle} 第7集 2160p`,
      attachmentKey: 'event-e7-att',
      firstSeenAt: nowIso(),
    });
    const dramaId = scene.addDrama({ title: targetTitle, totalEpisodes: 30 });
    const subscriptionId = scene.subscribe(dramaId, scene.ownSource, {
      include: [targetTitle],
    });

    assert.equal(refreshCrossSourceCandidates(dramaId).ingested, 1);
    const events = getDb()
      .prepare(
        `SELECT category, ref_type, ref_id, message, data_json FROM events
          WHERE category = 'scheduler' AND ref_type = 'subscription' AND ref_id = ?
            AND message LIKE '%复用其它来源消息%'
          ORDER BY id ASC`,
      )
      .all(String(subscriptionId)) as Array<{
      category: string;
      ref_type: string;
      ref_id: number;
      message: string;
      data_json: string | null;
    }>;
    assert.equal(events.length, 1, 'exactly one reuse event');
    assert.equal(events[0]?.message, `订阅 #${subscriptionId} 复用其它来源消息 1 条（最高第 7 集）`);
    assert.deepEqual(JSON.parse(events[0]?.data_json ?? '{}'), {
      ingested: 1,
      maxEpisode: 7,
      lookbackHours: 168,
    });

    assert.equal(refreshCrossSourceCandidates(dramaId).ingested, 0);
    assert.equal(
      count(
        `SELECT COUNT(*) AS n FROM events
          WHERE category = 'scheduler' AND ref_id = ? AND message LIKE '%复用其它来源消息%'`,
        String(subscriptionId),
      ),
      1,
      'a no-op refresh writes no event',
    );
  } finally {
    await scene.close();
  }
});
