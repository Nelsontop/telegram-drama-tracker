import { all, get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso } from '../lib/util.ts';
import { getAdapter } from '../runtime.ts';
import { isAdapterError, type WebAdapter, type WebMessage } from '../adapters/types.ts';
import {
  isMaintenanceActive,
  rebuildOrEscalate,
  type RetirementInfo,
  type TaskDTO,
  type TaskRow,
} from './task-queue.ts';
import { resolveDramaVarietyFormat } from './coverage.ts';
import {
  dramaAliases,
  replaceSubscriptionFallbackEpisodes,
  replaceSubscriptionKeywords,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
} from './catalog.ts';
import {
  compareCandidatesByPreference,
  matchMessage,
  qualityRank,
  type MatchContext,
  type Quality,
} from './matcher.ts';
import { mediaMetaOf } from './resolution.ts';
import { getSettings } from './settings.ts';
import { isUsable, maxUsableEpisode } from './candidates.ts';
import {
  alreadyHave,
  archivedSegmentsByUnit,
  expectedSegments,
  maxLiveEpisode,
  unitKey,
} from './units.ts';
import { findDrama, findSource, type CandidateRow, type DramaRow } from './download.ts';
import { hasLiveTask, requestMovie } from './queueing.ts';
import { cursorState, resetForSourceChange, seedBackfill } from './scan-plan.ts';
import {
  runScan,
  type ScanHooks,
  type ScanOutcome,
} from './scan-run.ts';
import { matchContextFor } from './match-context.ts';

/**
 * Subscription scheduler (contract §5 "调度", VS05).
 *
 * This module owns *when* a subscription is scanned: the due query, the
 * per-subscription cursor helpers, the automatic source switch, the fallback
 * subscriptions a retirement may create, and the manual trigger. *What* one
 * scan does — cursor advance, ingest, cross-source reuse, coverage, queueing —
 * lives in `./scan-run.ts` and is consumed through `ScanOutcome`.
 *
 * Simplification (documented in docs): `next_run_at` is persisted as a UTC
 * ISO timestamp computed from `now + schedule_interval_seconds`. The stored
 * `timezone` is kept for display/diagnostics; daylight-saving aware local
 * wall-clock scheduling is intentionally out of scope for the first version.
 */

// Scan-family functions keep their historical import path for existing
// importers (routes, reconcile, catalog, tests). They are implemented once, in
// `./scan-run.ts`; nothing here re-implements a scan decision.
export {
  ingestCandidateMessages,
  refreshCrossSourceCandidates,
  relinkSegmentContinuations,
  seedDiscoveredMessages,
  type CrossSourceRefreshResult,
  type SeedDiscoveredResult,
} from './scan-run.ts';

// The matcher context is shared by the scan, the preview and reconciliation, so
// it lives next to the matcher rather than inside the scan module. This wrapper
// keeps the historical positional call shape for existing importers (routes,
// reconcile, tests); the builder itself has exactly one implementation.
export function buildMatchContext(subscription: SubscriptionRow, drama: DramaRow): MatchContext {
  return matchContextFor({ drama, subscription });
}

export interface SubscriptionRow {
  id: number;
  drama_id: number;
  source_id: number;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  enabled: number;
  rule_version: number;
  last_scan_at: string | null;
  next_run_at: string | null;
  /** 'primary' (drama rule) or 'fallback' (per-episode helper, migration 015). */
  kind: string;
  /** Temporary bypass of the global minimum download size floor (migration 020). */
  allow_small_files: number;
  /** Last automatic source-switch probe, ISO (migration 023; cooldown anchor). */
  auto_switch_probe_at: string | null;
  /** Highest episode the current source was ever seen at (migration 023, monotonic). */
  auto_switch_seen_max: number;
  /**
   * How the last probe ended (migration 024): `null` (never probed / manual
   * source change reset), `'no_better_source'`, `'flood_wait'` or `'switched'`.
   * Drives the cooldown length.
   */
  auto_switch_probe_outcome: string | null;
  /** Last successful automatic switch, ISO (migration 023, history only). */
  auto_switch_at: string | null;
  /** Successful automatic switches (migration 023, history only). */
  auto_switch_count: number;
  created_at: string;
  updated_at: string;
}

/** Target episode of a fallback subscription. */
interface FallbackEpisodeTarget {
  season: number;
  episode: number;
}

export interface SchedulerTickResult {
  due: number;
  scanned: number;
  ingested: number;
  tasksCreated: number;
  errors: number;
}

const MAX_SUBSCRIPTIONS_PER_TICK = 5;
/** Safety re-check delay when scanning fails (never a tight retry loop). */
const ERROR_RECHECK_SECONDS = 120;

function clampEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Other sources a retired episode may be retried from (default 2). */
function fallbackMaxSources(): number {
  return clampEnvInt('FALLBACK_MAX_SOURCES', 2, 1, 5);
}

/* ------------------------------------------- automatic source switch (023) */

/**
 * Automatic source switch (docs/implementation/auto-switch-source-plan.md).
 *
 * All three knobs are read at call time (same convention as the catch-up knobs
 * above) so tests and an operator can tune behaviour without a redeploy; the
 * only persistent state lives in the `subscriptions.auto_switch_*` columns.
 */
function autoSwitchSourceEnabled(): boolean {
  const raw = process.env.AUTO_SWITCH_SOURCE;
  if (raw === undefined || raw.trim() === '') return true;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** Minimum interval between two probes of the same subscription, in `target_ahead` mode (default 30min). */
function autoSwitchTargetCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_TARGET_COOLDOWN_SECONDS', 1800, 300, 86400);
}

/** Interval between two probes while a source merely looks stalled (default 1h). */
function autoSwitchStalledCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_STALLED_COOLDOWN_SECONDS', 3600, 300, 86400);
}

/**
 * Long cooldown after a probe that produced nothing to act on — no better
 * source (`stalled`) or a rate limit (default 6h).
 */
function autoSwitchCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_COOLDOWN_SECONDS', 21600, 300, 604800);
}

/** Outcome codes persisted in `subscriptions.auto_switch_probe_outcome` (migration 024). */
type AutoSwitchProbeOutcomeCode = 'no_better_source' | 'flood_wait' | 'switched';

/**
 * Cooldown of the *next* probe, given why this one is running and how the last
 * one ended (plan §2):
 * - a rate limit always wins: probing again while Telegram is still angry only
 *   extends the block, so `flood_wait` uses the long pause in every mode;
 * - a known aired target that is ahead is the next strongest signal → 30min
 *   (even after an empty probe: new episodes can appear right after a probe);
 * - a merely stalled source gets 1h, or the long pause when the last probe
 *   already came back empty.
 */
function autoSwitchCooldownFor(mode: AutoSwitchMode, lastOutcome: string | null): number {
  if (lastOutcome === 'flood_wait') return autoSwitchCooldownSeconds();
  if (mode === 'target_ahead') return autoSwitchTargetCooldownSeconds();
  if (lastOutcome === 'no_better_source') return autoSwitchCooldownSeconds();
  return autoSwitchStalledCooldownSeconds();
}

