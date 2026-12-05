/**
 * Slice arch-S3 — one scan's *order* is a value.
 *
 * `scanOnce` used to be ~300 lines of interleaved "collect facts / decide / write",
 * so the only way to reach its order was `createTestApp` plus an adapter stub.
 * It is now `collectScanFacts` (read-only) → `decideScan` (pure value) →
 * `applyScanDecisions` (the only writer), and the order itself is
 * `decisions.order`.
 *
 * Most of these tests need **no app**: they build a `ScanFacts` value and assert
 * what `decideScan` decides. Three ordering facts are pinned:
 *
 *  1. the completion sync lands *before* coverage and the missing set (a reused
 *     episode has to raise the aired boundary before gaps are computed);
 *  2. a running initial catch-up decides `create: false` — tasks are only queued
 *     by the finishing tick — while the retry/retire policy still runs;
 *  3. the movie branch never produces missing units (no `missing-units` step, an
 *     empty `subscription_missing`), and its task decision *honours*
 *     `queueMissing` instead of short-circuiting (S1 I4).
 *
 * The source-level assertions keep the structure honest: neither facts nor
 * decisions may write (O1), and no hand-written `queueMissing === false` early
 * return may come back (O3).
 *
 * Two S3b additions are negative cases and therefore *do* need a database:
 * the runtime order guard (`decisions.order` vs what the writer runs) and the
 * read-phase failure (a scan that throws before the writer may neither land nor
 * advance the cursor). Both are why the guard and the journal exist; without them
 * `test/93` stays green when the order or the cursor rule breaks (S3 acceptance
 * MUT4).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ScanRequest, WebAdapter } from '../src/adapters/types.ts';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { getAdapter, setAdapterForTests } from '../src/runtime.ts';
import { subscriptionMissing } from '../src/services/catalog.ts';
import type { DramaRow, SourceRow } from '../src/services/download.ts';
import { cursorState, type ScanPlan, type ScanSettlement } from '../src/services/scan-plan.ts';
import {
  SCAN_STEPS,
  applyScanDecisions,
  decideScan,
  runScan,
  type ScanApplied,
  type ScanDecisions,
  type ScanFacts,
  type ScanStep,
} from '../src/services/scan-run.ts';
import type { SubscriptionRow } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type MockMessageSpec,
} from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ fixtures */

const NOW = new Date('2026-12-06T02:00:00.000Z');

/** A settled scan: manual, no catch-up, no backfill due (the common case). */
function plan(overrides: Partial<ScanPlan> = {}): ScanPlan {
  return {
    subscriptionId: 1,
    mode: 'manual',
    manual: true,
    headPages: 1,
    backfillDue: false,
    backfillPages: 0,
    backfillPagesBefore: 0,
    backfillCursor: null,
    backfillRestartsAtHead: false,
    backfillDone: true,
    catchUpActive: false,
    catchUpRemaining: 0,
    seedCatchUpPages: 100,
    seeded: false,
    isMovie: false,
    ...overrides,
  };
}

function settlement(overrides: Partial<ScanSettlement> = {}): ScanSettlement {
  return {
    catchUpRemaining: 0,
    catchUpFinished: false,
    catchUpCapReached: false,
    catchUpToPersist: null,
    catchUpPagesTotal: 0,
    catchUpContinues: false,
    nextRunHint: 'manual',
    ...overrides,
  };
}

function intent(overrides: Partial<ScanFacts['intent']> = {}): ScanFacts['intent'] {
  return {
    manual: true,
    queueMissing: true,
    fromLatest: false,
    seeded: false,
    seedCount: 0,
    seedSearchPages: null,
    ...overrides,
  };
}

function subscription(
  overrides: Partial<ScanFacts['subscription']> = {},
): ScanFacts['subscription'] {
  return {
    id: 1,
    kind: 'primary',
    allowSmallFiles: false,
    nextRunAt: null,
    intervalSeconds: 3600,
    ...overrides,
  };
}

function facts(overrides: Partial<ScanFacts> = {}): ScanFacts {
  return {
    now: NOW,
    intent: intent(),
    mediaType: 'tv',
    plan: plan(),
    settlement: settlement(),
    pages: 1,
    backfillPagesScanned: 0,
    messageCount: 1,
    messages: [],
    cursorWrites: [],
    catchUpContinueMs: 2000,
    subscription: subscription(),
    ...overrides,
  };
}

