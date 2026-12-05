/**
 * scan-plan — the single owner of a subscription's scan positions.
 *
 * A subscription keeps two cursors (ADR 0001): a *latest* position (the head
 * sweep, so newly posted episodes are never missed) and a *backfill* position
 * that only ever moves towards older history. Before this module those two
 * positions, their `backfill_done/pages` + `initial_catchup_remaining`
 * bookkeeping, and the "a source change invalidates both positions because
 * message ids are channel-scoped" invariant were written from three places
 * (`scheduler.ts` ensure/persist/seed, `catalog.ts` source change + DTO read).
 *
 * The interface is scan intent and cursor facts, not SQL:
 *
 *  - `planScan()` is the READ-ONLY half: given a subscription row and its
 *    cursor state it answers "which pages does this scan read, is a backfill
 *    page due, is the first-creation catch-up still running". It never writes.
 *  - `recordScan()` is the only writer: it merges a partial observation into
 *    the cursor row (and materialises the row on a first scan, seeded from
 *    `INITIAL_CATCHUP_PAGES`, exactly like the old `ensureSubscriptionCursor`).
 *  - `settleScan()` closes the loop after the pages were actually read: the
 *    catch-up budget arithmetic and the next-run hint live here once, not in
 *    the scan loop.
 *  - `resetForSourceChange()` owns the source-change reset: both positions are
 *    message ids of the *old* channel, so both are dropped and the new channel
 *    starts over from the head (or from a search-hit seed). The two callers
 *    keep their own follow-ups (catalog still drops machine candidates; the
 *    automatic switch still passes its post-switch probe baseline).
 */
import { get, run } from '../db/index.ts';
import { recordAutoSwitchChange } from './subscriptions.ts';
import { nowIso } from '../lib/util.ts';

/* --------------------------------------------------------------- vocabulary */

/** Which scan the caller asked for (`fromLatest` wins over `manual`). */
export type ScanMode = 'scheduled' | 'manual' | 'fromLatest';

/**
 * The fields `planScan` needs from the subscription row. `SubscriptionRow`
 * satisfies this structurally, so the scheduler passes its row unchanged.
 */
export interface ScanSubscription {
  id: number;
}

/**
 * Cursor facts. `catchUpRemaining` is `null` when no cursor row exists yet: the
 * subscription has never been scanned, so no catch-up has started (the first
 * scan creates the row and seeds the budget from `INITIAL_CATCHUP_PAGES`).
 */
export interface CursorState {
  /** A cursor row exists (the subscription was scanned at least once). */
  exists: boolean;
  backfillDone: boolean;
  backfillPages: number;
  catchUpRemaining: number | null;
  /** Head position (diagnostic: every scan rescans from the head). */
  latestCursor: string | null;
  /** Backfill position; `null` = start right after the head page. */
  backfillCursor: string | null;
}

/** One scan's page budget, derived from the subscription + cursor state. */
export interface ScanPlan {
  subscriptionId: number;
  mode: ScanMode;
  /** Explicit user-triggered scan: never advances `next_run_at`. */
  manual: boolean;
  /** Pages to read from the head before any backfill (always one). */
  headPages: number;
  /** A backfill page is due at all (budget > 0 and the sweep is not done). */
  backfillDue: boolean;
  /** Backfill pages this scan may read. */
  backfillPages: number;
  /** Backfill pages already read before this scan. */
  backfillPagesBefore: number;
  /** Stored backfill position to resume from. */
  backfillCursor: string | null;
  /**
   * A never-backfilled subscription (`backfill_pages === 0`) starts right after
   * the head page instead of trusting a stored seed: migration 010 used to
   * inherit a source-level cursor that could already be *older* than the newest
   * page and silently skip the messages in between (the ep6 blind spot).
   */
  backfillRestartsAtHead: boolean;
  /** The backfill sweep already reached the start of the channel. */
  backfillDone: boolean;
  /** First-creation catch-up running: nothing may be queued this scan. */
  catchUpActive: boolean;
  /** Older pages the catch-up still has to read before this scan. */
  catchUpRemaining: number;
  /** `initial_catchup_remaining` written when this plan creates the row. */
  seedCatchUpPages: number;
  /** A keyword-search seed already located the older episodes. */
  seeded: boolean;
  /** A movie is a single resource: no history sweep and no catch-up. */
  isMovie: boolean;
}

