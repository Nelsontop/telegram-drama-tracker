/**
 * Slice arch-01 — the scan-plan seam.
 *
 * `scan-plan.ts` is the single owner of a subscription's two cursor positions
 * (ADR 0001) and of the "a source change invalidates both" invariant. These
 * tests drive the module directly: no adapter, no HTTP, no app; the plan half
 * runs on plain objects so the interface is pinned without a database.
 *
 *  - `planScan` is pure over `(subscription, cursorState)`: head page always,
 *    one backfill page per scheduled/manual scan, `fromLatest` none, a running
 *    catch-up taking over the budget, a movie/seeded scan never sweeping.
 *  - `settleScan` owns the catch-up arithmetic and the next-run hint.
 *  - `recordScan` is the only writer: it materialises a first row with the
 *    `INITIAL_CATCHUP_PAGES` budget and then merges partial observations.
 *  - `resetForSourceChange` drops both positions (message ids of the old
 *    channel) and re-seeds the backfill of the new channel.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { closeDb, getDb, initDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  cursorState,
  planScan,
  recordScan,
  resetForSourceChange,
  settleScan,
  type CursorState,
} from '../src/services/scan-plan.ts';

/* ------------------------------------------------------------------ helpers */

const NEVER_SCANNED: CursorState = {
  exists: false,
  backfillDone: false,
  backfillPages: 0,
  catchUpRemaining: null,
  latestCursor: null,
  backfillCursor: null,
};

function cursor(patch: Partial<CursorState> = {}): CursorState {
  return { ...NEVER_SCANNED, exists: true, catchUpRemaining: 0, ...patch };
}

/** ~120s/suite budget: one scratch database per test. */
async function withDb(run: () => void | Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-scan-plan-'));
  initDb(path.join(dir, 'app.db'));
  try {
    await run();
  } finally {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  }
}

function insertSubscription(options: { kind?: string } = {}): number {
  const db = getDb();
  const stamp = nowIso();
  const sourceId = Number(
    db
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '扫描计划频道', NULL, 'healthy', NULL, ?, ?)`,
      )
      .run(`scan-plan-src-${Math.random()}`, stamp, stamp).lastInsertRowid,
  );
  const dramaId = Number(
    db
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES ('扫描计划剧', 2026, 12, 'watching', 'tv', ?, ?)`,
      )
      .run(stamp, stamp).lastInsertRowid,
  );
  return Number(
    db
      .prepare(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
            timezone, enabled, rule_version, last_scan_at, next_run_at, kind, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?, ?)`,
      )
      .run(dramaId, sourceId, options.kind ?? 'primary', stamp, stamp).lastInsertRowid,
  );
}

function subscriptionProbeFields(subscriptionId: number): {
  probeAt: string | null;
  seenMax: number;
  outcome: string | null;
} {
  const row = getDb()
    .prepare(
      `SELECT auto_switch_probe_at, auto_switch_seen_max, auto_switch_probe_outcome
         FROM subscriptions WHERE id = ?`,
    )
    .get(subscriptionId) as
    | { auto_switch_probe_at: string | null; auto_switch_seen_max: number; auto_switch_probe_outcome: string | null }
    | undefined;
  assert.ok(row, `subscription #${subscriptionId} must exist`);
  return {
    probeAt: row.auto_switch_probe_at,
    seenMax: row.auto_switch_seen_max,
    outcome: row.auto_switch_probe_outcome,
  };
}

/* ------------------------------------------------ planScan: page budgets */

test('planScan: a never-scanned subscription reads the head + one backfill page and seeds the catch-up', () => {
  const plan = planScan(
    { id: 1 },
    { cursor: NEVER_SCANNED, catchUpPages: 100, catchUpBatchPages: 5 },
  );

  assert.equal(plan.mode, 'scheduled');
  assert.equal(plan.manual, false);
  assert.equal(plan.headPages, 1, 'the newest page is always read first');
  assert.equal(plan.backfillDue, true);
  assert.equal(plan.backfillPages, 5, 'the first-creation catch-up reads a batch of older pages');
  assert.equal(plan.backfillRestartsAtHead, true, 'no backfill yet: start after the head page');
  assert.equal(plan.backfillCursor, null);
  assert.equal(plan.catchUpActive, true);
  assert.equal(plan.catchUpRemaining, 100);
  assert.equal(plan.seedCatchUpPages, 100, 'the first row is seeded from INITIAL_CATCHUP_PAGES');
});