/** Remember a probe that did not switch (its outcome selects the next cooldown). */
function recordAutoSwitchProbeOutcome(
  subscriptionId: number,
  probeAt: string,
  outcome: AutoSwitchProbeOutcomeCode,
): void {
  run(
    `UPDATE subscriptions
        SET auto_switch_probe_at = ?, auto_switch_probe_outcome = ?
      WHERE id = ?`,
    probeAt,
    outcome,
    subscriptionId,
  );
}

/** Other sources probed per lag (default 3). */
function autoSwitchMaxSources(): number {
  return clampEnvInt('AUTO_SWITCH_MAX_SOURCES', 3, 1, 5);
}

/** One search page per query: discovery, not a full channel sweep. */
const AUTO_SWITCH_SEARCH_LIMIT = 50;

/**
 * Target episodes of a fallback subscription (`subscription_fallback_episodes`).
 * Malformed legacy entries were already dropped when the table was backfilled /
 * written, so the query result is clean.
 */
function parseFallbackEpisodes(subscriptionId: number): FallbackEpisodeTarget[] {
  return subscriptionFallbackEpisodes(subscriptionId).map((item) => ({
    season: item.season,
    episode: item.episode,
  }));
}

/*
 * Package 1 (robustness review 风险 1): cursors are per subscription, not per
 * source. One source can feed several subscriptions; a shared cursor let the
 * first subscription advance the position used by the next one, which skipped
 * episodes permanently. Each subscription now keeps a *latest* position (head
 * sweep, so new episodes are never missed) and a *backfill* position (older
 * history sweep) that only ever moves towards older messages.
 *
 * The positions themselves are owned by `./scan-plan.ts`; this module only
 * decides *when* to plan, record and settle a scan.
 */

/**
 * Backfill pages a subscription already read (`0` when the cursor row does not
 * exist yet, i.e. it has never backfilled). The QQ watch flow uses it to pick
 * the budget for its first catch-up without reading the cursor state directly.
 */
export function getBackfillPages(subscriptionId: number): number {
  return cursorState(subscriptionId).backfillPages;
}

/**
 * Older pages the subscription's initial catch-up still has to read. `0` means
 * no catch-up is pending: either it never applied (pre-migration rows) or it
 * already finished. A subscription without a cursor row has never been scanned,
 * so no catch-up has started; the first scan seeds the row.
 */
export function getInitialCatchupRemaining(subscriptionId: number): number {
  return Math.max(0, Number(cursorState(subscriptionId).catchUpRemaining ?? 0));
}

/** Search-first backfill seed (owner: `./scan-plan.ts`); re-exported for QQ. */
export { seedBackfill as seedSubscriptionBackfill } from './scan-plan.ts';

const FALLBACK_EVENT_CATEGORY = 'episode.fallback';

function fallbackTargetKey(target: FallbackEpisodeTarget): string {
  return `${target.season}x${target.episode}`;
}

function fallbackTargetLabel(target: FallbackEpisodeTarget): string {
  return `S${String(target.season).padStart(2, '0')}E${String(target.episode).padStart(2, '0')}`;
}

/**
 * `true` when the fallback target has nothing left to fetch: every expected
 * segment of its unit is archived.
 *
 * ADR-0007: availability is `units.alreadyHave()`'s answer, never a media
 * `COUNT(*)`. It answers per segment, so a 期 split into segments is only "had"
 * when every expected segment is — asking about segment 1 alone declared a
 * half-archived split 期 satisfied, disabled the fallback and left the remaining
 * segments without a retry.
 *
 * `archivedByUnit` is the caller's bulk negative pre-check: `alreadyHave()` costs
 * several reads when the answer is no, and a unit with no usable archive rows at
 * all cannot be had. One grouped read covers a whole drama, so a loop over
 * targets does not turn into a query per segment.
 */
function fallbackTargetArchived(
  drama: DramaRow,
  archivedByUnit: Map<string, Set<number>>,
  target: FallbackEpisodeTarget,
): boolean {
  if ((archivedByUnit.get(unitKey(target.season, target.episode))?.size ?? 0) === 0) return false;
  const mediaType = drama.media_type ?? 'tv';
  return expectedSegments({ dramaId: drama.id, ...target }).every((segment) =>
    alreadyHave({ dramaId: drama.id, mediaType, ...target, segment }),
  );
}

/**
 * `true` when this source already failed for the episode: it has no usable
 * candidate and at least one retired (rejected/excluded) candidate. A source
 * with no candidate at all is not written off — it may simply not have been
 * scanned yet or may post the episode later.
 */
function sourceExhaustedForTarget(
  dramaId: number,
  sourceId: number,
  target: FallbackEpisodeTarget,
): boolean {
  const rows = all<{ review_state: string; verdict: string }>(
    `SELECT review_state, verdict FROM candidates
      WHERE drama_id = ? AND source_id = ? AND episode_number = ?
        AND COALESCE(season_number, 1) = ?`,
    dramaId,
    sourceId,
    target.episode,
    target.season,
  );
  if (rows.length === 0) return false;
  if (rows.some((row) => isUsable(row))) return false;
  return rows.some((row) => row.review_state === 'rejected' || row.verdict === 'excluded');
}

/**
 * Per-episode automatic source fallback (docs/implementation/episode-fallback-plan.md).
 *
 * Called after an exhausted task was retired. The primary subscription is never
 * touched: up to `FALLBACK_MAX_SOURCES` other configured sources get a short-lived
 * `kind='fallback'` subscription that only tracks the failed episode. A source
 * whose only candidate for this episode was already retired is never revived, so
 * the chain always shrinks and cannot loop.
 */