export interface ScanPlanOptions {
  /** Defaults to `'scheduled'`. */
  mode?: ScanMode;
  /** Explicit user-triggered scan (independent of the page-budget mode). */
  manual?: boolean;
  /** Drama media type (`DramaRow['media_type']`). */
  mediaType?: string | null;
  /** Backfill pages the caller asked for; `undefined` = default policy. */
  backfillPages?: number;
  /** The scan carries search-hit messages, so the catch-up is skipped. */
  seeded?: boolean;
  /**
   * Cursor facts. Omit to read the row (the only DB access `planScan` has).
   * Passing them keeps the function pure, which is how the seam is tested.
   */
  cursor?: CursorState;
  /** First-creation catch-up size (default: `INITIAL_CATCHUP_PAGES`). */
  catchUpPages?: number;
  /** Pages read per tick while the catch-up runs (default: env). */
  catchUpBatchPages?: number;
}

/* ---------------------------------------------------------------- env knobs */

/**
 * Local copy of the scheduler's `clampEnvInt`: these two knobs are read at call
 * time so tests and an operator can tune the catch-up without a redeploy. They
 * live here because the budget arithmetic they feed is this module's job.
 *
 * Kept local instead of imported from `./scheduler.ts`, which imports this
 * module: importing it back would be a cycle (and `lib/util.ts` is out of this
 * slice's write scope).
 */
function clampEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** `INITIAL_CATCHUP_PAGES` (default 100, clamped 0..300). */
function initialCatchupPages(): number {
  return clampEnvInt('INITIAL_CATCHUP_PAGES', 100, 0, 300);
}

/** `INITIAL_CATCHUP_BATCH_PAGES` (default 5, clamped 1..20). */
function initialCatchupBatchPages(): number {
  return clampEnvInt('INITIAL_CATCHUP_BATCH_PAGES', 5, 1, 20);
}

/* -------------------------------------------------------------- cursor read */

interface CursorRow {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_done: number;
  backfill_pages: number;
  initial_catchup_remaining: number;
}

function readCursorRow(subscriptionId: number): CursorRow | undefined {
  return get<CursorRow>(
    'SELECT * FROM subscription_cursors WHERE subscription_id = ?',
    subscriptionId,
  );
}

/** Cursor facts of one subscription (`null` facts when it was never scanned). */
export function cursorState(subscriptionId: number): CursorState {
  const row = readCursorRow(subscriptionId);
  if (!row) {
    return {
      exists: false,
      backfillDone: false,
      backfillPages: 0,
      catchUpRemaining: null,
      latestCursor: null,
      backfillCursor: null,
    };
  }
  return {
    exists: true,
    backfillDone: row.backfill_done === 1,
    backfillPages: Number(row.backfill_pages ?? 0),
    catchUpRemaining: Number(row.initial_catchup_remaining ?? 0),
    latestCursor: row.latest_cursor,
    backfillCursor: row.backfill_cursor,
  };
}

/* ----------------------------------------------------------------- planning */

/**
 * Derive one scan's page budget from the subscription and its cursor state.
 * Pure with respect to an explicit `cursor` option (no reads, no writes); the
 * default reads the cursor row but still never writes.
 *
 * Budget arithmetic (unchanged from the pre-seam scheduler):
 *  - the head page is always read first;
 *  - a running first-creation catch-up takes over the backfill budget
 *    (`min(batch, remaining)`, `0` for a `fromLatest` scan);
 *  - otherwise a caller-requested budget wins, then one page per scheduled /
 *    manual scan, and none for `fromLatest`.
 */
