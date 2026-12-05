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
import type { AdapterMode } from '../adapters/types.ts';
import { recordEvent } from '../events.ts';
import { getAdapter } from '../runtime.ts';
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
  /**
   * 这一拍的游标方言结论（只在「旧游标无前缀」或「前缀与当前适配器不符」时出现）：
   * `legacy` 要盯空页，`recover` 要先清游标再从头部重扫。
   */
  cursorDialect?: ScanCursorDialectFacts;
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
  /**
   * The adapter's cursor dialect (`cursorDialectOf(adapter.mode)`).
   *
   * Passing it turns the cursor-shape check on: a stored position of another
   * dialect fails explicitly; the first scan of a subscription claims the
   * dialect for the process (a cold start runs one adapter only). Omit it for a
   * purely arithmetic call (the unit tests do).
   */
  dialect?: CursorDialect;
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

/**
 * 游标**方言**：两种适配器把完全不同的位置写进同一列 `subscription_cursors`。
 *
 *  - `offset`（mock）：本页在 fixture 列表里的起点下标；
 *  - `message_id`（playwright）：Telegram 消息 mid。
 *
 * 两者都是十进制数字串，所以方言不一致时不能靠猜：把 mid 当下标会让回补页读到
 * 空页并 `end: true`（消息永远丢掉），把下标当 mid 会反复重读同一段（候选重复）。
 */
export type CursorDialect = 'offset' | 'message_id';

/** 适配器方言：mock 用下标分页，真实适配器用消息 mid。 */
export function cursorDialectOf(mode: AdapterMode): CursorDialect {
  return mode === 'mock' ? 'offset' : 'message_id';
}

/**
 * 游标值里的**命名空间前缀**。`db/migrations` 冻结（不能加列），所以方言直接
 * 写进值本身：`mid:20174` / `off:20`。
 *
 * 前缀是方言的**唯一持久化事实**：重启、换进程、多进程都还读得到，不依赖任何
 * 进程内记忆。进程内的 `cursorDialects` 只剩「同一进程内显式换适配器」的快速
 * 失败用途。
 */
export const CURSOR_DIALECT_NAMESPACE: Record<CursorDialect, string> = {
  offset: 'off',
  message_id: 'mid',
};

const DIALECT_BY_NAMESPACE = new Map<string, CursorDialect>(
  (Object.entries(CURSOR_DIALECT_NAMESPACE) as [CursorDialect, string][]).map(
    ([dialect, prefix]) => [prefix, dialect],
  ),
);

export interface ParsedCursorValue {
  /** 值里写着的方言；`null` = 没有前缀的旧游标（可疑态）。 */
  dialect: CursorDialect | null;
  /** 交给适配器的裸值（前缀已剥掉）。 */
  value: string;
  /** 库里的原样。 */
  raw: string;
}

/** 解析一列游标值：剥前缀，回答「它写着哪套方言」。 */
export function parseCursorValue(raw: string | null | undefined): ParsedCursorValue | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return null;
  const separator = text.indexOf(':');
  if (separator > 0) {
    const dialect = DIALECT_BY_NAMESPACE.get(text.slice(0, separator));
    const value = text.slice(separator + 1).trim();
    if (dialect !== undefined && value !== '') return { dialect, value, raw: text };
  }
  // 没有前缀（旧游标）或形状不认识：按裸值处理，方言未知。
  return { dialect: null, value: text, raw: text };
}

/**
 * 写一列游标值：加上当前方言的前缀。
 *
 * `dialect === null`（没有 runtime 的纯单元测试）时退化成裸值——那是旧格式，
 * 读侧会把它当可疑态处理，不会假装知道方言。
 */
export function formatCursorValue(
  dialect: CursorDialect | null,
  value: string | number | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = String(value).trim();
  if (text === '') return null;
  if (dialect === null) return text;
  return `${CURSOR_DIALECT_NAMESPACE[dialect]}:${text}`;
}