function ensureFallbackSubscriptions(
  task: TaskRow,
  candidate: CandidateRow | undefined,
  ref: { season: number | null; episode: number | null },
  now: Date,
): void {
  if (task.drama_id === null || ref.season === null || ref.episode === null) return;
  const drama = findDrama(task.drama_id);
  // A movie is a single resource, not an episode gap.
  if (!drama || drama.media_type === 'movie') return;
  // Date-named variety fallbacks are disabled (plan §4): a per-episode fallback
  // target has no meaning for date units, so the task stays on the manual path.
  if (drama.media_type === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date') return;
  const primary = get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
    drama.id,
  );
  if (!primary) return;

  const target: FallbackEpisodeTarget = { season: ref.season, episode: ref.episode };
  const targetLabel = fallbackTargetLabel(target);
  const failedSourceId = candidate?.source_id ?? null;

  // The failing source must stop scanning: a retired fallback is disabled and
  // loses its targets so the next retirement can never re-enable it.
  if (candidate) {
    const failed = get<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE id = ?',
      candidate.subscription_id,
    );
    if (failed && failed.kind === 'fallback' && failed.enabled === 1) {
      run(
        `UPDATE subscriptions
            SET enabled = 0, updated_at = ?
          WHERE id = ? AND kind = 'fallback'`,
        nowIso(),
        failed.id,
      );
      replaceSubscriptionFallbackEpisodes(failed.id, []);
      recordEvent({
        category: FALLBACK_EVENT_CATEGORY,
        severity: 'warning',
        refType: 'subscription',
        refId: failed.id,
        message: `备用订阅 #${failed.id} 补集失败，已停用（来源 #${failed.source_id}）`,
        data: { subscriptionId: failed.id, dramaId: drama.id, ...target },
      });
    }
  }

  // The episode may have been filled by another source (or a manual task) while
  // this task was retrying: no fallback is needed then. A split 期 counts as
  // filled only when every one of its segments is archived, not just segment 1.
  if (
    fallbackTargetArchived(drama, archivedSegmentsByUnit(drama.id), target) ||
    hasLiveTask(drama.id, target.season, target.episode)
  ) {
    return;
  }

  const sources = all<{ id: number; title: string }>(
    'SELECT id, title FROM sources WHERE id != ? AND id != ? ORDER BY id ASC',
    primary.source_id,
    failedSourceId ?? -1,
  ).slice(0, fallbackMaxSources());

  const enabledSources: { id: number; title: string }[] = [];
  const primaryInclude = subscriptionKeywords(primary.id, 'include');
  const primaryExclude = subscriptionKeywords(primary.id, 'exclude');
  for (const source of sources) {
    const existing = get<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE drama_id = ? AND source_id = ?',
      drama.id,
      source.id,
    );
    if (existing) {
      const targets = parseFallbackEpisodes(existing.id);
      // A source whose only candidate for this episode was rejected by an
      // earlier retirement has already failed: reviving it would recreate the
      // loop the disable prevents. A source that merely stopped scanning
      // (another subscription held a live task, or it finished) stays eligible.
      if (sourceExhaustedForTarget(drama.id, source.id, target)) continue;
      if (!targets.some((item) => fallbackTargetKey(item) === fallbackTargetKey(target))) {
        targets.push(target);
      }
      run(
        `UPDATE subscriptions
            SET kind = 'fallback', enabled = 1,
                quality_pref = ?, start_episode = ?,
                schedule_interval_seconds = ?, timezone = ?, next_run_at = NULL, updated_at = ?
          WHERE id = ?`,
        primary.quality_pref,
        primary.start_episode,
        primary.schedule_interval_seconds,
        primary.timezone,
        nowIso(),
        existing.id,
      );
      replaceSubscriptionKeywords(existing.id, 'include', primaryInclude);
      replaceSubscriptionKeywords(existing.id, 'exclude', primaryExclude);
      replaceSubscriptionFallbackEpisodes(existing.id, targets);
    } else {
      const inserted = run(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at,
            next_run_at, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, NULL, NULL, 'fallback', ?, ?)`,
        drama.id,
        source.id,
        primary.quality_pref,
        primary.start_episode,
        primary.schedule_interval_seconds,
        primary.timezone,
        nowIso(),
        nowIso(),
      );
      replaceSubscriptionKeywords(inserted.lastInsertRowid, 'include', primaryInclude);
      replaceSubscriptionKeywords(inserted.lastInsertRowid, 'exclude', primaryExclude);
      replaceSubscriptionFallbackEpisodes(inserted.lastInsertRowid, [target]);
    }
    enabledSources.push(source);
  }

  if (enabledSources.length === 0) {
    recordEvent({
      category: FALLBACK_EVENT_CATEGORY,
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 退休（${targetLabel}）无可用的备用源`,
      data: { taskId: task.id, dramaId: drama.id, ...target, failedSourceId },
    });
    return;
  }
  recordEvent({
    category: FALLBACK_EVENT_CATEGORY,
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 退休，已自动开启备用源补集：来源 ${enabledSources.map((source) => source.title).join('/')}，目标 ${targetLabel}`,
    data: {
      taskId: task.id,
      dramaId: drama.id,
      ...target,
      primarySourceId: primary.source_id,
      failedSourceId,
      fallbackSourceIds: enabledSources.map((source) => source.id),
      fallbackSourceNames: enabledSources.map((source) => source.title),
    },
  });
}

/**
 * Disable a fallback subscription once every target episode is archived or has a
 * live task. Tasks download independently, so a live task is a complete
 * hand-off; an episode is only archived once all its segments are (ADR-0007).
 */
function completeFallbackIfSatisfied(
  subscription: SubscriptionRow,
  drama: DramaRow,
  now: Date,
): void {
  if (subscription.kind !== 'fallback') return;
  const targets = parseFallbackEpisodes(subscription.id);
  if (targets.length === 0) return;
  // One grouped archive read for every target of this drama.
  const archivedByUnit = archivedSegmentsByUnit(drama.id);
  const satisfied = targets.every(
    (target) =>
      fallbackTargetArchived(drama, archivedByUnit, target) ||
      hasLiveTask(drama.id, target.season, target.episode),
  );
  if (!satisfied) return;
  const result = run(
    `UPDATE subscriptions
        SET enabled = 0, updated_at = ?
      WHERE id = ? AND kind = 'fallback'`,
    nowIso(),
    subscription.id,
  );
  if (result.changes !== 1) return;
  replaceSubscriptionFallbackEpisodes(subscription.id, []);
  recordEvent({
    category: FALLBACK_EVENT_CATEGORY,
    severity: 'info',
    refType: 'subscription',
    refId: subscription.id,
    message: `备用订阅 #${subscription.id} 目标集已全部有任务/媒体，已自动停用`,
    data: { subscriptionId: subscription.id, dramaId: drama.id, targets },
  });
}

/**
 * A fallback stops scanning as soon as its target has a live task, but that
 * task can still fail. Subscription-driven retirement only runs while a
 * subscription scans, so disabled fallbacks get a small sweep here: their failed
 * tasks follow the same backoff → retire loop, and an exhausted one advances the
 * episode to the next source (`ensureFallbackSubscriptions`).
 */
function sweepDisabledFallbackTasks(now: Date): void {
  const rows = all<TaskRow>(
    `SELECT t.* FROM download_tasks t
       JOIN candidates c ON c.id = t.candidate_id
       JOIN subscriptions s ON s.id = c.subscription_id
      WHERE t.state = 'failed' AND s.kind = 'fallback' AND s.enabled = 0
      ORDER BY t.id ASC
      LIMIT 20`,
  );
  for (const task of rows) rebuildOrEscalate(task, now, advanceFallbackAfterRetire);
}

/**
 * Retirement side effect that stays in the scheduler: a retired episode is
 * retried from other configured sources (`queueing` never knows about fallback
 * subscriptions). One hook shared by every retirement call site.
 */
function advanceFallbackAfterRetire(info: RetirementInfo): void {
  ensureFallbackSubscriptions(
    info.task,
    info.candidate,
    { season: info.season, episode: info.episode },
    info.now,
  );
}

/**
 * Side effects every scan gets from the scheduler: fallback subscriptions are
 * the scheduler's bookkeeping, so `scan-run` receives them as hooks instead of
 * importing this module back.
 */
const SCAN_HOOKS: ScanHooks = {
  onRetiredTask: advanceFallbackAfterRetire,
  onQueueSettled: ({ subscription, drama, now }) =>
    completeFallbackIfSatisfied(subscription, drama, now),
};

export type MovieDownloadErrorCode =
  | 'not_movie'
  | 'no_subscription'
  | 'no_candidate'
  | 'already_have'
  | 'active_task';

export interface MovieDownloadResult {
  ok: boolean;
  code?: MovieDownloadErrorCode;
  message: string;
  taskId?: number;
  created?: boolean;
  targetPath?: string;
  task?: TaskDTO;
}

/**
 * task-36 manual/automated movie download: one-click create (or reuse) the single
 * resource task. The decision itself lives in `requestMovie()`; this wrapper only
 * maps the outcome back to the historical `MovieDownloadResult` codes/messages.
 * The movie file is anchored to the internal S01E01 episode row because
 * `media_files.episode_id` is NOT NULL (UI hides episode semantics for movies).
 */