export function planScan(subscription: ScanSubscription, options: ScanPlanOptions = {}): ScanPlan {
  const mode: ScanMode = options.mode ?? 'scheduled';
  const fromLatest = mode === 'fromLatest';
  const manual = options.manual ?? mode === 'manual';
  const cursor = options.cursor ?? cursorState(subscription.id);
  const seedCatchUpPages = options.catchUpPages ?? initialCatchupPages();
  const isMovie = options.mediaType === 'movie';
  const seeded = options.seeded === true;

  // Movies and search-seeded scans never start a first-creation sweep.
  const catchUpRemaining =
    isMovie || seeded
      ? 0
      : cursor.exists
        ? Math.max(0, Number(cursor.catchUpRemaining ?? 0))
        : seedCatchUpPages;
  const catchUpActive = catchUpRemaining > 0 && !cursor.backfillDone;

  const requested = options.backfillPages;
  const batchPages = options.catchUpBatchPages ?? initialCatchupBatchPages();
  const backfillPages = catchUpActive
    ? // A `fromLatest` scan only confirms the head; the batches are read by the
      // scheduler ticks (`INITIAL_CATCHUP_BATCH_PAGES` per tick).
      fromLatest
      ? 0
      : Math.min(batchPages, catchUpRemaining)
    : requested === undefined
      ? fromLatest
        ? 0
        : 1
      : Number.isFinite(requested)
        ? Math.max(0, Math.trunc(requested))
        : 0;

  return {
    subscriptionId: subscription.id,
    mode,
    manual,
    headPages: 1,
    backfillDue: backfillPages > 0 && !cursor.backfillDone,
    backfillPages,
    backfillPagesBefore: cursor.backfillPages,
    backfillCursor: cursor.backfillCursor,
    backfillRestartsAtHead: cursor.backfillPages === 0,
    backfillDone: cursor.backfillDone,
    catchUpActive,
    catchUpRemaining,
    seedCatchUpPages,
    seeded,
    isMovie,
  };
}

/* ------------------------------------------------------------------ recording */

/**
 * Partial cursor observation written by one scan step. Only the fields present
 * are touched, so the latest and backfill sides stay independently observable.
 */
export interface ScanRecord {
  /** New head position (`null` = the head page reported "no next page"). */
  latestCursor?: string | null;
  /** New backfill position (`null` = exhausted). */
  backfill?: string | null;
  /** Whether the backfill sweep is complete. */
  backfillDone?: boolean;
  /** Cumulative backfill pages (not a delta). */
  backfillPages?: number;
  /** Remaining first-creation catch-up pages (`null` = zero). */
  catchUp?: number | null;
  /** Create the missing row with this `initial_catchup_remaining`. */
  createCatchUp?: number;
  /** Timestamp for `*_scanned_at` (default: now). */
  at?: Date;
}

/**
 * The only writer of `subscription_cursors`. A missing row is materialised on a
 * first scan (`createCatchUp` seeds `initial_catchup_remaining`); an existing
 * row only receives the fields the caller passed. The materialising insert is
 * conflict-tolerant, so two scans racing on a first scan cannot fail a tick
 * (`INSERT ... ON CONFLICT DO NOTHING`, exactly what `ensureSubscriptionCursor`
 * used to issue).
 */