/** Position of a step, failing loudly when the order does not contain it. */
function stepIndex(decisions: ScanDecisions, step: ScanStep): number {
  const index = decisions.order.indexOf(step);
  assert.notEqual(index, -1, `order 里缺少 ${step}：${decisions.order.join(' → ')}`);
  return index;
}

/* ------------------------------------------------------------------- order */

test('123: 次序是值 —— 先 ingest、再跨源复用、再完结，最后才算缺集并建任务', () => {
  // A catch-up budget to persist, so the "tasks before the cursor" fact is
  // observable in the same order.
  const decisions = decideScan(
    facts({
      plan: plan({ catchUpActive: true }),
      settlement: settlement({ catchUpFinished: true, catchUpToPersist: 0, catchUpPagesTotal: 5 }),
    }),
  );

  assert.ok(
    stepIndex(decisions, 'ingest') < stepIndex(decisions, 'cross-refresh'),
    '先 ingest 再跨源复用：复用的行不能抢在本拍候选之前',
  );
  assert.ok(
    stepIndex(decisions, 'cross-refresh') < stepIndex(decisions, 'sync-aired-completion'),
    '跨源复用结果参与完结/边界推导（复用到的集要抬高已播边界）',
  );
  assert.ok(
    stepIndex(decisions, 'sync-aired-completion') < stepIndex(decisions, 'coverage'),
    '先 sync 完结 → 再算 coverage',
  );
  assert.ok(
    stepIndex(decisions, 'coverage') < stepIndex(decisions, 'missing-units'),
    '先有覆盖视图，再算可下 unit',
  );
  assert.ok(
    stepIndex(decisions, 'missing-units') < stepIndex(decisions, 'request-tasks'),
    '先有缺集再建任务',
  );
  assert.ok(
    stepIndex(decisions, 'request-tasks') < stepIndex(decisions, 'cursor-catchup'),
    '先建任务后写回补游标',
  );
  assert.ok(
    stepIndex(decisions, 'cursor-catchup') < stepIndex(decisions, 'scan-result'),
    '游标早于 last_scan_at / next_run_at',
  );
  assert.ok(
    stepIndex(decisions, 'scan-result') < stepIndex(decisions, 'missing-replace'),
    '先记 scans 结果再替换 subscription_missing',
  );
});

test('123: 没有回补预算要落库时，决策里就没有 cursor-catchup 这一步', () => {
  const decisions = decideScan(facts());
  assert.equal(decisions.cursorCatchUp, null);
  assert.equal(decisions.order.includes('cursor-catchup'), false);
  assert.deepEqual(decisions.cursorWrites, []);
});

test('123: 次序词表闭合 —— 每条 order 都来自 SCAN_STEPS 且不重复', () => {
  const cases = [
    decideScan(facts()),
    decideScan(facts({ mediaType: 'movie', plan: plan({ isMovie: true }) })),
    decideScan(
      facts({
        plan: plan({ catchUpActive: true }),
        settlement: settlement({ catchUpContinues: true, catchUpToPersist: 3 }),
      }),
    ),
    decideScan(facts({ intent: intent({ seeded: true, seedCount: 2, fromLatest: true }) })),
  ];
  for (const decisions of cases) {
    assert.deepEqual([...new Set(decisions.order)], decisions.order, 'order 里不能有重复步骤');
    for (const step of decisions.order) {
      assert.ok(SCAN_STEPS.includes(step), `${step} 不在 SCAN_STEPS 词表里`);
    }
  }
});

/* ------------------------------------------------------- conditional steps */