export function startMovieDownload(
  dramaId: number,
  options: { automated?: boolean } = {},
): MovieDownloadResult {
  const drama = findDrama(dramaId);
  if (!drama) return { ok: false, code: 'not_movie', message: '剧集不存在' };
  if (drama.media_type !== 'movie') {
    return {
      ok: false,
      code: 'not_movie',
      message: '该剧不是电影类型（mediaType=movie），请使用剧集下载接口',
    };
  }
  const subscription = findSubscriptionByDrama(dramaId);
  if (!subscription) {
    return { ok: false, code: 'no_subscription', message: '请先保存该剧的订阅规则（来源与匹配规则）' };
  }
  const automated = options.automated === true;
  const outcome = requestMovie(subscription, drama, {
    mode: automated ? 'scheduled' : 'manual',
    automated,
  });
  const entry = outcome.units[0];
  if (entry === undefined) {
    return {
      ok: false,
      code: 'no_candidate',
      message: '未找到可下载的电影资源：请先在详情页「扫描电影资源」或稍后重试',
    };
  }
  if (entry.reason === 'already_archived') {
    return { ok: false, code: 'already_have', message: '该电影已入库，无需重复下载' };
  }
  if (entry.reason === 'live_task') {
    return {
      ok: false,
      code: 'active_task',
      message: '该电影已有进行中的下载任务',
      ...(entry.existingTaskId === null ? {} : { taskId: entry.existingTaskId }),
    };
  }
  if (entry.status === 'blocked') {
    return {
      ok: false,
      code: 'no_candidate',
      message: '未找到可下载的电影资源：请先在详情页「扫描电影资源」或稍后重试',
    };
  }
  const created = entry.status === 'created';
  return {
    ok: true,
    message: created ? '已创建电影下载任务，开始下载' : '该电影已有下载任务',
    ...(entry.taskId === null ? {} : { taskId: entry.taskId }),
    created,
    ...(entry.task === null ? {} : { targetPath: entry.task.targetPath, task: entry.task }),
  };
}

/* --------------------------------------- automatic source switch (023) */

/** Why the bound source looked lagging. */
export type AutoSwitchMode = 'target_ahead' | 'stalled';

/**
 * Outcome code of one lag check. Exported for tests/diagnostics; only
 * `'switched'` changes the subscription (the switch writes its own event).
 */
export type AutoSwitchReason =
  | 'switched'
  | 'disabled'
  | 'already_running'
  | 'not_eligible'
  | 'nothing_covered'
  | 'not_lagging'
  | 'cooldown'
  | 'no_candidate_source'
  | 'no_better_source'
  | 'lost_race'
  | 'flood_wait'
  | 'error';

/** One probed source, as recorded in the switch event / result. */
export interface AutoSwitchProbeSource {
  sourceId: number;
  sourceTitle: string;
  /** Highest matched episode above the baseline. */
  maxEpisode: number;
  /** Accepted episode numbers above the baseline, ascending. */
  episodes: number[];
  /** Best quality rank among the accepted hits (0 = unlabelled). */
  qualityRank: number;
}

export interface AutoSwitchResult {
  switched: boolean;
  reason: AutoSwitchReason;
  mode: AutoSwitchMode | null;
  fromSourceId: number | null;
  toSourceId: number | null;
  /** Highest episode of the *current* source (matched/confirmed candidates). */
  fromMax: number;
  /** Highest episode found on the winning source. */
  toMax: number;
  /** Only hits above this episode may win (`max(coveredMax, currentMax)`). */
  baseline: number;
  /** Episodes the new source adds (ascending). */
  episodes: number[];
  /** Every probed source (source id order). */
  probe: AutoSwitchProbeSource[];
  /** Statistics of the immediate re-scan on the new source (merged into the tick). */
  rescan: { scanned: number; ingested: number; tasksCreated: number };
}

/** Source row shape the probe needs (`channel_key` for the search call). */
interface AutoSwitchSource {
  id: number;
  title: string;
  channel_key: string;
}

/** One accepted search hit: the message plus its episode/quality + measured media. */
interface AutoSwitchHit {
  message: WebMessage;
  episode: number;
  quality: number;
  /** 实测体积/分辨率/时长（migration 032 的列）；适配器没给就是 null。 */
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
}

interface AutoSwitchSourceHit extends AutoSwitchProbeSource {
  /** Seed messages of this source (`matched` hits above the baseline). */
  messages: WebMessage[];
  /**
   * 该来源"代表条目"的实测媒体数据（最高画质那条）：跨来源比较画质打平时，
   * 用它跑与选源相同的比较器，避免换源换到一个体积更大的同档位文件。
   */
  representative: {
    sizeBytes: number | null;
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
  };
}

interface AutoSwitchProbeOutcome {
  hits: AutoSwitchSourceHit[];
  /** Telegram told us to back off: stop probing immediately. */
  floodWait: boolean;
}

/**
 * Re-entrancy guard: the automatic switch kicks off an immediate re-scan of the
 * new source, and that re-scan must never probe again (one switch per tick).
 */
const autoSwitchInFlight = new Set<number>();

function emptyAutoSwitchResult(reason: AutoSwitchReason): AutoSwitchResult {
  return {
    switched: false,
    reason,
    mode: null,
    fromSourceId: null,
    toSourceId: null,
    fromMax: 0,
    toMax: 0,
    baseline: 0,
    episodes: [],
    probe: [],
    rescan: { scanned: 0, ingested: 0, tasksCreated: 0 },
  };
}

/**
 * Automatic primary-source switch (plan §2–§4).
 *
 * Called after a scheduled scan succeeded. If the bound source lags behind the
 * aired boundary (`target_ahead`) or stopped growing (`stalled`), the other
 * configured sources are searched once; the source that is furthest ahead is
 * persisted on the subscription ("fixed") and re-scanned immediately so the new
 * episodes are queued in the same tick.
 *
 * Never throws: probe/rescan problems are recorded as warning events so a
 * Telegram hiccup cannot fail the whole scheduler tick.
 */
export async function autoSwitchLaggingSource(
  subscriptionId: number,
  now: Date = new Date(),
): Promise<AutoSwitchResult> {
  if (!autoSwitchSourceEnabled()) return emptyAutoSwitchResult('disabled');
  if (autoSwitchInFlight.has(subscriptionId)) return emptyAutoSwitchResult('already_running');
  autoSwitchInFlight.add(subscriptionId);
  try {
    return await checkAndSwitchLaggingSource(subscriptionId, now);
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'subscription',
      refId: subscriptionId,
      message: `订阅 #${subscriptionId} 自动换源检查失败：${message}`,
    });
    return emptyAutoSwitchResult('error');
  } finally {
    autoSwitchInFlight.delete(subscriptionId);
  }
}

/** Highest usable episode of one source for one subscription (gate: `candidates.ts`). */
function maxUsableEpisodeOfSource(
  dramaId: number,
  subscriptionId: number,
  sourceId: number,
): number {
  return maxUsableEpisode(dramaId, { subscriptionId, sourceId });
}