/** 读侧结论：这一列游标与当前适配器方言是什么关系。 */
export type CursorDialectVerdict =
  | { kind: 'empty' }
  /** 前缀一致（或无前缀但本进程已认领）。 */
  | { kind: 'ok'; value: string }
  /** 旧游标（无前缀）：认领当前方言，但处于可疑态（读到空页即判方言不符）。 */
  | { kind: 'legacy'; value: string }
  /** 前缀写明的方言与当前适配器不符。 */
  | { kind: 'mismatch'; stored: CursorDialect; value: string };

export function inspectCursorValue(
  raw: string | null | undefined,
  dialect: CursorDialect,
): CursorDialectVerdict {
  const parsed = parseCursorValue(raw);
  if (!parsed) return { kind: 'empty' };
  if (parsed.dialect === null) return { kind: 'legacy', value: parsed.value };
  if (parsed.dialect !== dialect) return { kind: 'mismatch', stored: parsed.dialect, value: parsed.value };
  return { kind: 'ok', value: parsed.value };
}

/**
 * 这一拍拿到的游标方言结论（`planScan` 的 `cursorDialect` 字段）。
 *
 * - `legacy`：旧游标无前缀，已按当前方言认领。扫描读到「空页 + end」时必须判成
 *   方言不符（而不是「历史扫完了」），清游标后从头部重扫；
 * - `recover`：前缀写着另一套方言（重启后才会看到，进程内会被
 *   `CursorDialectMismatchError` 抢先挡掉）。调用方必须先清游标再扫。
 */
export interface ScanCursorDialectFacts {
  state: 'legacy' | 'recover';
  /** 可疑/不符的是哪一列。`latest` 不参与分页读取（只作诊断），`backfill` 是读取位置。 */
  column: 'latest' | 'backfill';
  /** 值里写着的方言（`null` = 旧游标无前缀）。 */
  stored: CursorDialect | null;
  requested: CursorDialect;
  /** 可疑/不符的那一列裸值。 */
  cursor: string;
}

/** 「清游标 + 从头部重扫」的请求（`recoverCursorDialect` 的入参）。 */
export interface CursorRecoveryRequest {
  subscriptionId: number;
  reason: 'dialect_changed' | 'legacy_cursor_empty_page';
  stored: CursorDialect | null;
  requested: CursorDialect;
  cursor: string;
  /** 被清掉的原值（事件留证）。 */
  cleared: { latest: string | null; backfill: string | null };
}

/**
 * 「先清游标、再从头部重扫」的流转信号（`scan-run` 内部抛出/捕获）。
 *
 * 不是用户可见错误：`runScan` 捕获后调 `recoverCursorDialect` 再重扫一次；
 * 只有重扫后仍然不符才会落进 `failed`。
 */
export class CursorRecoverySignal extends Error {
  readonly request: CursorRecoveryRequest;

  constructor(request: CursorRecoveryRequest) {
    super(`订阅 #${request.subscriptionId} 的游标需要重置：${request.reason}`);
    this.name = 'CursorRecoverySignal';
    this.request = request;
  }
}

/** 存的游标与当前适配器方言不一致：分页位置不能跨适配器复用。 */
export class CursorDialectMismatchError extends Error {
  readonly subscriptionId: number;
  /** 这条订阅的游标是哪套方言写下的。 */
  readonly stored: CursorDialect;
  /** 当前适配器的方言。 */
  readonly requested: CursorDialect;
  readonly cursor: string | null;

  constructor(input: {
    subscriptionId: number;
    stored: CursorDialect;
    requested: CursorDialect;
    cursor: string | null;
  }) {
    super(
      `订阅 #${input.subscriptionId} 的游标是 ${input.stored} 方言（${input.cursor ?? '∅'}），` +
        `当前适配器用 ${input.requested} 方言：切换适配器后不能复用分页位置，` +
        '请重置该订阅的游标后再扫描',
    );
    this.name = 'CursorDialectMismatchError';
    this.subscriptionId = input.subscriptionId;
    this.stored = input.stored;
    this.requested = input.requested;
    this.cursor = input.cursor;
  }
}

/**
 * 进程内记「这条订阅最近一次是用哪套方言扫的」。
 *
 * **只是快速失败用的快路径**：持久化事实在游标值的前缀里（重启后 Map 为空，
 * 依然能靠前缀判出方言不符）。因此这里的「不知道」不再等于「随便认领」。
 */
