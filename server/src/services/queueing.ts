/**
 * queueing — the single seam that answers "may this unit become a task, and if
 * not, why".
 *
 * Before this module the same question was answered three times with three
 * different liveness vocabularies: `computeMissingEpisodes` + `hasLiveTask` in
 * the scheduler scan, a hand-rolled guard ladder in the manual download route,
 * and `isTrackedTask` in the daily reconcile. The interface here is intent
 * (`QueueMode`) and blocked reasons (`BlockedReason`), not SQL patches:
 *
 *  - `missingUnits()` is the READ-ONLY half: the downloadable gaps of one
 *    subscription. It never writes a task (no retry, no retire).
 *  - `requestUnits()` turns units into tasks: candidate pick, size floor, aired
 *    boundary, idempotency key, `ensureEpisode` + `createTask`, and the
 *    retry/retire policy for existing tasks. Every call site maps the outcome
 *    back to its own presentation (HTTP error, gap event, scan counters).
 *  - `requestMovie()` is the same decision for the single-resource movie unit.
 *
 * Liveness rule (the ONE rule): a task owns its unit unless it is `cancelled`
 * or a scan-retryable terminal row (`failed`, `needs_review(media_invalid)`).
 * Everything that differs between the three call sites now lives in options:
 *
 *  - `mode: 'scheduled'` — subscription-driven scans (automated or manual):
 *    retry/retire policy, idempotency-key lookup first, size floor enforced.
 *  - `mode: 'manual'` — explicit per-unit user click: revive a terminal row in
 *    place (`createTask({reviveTerminal})`), manual tasks.
 *  - `mode: 'forced'` — explicit click that ignores the size floor: adds the
 *    below-floor fallback and the candidate-scoped idempotency key.
 */