/**
 * Highest archived episode of a drama (any source).
 *
 * "Archived" follows the coverage/reconcile rule (`verify_state <> 'missing'`):
 * a row whose file disappeared is not a usable episode, so it must not raise the
 * baseline and hide a genuine source lag.
 */
function maxArchivedEpisode(dramaId: number): number {
  const row = get<{ ep: number | null }>(
    `SELECT MAX(e.episode_number) AS ep
       FROM media_files m JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'`,
    dramaId,
  );
  const value = row?.ep ?? null;
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/**
 * Aired target of the drama (`null` = unknown, the only case where `stalled`
 * applies): a manual `aired_episodes` always wins; a completed drama knows its
 * total; anything else cannot say what "latest" means.
 */
function autoSwitchTarget(airedEpisodes: number | null, drama: DramaRow): number | null {
  const aired = Number(airedEpisodes ?? 0);
  if (Number.isFinite(aired) && aired > 0) return Math.trunc(aired);
  if (
    drama.status === 'completed' &&
    drama.total_episodes !== null &&
    Number(drama.total_episodes) > 0
  ) {
    return Math.trunc(Number(drama.total_episodes));
  }
  return null;
}

/**
 * `target_ahead`: we know what has aired and the current source is behind it.
 * `stalled`: nothing tells us the latest episode, so a source that has not grown
 * since the last scan (`seenMax`) is suspected of lagging — the cooldown check
 * keeps this from probing every tick.
 */
function resolveAutoSwitchMode(input: {
  target: number | null;
  coveredMax: number;
  currentMax: number;
  seenMax: number;
  totalEpisodes: number | null;
}): AutoSwitchMode | null {
  if (input.target !== null) {
    return input.target > input.coveredMax ? 'target_ahead' : null;
  }
  if (input.currentMax <= 0) return null;
  const total = input.totalEpisodes === null ? null : Number(input.totalEpisodes);
  if (total !== null && input.currentMax >= total) return null;
  // Growth on the current source means it is alive: no reason to probe yet.
  if (input.currentMax > input.seenMax) return null;
  return 'stalled';
}

/**
 * `true` when enough time passed since the last probe (or there was none).
 * The interval depends on the trigger mode and on how the last probe ended.
 */
function autoSwitchCooldownElapsed(
  probeAt: string | null,
  now: Date,
  mode: AutoSwitchMode,
  lastOutcome: string | null,
): boolean {
  if (probeAt === null || probeAt.trim() === '') return true;
  const last = Date.parse(probeAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= autoSwitchCooldownFor(mode, lastOutcome) * 1000;
}

/**
 * Sources eligible for a switch: not the current one, healthy, and without any
 * subscription row of this drama (`UNIQUE(drama_id, source_id)` would otherwise
 * collide; a per-episode fallback row counts too).
 */
function autoSwitchCandidateSources(dramaId: number, currentSourceId: number): AutoSwitchSource[] {
  return all<AutoSwitchSource>(
    `SELECT s.id, s.title, s.channel_key
       FROM sources s
      WHERE s.id <> ?
        AND COALESCE(s.health, '') <> 'reauth_required'
        AND NOT EXISTS (
          SELECT 1 FROM subscriptions sub WHERE sub.drama_id = ? AND sub.source_id = s.id
        )
      ORDER BY s.id ASC
      LIMIT ?`,
    currentSourceId,
    dramaId,
    autoSwitchMaxSources(),
  );
}

/** Search plan: title + aliases, de-duplicated, at most two queries (plan §3). */
function autoSwitchQueries(drama: DramaRow): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [drama.title, ...dramaAliases(drama.id)]) {
    const value = String(candidate ?? '').trim();
    const key = value.toLowerCase();
    if (value === '' || seen.has(key)) continue;
    seen.add(key);
    queries.push(value);
    if (queries.length >= 2) break;
  }
  return queries;
}

/**
 * One search page per query on one source. The matcher context (keywords,
 * quality, size, season/episode rules) is the same one the normal scan uses, so
 * a probe can never accept something the scan itself would reject.
 */
async function searchSourceForAutoSwitch(
  adapter: WebAdapter,
  context: MatchContext,
  source: AutoSwitchSource,
  queries: string[],
  baseline: number,
): Promise<AutoSwitchHit[]> {
  const hits = new Map<string, AutoSwitchHit>();
  for (const query of queries) {
    const page = await adapter.search({
      channelKey: source.channel_key,
      query,
      cursor: null,
      limit: AUTO_SWITCH_SEARCH_LIMIT,
    });
    for (const message of page.messages) {
      for (const attachment of message.attachments) {
        const decision = matchMessage(context, message, {
          attachmentKey: attachment.attachmentKey,
          fileName: attachment.fileName ?? '',
          sizeBytes: attachment.sizeBytes ?? null,
        });
        const episode = decision.episodeNumber;
        if (decision.verdict !== 'matched' || episode === null || episode <= baseline) continue;
        const quality = qualityRank(decision.quality);
        const meta = mediaMetaOf(attachment);
        const existing = hits.get(message.messageKey);
        // The same message can show up for both queries (title + alias): keep
        // the best rated attachment instead of counting it twice.
        if (!existing || quality > existing.quality) {
          hits.set(message.messageKey, {
            message,
            episode,
            quality,
            sizeBytes: attachment.sizeBytes ?? null,
            width: meta.width,
            height: meta.height,
            durationSeconds: meta.durationSeconds,
          });
        }
      }
    }
  }
  return [...hits.values()];
}

/**
 * Aggregate the accepted hits of one source into the comparable probe shape.
 * Returns `null` when the source had no accepted hit (it is still reported as a
 * probed source with `maxEpisode: 0`, so the audit shows what was searched).
 */
function rankAutoSwitchHits(
  source: AutoSwitchSource,
  hits: AutoSwitchHit[],
): AutoSwitchSourceHit | null {
  if (hits.length === 0) return null;
  const episodes = [...new Set(hits.map((hit) => hit.episode))].sort((left, right) => left - right);
  // 代表条目 = 画质最高的那条（同画质取最先出现的）；只有它的实测数据参与跨来源
  // 体积比较，聚合值没法比"某个文件多大"。
  let best = hits[0] as AutoSwitchHit;
  for (const hit of hits) {
    if (hit.quality > best.quality) best = hit;
  }
  return {
    sourceId: source.id,
    sourceTitle: source.title,
    maxEpisode: episodes[episodes.length - 1] as number,
    episodes,
    qualityRank: hits.reduce((hitBest, hit) => Math.max(hitBest, hit.quality), 0),
    messages: hits.map((hit) => hit.message),
    representative: {
      sizeBytes: best.sizeBytes,
      width: best.width,
      height: best.height,
      durationSeconds: best.durationSeconds,
    },
  };
}

/**
 * Probe every candidate source. A failing source is skipped (warning event);
 * `flood_wait` aborts the whole probe because the next calls would only make
 * Telegram angrier.
 */