const cursorDialects = new Map<number, CursorDialect>();

/** 测试钩子：清空方言记录（`createTestApp` 每个 app 调一次，避免用例互染）。 */
export function resetCursorDialectsForTests(): void {
  cursorDialects.clear();
}

/** 这条订阅的游标方言（`undefined` = 本进程还没为它认领过）。 */
export function cursorDialectFor(subscriptionId: number): CursorDialect | undefined {
  return cursorDialects.get(subscriptionId);
}

/**
 * 当前进程的适配器方言；`null` = 没有 runtime（纯单元测试）。
 *
 * 写点（`recordScan` / `seedBackfill`）与 `planScan` 的默认方言都问这里，
 * 调用方不必（也不能，例如 `services/qq/**`）自己传。
 */
export function activeCursorDialect(): CursorDialect | null {
  try {
    return cursorDialectOf(getAdapter().mode);
  } catch {
    return null;
  }
}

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

/**
 * Cursor facts of one subscription (`null` facts when it was never scanned).
 *
 * 两个位置都是**库里原样**（可能带 `mid:` / `off:` 前缀）。`planScan` 负责剥
 * 前缀后再交给适配器，见 `parseCursorValue`。
 */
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

/**
 * 游标方言的准入判定（S5/E5 + 补丁 2）。
 *
 * 顺序要紧：
 *  1. **快路径**：本进程记过这条订阅、记的方言与当前不同、库里还有游标 ⇒
 *     抛 `CursorDialectMismatchError`（同一进程内显式换适配器时立刻失败）；
 *  2. **持久化事实**：值里的前缀与当前方言不符 ⇒ 返回 `recover`（重启后的生产
 *     路径；`planScan` 只读，清理由调用方走 `recoverCursorDialect`）；
 *  3. **旧游标**：没有前缀 ⇒ 认领当前方言并返回 `legacy`（可疑态，读到空页即
 *     判方言不符）。
 */
function noteCursorDialect(
  subscriptionId: number,
  cursor: CursorState,
  dialect: CursorDialect,
): ScanCursorDialectFacts | undefined {
  const latest = inspectCursorValue(cursor.latestCursor, dialect);
  const backfill = inspectCursorValue(cursor.backfillCursor, dialect);
  const hasStored = latest.kind !== 'empty' || backfill.kind !== 'empty';

  const known = cursorDialects.get(subscriptionId);
  if (known !== undefined && known !== dialect && hasStored) {
    throw new CursorDialectMismatchError({
      subscriptionId,
      stored: known,
      requested: dialect,
      cursor: cursor.latestCursor ?? cursor.backfillCursor,
    });
  }
  cursorDialects.set(subscriptionId, dialect);

  const mismatch = latest.kind === 'mismatch' ? latest : backfill.kind === 'mismatch' ? backfill : null;
  if (mismatch !== null && mismatch.kind === 'mismatch') {
    return {
      state: 'recover',
      column: latest.kind === 'mismatch' ? 'latest' : 'backfill',
      stored: mismatch.stored,
      requested: dialect,
      cursor: mismatch.value,
    };
  }

  // 旧游标：优先报 backfill（它是真正的读取位置）。
  if (backfill.kind === 'legacy') {
    return { state: 'legacy', column: 'backfill', stored: null, requested: dialect, cursor: backfill.value };
  }
  if (latest.kind === 'legacy') {
    return { state: 'legacy', column: 'latest', stored: null, requested: dialect, cursor: latest.value };
  }
  return undefined;
}

/**
 * 清掉一条订阅的两个游标位置，并把方言认领给当前适配器，记一条事件。
 *
 * `subscription_cursors` 的写入口只有：`recordScan`（列）、`seedBackfill`（播种）、
 * 本函数与 `resetForSourceChange`（整行 DELETE）。「方言不符 → 从头部重扫」必须
 * 走这里，否则事件与方言认领会漏半边。
 */