test('planScan: manual shares the scheduled budget (only the next-run hint differs)', () => {
  const state = cursor({ catchUpRemaining: 0, backfillPages: 4, backfillCursor: '300' });
  const scheduled = planScan({ id: 1 }, { mode: 'scheduled', cursor: state });
  const manual = planScan({ id: 1 }, { mode: 'manual', cursor: state });

  assert.equal(manual.manual, true);
  assert.equal(scheduled.backfillPages, 1);
  assert.equal(manual.backfillPages, 1);
  assert.equal(manual.backfillCursor, '300');
  assert.equal(manual.backfillRestartsAtHead, false);
  assert.equal(
    settleScan(manual, { channelEnd: false, backfillDone: false, backfillPagesScanned: 1 })
      .nextRunHint,
    'manual',
    'a manual scan never advances next_run_at',
  );
  assert.equal(
    settleScan(scheduled, { channelEnd: false, backfillDone: false, backfillPagesScanned: 1 })
      .nextRunHint,
    'interval',
  );
});

test('planScan: fromLatest reads only the head and leaves the backfill side alone', () => {
  const state = cursor({ catchUpRemaining: 7, backfillPages: 2, backfillCursor: '900' });
  const plan = planScan({ id: 1 }, { mode: 'fromLatest', cursor: state, catchUpBatchPages: 5 });

  assert.equal(plan.backfillDue, false);
  assert.equal(plan.backfillPages, 0);
  const settlement = settleScan(plan, {
    channelEnd: false,
    backfillDone: false,
    backfillPagesScanned: 0,
  });
  assert.equal(settlement.catchUpRemaining, 7, 'the sweep budget is untouched');
  assert.equal(settlement.catchUpFinished, false);
  assert.equal(settlement.catchUpContinues, true, 'the catch-up ticks keep going');
  assert.equal(settlement.nextRunHint, 'catchUpContinue');
});

test('planScan: a done backfill is not due; a caller-requested budget is honoured', () => {
  const state = cursor({ backfillDone: true, backfillPages: 6, backfillCursor: '12' });
  const plan = planScan({ id: 1 }, { cursor: state });
  assert.equal(plan.backfillDue, false, 'nothing older to read');
  assert.equal(plan.backfillPages, 1, 'the budget is policy; `backfillDue` is the gate');

  const capped = planScan({ id: 1 }, { cursor: state, backfillPages: 0 });
  assert.equal(capped.backfillPages, 0);

  const requested = planScan({ id: 1 }, { cursor: state, backfillPages: 7 });
  assert.equal(requested.backfillPages, 7, 'QQ first catch-up asks for its own budget');

  const garbage = planScan({ id: 1 }, { cursor: state, backfillPages: Number.NaN });
  assert.equal(garbage.backfillPages, 0);
});

test('planScan: a running catch-up takes over the backfill budget (batch, not request)', () => {
  const state = cursor({ catchUpRemaining: 12 });
  const plan = planScan(
    { id: 1 },
    { cursor: state, backfillPages: 9, catchUpBatchPages: 5 },
  );
  assert.equal(plan.catchUpActive, true);
  assert.equal(plan.backfillPages, 5, 'min(batch, remaining) wins over the requested page count');

  const lastBatch = planScan(
    { id: 1 },
    { cursor: cursor({ catchUpRemaining: 2 }), catchUpBatchPages: 5 },
  );
  assert.equal(lastBatch.backfillPages, 2, 'the last tick reads only what is left');
});