async function probeAutoSwitchSources(
  subscription: SubscriptionRow,
  drama: DramaRow,
  sources: AutoSwitchSource[],
  baseline: number,
): Promise<AutoSwitchProbeOutcome> {
  const adapter = getAdapter();
  const context = matchContextFor({ drama, subscription });
  const queries = autoSwitchQueries(drama);
  const hits: AutoSwitchSourceHit[] = [];
  for (const source of sources) {
    try {
      const matches = await searchSourceForAutoSwitch(adapter, context, source, queries, baseline);
      // Every probed source is reported (zero matches included): the event then
      // proves which sources were searched, not only which ones had hits.
      hits.push(
        rankAutoSwitchHits(source, matches) ?? {
          sourceId: source.id,
          sourceTitle: source.title,
          maxEpisode: 0,
          episodes: [],
          qualityRank: 0,
          messages: [],
          representative: {
            sizeBytes: null,
            width: null,
            height: null,
            durationSeconds: null,
          },
        },
      );
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (isAdapterError(error) && error.code === 'flood_wait') {
        recordEvent({
          category: 'scheduler',
          severity: 'warning',
          refType: 'subscription',
          refId: subscription.id,
          message: `订阅 #${subscription.id} 自动换源探测被限流中止（来源「${source.title}」）：${message}`,
          data: { subscriptionId: subscription.id, dramaId: drama.id, sourceId: source.id },
        });
        return { hits, floodWait: true };
      }
      recordEvent({
        category: 'scheduler',
        severity: 'warning',
        refType: 'subscription',
        refId: subscription.id,
        message: `订阅 #${subscription.id} 自动换源探测来源「${source.title}」失败：${message}`,
        data: { subscriptionId: subscription.id, dramaId: drama.id, sourceId: source.id },
      });
    }
  }
  return { hits, floodWait: false };
}

/**
 * 画质 rank 数字 → 标签。`qualityRank` 是聚合值（数字），比较器要标签；映射不回去
 * （0 = 无标签）时给 `null`，档位键就退回实测分辨率，两个都不行就排最后。
 */
function qualityLabelOfRank(rank: number): Quality | null {
  if (rank === 4) return '2160p';
  if (rank === 3) return '1080p';
  if (rank === 2) return '720p';
  if (rank === 1) return '480p';
  return null;
}

/** Negative when `left` is the better source (see the comment for the order). */
function compareAutoSwitchHits(
  left: AutoSwitchSourceHit,
  right: AutoSwitchSourceHit,
  opts: { preferSmallerSameResolution?: boolean } = {},
): number {
  // Furthest ahead → more new episodes → better quality → smaller file → smaller source id.
  if (left.maxEpisode !== right.maxEpisode) return right.maxEpisode - left.maxEpisode;
  if (left.episodes.length !== right.episodes.length) {
    return right.episodes.length - left.episodes.length;
  }
  if (left.qualityRank !== right.qualityRank) return right.qualityRank - left.qualityRank;
  // 同画质跨来源：用**同一个**比较器与**同一个**开关，避免换源换到同档位里更大
  // 的那个文件。没有偏好（`pref: null`）时档位排序就是绝对顺序，与上面刚比过的
  // `qualityRank` 语义一致；体积相同则落回来源 id（历史语义）。
  if (opts.preferSmallerSameResolution === true) {
    const mediaDiff = compareCandidatesByPreference(
      {
        quality: qualityLabelOfRank(left.qualityRank),
        sizeBytes: left.representative.sizeBytes,
        width: left.representative.width,
        height: left.representative.height,
        durationSeconds: left.representative.durationSeconds,
      },
      {
        quality: qualityLabelOfRank(right.qualityRank),
        sizeBytes: right.representative.sizeBytes,
        width: right.representative.width,
        height: right.representative.height,
        durationSeconds: right.representative.durationSeconds,
      },
      null,
      { preferSmallerSameResolution: true },
    );
    if (mediaDiff !== 0) return mediaDiff;
  }
  return left.sourceId - right.sourceId;
}

function pickAutoSwitchWinner(
  hits: AutoSwitchSourceHit[],
  opts: { preferSmallerSameResolution?: boolean } = {},
): AutoSwitchSourceHit | null {
  let winner: AutoSwitchSourceHit | null = null;
  for (const hit of hits) {
    if (winner === null || compareAutoSwitchHits(hit, winner, opts) < 0) winner = hit;
  }
  return winner;
}

/** Strip the seed messages from the probe entry recorded in the event/result. */
function toProbeSummary(hit: AutoSwitchSourceHit): AutoSwitchProbeSource {
  return {
    sourceId: hit.sourceId,
    sourceTitle: hit.sourceTitle,
    maxEpisode: hit.maxEpisode,
    episodes: [...hit.episodes],
    qualityRank: hit.qualityRank,
  };
}

/**
 * Oldest hit as a numeric Telegram message id: the hourly backfill continues
 * towards older history from there instead of re-sweeping the channel head.
 * Non-numeric (fixture) keys are ignored — a bogus position would skip messages.
 */
function oldestNumericMid(messages: WebMessage[]): string | null {
  let oldest: number | null = null;
  for (const message of messages) {
    const key = String(message.messageKey ?? '').trim();
    if (!/^\d+$/.test(key)) continue;
    const value = Number(key);
    if (oldest === null || value < oldest) oldest = value;
  }
  return oldest === null ? null : String(oldest);
}

/** `9–10` for a contiguous span, `9、11` otherwise. */
function episodeSpanLabel(episodes: number[]): string {
  if (episodes.length === 0) return '无';
  if (episodes.length === 1) return String(episodes[0]);
  const contiguous = episodes.every(
    (episode, index) => index === 0 || episode === (episodes[index - 1] as number) + 1,
  );
  return contiguous
    ? `${episodes[0]}–${episodes[episodes.length - 1]}`
    : episodes.join('、');
}

