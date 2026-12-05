/**
 * 综艺「日期命名」端到端切片 D2 — 调度 / 覆盖 / 命名 / API / 告警 / QQ。
 *
 * Uses the real observed 后会友期 shape:
 *   《后会友期》20261105期上 #4K ... + 后2026_11_05_第4期（上）_4K_seg1.mp4
 *   《后会友期》20261105期下 #4K ... + 后2026_11_05_第4期（下）_4K_seg1.mp4
 *
 * Covers:
 *  - ingest：air_date/part + `season=1, episode=YYYYMMDD*10+part`，CAS `variety_format='date'`；
 *  - tasks：每个日期单元 1 个任务，目标名含 `- 2026-11-05 上/下 -`，重扫幂等；
 *  - coverage：mode=date、observed/missing/downloadable/archived 日期标签；
 *  - API：episodes/candidates/coverage 字段、日期候选 confirm、sizeBlocked；
 *  - 回归：纯期号综艺 mode=episode、movie/tv 不变；
 *  - QQ：日期模式用「期」措辞，不出现「第N集」。
 *
 * Run: node --test --test-concurrency=1 server/test/64-variety-date-pipeline.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  computeCoverage,
  dateEpisodeKey,
  formatAirDateLabel,
  type CoverageDTO,
} from '../src/services/coverage.ts';
import {
  computeDramaCoverage,
  listDramas,
  recomputeCoverage,
  replaceSubscriptionKeywords,
  subscriptionMissing,
  type CandidateDTO,
  type EpisodeDTO,
} from '../src/services/catalog.ts';
import { scanSubscriptionNow } from '../src/services/scheduler.ts';
import { maybeRunDailyReconcile } from '../src/services/reconcile.ts';
import { listSizeBlockedResources } from '../src/services/size-blocked.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  buildQqUserReplyTemplate,
  resetQqLlmForTests,
  validateComposedReply,
  type QqReplyFacts,
} from '../src/services/qq/llm.ts';
import { resetTitleTranslationCacheForTests } from '../src/services/qq/translate.ts';
import { drainQqQueueForTests, enqueueIncomingMessage } from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { createTestApp, makeMp4, seedTelegramFixtures, type TestApp } from '../src/testing/harness.ts';

const TITLE = '后会友期';
const PASSWORD = 'test-password-123';
const AIR_DATE = '2026-11-05';

/** 真实 2026-11-05 上/下 两条消息。 */
const DATE_MESSAGES = [
  {
    messageKey: 'd-up',
    text: '《后会友期》20261105期上 #4K #后会友期 #综艺',
    fileName: '后2026_11_05_第4期（上）_4K_seg1.mp4',
  },
  {
    messageKey: 'd-down',
    text: '《后会友期》20261105期下 #4K #后会友期 #综艺',
    fileName: '后2026_11_05_第4期（下）_4K_seg1.mp4',
  },
];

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

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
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

