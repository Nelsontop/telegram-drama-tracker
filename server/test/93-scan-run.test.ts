/**
 * Slice arch-S3 — the `scan-run` interface.
 *
 * `services/scan-run.ts` owns *one* subscription scan end to end. These tests
 * pin the interface the scheduler consumes:
 *
 *  - the three expected refusals are typed skips (`no_source` / `no_drama` /
 *    `adapter_offline`) instead of one indistinguishable exception;
 *  - a successful scan answers `scanned` with `matched`/`ingested`/`queued`/
 *    `coverage` that are the DB facts, not a second bookkeeping;
 *  - `onlyIfDue` answers `not_due` while a manual scan ignores the schedule (the
 *    cooldown-skip semantics of the manual entry point);
 *  - a real scan advances the cursor exactly as `scan-plan`'s pure settlement
 *    says it should (complement to `test/83-scan-plan.test.ts`);
 *  - the scheduled tick and the manual entry point observe the *same*
 *    `ScanOutcome`: their counters are that outcome, not a re-projection.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords, subscriptionMissing } from '../src/services/catalog.ts';
import { cursorState, planScan, settleScan } from '../src/services/scan-plan.ts';
import { runScan, type ScanOutcome } from '../src/services/scan-run.ts';
import {
  scanSubscriptionNow,
  tickScheduler,
  type SchedulerTickResult,
} from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type MockMessageSpec,
  type TestApp,
} from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ helpers */

const CHANNEL_KEY = 'scan-run-channel';

interface ChannelSpec {
  key: string;
  title: string;
  messages: MockMessageSpec[];
}

interface DramaSpec {
  title: string;
  totalEpisodes?: number | null;
  include?: string[];
  nextRunAt?: string | null;
  enabled?: boolean;
  /** Channel whose source the subscription binds to (default: the first one). */
  channelKey?: string;
}

interface ScanScene {
  t: TestApp;
  sourceId: number;
  addDrama(spec: DramaSpec): { dramaId: number; subscriptionId: number };
  close(): Promise<void>;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, ?, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, `@${channelKey}`, now, now);
  return Number(result.lastInsertRowid);
}

function insertDramaRow(title: string, totalEpisodes: number | null): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
         VALUES (?, 2026, ?, 'watching', ?, ?)`,
      )
      .run(title, totalEpisodes, now, now).lastInsertRowid,
  );
}

function insertSubscriptionRow(
  dramaId: number,
  sourceId: number,
  nextRunAt: string | null,
  enabled = 1,
): number {
  const now = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
            created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', ?, 1, NULL, ?, ?, ?)`,
      )
      .run(dramaId, sourceId, enabled, nextRunAt, now, now).lastInsertRowid,
  );
}

/**
 * A row whose reference does not exist is the only way those two refusals can
 * happen (the schema cascades on delete), so the insert runs with the FK guard
 * off — the dangling row *is* the fixture.
 */
