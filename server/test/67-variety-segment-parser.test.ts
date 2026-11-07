/**
 * 综艺「多段视频」slice S1 — schema 027 + matcher segment + ingest association
 * + historical relink.
 *
 * Real observed shape (docs/implementation/variety-multiseg-plan.md §1):
 *   《后会友期》20261105期下 #4K ... + 后2026_11_05_第4期（下）_4K_..._seg1.mp4
 *   (empty text)                    + ..._seg2.mp4
 *   (empty text)                    + ..._seg3.mp4
 *
 * Covers:
 *  - `parseSegment` / `segmentGroupKey` real 1/2/3 forms, 期号 form, false
 *    positives (`segment`, `seg` without digits, 3-digit suffix);
 *  - `matchMessage` returns `segment` but a lone seg2 empty-text message stays
 *    `excluded` (verdict logic is unchanged);
 *  - ingest: seg1 text + seg2/seg3 empty text → 3 matched candidates sharing one
 *    identity with segment_index 1/2/3 and one segment_base;
 *  - historical relink: old excluded seg2/seg3 rows are re-linked by a later
 *    ingest of an unrelated message, without re-reading their messages;
 *  - TV: `某剧.S01E05.seg1.mp4` still keeps segment columns NULL.
 *
 * Run: node --test --test-concurrency=1 server/test/67-variety-segment-parser.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { dateEpisodeKey } from '../src/services/coverage.ts';
import {
  matchMessage,
  parseSegment,
  segmentGroupKey,
  type MatchContext,
} from '../src/services/matcher.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { scanSubscriptionNow, seedDiscoveredMessages } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

const TITLE = '后会友期';
const AIR_DATE = '2026-11-05';
const PART_DOWN = 2;

/** 真实 2026-11-05 下 三段文件（seg1 带正文，seg2/seg3 正文为空）。 */
const SEG1 = '后2026_11_05_第4期（下）_4K_00_00_00_000_00_24_52_808_seg1.mp4';
const SEG2 = '后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg2.mp4';
const SEG3 = '后2026_11_05_第4期（下）_4K_00_53_27_321_01_22_38_784_seg3.mp4';
const SEGMENT_GROUP = '后2026_11_05_第4期（下）_4k';
/** 期号模式（正文给 20261022期1，附件名只有 第1期）。 */
const EPISODE_SEG2 = '第1期：再见朋友！出发前采_00_57_13_131_01_53_55_699_seg2.mp4';
const EPISODE_GROUP = '第1期：再见朋友！出发前采';

const SEGMENT_MESSAGES = [
  {
    messageKey: 'seg-down-1',
    text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
    fileName: SEG1,
  },
  { messageKey: 'seg-down-2', text: '', fileName: SEG2 },
  { messageKey: 'seg-down-3', text: '', fileName: SEG3 },
];

/* ------------------------------------------------------------------ */
/* 1. schema: migration 027                                           */
/* ------------------------------------------------------------------ */