async function createSchedulerScene(
  messages: Array<{ messageKey: string; text: string; fileName: string }>,
  options: { initialized?: boolean } = {},
): Promise<SchedulerScene> {
  const t = await createTestApp({
    initialized: options.initialized === true,
    telegramReady: true,
  });
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: 'schedule-d', title: '综艺日期频道', username: '@schedule-d' }],
    messages: {
      'schedule-d': messages.map((item) => ({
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
  const sourceId = insertSource('schedule-d', '综艺日期频道');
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

function dramaVarietyFormat(dramaId: number): string | null {
  const row = get<{ variety_format: string | null }>(
    'SELECT variety_format FROM dramas WHERE id = ?',
    dramaId,
  );
  return row?.variety_format ?? null;
}

/**
 * 停在 `needs_review` 的候选（扫描没判过 `matched`，所以 `variety_format`
 * 一直是 NULL）。用来验证「网页人工确认」这条回写路径。
 */
function insertNeedsReviewCandidate(
  subscriptionId: number,
  dramaId: number,
  sourceId: number,
  spec: { episode?: number; airDate?: string; part?: number },
): number {
  const now = nowIso();
  const key = `nc-${dramaId}-${spec.episode ?? spec.airDate ?? 'x'}-${spec.part ?? 'w'}`;
  const result = getDb()
    .prepare(
      `INSERT INTO candidates (
         subscription_id, source_id, drama_id, message_key, message_link, raw_text,
         quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
         season_number, episode_number, air_date, part, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, '1080p', 1024, ?, ?, 'needs_review', '待人工确认', 'needs_review',
               1, ?, ?, ?, ?, ?)`,
    )
    .run(
      subscriptionId,
      sourceId,
      dramaId,
      key,
      `待人工确认 ${key}`,
      `${key}-att`,
      `${key}.mp4`,
      spec.episode ?? null,
      spec.airDate ?? null,
      spec.part ?? null,
      now,
      now,
    );
  return Number(result.lastInsertRowid);
}

interface TaskTargetRow {
  id: number;
  state: string;
  idempotency_key: string;
  target_path: string;
  episode_number: number;
}

function taskRows(): TaskTargetRow[] {
  return all<TaskTargetRow>(
    `SELECT t.id, t.state, t.idempotency_key, t.target_path,
            e.episode_number AS episode_number
       FROM download_tasks t
       JOIN episodes e ON e.id = t.episode_id
      ORDER BY t.id ASC`,
  );
}

/* ------------------------------------------------------------------ */
/* 1. ingest + tasks + naming + idempotency                           */
/* ------------------------------------------------------------------ */

test('日期调度：20261105 上/下 分别入库、建任务、命名，重扫幂等', async () => {
  const scene = await createSchedulerScene(DATE_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );

    assert.equal(outcome.mediaType, 'variety');
    assert.equal(outcome.tasksCreated, 2, JSON.stringify(outcome));
    assert.equal(dramaVarietyFormat(dramaId), 'date', '首个 matched 日期候选应 CAS 写入 date');

    const candidates = all<{
      air_date: string | null;
      part: number | null;
      season_number: number | null;
      episode_number: number | null;
      parsed_episode: number | null;
      verdict: string;
    }>(
      `SELECT air_date, part, season_number, episode_number, parsed_episode, verdict
         FROM candidates ORDER BY part ASC`,
    );
    assert.equal(candidates.length, 2);
    assert.deepEqual(
      candidates.map((row) => [row.air_date, row.part, row.season_number, row.episode_number]),
      [
        [AIR_DATE, 1, 1, dateEpisodeKey(AIR_DATE, 1)],
        [AIR_DATE, 2, 1, dateEpisodeKey(AIR_DATE, 2)],
      ],
    );
    assert.deepEqual(
      candidates.map((row) => row.parsed_episode),
      [null, null],
      '日期身份不把期号当集号',
    );
    assert.deepEqual(
      candidates.map((row) => row.verdict),
      ['matched', 'matched'],
    );

    const tasks = taskRows();
    assert.equal(tasks.length, 2);
    assert.deepEqual(
      tasks.map((row) => row.target_path),
      [
        `${TITLE} (2026)/Season 01/${AIR_DATE} 上 - 2160p.mp4`,
        `${TITLE} (2026)/Season 01/${AIR_DATE} 下 - 2160p.mp4`,
      ],
    );
    assert.deepEqual(tasks.map((row) => row.idempotency_key), [
      `subscription:${subscriptionId}:date:${AIR_DATE}:1`,
      `subscription:${subscriptionId}:date:${AIR_DATE}:2`,
    ]);

    // 幂等重扫：不新建任务，也不把日期任务当成「未播出」取消。
    const rescanned = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(rescanned.tasksCreated, 0);
    assert.equal(taskRows().length, 2, '重扫不得重复建任务');
    assert.deepEqual(
      taskRows().map((row) => row.state),
      ['queued', 'queued'],
      '日期模式没有已播边界，自动任务不得被取消',
    );

    // 期号与日期都存在的资源：期号只作审计，不成为身份。
    assert.equal(
      count(
        `SELECT COUNT(*) AS n FROM candidates
          WHERE episode_number IN (?, ?) AND air_date = ?`,
        dateEpisodeKey(AIR_DATE, 1),
        dateEpisodeKey(AIR_DATE, 2),
        AIR_DATE,
      ),
      2,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. coverage                                                        */
/* ------------------------------------------------------------------ */

test('日期覆盖：mode=date，observed/missing/downloadable/archived 标签正确', async () => {
  const scene = await createSchedulerScene(DATE_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );

    const upLabel = formatAirDateLabel(AIR_DATE, 1);
    const downLabel = formatAirDateLabel(AIR_DATE, 2);
    let coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.mode, 'date');
    assert.equal(coverage.mediaType, 'variety');
    assert.equal(coverage.special, null);
    assert.deepEqual(coverage.observedDates, [upLabel, downLabel]);
    assert.deepEqual(coverage.missingDates, [upLabel, downLabel]);
    assert.deepEqual(coverage.downloadableMissingDates, [upLabel, downLabel]);
    assert.deepEqual(coverage.archivedDates, []);
    assert.equal(coverage.have, 0);
    assert.equal(coverage.total, 2);
    assert.equal(coverage.totalKnown, true);
    assert.equal(coverage.missingTotal, 2);
    assert.equal(coverage.downloadableMissingCount, 2);
    assert.equal(coverage.unlocatedMissingCount, 0);
    assert.equal(coverage.knownAiredEpisode, 0);
    assert.equal(coverage.observedMaxEpisode, 0);
    assert.equal(coverage.crossObservedMaxEpisode, 0);
    assert.equal(coverage.completedAutoDetected, false);
    assert.equal(coverage.airedBoundarySource, 'observed');
    assert.deepEqual(coverage.upcoming, []);
    assert.deepEqual(coverage.airedMissing, []);
    // 兼容 subscription_missing / 旧客户端的合成 refs。
    assert.deepEqual(
      coverage.missingEpisodes.map((ref) => [ref.season, ref.episode, ref.airDate, ref.part]),
      [
        [1, dateEpisodeKey(AIR_DATE, 1), AIR_DATE, 1],
        [1, dateEpisodeKey(AIR_DATE, 2), AIR_DATE, 2],
      ],
    );

    // 上 期入库：archivedDates 出现该标签，missing 只剩 下。
    const upEpisode = get<{ id: number }>(
      'SELECT id FROM episodes WHERE drama_id = ? AND episode_number = ?',
      dramaId,
      dateEpisodeKey(AIR_DATE, 1),
    );
    assert.ok(upEpisode, '任务应创建 episodes 行');
    const stamp = nowIso();
    getDb()
      .prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
            verify_state, archived_at, created_at)
         VALUES (?, ?, NULL, '2160p', ?, 1, 'sha', 'verified', ?, ?)`,
      )
      .run(dramaId, upEpisode.id, `media/${dramaId}-date-up.mp4`, stamp, stamp);

    coverage = computeDramaCoverage(dramaId);
    assert.deepEqual(coverage.archivedDates, [upLabel]);
    assert.deepEqual(coverage.missingDates, [downLabel]);
    assert.deepEqual(coverage.downloadableMissingDates, [downLabel]);
    assert.equal(coverage.have, 1);
    assert.equal(coverage.total, 2);
    assert.equal(coverage.missingTotal, 1);

    // 重算把合成 refs 写入 subscription_missing（列表进度仍可计数）。
    const recomputed = recomputeCoverage(dramaId);
    assert.equal(recomputed.coverage.mode, 'date');
    assert.deepEqual(subscriptionMissing(subscriptionId), [
      { season: 1, episode: dateEpisodeKey(AIR_DATE, 2) },
    ]);
    const progress = listDramas().find((drama) => drama.id === dramaId)?.progress;
    assert.equal(progress?.missing, 1);
    assert.equal(progress?.have, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. API: episodes/candidates/coverage/confirm/sizeBlocked            */
/* ------------------------------------------------------------------ */

test('日期 API：episodes/candidates/coverage 字段、confirm 日期候选、sizeBlocked', async () => {
  const scene = await createSchedulerScene(DATE_MESSAGES, { initialized: true });
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    const login = await scene.t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const episodesResponse = await scene.t.client.get(`/api/dramas/${dramaId}/episodes`);
    assert.equal(episodesResponse.status, 200, JSON.stringify(episodesResponse.body));
    const episodes = (episodesResponse.body as { episodes: EpisodeDTO[] }).episodes;
    assert.equal(episodes.length, 2);
    assert.deepEqual(
      episodes.map((episode) => [episode.season, episode.episode, episode.airDate, episode.part]),
      [
        [1, dateEpisodeKey(AIR_DATE, 1), AIR_DATE, 1],
        [1, dateEpisodeKey(AIR_DATE, 2), AIR_DATE, 2],
      ],
    );

    const candidatesResponse = await scene.t.client.get(`/api/dramas/${dramaId}/candidates`);
    assert.equal(candidatesResponse.status, 200, JSON.stringify(candidatesResponse.body));
    const candidates = (candidatesResponse.body as { candidates: CandidateDTO[] }).candidates;
    assert.equal(candidates.length, 2);
    assert.deepEqual(
      candidates.map((candidate) => [candidate.airDate, candidate.part, candidate.seasonNumber]),
      [
        [AIR_DATE, 1, 1],
        [AIR_DATE, 2, 1],
      ],
    );

    const detailResponse = await scene.t.client.get(`/api/dramas/${dramaId}`);
    assert.equal(detailResponse.status, 200, JSON.stringify(detailResponse.body));
    const detail = detailResponse.body as {
      varietyFormat: string | null;
      coverage: CoverageDTO;
    };
    assert.equal(detail.varietyFormat, 'date');
    assert.equal(detail.coverage.mode, 'date');
    assert.equal(detail.coverage.observedDates.length, 2);
    assert.equal(detail.coverage.missingDates.length, 2);

    // 列表卡片也需要 varietyFormat（追剧库用「期」/「集」文案）。
    const listResponse = await scene.t.client.get('/api/dramas');
    assert.equal(listResponse.status, 200, JSON.stringify(listResponse.body));
    const listed = (
      listResponse.body as { dramas: Array<{ id: number; varietyFormat: string | null }> }
    ).dramas.find((item) => item.id === dramaId);
    assert.equal(listed?.varietyFormat, 'date');

    // 只给日期（或完全省略，从候选读取）即可确认日期候选。
    const upCandidate = candidates.find((candidate) => candidate.part === 1);
    const downCandidate = candidates.find((candidate) => candidate.part === 2);
    assert.ok(upCandidate && downCandidate);
    const confirmedDown = await scene.t.client.post(
      `/api/candidates/${downCandidate.id}/confirm`,
      { airDate: AIR_DATE, part: 2 },
    );
    assert.equal(confirmedDown.status, 200, JSON.stringify(confirmedDown.body));
    const downEpisode = (confirmedDown.body as { episode: EpisodeDTO }).episode;
    assert.equal(downEpisode.airDate, AIR_DATE);
    assert.equal(downEpisode.part, 2);
    assert.equal(downEpisode.episode, dateEpisodeKey(AIR_DATE, 2));
    assert.equal(
      (confirmedDown.body as { candidate: CandidateDTO }).candidate.reviewState,
      'confirmed',
    );

    const confirmedUp = await scene.t.client.post(
      `/api/candidates/${upCandidate.id}/confirm`,
      {},
    );
    assert.equal(confirmedUp.status, 200, JSON.stringify(confirmedUp.body));
    const upEpisode = (confirmedUp.body as { episode: EpisodeDTO }).episode;
    assert.equal(upEpisode.airDate, AIR_DATE, '空请求体应从候选取日期');
    assert.equal(upEpisode.part, 1);

    // sizeBlocked：低于体积下限的日期资源仍按合成 episode 提供，并回传日期。
    // 先结束已有任务，救援列表只跳过「已入库 / 有进行中任务」的单元。
    getDb().prepare("UPDATE download_tasks SET state = 'cancelled'").run();
    updateSettings({ minDownloadSizeMb: 2 });
    const blocked = listSizeBlockedResources({
      dramaId,
      subscriptionId,
      airedBoundary: 0,
      boundarySource: 'observed',
    });
    assert.equal(blocked.length, 2, JSON.stringify(blocked));
    assert.deepEqual(
      blocked.map((item) => [item.mediaType, item.airDate, item.part, item.season, item.episode]),
      [
        ['variety', AIR_DATE, 1, 1, dateEpisodeKey(AIR_DATE, 1)],
        ['variety', AIR_DATE, 2, 1, dateEpisodeKey(AIR_DATE, 2)],
      ],
    );
    const scanResponse = await scene.t.client.post(`/api/dramas/${dramaId}/scan`, {
      queueMissing: false,
    });
    assert.equal(scanResponse.status, 200, JSON.stringify(scanResponse.body));
    const sizeBlocked = (scanResponse.body as { sizeBlocked: Array<Record<string, unknown>> })
      .sizeBlocked;
    assert.equal(sizeBlocked.length, 2, JSON.stringify(sizeBlocked));
    assert.deepEqual(
      sizeBlocked.map((item) => [item.airDate, item.part]),
      [
        [AIR_DATE, 1],
        [AIR_DATE, 2],
      ],
    );
  } finally {
    await scene.close();
  }
});

/**
 * 残风险 D 收口：候选全停在 `needs_review` 时 `scan-run` 的 CAS 从不触发，
 * 网页确认日期候选必须在同一事务里回写 `dramas.variety_format = 'date'`
 * （条件 `variety_format IS NULL`），否则覆盖计算永远掉回集模式、把
 * `202612032` 当集号。非 date 分支不触碰该列，已定的 `'episode'` 不被覆盖。
 */
test('确认候选回写 variety_format：date 候选 NULL→date，已定 episode 不被覆盖', async () => {
  const scene = await createSchedulerScene([], { initialized: true });
  try {
    const login = await scene.t.client.login('admin', PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));

    // 1) 日期候选：确认前 vf 仍是 NULL，确认后回写为 date。
    const dated = scene.addVarietyDrama('待确认日期综艺');
    assert.equal(dramaVarietyFormat(dated.dramaId), null);
    const dateCandidateId = insertNeedsReviewCandidate(
      dated.subscriptionId,
      dated.dramaId,
      scene.sourceId,
      { airDate: '2026-12-03', part: 2 },
    );
    const confirmedDate = await scene.t.client.post(
      `/api/candidates/${dateCandidateId}/confirm`,
      {},
    );
    assert.equal(confirmedDate.status, 200, JSON.stringify(confirmedDate.body));
    const dateEpisode = (confirmedDate.body as { episode: EpisodeDTO }).episode;
    assert.equal(dateEpisode.episode, dateEpisodeKey('2026-12-03', 2));
    assert.equal(dramaVarietyFormat(dated.dramaId), 'date', '确认日期候选应回写 date');

    // 2) 已定为 episode 的剧：确认普通集号候选后仍是 episode（非 date 分支不写列）。
    const episodic = scene.addVarietyDrama('集号综艺');
    getDb()
      .prepare("UPDATE dramas SET variety_format = 'episode' WHERE id = ?")
      .run(episodic.dramaId);
    const episodeCandidateId = insertNeedsReviewCandidate(
      episodic.subscriptionId,
      episodic.dramaId,
      scene.sourceId,
      { episode: 5 },
    );
    const confirmedEpisode = await scene.t.client.post(
      `/api/candidates/${episodeCandidateId}/confirm`,
      { episode: 5 },
    );
    assert.equal(confirmedEpisode.status, 200, JSON.stringify(confirmedEpisode.body));
    assert.equal(dramaVarietyFormat(episodic.dramaId), 'episode');

    // 3) CAS：即使之后再确认日期候选，也不覆盖已定的 episode。
    const lateDateCandidateId = insertNeedsReviewCandidate(
      episodic.subscriptionId,
      episodic.dramaId,
      scene.sourceId,
      { airDate: '2026-12-04', part: 1 },
    );
    const confirmedLate = await scene.t.client.post(
      `/api/candidates/${lateDateCandidateId}/confirm`,
      {},
    );
    assert.equal(confirmedLate.status, 200, JSON.stringify(confirmedLate.body));
    assert.equal(dramaVarietyFormat(episodic.dramaId), 'episode', 'CAS 不得覆盖已定格式');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. regressions: episode format, movie, tv                          */
/* ------------------------------------------------------------------ */

test('回归：无日期纯期号 → mode=episode；movie/tv 覆盖语义不变', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 'e-1', text: '后会友期 第1期 1080p', fileName: '第1期.mp4' },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(dramaVarietyFormat(dramaId), 'episode');
    const coverage = computeDramaCoverage(dramaId);
    assert.equal(coverage.mode, 'episode');
    assert.deepEqual(coverage.missingDates, []);
    assert.deepEqual(coverage.downloadableMissingDates, []);
    assert.deepEqual(coverage.observedDates, []);
    assert.deepEqual(coverage.archivedDates, []);
    const episode = all<{ episode_number: number; air_date: string | null }>(
      'SELECT episode_number, air_date FROM episodes WHERE drama_id = ?',
      dramaId,
    ).map((row) => [row.episode_number, row.air_date]);
    assert.deepEqual(episode, [[1, null]]);

    // movie：单资源语义不变，不进入日期模式。
    const now = nowIso();
    const movieId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, status, media_type, created_at, updated_at)
           VALUES ('空枪', 'watching', 'movie', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const movieCoverage = computeCoverage({ dramaId: movieId, totalEpisodes: null, startEpisode: 1 });
    assert.equal(movieCoverage.special, 'movie');
    assert.equal(movieCoverage.mode, 'episode');
    assert.deepEqual(movieCoverage.missingDates, []);

    // tv：普通集覆盖语义不变。
    const tvId = Number(
      getDb()
        .prepare(
          `INSERT INTO dramas (title, total_episodes, status, media_type, created_at, updated_at)
           VALUES ('繁花', 10, 'watching', 'tv', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const tvCoverage = computeCoverage({
      dramaId: tvId,
      totalEpisodes: 10,
      startEpisode: 1,
      airedBoundary: 2,
    });
    assert.equal(tvCoverage.mode, 'episode');
    assert.equal(tvCoverage.missingTotal, 2);
    assert.deepEqual(
      tvCoverage.missingEpisodes.map((ref) => ref.episode),
      [1, 2],
    );
    assert.deepEqual(tvCoverage.observedDates, []);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4b. regression: TV file names may contain dates                     */
/* ------------------------------------------------------------------ */

test('回归：TV 剧文件名带日期仍按集处理，不被日期合成键吞并', async () => {
  const scene = await createSchedulerScene([
    { messageKey: 't-5', text: '某剧 第5集 2160p', fileName: '某剧.2026.10.24.第5集.2160p.mp4' },
    { messageKey: 't-6', text: '某剧 第6集 2160p', fileName: '某剧.2026.10.24.第6集.2160p.mp4' },
  ]);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama('某剧', 'tv', null);
    const outcome = await withoutInitialCatchup(() =>
      scanSubscriptionNow(subscriptionId, { queueMissing: true, fromLatest: true }),
    );
    assert.equal(outcome.tasksCreated, 2, JSON.stringify(outcome));

    const candidates = all<{
      episode_number: number | null;
      air_date: string | null;
      part: number | null;
    }>('SELECT episode_number, air_date, part FROM candidates ORDER BY episode_number ASC');
    assert.deepEqual(
      candidates.map((row) => [row.episode_number, row.air_date, row.part]),
      [
        [5, null, null],
        [6, null, null],
      ],
      'tv 候选不得写入 air_date/part',
    );

    const tasks = taskRows();
    assert.equal(tasks.length, 2, '同一天的第 5、6 集必须是两个任务');
    assert.deepEqual(tasks.map((row) => row.target_path), [
      '某剧/Season 01/S01E05 - 2160p.mp4',
      '某剧/Season 01/S01E06 - 2160p.mp4',
    ]);
    assert.deepEqual(tasks.map((row) => row.idempotency_key), [
      `subscription:${subscriptionId}:episode:1x5`,
      `subscription:${subscriptionId}:episode:1x6`,
    ]);
    assert.equal(dramaVarietyFormat(dramaId), null, 'tv 不写 variety_format');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4c. daily reconcile: date units are gaps, not skipped              */
/* ------------------------------------------------------------------ */

test('日期对账：日期型综艺的日期单元记录缺口并建任务（不再被 episode===null 跳过）', async () => {
  const scene = await createSchedulerScene(DATE_MESSAGES);
  try {
    const { dramaId, subscriptionId } = scene.addVarietyDrama();
    // Fixtures are posted at 2026-10-20T12:00Z; reconcile's window is measured
    // from the newest message, so any `now` on the same day works.
    const now = new Date('2026-10-20T13:00:00.000Z');
    const first = await maybeRunDailyReconcile({ now, lookbackDays: 7, force: true });
    assert.equal(first.skipped, false);
    assert.equal(first.gaps, 2, JSON.stringify(first));
    assert.equal(first.tasksCreated, 2, JSON.stringify(first));

    // Each date unit gets season 1 + the synthetic episode number.
    const episodes = all<{ season: number; episode: number; air_date: string | null; part: number | null }>(
      `SELECT season_number AS season, episode_number AS episode, air_date, part
         FROM episodes WHERE drama_id = ? ORDER BY episode_number ASC`,
      dramaId,
    );
    assert.deepEqual(
      episodes.map((row) => [row.season, row.episode, row.air_date, row.part]),
      [
        [1, dateEpisodeKey(AIR_DATE, 1), AIR_DATE, 1],
        [1, dateEpisodeKey(AIR_DATE, 2), AIR_DATE, 2],
      ],
    );

    // Date identity reaches the task key (same shape as the scan path).
    assert.deepEqual(
      all<{ idempotency_key: string }>(
        'SELECT idempotency_key FROM download_tasks WHERE drama_id = ? ORDER BY id ASC',
        dramaId,
      ).map((row) => row.idempotency_key),
      [
        `subscription:${subscriptionId}:date:${AIR_DATE}:1`,
        `subscription:${subscriptionId}:date:${AIR_DATE}:2`,
      ],
    );

    // Gap events carry the synthetic episode number instead of being skipped.
    const gaps = all<{ data_json: string }>(
      "SELECT data_json FROM events WHERE category = 'reconcile.gap_found' ORDER BY id ASC",
    );
    assert.equal(gaps.length, 2);
    assert.deepEqual(
      gaps.map((row) => {
        const data = JSON.parse(row.data_json) as { season: number; episode: number };
        return [data.season, data.episode];
      }),
      [
        [1, dateEpisodeKey(AIR_DATE, 1)],
        [1, dateEpisodeKey(AIR_DATE, 2)],
      ],
    );

    // Second run: the live tasks own the units, so no new gap/task.
    const second = await maybeRunDailyReconcile({
      now: new Date(now.getTime() + 3600_000),
      lookbackDays: 7,
      force: true,
    });
    assert.equal(second.gaps, 0, JSON.stringify(second));
    assert.equal(second.tasksCreated, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 2);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. QQ: date wording, never 第N集                                    */
/* ------------------------------------------------------------------ */

function dateFacts(overrides: Partial<QqReplyFacts> = {}): QqReplyFacts {
  return {
    title: TITLE,
    mediaType: 'variety',
    archivedCount: 1,
    totalKnown: true,
    missingTotal: 2,
    downloadableMissing: 2,
    quality: '2160p',
    latestTask: null,
    actionTaken: 'started',
    dateMode: true,
    dates: [formatAirDateLabel(AIR_DATE, 1), formatAirDateLabel(AIR_DATE, 2)],
    ...overrides,
  };
}

test('QQ：日期模式回复用「期」与日期，不出现「第N集」', () => {
  const started = buildQqUserReplyTemplate(dateFacts({ actionTaken: 'started' }));
  assert.match(started, new RegExp(`${AIR_DATE} 上`));
  assert.match(started, new RegExp(`${AIR_DATE} 下`));
  assert.match(started, /期/);
  assert.doesNotMatch(started, /第\s*\d+\s*集/);

  const catchingUp = buildQqUserReplyTemplate(dateFacts({ actionTaken: 'catching_up' }));
  assert.match(catchingUp, /回补更早的期数/);
  assert.doesNotMatch(catchingUp, /集数/);

  // 非日期回归：行为不变。
  const plain = buildQqUserReplyTemplate(
    dateFacts({ dateMode: false, dates: undefined, actionTaken: 'catching_up' }),
  );
  assert.match(plain, /回补更早的集数/);

  // 校验器拒绝「第N集」的日期模式文案。
  assert.equal(
    validateComposedReply(`《${TITLE}》已经把第 1 集下载好了。`, dateFacts({ actionTaken: 'started' })),
    null,
  );
  const valid = `《${TITLE}》已经把 ${AIR_DATE} 上 这一期下载好了。`;
  assert.equal(validateComposedReply(valid, dateFacts({ actionTaken: 'already_done' })), valid);
});

/* -------------------- QQ workflow: 想看 → date tasks + reply -------------------- */

interface SentMessage {
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
}

function createFakeTransport(): FakeTransport {
  const sent: SentMessage[] = [];
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    async start() {
      /* fake */
    },
    async stop() {
      /* fake */
    },
    status() {
      return status;
    },
    onMessage(_handler: QqMessageHandler) {
      return () => undefined;
    },
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push({ text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

test('QQ 工作流：想看日期型综艺 → 两个日期任务，回复用「期」无「第N集」', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  const fake = createFakeTransport();
  try {
    updateSettings({
      qqBotEnabled: true,
      qqBotGroupAllowlist: [],
      qqDefaultSourceId: null,
      qqDefaultQuality: '2160p',
      qqLlmEnabled: false,
      minDownloadSizeMb: 0,
    });
    setQqTransportForTests(fake);
    await seedTelegramFixtures(t.dataDir, {
      channels: [{ channelKey: 'qq-d', title: '综艺日期频道', username: '@qq-d' }],
      messages: {
        'qq-d': DATE_MESSAGES.map((item) => ({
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
    insertSource('qq-d', '综艺日期频道');

    const incoming: QqIncomingMessage = {
      provider: 'official',
      groupOpenId: 'group-date',
      memberOpenId: 'member-1',
      memberRole: 'member',
      messageId: 'qq-date-1',
      text: `想看 ${TITLE}`,
      receivedAt: nowIso(),
      raw: {},
    };
    const result = await enqueueIncomingMessage(incoming);
    await drainQqQueueForTests();
    const commandState = get<{ state: string | null }>(
      'SELECT state FROM qq_commands WHERE id = ?',
      result.commandId,
    );
    assert.equal(commandState?.state, 'done', JSON.stringify({ result, commandState }));
    const drama = listDramas().find((item) => item.title === TITLE);
    assert.ok(drama, '应创建剧集');
    assert.equal(dramaVarietyFormat(drama.id), 'date');
    assert.equal(taskRows().length, 2, '上下两期应各自建任务');

    const replyText = fake.sent.map((item) => item.text).join('\n');
    assert.match(replyText, new RegExp(`${AIR_DATE} 上`));
    assert.match(replyText, new RegExp(`${AIR_DATE} 下`));
    assert.match(replyText, /期/);
    assert.doesNotMatch(replyText, /第\s*\d+\s*集/);
  } finally {
    resetQqTransportForTests();
    resetQqLlmForTests();
    resetTitleTranslationCacheForTests();
    await t.close();
  }
});