export function recordScan(subscriptionId: number, state: ScanRecord = {}): CursorState {
  const scannedAt = (state.at ?? new Date()).toISOString();
  const row = readCursorRow(subscriptionId);

  if (!row) {
    // Mirrors the old `ensureSubscriptionCursor` insert: the timestamps come
    // from the scan clock, not the wall clock. A concurrent first scan may have
    // written the row between the read above and this insert; the conflict
    // clause then keeps the winner's row instead of throwing
    // `UNIQUE constraint failed: subscription_cursors.subscription_id`.
    const catchUp = Math.max(0, Math.trunc(state.createCatchUp ?? state.catchUp ?? 0));
    run(
      `INSERT INTO subscription_cursors
         (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
          backfill_scanned_at, backfill_done, backfill_pages,
          initial_catchup_remaining, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id) DO NOTHING`,
      subscriptionId,
      state.latestCursor ?? null,
      state.latestCursor === undefined ? null : scannedAt,
      state.backfill ?? null,
      state.backfill === undefined ? null : scannedAt,
      state.backfillDone === true ? 1 : 0,
      Math.max(0, Math.trunc(state.backfillPages ?? 0)),
      catchUp,
      scannedAt,
      scannedAt,
    );
    const created = cursorState(subscriptionId);
    // Same guard as the old ensure: if the row is still missing the insert did
    // not happen (e.g. the subscription vanished), so fail loudly instead of
    // silently losing every cursor write of this scan.
    if (!created.exists) throw new Error(`订阅 #${subscriptionId} 游标初始化失败`);
    return created;
  }

  const assignments: string[] = [];
  const params: (string | number | null)[] = [];
  if (state.latestCursor !== undefined) {
    assignments.push('latest_cursor = ?', 'latest_scanned_at = ?');
    params.push(state.latestCursor, scannedAt);
  }
  if (state.backfill !== undefined) {
    assignments.push('backfill_cursor = ?', 'backfill_scanned_at = ?');
    params.push(state.backfill, scannedAt);
  }
  if (state.backfillDone !== undefined) {
    assignments.push('backfill_done = ?');
    params.push(state.backfillDone ? 1 : 0);
  }
  if (state.backfillPages !== undefined) {
    assignments.push('backfill_pages = ?');
    params.push(Math.max(0, Math.trunc(state.backfillPages)));
  }
  if (state.catchUp !== undefined) {
    assignments.push('initial_catchup_remaining = ?');
    params.push(Math.max(0, Math.trunc(state.catchUp ?? 0)));
  }
  // Nothing to change (e.g. materialising an existing row): no write at all,
  // so `updated_at` does not move for no reason.
  if (assignments.length === 0) return cursorState(subscriptionId);

  assignments.push('updated_at = ?');
  params.push(nowIso(), subscriptionId);
  run(
    `UPDATE subscription_cursors SET ${assignments.join(', ')} WHERE subscription_id = ?`,
    ...params,
  );
  return cursorState(subscriptionId);
}

/**
 * Search-first discovery: anchor the hourly backfill at the *oldest* search hit
 * so it continues towards older history instead of re-sweeping from the head,
 * and clear the first-creation catch-up (the search already found the older
 * episodes, so their tasks are queued now).
 *
 * `cursor` is a Telegram message id; anything non-numeric (mock/fixture keys) is
 * ignored — a bogus position would make the next sweep skip real messages.
 */
export function seedBackfill(subscriptionId: number, cursor: string | null): void {
  const raw = String(cursor ?? '').trim();
  if (!/^\d+$/.test(raw)) return;
  const stamp = nowIso();
  run(
    `INSERT INTO subscription_cursors
       (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
        backfill_scanned_at, backfill_done, backfill_pages,
        initial_catchup_remaining, created_at, updated_at)
     VALUES (?, NULL, NULL, ?, NULL, 0, 1, 0, ?, ?)
     ON CONFLICT(subscription_id) DO UPDATE SET
       backfill_cursor = excluded.backfill_cursor,
       backfill_scanned_at = NULL,
       backfill_done = 0,
       backfill_pages = 1,
       initial_catchup_remaining = 0,
       updated_at = excluded.updated_at`,
    subscriptionId,
    raw,
    stamp,
    stamp,
  );
}

/* ----------------------------------------------------------------- settling */

export interface ScanSettlementInput {
  /** The head page already reached the end of the channel. */
  channelEnd: boolean;
  /** The backfill sweep is complete after this scan. */
  backfillDone: boolean;
  /** Backfill pages actually read by this scan. */
  backfillPagesScanned: number;
}