test('planScan: a movie and a search-seeded scan never start a catch-up', () => {
  const movie = planScan({ id: 1 }, { cursor: NEVER_SCANNED, mediaType: 'movie' });
  assert.equal(movie.isMovie, true);
  assert.equal(movie.catchUpActive, false);
  assert.equal(movie.catchUpRemaining, 0);
  assert.equal(movie.backfillPages, 1, 'the hourly sweep still works for movies');

  const seeded = planScan({ id: 1 }, { cursor: NEVER_SCANNED, seeded: true });
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.catchUpActive, false);
  assert.equal(seeded.catchUpRemaining, 0);
  assert.equal(seeded.backfillPages, 1);
});

/* ------------------------------------------------ settleScan: catch-up math */

test('settleScan: a multi-page sweep keeps the remaining budget and continues', () => {
  const plan = planScan(
    { id: 1 },
    { cursor: cursor({ catchUpRemaining: 100 }), catchUpBatchPages: 5 },
  );
  const settlement = settleScan(plan, {
    channelEnd: false,
    backfillDone: false,
    backfillPagesScanned: 5,
  });
  assert.equal(settlement.catchUpRemaining, 95);
  assert.equal(settlement.catchUpFinished, false);
  assert.equal(settlement.catchUpCapReached, false);
  assert.equal(settlement.catchUpToPersist, 95);
  assert.equal(settlement.catchUpPagesTotal, 5);
  assert.equal(settlement.nextRunHint, 'catchUpContinue');
});

test('settleScan: page cap finishes the sweep while the hourly backfill goes on', () => {
  const plan = planScan(
    { id: 1 },
    { cursor: cursor({ catchUpRemaining: 2, backfillPages: 0 }), catchUpBatchPages: 5 },
  );
  const settlement = settleScan(plan, {
    channelEnd: false,
    backfillDone: false,
    backfillPagesScanned: 2,
  });
  assert.equal(settlement.catchUpRemaining, 0);
  assert.equal(settlement.catchUpFinished, true);
  assert.equal(settlement.catchUpCapReached, true, 'older history remains');
  assert.equal(settlement.catchUpToPersist, 0);
  assert.equal(settlement.nextRunHint, 'interval');
});

test('settleScan: reaching the channel end or the backfill end finishes the sweep', () => {
  const plan = planScan(
    { id: 1 },
    { cursor: cursor({ catchUpRemaining: 40 }), catchUpBatchPages: 5 },
  );
  const channelEnd = settleScan(plan, {
    channelEnd: true,
    backfillDone: true,
    backfillPagesScanned: 0,
  });
  assert.equal(channelEnd.catchUpFinished, true);
  assert.equal(channelEnd.catchUpRemaining, 0);
  assert.equal(channelEnd.catchUpCapReached, false);

  const historyEnd = settleScan(plan, {
    channelEnd: false,
    backfillDone: true,
    backfillPagesScanned: 3,
  });
  assert.equal(historyEnd.catchUpFinished, true, 'backfill_done ends the sweep with budget left');
  assert.equal(historyEnd.catchUpRemaining, 0);
  assert.equal(historyEnd.catchUpPagesTotal, 3);
});

test('settleScan: seeded and movie scans only clear the budget; legacy rows are untouched', () => {
  const seeded = settleScan(
    planScan({ id: 1 }, { cursor: NEVER_SCANNED, seeded: true }),
    { channelEnd: false, backfillDone: false, backfillPagesScanned: 1 },
  );
  assert.equal(seeded.catchUpFinished, true);
  assert.equal(seeded.catchUpToPersist, 0, 'the search hit cancels the pending sweep');

  const movie = settleScan(
    planScan({ id: 1 }, { cursor: NEVER_SCANNED, mediaType: 'movie' }),
    { channelEnd: true, backfillDone: true, backfillPagesScanned: 0 },
  );
  assert.equal(movie.catchUpFinished, false, 'a movie never "finishes" a catch-up');
  assert.equal(movie.catchUpToPersist, 0);

  // Pre-migration row: remaining 0 with a done backfill is not a catch-up.
  const legacy = settleScan(
    planScan({ id: 1 }, { cursor: cursor({ catchUpRemaining: 0, backfillDone: true }) }),
    { channelEnd: false, backfillDone: true, backfillPagesScanned: 0 },
  );
  assert.equal(legacy.catchUpToPersist, null, 'no write: nothing to clear');
  assert.equal(legacy.nextRunHint, 'interval');

  // Remaining budget on a row whose backfill is already done: read-only again.
  const stale = settleScan(
    planScan({ id: 1 }, { cursor: cursor({ catchUpRemaining: 9, backfillDone: true }) }),
    { channelEnd: false, backfillDone: true, backfillPagesScanned: 0 },
  );
  assert.equal(stale.catchUpRemaining, 9, 'the stale budget is reported, not rewritten');
  assert.equal(stale.catchUpToPersist, null);
});