test('123: 条件步骤不进 order —— 写手既不跳过它，也不会因此漂移', () => {
  // No size-floor bypass pending: the step must not be in the order at all,
  // otherwise the writer's guard would see a step it never runs.
  const plain = decideScan(facts());
  assert.equal(plain.clearAllowSmallFiles, false);
  assert.equal(plain.order.includes('clear-allow-small-files'), false);

  const bypass = decideScan(facts({ subscription: subscription({ allowSmallFiles: true }) }));
  assert.equal(bypass.clearAllowSmallFiles, true);
  assert.ok(bypass.order.includes('clear-allow-small-files'));
  assert.ok(
    stepIndex(bypass, 'request-tasks') < stepIndex(bypass, 'clear-allow-small-files'),
    '先建任务再清 allow_small_files',
  );
  assert.ok(
    stepIndex(bypass, 'clear-allow-small-files') < stepIndex(bypass, 'scan-result'),
    '清放行早于 last_scan_at/next_run_at',
  );

  // A running catch-up keeps the bypass: its batch has not been queued yet.
  const running = decideScan(
    facts({
      subscription: subscription({ allowSmallFiles: true }),
      settlement: settlement({ catchUpContinues: true, catchUpToPersist: 3 }),
    }),
  );
  assert.equal(running.clearAllowSmallFiles, false);
  assert.equal(running.order.includes('clear-allow-small-files'), false);
});

/* -------------------------------------------------------------- catch-up */

test('123: 初始回补未完成 → 决策不建任务，但重试/退役策略照常跑', () => {
  const running = decideScan(
    facts({
      plan: plan({ catchUpActive: true, catchUpRemaining: 3, backfillDue: true, backfillPages: 3 }),
      settlement: settlement({
        catchUpRemaining: 2,
        catchUpFinished: false,
        catchUpContinues: true,
        catchUpToPersist: 2,
        catchUpPagesTotal: 5,
        nextRunHint: 'catchUpContinue',
      }),
    }),
  );
  assert.equal(running.tasks.policy.create, false, '回补中不建任务（plan §3）');
  assert.ok(running.order.includes('request-tasks'), 'request/retire 策略仍然执行');
  assert.equal(running.event, 'catch-up-progress');

  const finishing = decideScan(
    facts({
      plan: plan({ catchUpActive: true }),
      settlement: settlement({ catchUpFinished: true, catchUpContinues: false, catchUpToPersist: 0 }),
    }),
  );
  assert.equal(finishing.tasks.policy.create, true, '收尾 tick 一次性建任务');
  assert.equal(finishing.event, 'catch-up-done');

  const scanOnly = decideScan(facts({ intent: intent({ queueMissing: false }) }));
  assert.equal(scanOnly.tasks.policy.create, false, '显式 queueMissing:false 继续压制建任务');
  assert.ok(scanOnly.order.includes('request-tasks'), '只读扫描仍跑重试/退役策略');
});

/* ------------------------------------------------------------------- movie */

test('123: movie 分支不产出 missing 单元（也不看已播边界/未播出）', () => {
  const movie = decideScan(
    facts({
      mediaType: 'movie',
      plan: plan({ isMovie: true, backfillDue: true, backfillPages: 1 }),
      settlement: settlement({ catchUpToPersist: 0 }),
    }),
  );
  assert.equal(movie.branch, 'movie');
  assert.equal(movie.tasks.kind, 'movie');
  assert.equal(movie.order.includes('missing-units'), false, '电影没有「缺集」概念');
  assert.equal(movie.order.includes('sync-aired-completion'), false, '电影没有已播边界');
  assert.equal(movie.order.includes('cancel-upcoming'), false, '电影没有越界自动任务');
  assert.equal(movie.missingReplace, 'empty', '电影不写 subscription_missing 缺集');
  assert.equal(movie.handoff, 'none');

  // O3: 电影的 create 由 queueMissing 决定，没有手写短路（S1 I4 的语义）。
  assert.equal(movie.tasks.policy.create, true);
  const scanOnly = decideScan(
    facts({ mediaType: 'movie', intent: intent({ queueMissing: false }) }),
  );
  assert.equal(scanOnly.tasks.policy.create, false);
  assert.ok(scanOnly.order.includes('request-tasks'), '只读电影扫描仍走 requestMovie 的读半');

  // A fallback never publishes coverage either.
  const fallback = decideScan(facts({ subscription: subscription({ kind: 'fallback' }) }));
  assert.equal(fallback.missingReplace, 'empty');
  const primary = decideScan(facts());
  assert.equal(primary.missingReplace, 'coverage');
});