/** The catch-up arithmetic after the pages were read. */
export interface ScanSettlement {
  /** Older pages the catch-up still has to read (`0` = done / never active). */
  catchUpRemaining: number;
  catchUpFinished: boolean;
  /** Stopped at the page cap while older history remains (hourly sweep goes on). */
  catchUpCapReached: boolean;
  /** `initial_catchup_remaining` to persist (`null` = leave the row untouched). */
  catchUpToPersist: number | null;
  /** Cumulative backfill pages (event/`backfill_pages` reporting). */
  catchUpPagesTotal: number;
  /** Another catch-up tick must follow right away. */
  catchUpContinues: boolean;
  /** Where the caller should point `next_run_at` after this scan. */
  nextRunHint: 'manual' | 'catchUpContinue' | 'interval';
}

/**
 * Close a scan: same catch-up arithmetic the scheduler used to inline. A
 * search-seeded or legacy row is cleared without sweeping; a movie never starts
 * a catch-up but still clears the budget a first insert may have seeded.
 */
export function settleScan(plan: ScanPlan, outcome: ScanSettlementInput): ScanSettlement {
  let catchUpRemaining = plan.catchUpRemaining;
  let catchUpFinished = plan.seeded;
  if (plan.catchUpActive) {
    if (outcome.channelEnd) {
      catchUpFinished = true;
      catchUpRemaining = 0;
    } else {
      catchUpRemaining = Math.max(0, plan.catchUpRemaining - outcome.backfillPagesScanned);
      catchUpFinished = catchUpRemaining === 0 || outcome.backfillDone;
      // Reaching the start of the channel ends the sweep even with budget left.
      if (catchUpFinished) catchUpRemaining = 0;
    }
  }
  const catchUpPagesTotal = plan.backfillPagesBefore + outcome.backfillPagesScanned;
  const catchUpToPersist = plan.catchUpActive
    ? catchUpFinished
      ? 0
      : catchUpRemaining
    : plan.seeded || plan.isMovie
      ? 0
      : null;
  const catchUpContinues = plan.catchUpActive && !catchUpFinished;
  return {
    catchUpRemaining,
    catchUpFinished,
    catchUpCapReached: catchUpFinished && !outcome.backfillDone,
    catchUpToPersist,
    catchUpPagesTotal,
    catchUpContinues,
    nextRunHint: plan.manual ? 'manual' : catchUpContinues ? 'catchUpContinue' : 'interval',
  };
}

/* -------------------------------------------------------------- source change */

export interface SourceChangeResetOptions {
  /**
   * Backfill seed on the new channel (oldest search hit of the switch probe).
   * Non-numeric keys are ignored, leaving the new channel to start from head.
   */
  seedCursor?: string | null;
  /**
   * Automatic source-switch bookkeeping (`auto_switch_probe_*` / `seen_max`):
   * `clear` for a manual change (the new channel is a fresh baseline), `keep`
   * for an automatic switch, which has just written its own post-switch
   * baseline. Defaults to `clear`.
   */
  probe?: 'clear' | 'keep';
  /** Timestamp for the probe reset (`subscriptions.updated_at`). */
  at?: string;
}

/**
 * A source change invalidates both positions: `latest_cursor` and
 * `backfill_cursor` are message ids of the *old* channel, so resuming from them
 * on the new channel would skip every message newer than the stored position
 * (the E11 blind spot). The row is dropped — not zeroed — so the next scan is
 * byte-identical to a never-scanned subscription (`backfill_pages === 0`).
 *
 * Callers keep their own follow-ups: catalog drops machine candidates around
 * this call, the automatic switch passes `probe: 'keep'` + its seed cursor.
 */
export function resetForSourceChange(
  subscriptionId: number,
  options: SourceChangeResetOptions = {},
): void {
  run('DELETE FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
  if ((options.probe ?? 'clear') === 'clear') {
    // The `auto_switch_*` ledger is a subscription column group: its reset
    // belongs to `./subscriptions.ts`, this module only owns the cursors.
    recordAutoSwitchChange(subscriptionId, { action: 'reset', at: options.at });
  }
  seedBackfill(subscriptionId, options.seedCursor ?? null);
}