function insertWithDanglingRef(insert: () => number): number {
  const db = getDb();
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    return insert();
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** `count` episodes of `title`, one attachment each, unique per channel tag. */
function episodeMessages(count: number, title = '扫描剧', tag = 'a'): MockMessageSpec[] {
  return Array.from({ length: count }, (_unused, index) => {
    const episode = index + 1;
    return {
      messageKey: `${900000 + episode}`,
      text: `${title} 第${episode}集 1080p`,
      attachments: [
        {
          attachmentKey: `${tag}-att-${episode}`,
          fileName: `${tag}-ep${String(episode).padStart(2, '0')}.mp4`,
          content: makeMp4({ episode, paddingBytes: 2048 }),
        },
      ],
    };
  });
}

async function createScene(
  options: { channels?: ChannelSpec[]; telegramReady?: boolean } = {},
): Promise<ScanScene> {
  const channels = options.channels ?? [{ key: CHANNEL_KEY, title: '扫描频道', messages: [] }];
  const t = await createTestApp({ telegramReady: options.telegramReady ?? true });
  // The synthetic MP4 fixtures are a few KB; the production floor would classify
  // every one of them as too small and nothing could match.
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, {
    channels: channels.map((channel) => ({
      channelKey: channel.key,
      title: channel.title,
      username: `@${channel.key}`,
      accessible: true,
    })),
    messages: Object.fromEntries(channels.map((channel) => [channel.key, channel.messages])),
  });
  const sourceIds = new Map(
    channels.map((channel) => [channel.key, insertSource(channel.key, channel.title)]),
  );
  const defaultChannel = channels[0] as ChannelSpec;
  const defaultSourceId = sourceIds.get(defaultChannel.key) as number;
  return {
    t,
    sourceId: defaultSourceId,
    addDrama: (spec) => {
      const sourceId = sourceIds.get(spec.channelKey ?? defaultChannel.key);
      assert.ok(sourceId !== undefined, `unknown channel ${spec.channelKey}`);
      const dramaId = insertDramaRow(spec.title, spec.totalEpisodes ?? null);
      const subscriptionId = insertSubscriptionRow(
        dramaId,
        sourceId,
        spec.nextRunAt ?? null,
        spec.enabled === false ? 0 : 1,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', spec.include ?? []);
      replaceSubscriptionKeywords(subscriptionId, 'exclude', []);
      return { dramaId, subscriptionId };
    },
    close: () => t.close(),
  };
}

/** The scanned branch of an outcome, with a readable failure otherwise. */
function scanned(outcome: ScanOutcome): Extract<ScanOutcome, { status: 'scanned' }> {
  if (outcome.status !== 'scanned') {
    assert.fail(`expected a scanned outcome, got ${JSON.stringify(outcome)}`);
  }
  return outcome;
}

/* --------------------------------------------------------- typed refusals */

test('93: 订阅来源不存在 → skipped/no_source（不再是一句异常）', async () => {
  const scene = await createScene();
  try {
    const dramaId = insertDramaRow('无来源剧', 1);
    const subscriptionId = insertWithDanglingRef(() =>
      insertSubscriptionRow(dramaId, 987_654, null),
    );

    const outcome = await runScan({ subscriptionId, hooks: {} });
    assert.equal(outcome.status, 'skipped');
    assert.equal(outcome.status === 'skipped' ? outcome.reason : null, 'no_source');
    assert.equal(
      outcome.status === 'skipped' ? outcome.detail : null,
      '订阅来源不存在',
      'the historical message stays available as detail',
    );
    // Nothing was scanned, so the schedule is untouched.
    const row = getDb()
      .prepare('SELECT last_scan_at FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as { last_scan_at: string | null };
    assert.equal(row.last_scan_at, null);
  } finally {
    await scene.close();
  }
});

test('93: 订阅剧集不存在 → skipped/no_drama', async () => {
  const scene = await createScene();
  try {
    const subscriptionId = insertWithDanglingRef(() =>
      insertSubscriptionRow(987_654, scene.sourceId, null),
    );

    const outcome = await runScan({ subscriptionId, hooks: {} });
    assert.equal(outcome.status, 'skipped');
    assert.equal(outcome.status === 'skipped' ? outcome.reason : null, 'no_drama');
    assert.equal(outcome.status === 'skipped' ? outcome.detail : null, '订阅剧集不存在');
  } finally {
    await scene.close();
  }
});

test('93: adapter 未就绪 → skipped/adapter_offline（与来源/剧集缺失区分开）', async () => {
  const scene = await createScene({
    telegramReady: false,
    channels: [{ key: CHANNEL_KEY, title: '扫描频道', messages: episodeMessages(1) }],
  });
  try {
    const { subscriptionId } = scene.addDrama({ title: '扫描剧', totalEpisodes: 1 });

    const outcome = await runScan({ subscriptionId, hooks: {} });
    assert.equal(outcome.status, 'skipped');
    assert.equal(outcome.status === 'skipped' ? outcome.reason : null, 'adapter_offline');
    assert.match(outcome.status === 'skipped' ? (outcome.detail ?? '') : '', /尚未授权/);
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 0, 'an offline adapter scans nothing');
  } finally {
    await scene.close();
  }
});

test('93: 订阅规则不存在 → failed/subscription_missing（手动入口仍抛历史文案）', async () => {
  const scene = await createScene();
  try {
    const outcome = await runScan({ subscriptionId: 987_654, hooks: {} });
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.status === 'failed' ? outcome.reason : null, 'subscription_missing');
    assert.equal(outcome.status === 'failed' ? outcome.error : null, '订阅规则不存在');
    await assert.rejects(() => scanSubscriptionNow(987_654), /订阅规则不存在/);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------------------- success */

test('93: 成功扫描返回 scanned，matched/ingested/queued 与 DB 事实一致', async () => {
  const scene = await createScene({
    channels: [{ key: CHANNEL_KEY, title: '扫描频道', messages: episodeMessages(2) }],
  });
  try {
    const { dramaId, subscriptionId } = scene.addDrama({ title: '扫描剧', totalEpisodes: 2 });

    const outcome = scanned(await runScan({ subscriptionId, hooks: {} }));

    const matched = count(
      "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched'",
      subscriptionId,
    );
    const ingested = count(
      'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?',
      subscriptionId,
    );
    const queued = count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId);

    assert.equal(outcome.matched, matched, 'matched = matched candidate rows');
    assert.equal(outcome.ingested, ingested, 'ingested = candidate rows written');
    assert.equal(outcome.queued, queued, 'queued = task rows created');
    assert.equal(outcome.ingested, 2);
    assert.equal(outcome.queued, 2);
    assert.equal(outcome.mediaType, 'tv');
    assert.equal(outcome.coverage.missingTotal, 2, 'nothing archived yet: both episodes are gaps');
    assert.deepEqual(
      subscriptionMissing(subscriptionId),
      outcome.coverage.missing,
      'the persisted coverage view is the outcome coverage',
    );
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------------- cooldown */

test('93: onlyIfDue 未到期 → skipped/not_due；手动扫描跳过 cooldown 照常扫描', async () => {
  const scene = await createScene({
    channels: [{ key: CHANNEL_KEY, title: '扫描频道', messages: episodeMessages(1) }],
  });
  try {
    const now = new Date();
    const future = new Date(now.getTime() + 3600_000).toISOString();
    const { subscriptionId } = scene.addDrama({
      title: '扫描剧',
      totalEpisodes: 1,
      nextRunAt: future,
    });

    const skipped = await runScan({ subscriptionId, now, onlyIfDue: true, hooks: {} });
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.status === 'skipped' ? skipped.reason : null, 'not_due');
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?', subscriptionId),
      0,
      'not_due must not read the source',
    );

    // A manual scan is the user asking *now*: the schedule never blocks it.
    const manual = scanned(
      await runScan({ subscriptionId, now, onlyIfDue: true, manual: true, hooks: {} }),
    );
    assert.equal(manual.messages, 1);
    assert.equal(manual.ingested, 1);
    const row = getDb()
      .prepare('SELECT last_scan_at, next_run_at FROM subscriptions WHERE id = ?')
      .get(subscriptionId) as { last_scan_at: string | null; next_run_at: string | null };
    assert.ok(row.last_scan_at, 'the manual scan recorded itself');
    assert.equal(
      row.next_run_at,
      future,
      'a manual scan never moves the schedule (scan-plan manual hint)',
    );
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------------- cursor */

test('93: 一次 runScan 的游标推进与 scan-plan 的结算一致', async () => {
  // 60 messages > DEFAULT_SCAN_LIMIT (50): the head page has a next cursor, so
  // the first scan really advances the backfill side by one page.
  const scene = await createScene({
    channels: [{ key: CHANNEL_KEY, title: '扫描频道', messages: episodeMessages(60) }],
  });
  try {
    const { subscriptionId } = scene.addDrama({ title: '扫描剧', totalEpisodes: null });
    const before = cursorState(subscriptionId);
    assert.equal(before.exists, false, 'a fresh subscription has no cursor row yet');

    // What the pure half says this scan must do, computed before the scan runs.
    const plan = planScan({ id: subscriptionId }, { mode: 'manual', manual: true, cursor: before });
    assert.equal(plan.backfillDue, true);
    // A first-creation catch-up owns the budget: `INITIAL_CATCHUP_BATCH_PAGES`
    // (5) capped by the 100-page remaining budget.
    assert.equal(plan.backfillPages, 5);

    const outcome = scanned(await runScan({ subscriptionId, manual: true, hooks: {} }));

    // One backfill page was read (offset 50 of 60), which reaches the channel end.
    const expected = settleScan(plan, {
      channelEnd: false,
      backfillDone: true,
      backfillPagesScanned: 1,
    });
    const after = cursorState(subscriptionId);
    const stored = getDb()
      .prepare(
        `SELECT backfill_pages, backfill_done, initial_catchup_remaining
           FROM subscription_cursors WHERE subscription_id = ?`,
      )
      .get(subscriptionId) as {
      backfill_pages: number;
      backfill_done: number;
      initial_catchup_remaining: number;
    };

    assert.equal(stored.backfill_pages, plan.backfillPagesBefore + 1);
    assert.equal(stored.backfill_done, 1, 'the sweep reached the start of the channel');
    assert.equal(
      Number(stored.initial_catchup_remaining),
      expected.catchUpToPersist,
      'the stored catch-up budget is the pure settlement',
    );
    assert.equal(after.catchUpRemaining, expected.catchUpRemaining);
    assert.equal(outcome.initialCatchupRemaining, expected.catchUpRemaining);
    assert.equal(outcome.initialCatchupFinished, expected.catchUpFinished);
    assert.equal(outcome.messages, 60, 'head page + the backfill page');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------ one outcome shape */

test('93: tick 与手动扫描消费同一个 ScanOutcome（计数不再各自重投影）', async () => {
  // Cross-source reuse would copy an earlier drama's candidates into the next
  // one; this test is about the outcome shape (reuse is `test/58`).
  process.env.CROSS_SOURCE_INGEST = '0';
  // Each drama owns a channel/title: a second drama with the same title would
  // turn the messages into `needs_review` (ambiguous title) and share the media
  // target path of the first one.
  const scene = await createScene({
    channels: [
      { key: 'scheduled-ch', title: '扫描频道A', messages: episodeMessages(2, '排期剧', 'a') },
      { key: 'manual-ch', title: '扫描频道B', messages: episodeMessages(2, '手动剧', 'b') },
      { key: 'direct-ch', title: '扫描频道C', messages: episodeMessages(2, '直调剧', 'c') },
    ],
  });
  try {
    // 1. the scheduled tick
    const scheduled = scene.addDrama({
      title: '排期剧',
      totalEpisodes: 2,
      channelKey: 'scheduled-ch',
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });
    const tick: SchedulerTickResult = await tickScheduler();
    assert.equal(tick.due, 1);
    assert.equal(tick.errors, 0, JSON.stringify(tick));

    // 2. the manual entry point
    const manualDrama = scene.addDrama({
      title: '手动剧',
      totalEpisodes: 2,
      channelKey: 'manual-ch',
    });
    const manual = await scanSubscriptionNow(manualDrama.subscriptionId);

    // 3. the scan interface directly
    const directDrama = scene.addDrama({
      title: '直调剧',
      totalEpisodes: 2,
      channelKey: 'direct-ch',
    });
    const direct = scanned(
      await runScan({ subscriptionId: directDrama.subscriptionId, manual: true, hooks: {} }),
    );

    // The tick result and the manual result are both that one outcome.
    assert.deepEqual(
      { scanned: tick.scanned, ingested: tick.ingested, tasksCreated: tick.tasksCreated },
      { scanned: direct.messages, ingested: direct.ingested, tasksCreated: direct.queued },
    );
    assert.deepEqual(
      {
        scanned: manual.scanned,
        ingested: manual.ingested,
        matchedCandidates: manual.matchedCandidates,
        tasksCreated: manual.tasksCreated,
      },
      {
        scanned: direct.messages,
        ingested: direct.ingested,
        matchedCandidates: direct.matched,
        tasksCreated: direct.queued,
      },
    );
    // …and the outcome itself is the scanned branch with the contract counters.
    assert.equal(direct.status, 'scanned');
    assert.equal(typeof direct.matched, 'number');
    assert.equal(typeof direct.ingested, 'number');
    assert.equal(typeof direct.queued, 'number');
    assert.equal(typeof direct.coverage.missingTotal, 'number');
    assert.equal(tick.scanned, 2);
    assert.equal(tick.tasksCreated, 2);
  } finally {
    delete process.env.CROSS_SOURCE_INGEST;
    await scene.close();
  }
});