function columnNames(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function indexNames(table: string): string[] {
  return (getDb().prepare(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

test('迁移 027：segment 列与索引存在（无 CHECK 约束）', async () => {
  const t = await createTestApp({});
  try {
    for (const table of ['candidates', 'download_tasks', 'media_files']) {
      assert.ok(columnNames(table).includes('segment_index'), `${table}.segment_index`);
    }
    assert.ok(columnNames('candidates').includes('segment_base'));
    assert.ok(indexNames('candidates').includes('idx_candidates_segment'));
    assert.ok(indexNames('media_files').includes('idx_media_episode_segment'));
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. pure functions: parseSegment / segmentGroupKey                  */
/* ------------------------------------------------------------------ */

test('分段解析：真实 seg1/2/3 与期号形态的段号与组键', () => {
  assert.equal(parseSegment(SEG1), 1);
  assert.equal(parseSegment(SEG2), 2);
  assert.equal(parseSegment(SEG3), 3);

  const group1 = segmentGroupKey(SEG1);
  assert.equal(group1, SEGMENT_GROUP);
  assert.equal(segmentGroupKey(SEG2), SEGMENT_GROUP, 'seg2 必须与 seg1 同组');
  assert.equal(segmentGroupKey(SEG3), SEGMENT_GROUP, 'seg3 必须与 seg1 同组');

  assert.equal(parseSegment(EPISODE_SEG2), 2);
  assert.equal(segmentGroupKey(EPISODE_SEG2), EPISODE_GROUP);

  // 大小写与全角字母数字归一：同一组的组键稳定。
  assert.equal(segmentGroupKey(SEG1.toLowerCase()), SEGMENT_GROUP);
  assert.equal(segmentGroupKey('第2期（下）_４Ｋ_seg2.mp4'), '第2期（下）_4k');

  // 无 seg 标记 / 误报。
  assert.equal(parseSegment('某剧.S01E05.2160p.mp4'), null);
  assert.equal(segmentGroupKey('某剧.S01E05.2160p.mp4'), null);
  assert.equal(parseSegment('第2期_segment.mp4'), null);
  assert.equal(segmentGroupKey('第2期_segment.mp4'), null);
  assert.equal(parseSegment('第2期_seg.mp4'), null);
  assert.equal(segmentGroupKey('第2期_seg.mp4'), null);
  assert.equal(parseSegment('第2期_seg123.mp4'), null, 'seg 后缀最多 2 位数');
  assert.equal(segmentGroupKey('第2期_seg123.mp4'), null);
});

/* ------------------------------------------------------------------ */
/* 2. matcher: segment returned, verdict unchanged                    */
/* ------------------------------------------------------------------ */

function matchContext(mediaType: 'variety' | 'tv' = 'variety'): MatchContext {
  return {
    dramaTitle: TITLE,
    aliases: [],
    rules: {
      include: [TITLE],
      exclude: [],
      qualityPref: null,
      startEpisode: null,
      totalEpisodes: null,
    },
    knownSeasons: [],
    otherDramaTitles: [],
    mediaType,
    minFileSizeBytes: 0,
  };
}

test('matcher：返回 segment，但单条空正文 seg2 仍被标题门禁排除', () => {
  const lone = matchMessage(
    matchContext('variety'),
    { messageKey: 'm-2', link: null, text: '', attachments: [] },
    { attachmentKey: 'a-2', fileName: SEG2, sizeBytes: 1024 },
  );
  assert.equal(lone.verdict, 'excluded', '续传消息本身没有剧名，判定不得被 segment 放宽');
  assert.equal(lone.segment, 2);
  assert.equal(lone.parsed.segment, 2);
  assert.ok(lone.reason.includes('未匹配到剧名') || lone.reason.includes('未命中包含词'), lone.reason);

  const anchor = matchMessage(
    matchContext('variety'),
    {
      messageKey: 'm-1',
      link: null,
      text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
      attachments: [],
    },
    { attachmentKey: 'a-1', fileName: SEG1, sizeBytes: 2_000_000_000 },
  );
  assert.equal(anchor.verdict, 'matched');
  assert.equal(anchor.segment, 1);
  assert.equal(anchor.airDate, AIR_DATE);
  assert.equal(anchor.part, PART_DOWN);
});

/* ------------------------------------------------------------------ */
/* 3. ingest: 3 段同批关联                                           */
/* ------------------------------------------------------------------ */

interface SchedulerScene {
  t: TestApp;
  sourceId: number;
  addVarietyDrama(
    title?: string,
    mediaType?: 'variety' | 'tv',
    year?: number | null,
  ): { dramaId: number; subscriptionId: number };
  close(): Promise<void>;
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, now, now);
  return Number(result.lastInsertRowid);
}

/** New subscriptions start with a 100-page catch-up; turn it off for the scan. */
async function withoutInitialCatchup<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.INITIAL_CATCHUP_PAGES;
  process.env.INITIAL_CATCHUP_PAGES = '0';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.INITIAL_CATCHUP_PAGES;
    else process.env.INITIAL_CATCHUP_PAGES = previous;
  }
}

async function createSchedulerScene(
  messages: Array<{ messageKey: string; text: string; fileName: string }>,
): Promise<SchedulerScene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: 'segment-d', title: '综艺分段频道', username: '@segment-d' }],
    messages: {
      'segment-d': messages.map((item) => ({
        messageKey: item.messageKey,
        text: item.text,
        attachments: [
          {
            attachmentKey: `${item.messageKey}-att`,
            fileName: item.fileName,
            content: makeMp4({ episode: 1, paddingBytes: 4096 }),
          },
        ],
      })),
    },
  });
  const sourceId = insertSource('segment-d', '综艺分段频道');
  return {
    t,
    sourceId,
    addVarietyDrama: (title = TITLE, mediaType: 'variety' | 'tv' = 'variety', year: number | null = 2026) => {
      const now = nowIso();
      const dramaId = Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, ?, NULL, 'watching', ?, ?, ?)`,
          )
          .run(title, year, mediaType, now, now).lastInsertRowid,
      );
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                created_at, updated_at)
             VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
          )
          .run(dramaId, sourceId, now, now).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', [title]);
      return { dramaId, subscriptionId };
    },
    close: () => t.close(),
  };
}

interface SegmentCandidateRow {
  id: number;
  message_key: string;
  verdict: string;
  review_state: string;
  reason: string;
  season_number: number | null;
  episode_number: number | null;
  air_date: string | null;
  part: number | null;
  segment_index: number | null;
  segment_base: string | null;
}

function segmentCandidates(dramaId: number): SegmentCandidateRow[] {
  return all<SegmentCandidateRow>(
    `SELECT id, message_key, verdict, review_state, reason,
            season_number, episode_number, air_date, part, segment_index, segment_base
       FROM candidates
      WHERE drama_id = ?
      ORDER BY segment_index ASC, id ASC`,
    dramaId,
  );
}

test('ingest：seg1 正文 + seg2/seg3 空正文 → 3 条 candidate 全部 matched 且同身份', async () => {
  const scene = await createSchedulerScene(SEGMENT_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.mediaType, 'variety');

    const rows = segmentCandidates(dramaId);
    assert.equal(rows.length, 3, JSON.stringify(rows));
    assert.deepEqual(
      rows.map((row) => row.segment_index),
      [1, 2, 3],
    );
    assert.deepEqual(
      rows.map((row) => row.verdict),
      ['matched', 'matched', 'matched'],
    );
    const dateKey = dateEpisodeKey(AIR_DATE, PART_DOWN);
    for (const row of rows) {
      assert.deepEqual(
        [row.season_number, row.episode_number, row.air_date, row.part],
        [1, dateKey, AIR_DATE, PART_DOWN],
        `seg${row.segment_index} 必须继承同一身份`,
      );
      assert.equal(row.segment_base, SEGMENT_GROUP);
    }
    // 续传候选使用专门的中文原因，便于审计。
    const continuationReason = rows.slice(1).map((row) => row.reason);
    assert.match(continuationReason[0] ?? '', /分段续传（seg2），随主消息并入 2026-11-05 下/);
    assert.match(continuationReason[1] ?? '', /分段续传（seg3），随主消息并入 2026-11-05 下/);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. historical relink                                               */
/* ------------------------------------------------------------------ */

/** Inserts an old-style candidate row (no segment columns, like pre-027 data). */
function insertHistoricalCandidate(input: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  attachmentName: string;
  verdict: string;
  reviewState: string;
}): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, air_date, part, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, '', NULL, NULL, NULL, NULL, NULL, 0,
               '2160p', 4096, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    )
    .run(
      input.subscriptionId,
      input.sourceId,
      input.dramaId,
      input.messageKey,
      `${input.messageKey}-att`,
      input.attachmentName,
      input.verdict,
      '未匹配到剧名「后会友期」或其别名，已按规则排除',
      input.reviewState,
      now,
      now,
    );
  return Number(result.lastInsertRowid);
}

test('历史 relink：旧 excluded seg2/seg3 在下一次 ingest 被重新关联（不重读消息）', async () => {
  // 只投递 seg1，模拟旧版本扫描（seg2/seg3 只存在于生产库，已不在扫描游标里）。
  const scene = await createSchedulerScene([
    {
      messageKey: 'hist-1',
      text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
      fileName: SEG1,
    },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    const [anchor] = segmentCandidates(dramaId);
    assert.ok(anchor, 'seg1 锚点应已入库');
    assert.equal(anchor.verdict, 'matched');
    assert.equal(anchor.segment_index, 1);

    const seg2Id = insertHistoricalCandidate({
      subscriptionId,
      sourceId: scene.sourceId,
      dramaId,
      messageKey: 'hist-2',
      attachmentName: SEG2,
      verdict: 'excluded',
      reviewState: 'auto',
    });
    const seg3Id = insertHistoricalCandidate({
      subscriptionId,
      sourceId: scene.sourceId,
      dramaId,
      messageKey: 'hist-3',
      attachmentName: SEG3,
      verdict: 'excluded',
      reviewState: 'auto',
    });
    // 人工 rejected 的候选不得被自动改写。
    const rejectedId = insertHistoricalCandidate({
      subscriptionId,
      sourceId: scene.sourceId,
      dramaId,
      messageKey: 'hist-rejected',
      attachmentName: '后2026_11_05_第4期（下）_4K_00_24_52_808_00_53_27_321_seg4.mp4',
      verdict: 'excluded',
      reviewState: 'rejected',
    });

    // 只 ingest 一条无关消息；seg2/seg3 的消息不会被重新读取。
    seedDiscoveredMessages(
      subscriptionId,
      [
        {
          messageKey: 'unrelated-1',
          link: null,
          text: '与本剧无关的消息',
          postedAt: nowIso(),
          attachments: [],
        },
      ],
      { queueMissing: false },
    );

    const relinked = segmentCandidates(dramaId);
    const byId = new Map(relinked.map((row) => [row.id, row]));
    for (const [id, segment] of [
      [seg2Id, 2],
      [seg3Id, 3],
    ] as const) {
      const row = byId.get(id);
      assert.ok(row, `候选 #${id} 必须仍存在`);
      assert.equal(row.verdict, 'matched', `seg${segment} 应被重新关联`);
      assert.equal(row.review_state, 'auto', '自动修复不得改变 review_state');
      assert.deepEqual(
        [row.season_number, row.episode_number, row.air_date, row.part],
        [1, dateEpisodeKey(AIR_DATE, PART_DOWN), AIR_DATE, PART_DOWN],
        `seg${segment} 必须补齐锚点身份`,
      );
      assert.equal(row.segment_index, segment);
      assert.equal(row.segment_base, SEGMENT_GROUP);
      assert.match(row.reason, new RegExp(`分段续传（seg${segment}），随主消息并入`));
    }

    const rejected = byId.get(rejectedId);
    assert.ok(rejected);
    assert.equal(rejected.verdict, 'excluded', '人工 rejected 的候选不得被自动匹配');
    assert.equal(rejected.review_state, 'rejected');

    const anchorAfter = byId.get(anchor.id);
    assert.equal(anchorAfter?.verdict, 'matched', '锚点候选保持 matched');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. TV regression: seg1 in a TV file name keeps segment NULL        */
/* ------------------------------------------------------------------ */

test('TV：文件名带 seg1 仍不写 segment 字段', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 'tv-5', text: '某剧 第5集 2160p', fileName: '某剧.S01E05.seg1.mp4' },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama('某剧', 'tv', null);
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    const rows = segmentCandidates(dramaId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.verdict, 'matched');
    assert.equal(rows[0]?.segment_index, null, 'tv 不得写 segment_index');
    assert.equal(rows[0]?.segment_base, null, 'tv 不得写 segment_base');
    assert.deepEqual(
      [rows[0]?.episode_number, rows[0]?.air_date, rows[0]?.part],
      [5, null, null],
    );
    // 文件本身确实有 seg1 标记，只是 ingest 不持久化。
    assert.equal(parseSegment('某剧.S01E05.seg1.mp4'), 1);
    assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM candidates')?.n, 1);
  } finally {
    await scene.close();
  }
});