async function checkAndSwitchLaggingSource(
  subscriptionId: number,
  now: Date,
): Promise<AutoSwitchResult> {
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) return emptyAutoSwitchResult('not_eligible');
  const drama = findDrama(subscription.drama_id);
  if (!drama) return emptyAutoSwitchResult('not_eligible');
  // Date-named variety has no comparable episode ladder → no automatic switch.
  if (drama.media_type === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date') {
    return emptyAutoSwitchResult('not_eligible');
  }
  // variety is episodic like tv; only a movie is a single resource.
  const isMovie = drama.media_type === 'movie';
  // Only a live episodic tracking rule takes part: a movie is one resource, a
  // paused (or dropped) drama needs no new episodes, and fallbacks are
  // per-episode.
  if (
    subscription.kind !== 'primary' ||
    subscription.enabled !== 1 ||
    isMovie ||
    drama.status !== 'watching'
  ) {
    return emptyAutoSwitchResult('not_eligible');
  }

  const currentMax = maxUsableEpisodeOfSource(
    drama.id,
    subscription.id,
    subscription.source_id,
  );
  // Monotonic history (plan §2). Written on every scan so `stalled` compares
  // against the last observation, not against whatever is currently stored.
  const seenMax = Number(subscription.auto_switch_seen_max ?? 0);
  run(
    'UPDATE subscriptions SET auto_switch_seen_max = MAX(auto_switch_seen_max, ?) WHERE id = ?',
    currentMax,
    subscriptionId,
  );

  const coveredMax = Math.max(
    currentMax,
    maxArchivedEpisode(drama.id),
    maxLiveEpisode(drama.id),
  );
  const result: AutoSwitchResult = {
    ...emptyAutoSwitchResult('not_lagging'),
    fromSourceId: subscription.source_id,
    fromMax: currentMax,
    toMax: currentMax,
    baseline: coveredMax,
  };
  // Nothing in the library at all: a brand-new subscription must not fan out a
  // probe on its first scan (plan §2 gate 3).
  if (coveredMax <= 0) return { ...result, reason: 'nothing_covered' };

  const airedRow = get<{ aired_episodes: number | null }>(
    'SELECT aired_episodes FROM dramas WHERE id = ?',
    drama.id,
  );
  const target = autoSwitchTarget(airedRow?.aired_episodes ?? null, drama);
  const mode = resolveAutoSwitchMode({
    target,
    coveredMax,
    currentMax,
    seenMax,
    totalEpisodes: drama.total_episodes,
  });
  if (mode === null) return result;
  const withMode: AutoSwitchResult = { ...result, mode };
  if (
    !autoSwitchCooldownElapsed(
      subscription.auto_switch_probe_at,
      now,
      mode,
      subscription.auto_switch_probe_outcome,
    )
  ) {
    return { ...withMode, reason: 'cooldown' };
  }

  const sources = autoSwitchCandidateSources(drama.id, subscription.source_id);
  if (sources.length === 0) return { ...withMode, reason: 'no_candidate_source' };

  const baseline = Math.max(coveredMax, currentMax);
  const probe = await probeAutoSwitchSources(subscription, drama, sources, baseline);
  const probed: AutoSwitchResult = {
    ...withMode,
    baseline,
    probe: probe.hits.map(toProbeSummary),
  };
  if (probe.floodWait) {
    // The cooldown must also cover an aborted probe: otherwise every tick would
    // immediately hit the same flood wait again while Telegram is still angry.
    recordAutoSwitchProbeOutcome(subscriptionId, now.toISOString(), 'flood_wait');
    return { ...probed, reason: 'flood_wait' };
  }

  // 开关只读一次：换源决策要么全程取小，要么全程取大。
  const winner = pickAutoSwitchWinner(probe.hits, {
    preferSmallerSameResolution: getSettings().preferSmallerSameResolution,
  });
  if (!winner || winner.maxEpisode <= baseline) {
    // No better source: only remember the probe. An info event every cooldown
    // would be pure noise; probe failures already wrote their own warning.
    recordAutoSwitchProbeOutcome(subscriptionId, now.toISOString(), 'no_better_source');
    return { ...probed, reason: 'no_better_source' };
  }

  const fromSourceTitle = findSource(subscription.source_id)?.title ?? `#${subscription.source_id}`;
  const stamp = now.toISOString();
  // Optimistic lock on `source_id`: a concurrent manual switch wins (we give up
  // instead of overwriting the operator's choice).
  const switched = transaction(() => {
    const updated = run(
      `UPDATE subscriptions
          SET source_id = ?, auto_switch_at = ?, auto_switch_probe_at = ?,
              auto_switch_probe_outcome = 'switched',
              auto_switch_seen_max = ?, auto_switch_count = auto_switch_count + 1,
              updated_at = ?
        WHERE id = ? AND source_id = ?`,
      winner.sourceId,
      stamp,
      stamp,
      Math.max(seenMax, winner.maxEpisode),
      nowIso(),
      subscriptionId,
      subscription.source_id,
    );
    if (updated.changes !== 1) return false;
    // Message ids belong to the channel: a position produced by channel A would
    // make the next sweep of channel B skip everything. `resetForSourceChange`
    // owns that invariant (drop both positions, re-seed the backfill at the
    // oldest hit of the new channel). `probe: 'keep'` leaves the post-switch
    // baseline the UPDATE above just wrote in place.
    resetForSourceChange(subscriptionId, {
      probe: 'keep',
      seedCursor: oldestNumericMid(winner.messages),
    });
    return true;
  });
  if (!switched) return { ...probed, reason: 'lost_race' };

  const switchedResult: AutoSwitchResult = {
    ...probed,
    switched: true,
    reason: 'switched',
    toSourceId: winner.sourceId,
    toMax: winner.maxEpisode,
    episodes: [...winner.episodes],
  };
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscriptionId,
    message: `订阅 #${subscriptionId} 来源「${fromSourceTitle}」落后（最高 E${currentMax}），已自动切换并固定到「${winner.sourceTitle}」（最高 E${winner.maxEpisode}，命中第 ${episodeSpanLabel(winner.episodes)} 集）`,
    data: {
      subscriptionId,
      dramaId: drama.id,
      fromSourceId: subscription.source_id,
      fromSourceTitle,
      fromMax: currentMax,
      toSourceId: winner.sourceId,
      toSourceTitle: winner.sourceTitle,
      toMax: winner.maxEpisode,
      episodes: winner.episodes,
      baseline,
      mode,
      probe: switchedResult.probe,
    },
  });

  // Same tick hand-off: the new channel is searched-seeded, so its episodes get
  // candidates and tasks now instead of on the next tick. A failure here must
  // not undo the switch (the next tick simply scans the new source).
  // The re-scan goes through the same public scan interface as every other
  // scan: no private implementation is reachable from here.
  try {
    const outcome = await runScan({
      subscriptionId,
      now,
      queueMissing: true,
      seedMessages: winner.messages,
      hooks: SCAN_HOOKS,
    });
    if (outcome.status === 'scanned') {
      switchedResult.rescan = {
        scanned: outcome.messages,
        ingested: outcome.ingested,
        tasksCreated: outcome.queued,
      };
    } else {
      recordEvent({
        category: 'scheduler',
        severity: 'warning',
        refType: 'subscription',
        refId: subscriptionId,
        message: `订阅 #${subscriptionId} 自动切换来源后重扫失败（来源已切换为「${winner.sourceTitle}」，下一轮继续）：${scanOutcomeMessage(outcome)}`,
        data: { subscriptionId, dramaId: drama.id, toSourceId: winner.sourceId },
      });
    }
  } catch (error) {
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'subscription',
      refId: subscriptionId,
      message: `订阅 #${subscriptionId} 自动切换来源后重扫失败（来源已切换为「${winner.sourceTitle}」，下一轮继续）：${(error as Error)?.message ?? String(error)}`,
      data: { subscriptionId, dramaId: drama.id, toSourceId: winner.sourceId },
    });
  }
  return switchedResult;
}

/**
 * The human-readable part of a non-`scanned` outcome (the pre-seam exception
 * message). The reason is kept in the event so a skip and a failure are never
 * indistinguishable in the log.
 */
function scanOutcomeMessage(outcome: Exclude<ScanOutcome, { status: 'scanned' }>): string {
  return outcome.status === 'skipped'
    ? `${outcome.detail ?? outcome.reason}（${outcome.reason}）`
    : `${outcome.error}（${outcome.reason}）`;
}

/**
 * One scheduler tick: every due enabled subscription is scanned once.
 * A missed run is naturally caught up exactly once because `next_run_at` is
 * advanced after the first successful scan (VS05 scenario 3).
 */