/* ------------------------------------------------ recordScan: the only writer */

test('recordScan: materialises a first row with the catch-up budget, then merges partial writes', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    assert.deepEqual(cursorState(subscriptionId), NEVER_SCANNED);

    const at = new Date('2026-11-10T00:00:00.000Z');
    const created = recordScan(subscriptionId, { createCatchUp: 100, at });
    assert.equal(created.exists, true);
    assert.equal(created.catchUpRemaining, 100);
    assert.equal(created.latestCursor, null);
    assert.equal(created.backfillCursor, null);
    assert.equal(created.backfillDone, false);
    assert.equal(created.backfillPages, 0);

    const head = recordScan(subscriptionId, { latestCursor: '50', at });
    assert.equal(head.latestCursor, '50');
    assert.equal(head.backfillPages, 0, 'the head write does not touch the backfill side');
    assert.equal(head.backfillCursor, null);

    const backfill = recordScan(subscriptionId, {
      backfill: '100',
      backfillDone: false,
      backfillPages: 1,
      at,
    });
    assert.equal(backfill.backfillCursor, '100');
    assert.equal(backfill.backfillPages, 1);
    assert.equal(backfill.catchUpRemaining, 100, 'the budget is untouched by a page write');
    assert.equal(backfill.latestCursor, '50');

    const done = recordScan(subscriptionId, {
      backfill: '150',
      backfillDone: true,
      backfillPages: 2,
      catchUp: 0,
      at,
    });
    assert.equal(done.backfillDone, true);
    assert.equal(done.backfillPages, 2);
    assert.equal(done.catchUpRemaining, 0);

    const row = getDb()
      .prepare(
        `SELECT latest_scanned_at, backfill_scanned_at, created_at, updated_at
           FROM subscription_cursors WHERE subscription_id = ?`,
      )
      .get(subscriptionId) as {
      latest_scanned_at: string | null;
      backfill_scanned_at: string | null;
      created_at: string;
      updated_at: string;
    };
    assert.equal(row.latest_scanned_at, at.toISOString());
    assert.equal(row.backfill_scanned_at, at.toISOString());
    assert.equal(row.created_at, at.toISOString(), 'the scan clock seeds the row');
  }));

test('recordScan: an empty write does not move updated_at', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 5 });
    const before = getDb()
      .prepare('SELECT updated_at FROM subscription_cursors WHERE subscription_id = ?')
      .get(subscriptionId) as { updated_at: string };

    recordScan(subscriptionId, {});
    const after = getDb()
      .prepare('SELECT updated_at FROM subscription_cursors WHERE subscription_id = ?')
      .get(subscriptionId) as { updated_at: string };
    assert.equal(after.updated_at, before.updated_at);
  }));

test('recordScan: a raced first scan is tolerated (no throw, one row)', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 50 });

    // The same first-scan call a racing tick makes: the guarded insert must not
    // raise `UNIQUE constraint failed: subscription_cursors.subscription_id`.
    assert.doesNotThrow(() => recordScan(subscriptionId, { createCatchUp: 7 }));

    const counted = getDb()
      .prepare('SELECT COUNT(*) AS n FROM subscription_cursors WHERE subscription_id = ?')
      .get(subscriptionId) as { n: number };
    assert.equal(Number(counted.n), 1, 'a subscription never owns two cursor rows');
    assert.equal(
      cursorState(subscriptionId).catchUpRemaining,
      50,
      'the first scan budget is not overwritten',
    );
  }));