/* --------------------------------------------------- structure (O1 / O3) */

const SOURCE = readFileSync(new URL('../src/services/scan-run.ts', import.meta.url), 'utf8');

/** Body of a top-level `function name(...)` (braces balanced). */
function body(name: string): string {
  const start = SOURCE.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} 不存在`);
  const open = SOURCE.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < SOURCE.length; index += 1) {
    const character = SOURCE[index];
    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return SOURCE.slice(open, index + 1);
    }
  }
  throw new Error(`${name} 的函数体没有闭合`);
}

const WRITE_OWNERS = [
  'recordScan(',
  'recordScanResult(',
  'replaceSubscriptionMissing(',
  'requestUnits(',
  'requestMovie(',
  'ingestCandidateMessages(',
  'refreshCrossSourceCandidates(',
  'syncAiredCompletion(',
  'cancelUpcomingAutomatedTasks(',
  'persistSourceScanState(',
  'recordEvent(',
];

test('123: O1 —— facts/decisions 不写库，写语句只在 writer 里', () => {
  for (const name of ['collectScanFacts', 'decideScan']) {
    const source = body(name);
    for (const forbidden of ['run(', 'get<', 'all<']) {
      assert.equal(source.includes(forbidden), false, `${name} 不得出现 SQL 调用 ${forbidden}`);
    }
    for (const owner of WRITE_OWNERS) {
      assert.equal(source.includes(owner), false, `${name} 不得调用写 owner ${owner}`);
    }
  }

  const writer = body('applyScanDecisions');
  for (const owner of WRITE_OWNERS) {
    assert.ok(writer.includes(owner), `唯一写手应调用 ${owner}`);
  }

  // The driver is only the seam: read → decide → write → answer.
  const driver = body('scanOnce');
  for (const forbidden of ['run(', ...WRITE_OWNERS]) {
    assert.equal(driver.includes(forbidden), false, `scanOnce 不得直接写库：${forbidden}`);
  }
  assert.ok(driver.includes('collectScanFacts('), 'scanOnce 先收集 facts');
  assert.ok(driver.includes('decideScan('), 'scanOnce 再决定');
  assert.ok(driver.includes('applyScanDecisions('), 'scanOnce 最后交给 writer');
  assert.ok(
    driver.indexOf('collectScanFacts(') < driver.indexOf('applyScanDecisions('),
    'facts 必须先于 writer',
  );
});

test('123: O3 —— scan-run 不再手写 queueMissing === false 早退', () => {
  assert.equal(SOURCE.includes('queueMissing === false'), false);
  assert.ok(
    SOURCE.includes('queueMissing: intent.queueMissing ?? true'),
    'queueMissing 的默认值只在一处归一化（facts）',
  );
  assert.ok(
    SOURCE.includes('create: !facts.settlement.catchUpContinues && facts.intent.queueMissing'),
    '建任务策略只由 catchUpContinues 与 queueMissing 决定',
  );
});

/* -------------------------------------- writer guard (negative, with a DB) */

interface WriterScene {
  subscription: SubscriptionRow;
  source: SourceRow;
  drama: DramaRow;
  close(): Promise<void>;
}

/**
 * `applyScanDecisions` takes owner-module rows (`subscription`/`source`/`drama`),
 * so the writer's negative case is the one place in this file that builds an app.
 * Nothing is scanned: the facts are the same pure fixture as the positive cases,
 * so the only difference between acceptance and drift is `decisions.order`.
 */
async function createWriterScene(): Promise<WriterScene> {
  const t = await createTestApp();
  const db = getDb();
  const stamp = nowIso();
  const sourceId = Number(
    db
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES ('order-guard', '次序守卫频道', NULL, 'healthy', NULL, ?, ?)`,
      )
      .run(stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
         VALUES ('次序守卫剧', 2026, 1, 'watching', ?, ?)`,
      )
      .run(stamp, stamp).lastInsertRowid,
  );
  const subscriptionId = Number(
    db
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, last_scan_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
      )
      .run(dramaId, sourceId, stamp, stamp).lastInsertRowid,
  );
  const subscription = db
    .prepare('SELECT * FROM subscriptions WHERE id = ?')
    .get(subscriptionId) as unknown as SubscriptionRow;
  const source = db
    .prepare('SELECT * FROM sources WHERE id = ?')
    .get(sourceId) as unknown as SourceRow;
  const drama = db.prepare('SELECT * FROM dramas WHERE id = ?').get(dramaId) as unknown as DramaRow;
  return { subscription, source, drama, close: () => t.close() };
}

/**
 * S3 acceptance proved with MUT4 that the guard is the only thing binding the
 * value to the writer: with `at()`/`finish()` disabled and two steps swapped,
 * `test/93` stayed **green** (it only notices while the guard is alive). This is
 * the missing negative: hand the writer an order it cannot follow and require the
 * loud failure instead of a silently different write sequence.
 */
test('123: 守卫负向 —— order 与写手实际执行的步骤不一致时抛「scan 次序漂移」', async () => {
  const scene = await createWriterScene();
  try {
    const factValue = facts({ messageCount: 0 });
    const decisions = decideScan(factValue);
    const write = (order: ScanStep[]): ScanApplied =>
      applyScanDecisions({
        subscription: scene.subscription,
        source: scene.source,
        drama: scene.drama,
        now: NOW,
        facts: factValue,
        decisions: { ...decisions, order },
      });

    // 1. The decision's own order is what the writer runs: accepted, and the read
    //    step really happened (`coverage` is not null only after `at('coverage')`).
    const applied = write(decisions.order);
    assert.notEqual(applied.coverage, null, '按 order 执行时 coverage 步骤真的跑过');

    // 2. Swap the two read steps (the same pair MUT4 swapped): the writer reaches
    //    `coverage` while the value says `missing-units` comes next.
    const swapped = [...decisions.order];
    const coverageAt = swapped.indexOf('coverage');
    const unitsAt = swapped.indexOf('missing-units');
    assert.notEqual(coverageAt, -1, 'order 必须含 coverage');
    assert.notEqual(unitsAt, -1, 'order 必须含 missing-units');
    [swapped[coverageAt], swapped[unitsAt]] = [swapped[unitsAt]!, swapped[coverageAt]!];
    assert.throws(
      () => write(swapped),
      /scan 次序漂移：期望执行 missing-units，实际执行 coverage/,
      '换序必须 fail-loud，而不是静默按写手的顺序写',
    );

    // 3. A step the writer never executes is drift too — `finish()` is not
    //    decoration: an order that is longer than the writer's step sequence is
    //    exactly the "declared a step, forgot to implement it" bug.
    assert.throws(
      () => write([...decisions.order, 'event']),
      /scan 次序漂移：未执行的步骤 event/,
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- read-phase failure (S3) */

const READ_FAILURE_CHANNEL = 'read-failure-channel';

interface ReadFailureScene {
  dramaId: number;
  subscriptionId: number;
  close(): Promise<void>;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * One channel with `messageCount` messages bound to a fresh subscription — the
 * smallest fixture in which a read failure lands *after* a page was already read
 * (101 messages: head page 50, backfill page 50, backfill page 1).
 */
async function createReadFailureScene(messageCount: number): Promise<ReadFailureScene> {
  const t = await createTestApp({ telegramReady: true });
  updateSettings({ minDownloadSizeMb: 0 });
  const messages: MockMessageSpec[] = Array.from({ length: messageCount }, (_unused, index) => {
    const episode = index + 1;
    return {
      messageKey: `${800000 + episode}`,
      text: `读失败剧 第${episode}集 1080p`,
      attachments: [
        {
          attachmentKey: `rf-att-${episode}`,
          fileName: `rf-ep${String(episode).padStart(3, '0')}.mp4`,
          content: makeMp4({ episode, paddingBytes: 2048 }),
        },
      ],
    };
  });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey: READ_FAILURE_CHANNEL, title: '读失败频道', accessible: true }],
    messages: { [READ_FAILURE_CHANNEL]: messages },
  });
  const db = getDb();
  const stamp = nowIso();
  const sourceId = Number(
    db
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '读失败频道', NULL, 'healthy', NULL, ?, ?)`,
      )
      .run(READ_FAILURE_CHANNEL, stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
         VALUES ('读失败剧', 2026, NULL, 'watching', ?, ?)`,
      )
      .run(stamp, stamp).lastInsertRowid,
  );
  const subscriptionId = Number(
    db
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, last_scan_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
      )
      .run(dramaId, sourceId, stamp, stamp).lastInsertRowid,
  );
  return { dramaId, subscriptionId, close: () => t.close() };
}

/**
 * S3's cursor change is only visible on a **read-phase** failure: page advances
 * are journaled into `facts.cursorWrites` and the writer applies them, so a scan
 * that throws while reading writes nothing at all. HEAD wrote every backfill page
 * position as soon as it was read and ingested only after the loop, so a failure
 * on page 3 lost the 50 messages of page 2 permanently (S3 acceptance §6.2:
 * HEAD re-ingests 1 of 101, S3 re-ingests 101).
 *
 * The regression is pinned on both halves: nothing lands in the failed round
 * (no cursor row, no candidate, no task, no scan event, schedule untouched) and
 * the retry after the adapter recovers ingests **every** message.
 */
test('123: 读阶段抛错 → 本拍不落库、游标不推进、重试 ingest 全部消息', async () => {
  const scene = await createReadFailureScene(101);
  const original = getAdapter();
  try {
    let calls = 0;
    const failing = new Proxy(original, {
      get(target, property, receiver) {
        if (property === 'scan') {
          return async (request: ScanRequest) => {
            calls += 1;
            // Call 3 = the second backfill page: two pages were read successfully,
            // which is exactly where HEAD advanced the cursor and lost page 2.
            if (calls === 3) throw new Error('读阶段失败（测试注入）');
            return target.scan(request);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as WebAdapter;
    setAdapterForTests(failing);

    const failed = await runScan({ subscriptionId: scene.subscriptionId, manual: true, hooks: {} });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.status === 'failed' ? failed.reason : null, 'scan_error');
    assert.match(failed.status === 'failed' ? (failed.error ?? '') : '', /读阶段失败/);
    assert.equal(calls, 3, '头页 + 第 1 个回补页读成功，第 3 次调用抛错');

    // Nothing of this scan landed.
    assert.equal(
      cursorState(scene.subscriptionId).exists,
      false,
      '游标一行都没写：推进只是 journal，读阶段失败就整拍丢弃',
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?', scene.subscriptionId),
      0,
      '已读页的候选未落库',
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', scene.dramaId),
      0,
      '没有任务',
    );
    assert.deepEqual(subscriptionMissing(scene.subscriptionId), [], 'subscription_missing 未写');
    const schedule = getDb()
      .prepare('SELECT last_scan_at, next_run_at FROM subscriptions WHERE id = ?')
      .get(scene.subscriptionId) as { last_scan_at: string | null; next_run_at: string | null };
    assert.equal(schedule.last_scan_at, null, 'last_scan_at 不动');
    assert.equal(schedule.next_run_at, null, 'next_run_at 不动');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'scheduler' AND ref_id = ?",
        String(scene.subscriptionId),
      ),
      0,
      '失败轮不写扫描事件（event 是最后一步）',
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM sources WHERE id IS NOT NULL AND last_scan_at IS NOT NULL'),
      0,
      '来源扫描时间不动',
    );

    // The adapter recovers: the retry re-reads the same pages and loses nothing.
    setAdapterForTests(original);
    const retried = await runScan({
      subscriptionId: scene.subscriptionId,
      manual: true,
      queueMissing: false,
      hooks: {},
    });
    assert.equal(retried.status, 'scanned');
    assert.equal(retried.status === 'scanned' ? retried.messages : null, 101, '头页 50 + 两个回补页 51 条全部重读');
    assert.equal(
      retried.status === 'scanned' ? retried.ingested : null,
      101,
      '丢消息 bug 的回归：重试后一条不丢（HEAD 只回补到 1 条）',
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?', scene.subscriptionId),
      101,
    );
    const cursor = cursorState(scene.subscriptionId);
    assert.equal(cursor.exists, true);
    assert.equal(cursor.backfillPages, 2, '两个回补页的推进这一次才落库');
    assert.equal(cursor.backfillDone, true);
  } finally {
    setAdapterForTests(original);
    await scene.close();
  }
});