export async function tickScheduler(
  options: { now?: () => Date; maxSubscriptions?: number } = {},
): Promise<SchedulerTickResult> {
  // VS09 backup/restore maintenance: skip scanning/scheduling entirely.
  if (isMaintenanceActive()) {
    return { due: 0, scanned: 0, ingested: 0, tasksCreated: 0, errors: 0 };
  }
  const now = options.now?.() ?? new Date();
  const result: SchedulerTickResult = { due: 0, scanned: 0, ingested: 0, tasksCreated: 0, errors: 0 };
  // 机器人查询用的订阅行（feat-12-05-bot-query）只是 candidate 的归属载体：
  // `kind='bot'` + `enabled=0`，无论如何都不能当频道扫描（design §3 的
  // 「订阅 kind 双保险」；注意 `subscriptions.kind` 的取值是 primary/fallback，
  // 所以这里排除 `bot` 而不是筛选 `channel`）。
  const due = all<SubscriptionRow>(
    `SELECT * FROM subscriptions
     WHERE enabled = 1 AND kind <> 'bot' AND (next_run_at IS NULL OR next_run_at <= ?)
     ORDER BY next_run_at IS NULL DESC, next_run_at ASC
     LIMIT ?`,
    now.toISOString(),
    options.maxSubscriptions ?? MAX_SUBSCRIPTIONS_PER_TICK,
  );
  result.due = due.length;
  for (const subscription of due) {
    // A due row is scanned; the outcome (not an exception) says how it ended.
    const outcome = await runScan({
      subscriptionId: subscription.id,
      now,
      hooks: SCAN_HOOKS,
    });
    if (outcome.status === 'scanned') {
      result.scanned += outcome.messages;
      result.ingested += outcome.ingested;
      result.tasksCreated += outcome.queued;
      // Lag check after a *successful* scan (plan §2). It has its own catch: a
      // probe/limit problem must never turn the tick into an error.
      try {
        const auto = await autoSwitchLaggingSource(subscription.id, now);
        if (auto.switched) {
          result.scanned += auto.rescan.scanned;
          result.ingested += auto.rescan.ingested;
          result.tasksCreated += auto.rescan.tasksCreated;
        }
      } catch (error) {
        recordEvent({
          category: 'scheduler',
          severity: 'warning',
          refType: 'subscription',
          refId: subscription.id,
          message: `订阅 #${subscription.id} 自动换源检查异常（本轮跳过）：${(error as Error)?.message ?? String(error)}`,
        });
      }
      continue;
    }
    // `not_due` is an answer, not a failure: no retry delay, no error count.
    if (outcome.status === 'skipped' && outcome.reason === 'not_due') continue;
    // The other refusals keep the historical failure policy: count the error but
    // remember *which* refusal it was (typed reason, never a bare `errors++`).
    result.errors += 1;
    const message = scanOutcomeMessage(outcome);
    const retryAt = new Date(
      now.getTime() + Math.min(ERROR_RECHECK_SECONDS, subscription.schedule_interval_seconds) * 1000,
    ).toISOString();
    run(
      'UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?',
      retryAt,
      nowIso(),
      subscription.id,
    );
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'subscription',
      refId: subscription.id,
      message: `订阅 #${subscription.id} 调度失败（将在 ${retryAt} 重试）：${message}`,
    });
  }
  // Disabled fallbacks no longer scan, so their failed tasks are advanced here.
  sweepDisabledFallbackTasks(now);
  return result;
}

/* ------------------------------------------------------------------ manual */

export interface ManualScanResult {
  scanned: number;
  ingested: number;
  /**
   * Matched candidates this subscription already holds (new + existing rows).
   * `ingested` only counts new/changed rows, so a repeat scan of an already
   * matched channel reports `0` there while this stays non-zero.
   */
  matchedCandidates: number;
  tasksCreated: number;
  taskIds: number[];
  /** Retryable terminal tasks re-queued in place (manual scan; never new rows). */
  tasksRetried: number;
  retriedTaskIds: number[];
  /** Episodes beyond the aired boundary (unaired); never queued as tasks. */
  upcomingCount: number;
  /** Aired boundary used by this scan (`0` = nothing aired yet). */
  airedBoundary: number;
  /** Automated tasks auto-cancelled because they were beyond the boundary. */
  cancelledUpcoming: number;
  /** task-36: tv/variety vs movie mode of this scan. */
  mediaType: 'tv' | 'variety' | 'movie';
  /** Older pages the initial catch-up still has to read (`0` = none pending). */
  initialCatchupRemaining: number;
  /** This scan finished an active initial catch-up and queued its tasks. */
  initialCatchupFinished: boolean;
  /** Search-hit seed messages ingested by this scan (`0` = no seed provided). */
  seedMessages: number;
  /** True when a search seed skipped the first-creation catch-up. */
  skippedCatchup: boolean;
  /** Candidates reused from messages another drama's scan already stored. */
  crossIngested: number;
}

export function findSubscriptionByDrama(dramaId: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
    dramaId,
  );
}

/**
 * Make a subscription due on the next scheduler tick. The QQ watch flow uses
 * this after its immediate scan so catch-up (bounded backfill) continues right
 * away instead of waiting a full `schedule_interval_seconds`.
 */
export function requestImmediateScan(subscriptionId: number, now: Date = new Date()): void {
  run(
    'UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?',
    now.toISOString(),
    nowIso(),
    subscriptionId,
  );
}

/**
 * Manual scan: the same scan interface as a scheduled tick (cursor, candidates,
 * coverage), but triggered by the user and able to skip task creation. Used by
 * the "立即扫描" and per-episode manual download actions, so tracking never has
 * to wait for the next timer tick.
 *
 * A scan that did not run throws the historical message instead of returning a
 * half-filled result: the route/watch flow maps that error text.
 */
export async function scanSubscriptionNow(
  subscriptionId: number,
  options: {
    queueMissing?: boolean;
    fromLatest?: boolean;
    backfillPages?: number;
    seedMessages?: WebMessage[];
  } = {},
): Promise<ManualScanResult> {
  if (isMaintenanceActive()) {
    throw new Error('备份维护中，暂不能手动扫描');
  }
  const seedMessages = options.seedMessages ?? [];
  // A manual scan ignores the cooldown: it always runs now, with immediate
  // retries for retryable terminal tasks.
  const outcome = await runScan({
    subscriptionId,
    now: new Date(),
    queueMissing: options.queueMissing ?? true,
    manual: true,
    fromLatest: options.fromLatest === true,
    ...(options.backfillPages === undefined ? {} : { backfillPages: options.backfillPages }),
    ...(seedMessages.length > 0 ? { seedMessages } : {}),
    hooks: SCAN_HOOKS,
  });
  if (outcome.status === 'skipped') {
    throw new Error(outcome.detail ?? outcome.reason);
  }
  if (outcome.status === 'failed') {
    throw new Error(outcome.error);
  }
  return {
    scanned: outcome.messages,
    ingested: outcome.ingested,
    matchedCandidates: outcome.matched,
    tasksCreated: outcome.queued,
    taskIds: outcome.taskIds,
    tasksRetried: outcome.tasksRetried,
    retriedTaskIds: outcome.retriedTaskIds,
    upcomingCount: outcome.upcomingCount,
    airedBoundary: outcome.airedBoundary,
    cancelledUpcoming: outcome.cancelledUpcoming,
    mediaType: outcome.mediaType,
    initialCatchupRemaining: outcome.initialCatchupRemaining,
    initialCatchupFinished: outcome.initialCatchupFinished,
    seedMessages: outcome.seedMessages,
    skippedCatchup: outcome.skippedCatchup,
    crossIngested: outcome.crossIngested,
  };
}