test('planScan defaults to the stored cursor state (no adapter, real row)', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 100 });
    recordScan(subscriptionId, { latestCursor: '50' });

    const plan = planScan({ id: subscriptionId }, { catchUpBatchPages: 5 });
    assert.equal(plan.catchUpActive, true);
    assert.equal(plan.catchUpRemaining, 100);
    assert.equal(plan.backfillPages, 5);

    recordScan(subscriptionId, { catchUp: 0, backfillDone: true, backfillPages: 3 });
    const settled = planScan({ id: subscriptionId });
    assert.equal(settled.catchUpActive, false);
    assert.equal(settled.backfillDue, false);
    assert.equal(settled.backfillPagesBefore, 3);
    assert.equal(settled.backfillCursor, null);
  }));

/* --------------------------------------- resetForSourceChange: both positions */

test('resetForSourceChange: drops both positions and clears the probe baseline', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 0 });
    recordScan(subscriptionId, {
      latestCursor: '7777',
      backfill: '6000',
      backfillDone: true,
      backfillPages: 3,
    });
    getDb()
      .prepare(
        `UPDATE subscriptions
            SET auto_switch_probe_at = ?, auto_switch_seen_max = 8,
                auto_switch_probe_outcome = 'no_better_source'
          WHERE id = ?`,
      )
      .run('2026-11-09T12:00:00.000Z', subscriptionId);

    resetForSourceChange(subscriptionId, { at: '2026-11-10T00:00:00.000Z' });

    assert.deepEqual(cursorState(subscriptionId), NEVER_SCANNED, 'the row is dropped, not zeroed');
    assert.deepEqual(subscriptionProbeFields(subscriptionId), {
      probeAt: null,
      seenMax: 0,
      outcome: null,
    });

    // The next scan of the new channel starts over from the head.
    const plan = planScan({ id: subscriptionId }, { catchUpPages: 100 });
    assert.equal(plan.backfillRestartsAtHead, true);
    assert.equal(plan.backfillCursor, null);
  }));

test('resetForSourceChange: a numeric seed re-anchors the backfill at the new channel', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 0 });
    recordScan(subscriptionId, { latestCursor: '7777', backfill: '6000', backfillDone: true });

    resetForSourceChange(subscriptionId, {
      probe: 'keep',
      seedCursor: '4200',
    });

    const state = cursorState(subscriptionId);
    assert.equal(state.exists, true, 'the seed materialises a fresh row');
    assert.equal(state.latestCursor, null, 'the old head position is gone');
    assert.equal(state.backfillCursor, '4200');
    assert.equal(state.backfillPages, 1);
    assert.equal(state.backfillDone, false);
    assert.equal(state.catchUpRemaining, 0, 'a seeded subscription queues its tasks now');

    // `probe: 'keep'` leaves the automatic switch's post-switch baseline alone.
    assert.deepEqual(subscriptionProbeFields(subscriptionId), {
      probeAt: null,
      seenMax: 0,
      outcome: null,
    });
  }));

test('resetForSourceChange: a non-numeric seed is ignored (mock keys are no position)', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    recordScan(subscriptionId, { createCatchUp: 0, latestCursor: '42' });

    resetForSourceChange(subscriptionId, { seedCursor: 'mock-msg-1' });

    assert.equal(cursorState(subscriptionId).exists, false, 'no bogus position is written');
  }));

test('resetForSourceChange: probe "keep" preserves the switch bookkeeping', () =>
  withDb(() => {
    const subscriptionId = insertSubscription();
    getDb()
      .prepare(
        `UPDATE subscriptions
            SET auto_switch_probe_at = ?, auto_switch_seen_max = 9,
                auto_switch_probe_outcome = 'switched'
          WHERE id = ?`,
      )
      .run('2026-11-10T00:00:00.000Z', subscriptionId);

    resetForSourceChange(subscriptionId, { probe: 'keep', seedCursor: '900' });

    assert.deepEqual(subscriptionProbeFields(subscriptionId), {
      probeAt: '2026-11-10T00:00:00.000Z',
      seenMax: 9,
      outcome: 'switched',
    });
    assert.equal(cursorState(subscriptionId).backfillCursor, '900');
  }));