import { rmSync } from 'node:fs';
import path from 'node:path';
import { all, get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { normalizeSegmentIndex } from './archive.ts';
import { subscriptionFallbackEpisodes } from './catalog.ts';
import { isUnitArchived } from './coverage.ts';
import {
  candidateRelativeTargetPath,
  ensureEpisode,
  type CandidateRow,
  type DramaRow,
} from './download.ts';
import { compareCandidatesByPreference, normalizeQuality, type Quality } from './matcher.ts';
import { getSettings, minDownloadSizeBytes } from './settings.ts';
import {
  isSizeBlockedCandidate,
  pickSizeBlockedCandidateForEpisode,
  pickSizeBlockedMovieCandidate,
  sizeFloorBytesForSubscription,
} from './size-blocked.ts';
import {
  createTask,
  isScanRetryableTask,
  retryTask,
  transitionTask,
  type TaskDTO,
  type TaskRow,
} from './task-queue.ts';

/* -------------------------------------------------------------- vocabulary */

/** A downloadable gap of one subscription (season × episode × segment). */
export interface MissingEpisode {
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for a date-named variety unit; `null` for a 期号/集号 gap. */
  airDate?: string | null;
  /** 上/下 part (`1`/`2`); `null` = whole 期 / not a date unit. */
  part?: number | null;
  /** Split-期 segment (1..99). Absent = 1 (single/legacy resource). */
  segment?: number;
}

/** One unit the caller wants queued. */
export interface QueueUnit extends MissingEpisode {
  /**
   * Candidate chosen by the caller (`POST .../download` `candidateId`, reconcile
   * attachment). Omitted = the module ranks this subscription's candidates.
   */
  candidateId?: number | null;
}

/**
 * `scheduled` = a subscription scan drives the request; `manual` = an explicit
 * user click on one unit; `forced` = the same click with the size floor ignored.
 */
export type QueueMode = 'scheduled' | 'manual' | 'forced';

/** Existing-task policy of `scheduled` mode. */
export type QueueRetryPolicy = 'backoff' | 'immediate' | 'none';

/** Why a unit may not become a task right now. */
export type BlockedReason =
  | 'no_candidate'
  | 'size_floor'
  | 'not_aired'
  | 'live_task'
  | 'candidate_missing'
  | 'already_archived'
  | 'rejected_candidate';

/** What happened to one unit. */
export type UnitStatus =
  | 'created'
  | 'retried'
  | 'retired'
  | 'duplicate'
  | 'blocked'
  | 'skipped';

export interface BlockedUnit {
  season: number;
  episode: number;
  segment: number;
  reason: BlockedReason;
}

export interface UnitOutcome {
  season: number;
  episode: number;
  segment: number;
  status: UnitStatus;
  reason?: BlockedReason;
  /** Task created or revived by this request. */
  taskId: number | null;
  /** DTO of the task this unit ended up with (created, revived or duplicate). */
  task: TaskDTO | null;
  /** Candidate the request resolved for this unit (if any). */
  candidate: CandidateRow | null;
  /** Task row that already occupied the unit's idempotency key. */
  existingTaskId: number | null;
}

export interface QueueOutcome {
  created: number;
  taskIds: number[];
  /** Task ids re-queued (immediate retry or backoff rebuild). */
  retried: number[];
  /** Task ids deleted by the retirement policy. */
  retired: number[];
  blocked: BlockedUnit[];
  /** Additive per-unit detail (same order as the requested units). */
  units: UnitOutcome[];
}

/**
 * The subscription columns this module reads (structural subset of the
 * `subscriptions` row). `scheduler.SubscriptionRow` is assignable to it.
 */
export interface QueueSubscription {
  id: number;
  drama_id: number;
  /** `'primary'` (drama rule) or `'fallback'` (per-episode helper). */
  kind: string;
  start_episode: number | null;
  /** Temporary bypass of the global minimum download size floor. */
  allow_small_files: number;
}

export interface RetirementInfo {
  task: TaskRow;
  candidate: CandidateRow | undefined;
  season: number | null;
  episode: number | null;
  now: Date;
}

export interface QueueOptions {
  mode?: QueueMode;
  now?: Date;
  /**
   * Create tasks for units that have none. `false` runs ONLY the existing-task
   * policy (retry/retire) — the scheduler catch-up phase needs that without
   * queueing yet.
   */
  create?: boolean;
  /** `automated` flag of created tasks; defaults to `mode === 'scheduled'`. */
  automated?: boolean;
  /** Aired boundary; units beyond it are blocked `not_aired`. Absent = no check. */
  airedBoundary?: number | null;
  /** Existing-task policy (scheduled mode). Defaults to `backoff`. */
  retry?: QueueRetryPolicy;
  /**
   * Caller-chosen candidate of the single movie unit (`requestMovie`). `null`
   * means "the caller has no candidate row" (blocked `candidate_missing`);
   * omitted means "rank this subscription's candidates".
   */
  candidateId?: number | null;
  /** Called for every immediate re-queue (`retry: 'immediate'`). */
  onRetried?: (taskId: number) => void;
  /** Called after a task was retired; the scheduler hooks fallback-source setup here. */
  onRetired?: (info: RetirementInfo) => void;
}

interface ResolvedOptions {
  mode: QueueMode;
  now: Date;
  create: boolean;
  automated: boolean;
  airedBoundary: number | null;
  retry: QueueRetryPolicy;
  onRetried: ((taskId: number) => void) | undefined;
  onRetired: ((info: RetirementInfo) => void) | undefined;
}

function resolveOptions(options: QueueOptions): ResolvedOptions {
  const mode = options.mode ?? 'scheduled';
  return {
    mode,
    now: options.now ?? new Date(),
    create: options.create !== false,
    automated: options.automated ?? mode === 'scheduled',
    airedBoundary: options.airedBoundary ?? null,
    retry: options.retry ?? 'backoff',
    onRetried: options.onRetried,
    onRetired: options.onRetired,
  };
}

/* ------------------------------------------------ task policy (retry/retire) */

/**
 * Package 1 (robustness review 风险 2): failed tasks must not permanently block
 * automatic rebuilding. Each rebuild is scheduled with exponential backoff; once
 * the budget is exhausted the task leaves the automatic loop and becomes
 * `awaiting_manual` (distinct from `needs_review`, which stays archive-conflict).
 */
export const SCHEDULER_REBUILD_BACKOFF_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const;
export const SCHEDULER_REBUILD_HARD_CAP = SCHEDULER_REBUILD_BACKOFF_MS.length;

/** Candidate reason written when an exhausted task's auto candidate is retired. */
export const RETIRED_CANDIDATE_REASON = '自动重试 3 次仍失败，已停用该候选（等待新的候选/来源）';

function taskEpisodeRef(task: TaskRow): { season: number | null; episode: number | null } {
  if (task.episode_id === null) return { season: null, episode: null };
  const row = get<{ season_number: number; episode_number: number }>(
    'SELECT season_number, episode_number FROM episodes WHERE id = ?',
    task.episode_id,
  );
  return row
    ? { season: Number(row.season_number), episode: Number(row.episode_number) }
    : { season: null, episode: null };
}

/**
 * Retire a task whose scheduler rebuild budget is exhausted.
 *
 * User policy (2026-10-29): an automatically-managed task that failed more than
 * `SCHEDULER_REBUILD_HARD_CAP` times is deleted so it can never block the
 * episode forever, and the candidate that fed it is disabled so the next scan
 * does not immediately rebuild the same bad attachment.
 *
 * Human decisions win: a candidate the operator confirmed (`review_state` other
 * than `auto`) is never disabled and the task keeps the `awaiting_manual` path.
 * Returns `true` when the task was retired.
 */
export function retireExhaustedTask(
  task: TaskRow,
  now: Date,
  onRetired?: (info: RetirementInfo) => void,
): boolean {
  const candidate =
    task.candidate_id === null
      ? undefined
      : get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', task.candidate_id);
  if (candidate && candidate.review_state !== 'auto') return false;
  const ref = taskEpisodeRef(task);
  const rebuilds = task.scheduler_rebuilds ?? 0;
  const deleted = transaction(() => {
    if (candidate) {
      run(
        `UPDATE candidates
            SET verdict = 'excluded', review_state = 'rejected', reason = ?, updated_at = ?
          WHERE id = ? AND review_state = 'auto'`,
        RETIRED_CANDIDATE_REASON,
        now.toISOString(),
        candidate.id,
      );
    }
    return run('DELETE FROM download_tasks WHERE id = ? AND state = ?', task.id, task.state);
  });
  if (deleted.changes !== 1) return false;
  // The staging directory belongs to the task; its removal is best-effort (an
  // operator may have mounted it read-only) and must never fail the scan.
  try {
    rmSync(path.join(getSettings().downloadsDir, `task-${task.id}`), {
      recursive: true,
      force: true,
    });
  } catch {
    /* best effort */
  }
  recordEvent({
    category: 'task.retired',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: candidate
      ? `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除并停用候选（等待新的候选/来源）`
      : `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除（无候选，等待新的候选/来源）`,
    data: {
      taskId: task.id,
      dramaId: task.drama_id,
      season: ref.season,
      episode: ref.episode,
      rebuilds,
      candidateId: candidate?.id ?? null,
      candidateRetired: candidate !== undefined,
    },
  });
  // Per-episode fallback (migration 015): a retired TV episode is retried from
  // other configured sources; the primary subscription stays untouched.
  onRetired?.({ task, candidate, season: ref.season, episode: ref.episode, now });
  return true;
}

/**
 * Re-queue one `failed` task with backoff, or escalate it to `awaiting_manual`
 * once the rebuild budget is exhausted. An exhausted task with an auto candidate
 * is retired instead (see `retireExhaustedTask`); one with a human-confirmed
 * candidate is intentionally left in manual handling.
 */
export function rebuildFailedTaskOrEscalate(
  task: TaskRow,
  now: Date,
  onRetired?: (info: RetirementInfo) => void,
): void {
  // `failed` and `needs_review(media_invalid)` are safe to rebuild: the staged
  // bytes are gone/useless. Other review codes stay out of the automatic loop.
  if (!isScanRetryableTask(task)) return;
  const rebuilds = task.scheduler_rebuilds ?? 0;
  if (rebuilds >= SCHEDULER_REBUILD_HARD_CAP) {
    if (retireExhaustedTask(task, now, onRetired)) return;
    const ref = taskEpisodeRef(task);
    const row = transitionTask(task, {
      state: 'awaiting_manual',
      nextRetryAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (!row) return;
    recordEvent({
      category: 'task.awaiting_manual',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 自动重建次数用尽（${rebuilds} 次），转人工处理`,
      data: {
        taskId: task.id,
        dramaId: task.drama_id,
        season: ref.season,
        episode: ref.episode,
        attempts: row.attempts,
        rebuilds,
      },
    });
    return;
  }
  const delayMs = SCHEDULER_REBUILD_BACKOFF_MS[rebuilds] as number;
  const nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
  const row = transitionTask(task, {
    state: 'retry_scheduled',
    nextRetryAt,
    // A rebuild gets a fresh per-attempt failure budget; the rebuild counter is
    // the outer hard cap. The previous attempt's error no longer applies.
    errorCode: null,
    errorMessage: null,
    hardFailures: 0,
    networkRetries: 0,
    recoveryRetries: 0,
    schedulerRebuilds: rebuilds + 1,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  if (!row) return;
  recordEvent({
    category: 'scheduler',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 失败后自动重建（第 ${rebuilds + 1}/${SCHEDULER_REBUILD_HARD_CAP} 次），计划于 ${nextRetryAt} 重试`,
    data: { taskId: task.id, rebuilds: rebuilds + 1 },
  });
}

/* ------------------------------------------------------- unit read helpers */

export function hasMedia(dramaId: number, season: number, episode: number, segment = 1): boolean {
  const normalized = normalizeSegmentIndex(segment);
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_files m
     JOIN episodes e ON e.id = m.episode_id
     WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND m.verify_state <> 'missing'
       AND (COALESCE(m.segment_index, 1) = ?
            OR (? = 1 AND m.merged_at IS NOT NULL))`,
    dramaId,
    season,
    episode,
    normalized,
    normalized,
  );
  return Number(row?.n ?? 0) > 0;
}

/**
 * The one liveness rule: `failed` / `needs_review(media_invalid)` do not own
 * their unit (the scan may rebuild them); `cancelled` is a user decision.
 */
export function hasLiveTask(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): boolean {
  const rows = all<Pick<TaskRow, 'id' | 'state' | 'error_code'>>(
    `SELECT t.id, t.state, t.error_code FROM download_tasks t
     JOIN episodes e ON e.id = t.episode_id
     WHERE t.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND COALESCE(t.segment_index, 1) = ?
     ORDER BY t.id ASC
     LIMIT 20`,
    dramaId,
    season,
    episode,
    normalizeSegmentIndex(segment),
  );
  return rows.some((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

/**
 * Unit idempotency key shared by the scheduler, manual download and reconcile
 * (plan §5.2). Segment 1 keeps the historical key; segment >= 2 appends
 * `:seg{N}` so every segment of the same 期 gets its own task.
 */
export function unitTaskIdempotencyKey(
  subscriptionId: number,
  item: {
    season: number;
    episode: number;
    airDate?: string | null;
    part?: number | null;
    segment?: number | null;
  },
): string {
  const segment = normalizeSegmentIndex(item.segment);
  const segmentSuffix = segment >= 2 ? `:seg${segment}` : '';
  if (item.airDate !== null && item.airDate !== undefined) {
    return `subscription:${subscriptionId}:date:${item.airDate}:${item.part ?? 0}${segmentSuffix}`;
  }
  return `subscription:${subscriptionId}:episode:${item.season}x${item.episode}${segmentSuffix}`;
}

function fallbackTargetKey(target: { season: number; episode: number }): string {
  return `${target.season}x${target.episode}`;
}

/* ------------------------------------------------------ missingUnits (read) */

export interface MissingUnitsOptions {
  /**
   * Reserved for read-time filtering. The read half must stay side-effect free
   * (no retry, no retire, no task writes); `now` is accepted for signature
   * symmetry with `requestUnits`.
   */
}

/**
 * Downloadable gaps: episodes that (a) have a matched/confirmed candidate in
 * this subscription, (b) are within the aired boundary, (c) have no archived
 * file, and (d) have an observed segment without a usable media row.
 * This is deliberately different from `subscription_missing` (coverage view,
 * written by `computeCoverage()`): a coverage gap that never appeared in the
 * channel cannot be downloaded, so it must not become a task.
 *
 * Split-期 variety (plan §5.1): a unit is one episode row but may have several
 * observed segments. Expected segments are the distinct `segment_index` values
 * of this subscription's matched/confirmed candidates (no segment marker = 1);
 * one missing item is returned per observed-but-not-archived segment.
 *
 * Read-only: task liveness / retry / retirement is `requestUnits()`'s job and is
 * applied there. Callers that need "may I queue this" use `requestUnits()`.
 */
export function missingUnits(
  subscription: QueueSubscription,
  drama: DramaRow,
  airedBoundary: number,
  _now: Date = new Date(),
  _options: MissingUnitsOptions = {},
): MissingEpisode[] {
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ?
       AND episode_number IS NOT NULL
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY season_number ASC, episode_number ASC`,
    subscription.id,
  );
  // A fallback subscription exists only for the episodes recorded on it: any
  // other candidate it happens to ingest must never become a task.
  const fallbackTargets =
    subscription.kind === 'fallback'
      ? new Set(
          subscriptionFallbackEpisodes(subscription.id).map((target) => fallbackTargetKey(target)),
        )
      : null;

  // Archived segments of every unit of this drama in one grouped query. Merge
  // products are NOT segment rows (plan §11.3); their coverage is read below.
  const archivedByUnit = new Map<string, Set<number>>();
  for (const row of all<{ season_number: number; episode_number: number; segment: number }>(
    `SELECT e.season_number AS season_number,
            e.episode_number AS episode_number,
            COALESCE(m.segment_index, 1) AS segment
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'
        AND m.merged_at IS NULL
      GROUP BY e.season_number, e.episode_number, COALESCE(m.segment_index, 1)`,
    drama.id,
  )) {
    const key = `${Number(row.season_number)}x${Number(row.episode_number)}`;
    let bucket = archivedByUnit.get(key);
    if (bucket === undefined) {
      bucket = new Set<number>();
      archivedByUnit.set(key, bucket);
    }
    bucket.add(Number(row.segment));
  }

  // Merged coverage: a usable merge product covers segments `1..mergedCount`.
  const mergedByUnit = new Map<string, number>();
  for (const row of all<{
    season_number: number;
    episode_number: number;
    merged_count: number;
  }>(
    `SELECT e.season_number AS season_number,
            e.episode_number AS episode_number,
            MAX(m.merged_segment_count) AS merged_count
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'
        AND m.merged_at IS NOT NULL AND m.merged_segment_count IS NOT NULL
      GROUP BY e.season_number, e.episode_number`,
    drama.id,
  )) {
    const count = Number(row.merged_count);
    if (!Number.isFinite(count) || count <= 0) continue;
    mergedByUnit.set(
      `${Number(row.season_number)}x${Number(row.episode_number)}`,
      Math.trunc(count),
    );
  }

  interface CandidateUnit {
    season: number;
    episode: number;
    airDate: string | null;
    part: number | null;
    isDateUnit: boolean;
    segments: Set<number>;
  }
  const units = new Map<string, CandidateUnit>();
  for (const candidate of rows) {
    const season = candidate.season_number ?? 1;
    const episode = candidate.episode_number as number;
    // Date-named variety units (synthetic episode key) are counted by 期: they
    // skip the 集-number window/boundary/total checks entirely (plan §4).
    // Defence in depth: only a variety drama may use date identity, so legacy /
    // externally written `air_date` rows on a tv/movie drama stay normal episodes.
    const isDateUnit = drama.media_type === 'variety' && candidate.air_date !== null;
    const key = `${season}x${episode}`;
    let unit = units.get(key);
    if (unit === undefined) {
      unit = {
        season,
        episode,
        airDate: isDateUnit ? candidate.air_date : null,
        part: isDateUnit ? (candidate.part ?? null) : null,
        isDateUnit,
        segments: new Set<number>(),
      };
      units.set(key, unit);
    }
    // Fallback targets are explicit episodes only; they keep the historical
    // one-task-per-episode behaviour (segment 1, no multi-segment fan-out).
    unit.segments.add(fallbackTargets ? 1 : normalizeSegmentIndex(candidate.segment_index));
  }

  const missing: MissingEpisode[] = [];
  for (const [unitKeyValue, unit] of units) {
    // A fallback subscription targets explicit episodes only; date units are not
    // part of that per-episode flow.
    if (fallbackTargets && (unit.isDateUnit || !fallbackTargets.has(unitKeyValue))) continue;
    if (!unit.isDateUnit) {
      if (subscription.start_episode !== null && unit.episode < subscription.start_episode) continue;
      // Unaired episodes must never be queued (task-21 v2).
      if (unit.episode > airedBoundary) continue;
      if (drama.total_episodes !== null && unit.episode > drama.total_episodes) continue;
    }
    const archived = archivedByUnit.get(unitKeyValue) ?? new Set<number>();
    const mergedCount = mergedByUnit.get(unitKeyValue) ?? 0;
    const segments = [...unit.segments].sort((left, right) => left - right);
    for (const segment of segments) {
      if (archived.has(segment) || segment <= mergedCount) continue;
      // Keep the historical `{season, episode}` shape for 期号/集号 gaps; date
      // units additionally carry their air date and 上/下 part. Segment 1 omits
      // the field so single-file callers keep the old object shape.
      const base: MissingEpisode = unit.isDateUnit
        ? { season: unit.season, episode: unit.episode, airDate: unit.airDate, part: unit.part }
        : { season: unit.season, episode: unit.episode };
      missing.push(segment >= 2 ? { ...base, segment } : base);
    }
  }
  return missing;
}

/* -------------------------------------------------------- candidate pickers */

/** Quality preference of a subscription (`null` = no preference at all). */
function subscriptionQualityPref(subscriptionId: number): Quality | null {
  const row = get<{ quality_pref: string | null }>(
    'SELECT quality_pref FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  const raw = row?.quality_pref ?? null;
  return raw === null ? null : (normalizeQuality(raw) ?? null);
}

/** True while the subscription temporarily bypasses the global size floor. */
function subscriptionAllowsSmallFiles(subscriptionId: number): boolean {
  const row = get<{ allow_small_files: number }>(
    'SELECT allow_small_files FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  return Number(row?.allow_small_files ?? 0) === 1;
}

function isDownloadableCandidate(candidate: CandidateRow): boolean {
  return candidate.verdict === 'matched' || candidate.review_state === 'confirmed';
}

/** Below the subscription's effective floor (subscription override included). */
function isBelowFloor(candidate: CandidateRow, floorBytes: number): boolean {
  if (floorBytes <= 0) return false;
  const size = candidate.size_bytes;
  if (typeof size !== 'number' || size <= 0) return false;
  return size < floorBytes;
}

/**
 * Best candidate for one episode. Ordering (see `compareCandidatesByPreference`):
 * preferred quality → downgrade chain (2160p → 1080p → 720p → 480p) → upgrades →
 * unlabelled; ties go to the **largest file**, then the newest post.
 *
 * The window is deliberately wide (100 rows): ranking happens in JS because the
 * preference order is not expressible as a simple SQL sort, and a small LIMIT
 * would silently hide the 4K post behind newer 1080p ones.
 */
export function pickBestCandidate(
  subscriptionId: number,
  item: MissingEpisode,
): CandidateRow | null {
  const segment = normalizeSegmentIndex(item.segment);
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND season_number = ? AND episode_number = ?
       AND COALESCE(segment_index, 1) = ?
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC
     LIMIT 100`,
    subscriptionId,
    item.season,
    item.episode,
    segment,
  );
  if (rows.length === 0) return null;
  const pref = subscriptionQualityPref(subscriptionId);
  const minBytes = subscriptionAllowsSmallFiles(subscriptionId) ? 0 : minDownloadSizeBytes();
  const eligible = rows.filter(
    (row) => minBytes <= 0 || row.size_bytes === null || row.size_bytes >= minBytes,
  );
  if (eligible.length === 0) return null;
  return eligible.sort((a, b) =>
    compareCandidatesByPreference(
      { quality: a.quality, sizeBytes: a.size_bytes, updatedAt: a.updated_at },
      { quality: b.quality, sizeBytes: b.size_bytes, updatedAt: b.updated_at },
      pref,
    ),
  )[0] as CandidateRow;
}

/** Best matched/confirmed movie candidate of a subscription (no episode number). */
export function pickMovieCandidate(subscriptionId: number): CandidateRow | null {
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC
     LIMIT 100`,
    subscriptionId,
  );
  if (rows.length === 0) return null;
  const pref = subscriptionQualityPref(subscriptionId);
  const minBytes = subscriptionAllowsSmallFiles(subscriptionId) ? 0 : minDownloadSizeBytes();
  const eligible = rows.filter(
    (row) => minBytes <= 0 || row.size_bytes === null || row.size_bytes >= minBytes,
  );
  if (eligible.length === 0) return null;
  return eligible.sort((left, right) =>
    compareCandidatesByPreference(
      { quality: left.quality, sizeBytes: left.size_bytes, updatedAt: left.updated_at },
      { quality: right.quality, sizeBytes: right.size_bytes, updatedAt: right.updated_at },
      pref,
    ),
  )[0] as CandidateRow;
}

interface CandidateChoice {
  candidate: CandidateRow | null;
  reason?: BlockedReason;
}

interface CandidateContext {
  subscription: QueueSubscription;
  mode: QueueMode;
  season: number;
  episode: number;
  segment: number;
}

/**
 * Candidate resolution. A caller-chosen candidate (`candidateId`) is trusted by
 * identity in `scheduled` mode (reconcile/ingest already gated it, tombstones
 * included); an explicit user click re-checks the current floor, and `forced`
 * bypasses the floor entirely.
 */
function chooseCandidate(context: CandidateContext, unit: QueueUnit): CandidateChoice {
  if (unit.candidateId === null) {
    // The caller observed this unit but holds no candidate row for it (daily
    // reconcile): never invent one from somebody else's candidate.
    return { candidate: null, reason: 'candidate_missing' };
  }
  const explicitId = unit.candidateId;
  if (explicitId !== undefined) {
    const row = get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', explicitId);
    if (!row || row.subscription_id !== context.subscription.id) {
      return { candidate: null, reason: 'candidate_missing' };
    }
    if (row.episode_number !== null && Number(row.episode_number) !== context.episode) {
      return { candidate: null, reason: 'candidate_missing' };
    }
    // Retired-candidate tombstone (scheduler task retirement): a subscription
    // scan must not resurrect a task from the exact attachment the operator's
    // retirement disabled. An explicit user click may still force it.
    if (
      context.mode === 'scheduled' &&
      (row.review_state === 'rejected' || row.verdict === 'excluded')
    ) {
      return { candidate: null, reason: 'rejected_candidate' };
    }
    if (context.mode === 'manual') {
      const floorBytes = sizeFloorBytesForSubscription(context.subscription.id);
      if (!isDownloadableCandidate(row) && !isSizeBlockedCandidate(row, context.subscription.id)) {
        return { candidate: null, reason: 'rejected_candidate' };
      }
      if (isBelowFloor(row, floorBytes)) return { candidate: null, reason: 'size_floor' };
    }
    return { candidate: row };
  }

  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND season_number = ? AND episode_number = ?
       AND COALESCE(segment_index, 1) = ?
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC LIMIT 100`,
    context.subscription.id,
    context.season,
    context.episode,
    context.segment,
  );
  const pref = subscriptionQualityPref(context.subscription.id);
  const minBytes = subscriptionAllowsSmallFiles(context.subscription.id)
    ? 0
    : minDownloadSizeBytes();
  const eligible = rows.filter(
    (row) => minBytes <= 0 || row.size_bytes === null || row.size_bytes >= minBytes,
  );
  if (eligible.length > 0) {
    return {
      candidate: eligible.sort((left, right) =>
        compareCandidatesByPreference(
          { quality: left.quality, sizeBytes: left.size_bytes, updatedAt: left.updated_at },
          { quality: right.quality, sizeBytes: right.size_bytes, updatedAt: right.updated_at },
          pref,
        ),
      )[0] as CandidateRow,
    };
  }
  if (context.mode === 'forced') {
    // Below-floor rescue resource for one unit (largest first, then newest).
    const forced = pickSizeBlockedEpisodeCandidate(context);
    return { candidate: forced, reason: forced ? undefined : 'no_candidate' };
  }
  // A matcher-excluded (below-floor) attachment never reaches the matched rows
  // above, so the rescue picker is the only evidence that the floor is the
  // blocker. Callers surface the actual resource via their own floor lookup.
  const rescue = pickSizeBlockedEpisodeCandidate(context);
  return { candidate: null, reason: rescue ? 'size_floor' : 'no_candidate' };
}

/** Best below-floor rescue candidate of one episode unit (`null` = none). */
function pickSizeBlockedEpisodeCandidate(context: CandidateContext): CandidateRow | null {
  const floorBytes = sizeFloorBytesForSubscription(context.subscription.id);
  if (floorBytes <= 0) return null;
  return pickSizeBlockedCandidateForEpisode(
    context.subscription.id,
    context.season,
    context.episode,
  );
}

/* ------------------------------------------------------------ outcome glue */

function createOutcome(): QueueOutcome {
  return { created: 0, taskIds: [], retried: [], retired: [], blocked: [], units: [] };
}

function newEntry(unit: QueueUnit): UnitOutcome {
  return {
    season: Math.trunc(unit.season),
    episode: Math.trunc(unit.episode),
    segment: normalizeSegmentIndex(unit.segment),
    status: 'skipped',
    taskId: null,
    task: null,
    candidate: null,
    existingTaskId: null,
  };
}

function block(outcome: QueueOutcome, entry: UnitOutcome, reason: BlockedReason): void {
  entry.status = 'blocked';
  entry.reason = reason;
  outcome.blocked.push({
    season: entry.season,
    episode: entry.episode,
    segment: entry.segment,
    reason,
  });
}

type TaskResolution =
  | { status: 'retried' | 'retired' | 'duplicate'; taskId: number }
  | { status: 'live'; taskId: number | null }
  | { status: 'none' };

/**
 * Existing-task policy shared by both halves. Mirrors the historical order of
 * `computeMissingEpisodes`: retryable terminal row → exhausted `awaiting_manual`
 * retirement → liveness → orphan row.
 */
function resolveExistingTask(input: {
  dramaId: number;
  season: number;
  episode: number;
  segment: number;
  idempotencyKey: string;
  options: ResolvedOptions;
}): TaskResolution {
  const { options } = input;
  const existing = get<TaskRow>(
    'SELECT * FROM download_tasks WHERE idempotency_key = ?',
    input.idempotencyKey,
  );
  if (existing && options.retry !== 'none' && isScanRetryableTask(existing)) {
    if (options.retry === 'immediate') {
      const retried = retryTask(existing.id);
      if (retried.ok) {
        options.onRetried?.(existing.id);
        return { status: 'retried', taskId: existing.id };
      }
      return { status: 'duplicate', taskId: existing.id };
    }
    rebuildFailedTaskOrEscalate(existing, options.now, options.onRetired);
    const after = get<{ id: number }>('SELECT id FROM download_tasks WHERE id = ?', existing.id);
    return after
      ? { status: 'retried', taskId: existing.id }
      : { status: 'retired', taskId: existing.id };
  }
  // Legacy cleanup (plan §3.2): liveness counts `awaiting_manual` as live, so an
  // exhausted legacy task would keep the episode tracked forever. Retire it once
  // its rebuild budget is spent; a human-confirmed candidate keeps the task in
  // manual handling. This is a retirement, so it is gated by the caller's retry
  // policy: `retry: 'none'` (daily reconcile) must never delete a task or
  // tombstone its candidate — the row stays live/manual instead.
  if (
    options.retry !== 'none' &&
    existing?.state === 'awaiting_manual' &&
    (existing.scheduler_rebuilds ?? 0) >= SCHEDULER_REBUILD_HARD_CAP
  ) {
    const retired = retireExhaustedTask(existing, options.now, options.onRetired);
    return retired
      ? { status: 'retired', taskId: existing.id }
      : { status: 'duplicate', taskId: existing.id };
  }
  if (hasLiveTask(input.dramaId, input.season, input.episode, input.segment)) {
    return { status: 'live', taskId: existing?.id ?? null };
  }
  if (existing) {
    // `failed` is retryable now; every other state (queued/downloading/...)
    // already represents a tracked episode.
    if (options.retry !== 'none') {
      rebuildFailedTaskOrEscalate(existing, options.now, options.onRetired);
    }
    return { status: 'duplicate', taskId: existing.id };
  }
  return { status: 'none' };
}

/* ------------------------------------------------------------- requestUnits */

function requestScheduledUnit(
  outcome: QueueOutcome,
  subscription: QueueSubscription,
  drama: DramaRow,
  unit: QueueUnit,
  options: ResolvedOptions,
): void {
  const entry = newEntry(unit);
  outcome.units.push(entry);
  const { season, episode } = entry;
  const segment = entry.segment;
  const idempotencyKey = unitTaskIdempotencyKey(subscription.id, {
    season,
    episode,
    airDate: unit.airDate ?? null,
    part: unit.part ?? null,
    segment,
  });

  if (options.create) {
    const archived =
      hasMedia(drama.id, season, episode, segment) || isUnitArchived(drama.id, season, episode);
    if (archived) {
      block(outcome, entry, 'already_archived');
      return;
    }
  }

  const resolution = resolveExistingTask({
    dramaId: drama.id,
    season,
    episode,
    segment,
    idempotencyKey,
    options,
  });
  if (resolution.status === 'retried') {
    entry.status = 'retried';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    outcome.retried.push(resolution.taskId);
    return;
  }
  if (resolution.status === 'retired') {
    entry.status = 'retired';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    outcome.retired.push(resolution.taskId);
    return;
  }
  if (resolution.status === 'live') {
    entry.existingTaskId = resolution.taskId;
    block(outcome, entry, 'live_task');
    return;
  }
  if (resolution.status === 'duplicate') {
    entry.status = 'duplicate';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    return;
  }
  // Nothing owns the unit. The read half stops here: `create: false` reports the
  // gap instead of writing a task (scheduler catch-up phase).
  if (!options.create) {
    entry.status = 'skipped';
    return;
  }

  // Priority matches the historical manual route: size floor > aired > "no
  // candidate". A pinned candidate that does not exist is never ranked around.
  const notAired = airedReason(unit, episode, options);
  const choice = chooseCandidate(
    { subscription, mode: options.mode, season, episode, segment },
    unit,
  );
  if (!choice.candidate) {
    const reason = choice.reason ?? 'no_candidate';
    if (
      reason === 'size_floor' ||
      reason === 'candidate_missing' ||
      reason === 'rejected_candidate'
    ) {
      block(outcome, entry, reason);
      return;
    }
    block(outcome, entry, notAired ?? reason);
    return;
  }
  const candidate = choice.candidate;
  entry.candidate = candidate;
  if (notAired !== null) {
    block(outcome, entry, notAired);
    return;
  }
  const airDate = unit.airDate ?? null;
  const part = unit.part ?? null;
  const episodeRow = ensureEpisode(drama.id, season, episode, airDate, part);
  const targetPath = candidateRelativeTargetPath(candidate, drama, season, episode, {
    airDate,
    part,
    segment,
  });
  const result = createTask({
    idempotencyKey,
    candidateId: candidate.id,
    episodeId: episodeRow.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: candidate.quality,
    // TV/movie rows stay segment-free (no multi-file semantics); variety
    // persists the segment (1 for single-file units too).
    segmentIndex: drama.media_type === 'variety' ? segment : null,
    automated: options.automated,
  });
  entry.task = result.task;
  entry.taskId = result.task.id;
  if (result.duplicate) {
    entry.status = 'duplicate';
    entry.existingTaskId = result.task.id;
    return;
  }
  entry.status = 'created';
  outcome.created += 1;
  outcome.taskIds.push(result.task.id);
}

/** `not_aired` for 集号 units beyond the boundary; date units have no ladder. */
function airedReason(
  unit: QueueUnit,
  episode: number,
  options: ResolvedOptions,
): BlockedReason | null {
  if (options.airedBoundary === null) return null;
  if (unit.airDate !== null && unit.airDate !== undefined) return null;
  return episode > options.airedBoundary ? 'not_aired' : null;
}

function requestManualUnit(
  outcome: QueueOutcome,
  subscription: QueueSubscription,
  drama: DramaRow,
  unit: QueueUnit,
  options: ResolvedOptions,
): void {
  const entry = newEntry(unit);
  outcome.units.push(entry);
  const { season, episode } = entry;

  if (
    hasMedia(drama.id, season, episode, entry.segment) ||
    isUnitArchived(drama.id, season, episode)
  ) {
    block(outcome, entry, 'already_archived');
    return;
  }

  const choice = chooseCandidate(
    { subscription, mode: options.mode, season, episode, segment: entry.segment },
    unit,
  );
  if (!choice.candidate) {
    const reason = choice.reason ?? 'no_candidate';
    if (reason === 'size_floor') {
      // Size floor outranks the aired boundary (test 59: an observed-only `0`
      // boundary must still surface the force-download offer).
      block(outcome, entry, reason);
      return;
    }
    if (reason === 'candidate_missing' || reason === 'rejected_candidate') {
      block(outcome, entry, reason);
      return;
    }
    block(outcome, entry, airedReason(unit, episode, options) ?? reason);
    return;
  }
  const candidate = choice.candidate;
  entry.candidate = candidate;
  // Manual mode keys/labels on the candidate's own segment (historical route
  // behaviour: `picks` were fetched per demanded segment but written per
  // candidate).
  const segment = normalizeSegmentIndex(candidate.segment_index ?? entry.segment);
  entry.segment = segment;
  const airDate = unit.airDate ?? candidate.air_date ?? null;
  const part = unit.part ?? candidate.part ?? null;
  // A forced below-floor candidate is an intentional override: it must not be
  // blocked by a boundary that only counted downloadable rows.
  const floorOverride =
    options.mode === 'forced' && isSizeBlockedCandidate(candidate, subscription.id);
  if (!floorOverride && airedReason({ ...unit, airDate }, episode, options) !== null) {
    block(outcome, entry, 'not_aired');
    return;
  }
  const targetPath = candidateRelativeTargetPath(candidate, drama, season, episode, {
    airDate,
    part,
    segment,
  });
  const idempotencyKey =
    options.mode === 'forced'
      ? // The force path keys on the candidate so a previous failed subscription
        // task is not reused for a different (below-floor) resource.
        `candidate:${candidate.id}:${targetPath}`
      : unitTaskIdempotencyKey(subscription.id, { season, episode, airDate, part, segment });
  const episodeRow = ensureEpisode(drama.id, season, episode, airDate, part);
  const result = createTask({
    idempotencyKey,
    candidateId: candidate.id,
    episodeId: episodeRow.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: candidate.quality,
    segmentIndex: drama.media_type === 'variety' ? candidate.segment_index ?? null : null,
    automated: false,
    // Manual click: a failed / cancelled / media-invalid task is re-queued in
    // place instead of answering "已有任务".
    reviveTerminal: true,
  });
  entry.task = result.task;
  entry.taskId = result.task.id;
  if (result.duplicate) {
    entry.status = 'duplicate';
    entry.existingTaskId = result.task.id;
    return;
  }
  entry.status = 'created';
  outcome.created += 1;
  outcome.taskIds.push(result.task.id);
}

/**
 * Turn units into tasks. Returns what was created, retried, retired and blocked
 * — callers keep their own presentation (HTTP status/message, gap event, scan
 * counters) and never re-implement liveness.
 */
export function requestUnits(
  subscription: QueueSubscription,
  drama: DramaRow,
  units: readonly QueueUnit[],
  optionsInput: QueueOptions = {},
): QueueOutcome {
  const options = resolveOptions(optionsInput);
  const outcome = createOutcome();
  for (const unit of units) {
    if (options.mode === 'scheduled') {
      requestScheduledUnit(outcome, subscription, drama, unit, options);
    } else {
      requestManualUnit(outcome, subscription, drama, unit, options);
    }
  }
  return outcome;
}

/* ------------------------------------------------------------- requestMovie */

function hasMovieMedia(dramaId: number): boolean {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?',
    dramaId,
  );
  return Number(row?.n ?? 0) > 0;
}

/** Live movie task under the one liveness rule (`failed`/`cancelled` do not own). */
function liveMovieTask(dramaId: number): TaskRow | undefined {
  const rows = all<TaskRow>(
    `SELECT * FROM download_tasks WHERE drama_id = ? ORDER BY id ASC LIMIT 20`,
    dramaId,
  );
  return rows.find((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

/**
 * One movie = one unit. `scheduled` keeps the historical
 * `subscription:{id}:movie` key and never revives; `manual`/`forced` key on the
 * candidate (`movie:{dramaId}:{candidateId}`) and revive terminal rows in place.
 */
export function requestMovie(
  subscription: QueueSubscription,
  drama: DramaRow,
  optionsInput: QueueOptions = {},
): QueueOutcome {
  const options = resolveOptions(optionsInput);
  const outcome = createOutcome();
  const unit: QueueUnit = {
    season: 1,
    episode: 1,
    segment: 1,
    ...(optionsInput.candidateId === undefined ? {} : { candidateId: optionsInput.candidateId }),
  };
  const entry = newEntry(unit);
  outcome.units.push(entry);

  if (hasMovieMedia(drama.id)) {
    block(outcome, entry, 'already_archived');
    return outcome;
  }
  const live = liveMovieTask(drama.id);
  if (live) {
    entry.existingTaskId = live.id;
    block(outcome, entry, 'live_task');
    return outcome;
  }
  const choice = chooseMovieCandidate(subscription, unit, options.mode);
  if (!choice.candidate) {
    block(outcome, entry, choice.reason ?? 'no_candidate');
    return outcome;
  }
  const candidate = choice.candidate;
  entry.candidate = candidate;
  const automated = options.automated;
  // The subscription scan always uses the historical key (manual or automated);
  // only an explicit click keys on the candidate it picked.
  const scanOwned = options.mode === 'scheduled';
  const idempotencyKey = scanOwned
    ? `subscription:${subscription.id}:movie`
    : `movie:${drama.id}:${candidate.id}`;
  const anchor = ensureEpisode(drama.id, 1, 1);
  const targetPath = candidateRelativeTargetPath(candidate, drama, 1, 1);
  const result = createTask({
    idempotencyKey,
    candidateId: candidate.id,
    episodeId: anchor.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: candidate.quality,
    automated,
    // A manual click may revive a media-invalid/failed/cancelled movie task.
    reviveTerminal: !scanOwned,
  });
  entry.task = result.task;
  entry.taskId = result.task.id;
  if (result.duplicate) {
    entry.status = 'duplicate';
    entry.existingTaskId = result.task.id;
    return outcome;
  }
  entry.status = 'created';
  outcome.created = 1;
  outcome.taskIds.push(result.task.id);
  return outcome;
}

function chooseMovieCandidate(
  subscription: QueueSubscription,
  unit: QueueUnit,
  mode: QueueMode,
): CandidateChoice {
  if (unit.candidateId === null) return { candidate: null, reason: 'candidate_missing' };
  const explicitId = unit.candidateId;
  if (explicitId !== undefined) {
    const row = get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', explicitId);
    if (!row || row.subscription_id !== subscription.id) {
      return { candidate: null, reason: 'candidate_missing' };
    }
    if (mode === 'scheduled' && (row.review_state === 'rejected' || row.verdict === 'excluded')) {
      return { candidate: null, reason: 'rejected_candidate' };
    }
    if (mode === 'manual') {
      const floorBytes = sizeFloorBytesForSubscription(subscription.id);
      if (isBelowFloor(row, floorBytes)) return { candidate: null, reason: 'size_floor' };
    }
    return { candidate: row };
  }
  if (mode === 'forced') {
    const forced = pickSizeBlockedMovieCandidate(subscription.id);
    if (forced) return { candidate: forced };
  }
  const candidate = pickMovieCandidate(subscription.id);
  if (candidate) return { candidate };
  const floorBytes = sizeFloorBytesForSubscription(subscription.id);
  const rescue = floorBytes > 0 ? pickSizeBlockedMovieCandidate(subscription.id) : null;
  return { candidate: null, reason: rescue ? 'size_floor' : 'no_candidate' };
}
