/**
 * Slice arch-S3 — one scan's *order* is a value.
 *
 * `scanOnce` used to be ~300 lines of interleaved "collect facts / decide / write",
 * so the only way to reach its order was `createTestApp` plus an adapter stub.
 * It is now `collectScanFacts` (read-only) → `decideScan` (pure value) →
 * `applyScanDecisions` (the only writer), and the order itself is
 * `decisions.order`.
 *
 * These tests need **no app**: they build a `ScanFacts` value and assert what
 * `decideScan` decides. Three ordering facts are pinned:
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
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { ScanPlan, ScanSettlement } from '../src/services/scan-plan.ts';
import {
  SCAN_STEPS,
  decideScan,
  type ScanDecisions,
  type ScanFacts,
  type ScanStep,
} from '../src/services/scan-run.ts';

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