export function recoverCursorDialect(input: CursorRecoveryRequest): void {
  run('DELETE FROM subscription_cursors WHERE subscription_id = ?', input.subscriptionId);
  cursorDialects.set(input.subscriptionId, input.requested);
  try {
    recordEvent({
      severity: 'warning',
      category: 'subscription',
      refType: 'subscription',
      refId: input.subscriptionId,
      message:
        `订阅 #${input.subscriptionId} 的游标方言与当前适配器不符` +
        `（存 ${input.stored ?? '无前缀'}，用 ${input.requested}）：已清空游标并从头部重扫`,
      data: {
        reason: input.reason,
        stored: input.stored,
        requested: input.requested,
        cursor: input.cursor,
        clearedLatest: input.cleared.latest,
        clearedBackfill: input.cleared.backfill,
      },
    });
  } catch {
    /* 观测不能影响扫描 */
  }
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
  // 方言：显式传参优先（scan-run 一定传 `cursorDialectOf(adapter.mode)`）。
  const dialect = options.dialect ?? null;
  const dialectFacts =
    dialect === null ? undefined : noteCursorDialect(subscription.id, cursor, dialect);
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

  // 方言不符（重启后看到前缀矛盾）：不能拿这条游标继续分页 —— 当作「从头部重来」，
  // 由调用方清游标后重扫（`cursorDialect` 里带着请求）。
  const recoverCursor = dialectFacts?.state === 'recover';
  return {
    subscriptionId: subscription.id,
    mode,
    manual,
    headPages: 1,
    backfillDue: backfillPages > 0 && !cursor.backfillDone,
    backfillPages,
    backfillPagesBefore: cursor.backfillPages,
    // 交给适配器的永远是裸值（前缀只是方言标记）。
    backfillCursor: recoverCursor ? null : (parseCursorValue(cursor.backfillCursor)?.value ?? null),
    backfillRestartsAtHead: recoverCursor || cursor.backfillPages === 0,
    backfillDone: cursor.backfillDone,
    catchUpActive,
    catchUpRemaining,
    seedCatchUpPages,
    seeded,
    isMovie,
    ...(dialectFacts === undefined ? {} : { cursorDialect: dialectFacts }),
  };
}

/* ------------------------------------------------------------------ recording */

/**
 * Partial cursor observation written by one scan step. Only the fields present
 * are touched, so the latest and backfill sides stay independently observable.
 */
/** 写游标时的方言（`undefined` = 由 `activeCursorDialect()` 决定）。 */
export interface ScanWriteOptions {
  dialect?: CursorDialect;
}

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
export function recordScan(
  subscriptionId: number,
  state: ScanRecord = {},
  options: ScanWriteOptions = {},
): CursorState {
  const scannedAt = (state.at ?? new Date()).toISOString();
  const row = readCursorRow(subscriptionId);
  // 两列都按**同一规则**加方言前缀：前缀是方言的唯一持久化事实。
  const dialect = options.dialect ?? activeCursorDialect();
  const latestCursor = formatCursorValue(dialect, state.latestCursor);
  const backfillCursor = formatCursorValue(dialect, state.backfill);
  if (dialect !== null) cursorDialects.set(subscriptionId, dialect);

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
      latestCursor ?? null,
      state.latestCursor === undefined ? null : scannedAt,
      backfillCursor ?? null,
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
    params.push(latestCursor ?? null, scannedAt);
  }
  if (state.backfill !== undefined) {
    assignments.push('backfill_cursor = ?', 'backfill_scanned_at = ?');
    params.push(backfillCursor ?? null, scannedAt);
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
export function seedBackfill(
  subscriptionId: number,
  cursor: string | null,
  options: ScanWriteOptions = {},
): void {
  // 播种位置也是一个**分页位置**：与 `recordScan` 用同一条前缀规则，两列不许
  // 各写一半。数字校验只看裸值（非数字的位置会被下一次扫描跳过）。
  const raw = parseCursorValue(cursor)?.value ?? '';
  if (!/^\d+$/.test(raw)) return;
  const dialect = options.dialect ?? activeCursorDialect();
  const stored = formatCursorValue(dialect, raw) ?? raw;
  if (dialect !== null) cursorDialects.set(subscriptionId, dialect);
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
    stored,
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
