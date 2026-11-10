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
 *  - `queueUnit()` is THE decision for one unit: availability, candidate pick,
 *    size floor, aired boundary, idempotency key, liveness, `ensureEpisode` +
 *    `createTask`, and the retry/retire policy for existing tasks. Routes and
 *    the scheduler call it and only translate the outcome (HTTP status/message,
 *    gap event, scan counter) — none of them re-implements a gate.
 *  - `requestUnits()` is `queueUnit()` in a loop over a scan's gap list (same
 *    `QueueOutcome` shape: `created`/`taskIds`/`retried`/`retired`/`blocked`/
 *    `units`).
 *  - `requestMovie()` is the same decision for the single-resource movie unit.
 *
 * Liveness rule (the ONE rule): a task owns its unit unless it is `cancelled`
 * or a scan-retryable terminal row (`failed`, `needs_review(media_invalid)`).
 *
 * Availability is not decided here either: "do we already have this unit?" is
 * `units.alreadyHave()` (ADR 0007), and this module only decides what to do
 * with that answer (`already_archived`).
 * Everything that differs between the three call sites now lives in options:
 *
 *  - `mode: 'scheduled'` — subscription-driven scans (automated or manual):
 *    retry/retire policy, idempotency-key lookup first, size floor enforced.
 *  - `mode: 'manual'` — explicit per-unit user click: the archive/candidate gates
 *    run first (the candidate key may be derived from the row), a terminal row is
 *    revived in place (`createTask({reviveTerminal})`), tasks are manual.
 *  - `mode: 'forced'` — explicit click that ignores the size floor: adds the
 *    below-floor fallback and the candidate-scoped idempotency key.
 */

import { rmSync } from 'node:fs';
import path from 'node:path';
import { all, get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { normalizeSegmentIndex } from './archive.ts';
import { subscriptionFallbackEpisodes } from './catalog.ts';
import {
  alreadyHave,
  archivedSegmentsByUnit,
  identify,
  unitKey,
} from './units.ts';
import {
  candidateRelativeTargetPath,
  ensureEpisode,
  type CandidateRow,
  type DramaRow,
} from './download.ts';
import { compareCandidatesByPreference, normalizeQuality, type Quality } from './matcher.ts';
import { getSettings } from './settings.ts';
import {
  isSizeBlockedCandidate,
  pickSizeBlockedCandidateForEpisode,
  pickSizeBlockedMovieCandidate,
  sizeFloorBytesForSubscription,
} from './size-blocked.ts';
import {
  createTask,
  getTaskByIdempotencyKey,
  isRevivableTask,
  isScanRetryableTask,
  retryTask,
  taskToDto,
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

/**
 * Why a unit may not become a task right now.
 *
 * `candidate_excluded` / `candidate_needs_confirmation` are explicit-click
 * refusals split out of `rejected_candidate` (which stays the scan's tombstone
 * verdict): the download routes render their own message/details for an
 * operator-pinned candidate and must not have to re-read the row to pick one.
 */
export type BlockedReason =
  | 'no_candidate'
  | 'size_floor'
  | 'not_aired'
  | 'live_task'
  | 'candidate_missing'
  | 'already_archived'
  | 'rejected_candidate'
  | 'candidate_excluded'
  | 'candidate_needs_confirmation';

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
  /**
   * `targetQuality` of the created task. Only an explicit candidate click uses
   * it (`POST /api/candidates/:id/download` body `quality`); every other caller
   * keeps the candidate's own quality.
   */
  quality?: string | null;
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
  /**
   * `false` for the subscription scan, `true` for an explicit user click. The
   * click resolves a revivable row in place and resolves the existing task AFTER
   * picking the candidate (its key may be candidate-scoped); the scan resolves
   * ownership first and applies the retry/retirement policy.
   */
  revive: boolean;
  qualityOverride: string | null;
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
    revive: mode !== 'scheduled',
    qualityOverride: options.quality ?? null,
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

/**
 * The one liveness rule: `failed` / `needs_review(media_invalid)` do not own
 * their unit (the scan may rebuild them); `cancelled` is a user decision.
 */
export function findLiveTask(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): TaskRow | undefined {
  const rows = all<TaskRow>(
    `SELECT t.* FROM download_tasks t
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
  return rows.find((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

/** Same rule, boolean form (kept for call sites that only need the answer). */
export function hasLiveTask(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): boolean {
  return findLiveTask(dramaId, season, episode, segment) !== undefined;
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

  // Archived segments of every unit of this drama in one grouped query, with
  // merge products folded in (`units` owns the projection; a merge covers
  // `1..merged_segment_count`, plan §11.3).
  const archivedByUnit = archivedSegmentsByUnit(drama.id);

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
    // Identity of the row (season/episode/date/segment) comes from the single
    // identity entry point; date identity only applies to a variety drama, so a
    // legacy `air_date` on a tv/movie row stays a plain episode.
    const identity = identify(candidate, { variety: drama.media_type === 'variety' });
    // Date-named variety units (synthetic episode key) are counted by 期: they
    // skip the 集-number window/boundary/total checks entirely (plan §4).
    const isDateUnit = identity.airDate !== null;
    const key = unitKey(identity.season, identity.episode);
    let unit = units.get(key);
    if (unit === undefined) {
      unit = {
        season: identity.season,
        episode: identity.episode,
        airDate: identity.airDate,
        part: identity.part,
        isDateUnit,
        segments: new Set<number>(),
      };
      units.set(key, unit);
    }
    // Fallback targets are explicit episodes only; they keep the historical
    // one-task-per-episode behaviour (segment 1, no multi-segment fan-out).
    unit.segments.add(fallbackTargets ? 1 : identity.segment);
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
    const segments = [...unit.segments].sort((left, right) => left - right);
    for (const segment of segments) {
      if (archived.has(segment)) continue;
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
  const floorBytes = sizeFloorBytesForSubscription(subscriptionId);
  const eligible = rows.filter(
    (row) => floorBytes <= 0 || row.size_bytes === null || row.size_bytes >= floorBytes,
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
  const floorBytes = sizeFloorBytesForSubscription(subscriptionId);
  const eligible = rows.filter(
    (row) => floorBytes <= 0 || row.size_bytes === null || row.size_bytes >= floorBytes,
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
  /**
   * The caller explicitly pinned the unit's episode (`QueueUnitRequest.episodeOverride`,
   * e.g. the candidate-download body `episode`): a candidate whose own parsed
   * episode differs is still that candidate, so the identity mismatch must not be
   * reported as `candidate_missing`.
   */
  episodeOverridden: boolean;
}

/**
 * Candidate resolution. A caller-chosen candidate (`candidateId`) is trusted by
 * identity in `scheduled` mode (reconcile/ingest already gated it, tombstones
 * included); an explicit user click re-checks the verdict and the subscription's
 * current floor, and `forced` bypasses the floor entirely. A pinned candidate is
 * only rejected on an episode mismatch when the caller did not override the
 * episode itself.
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
    if (
      !context.episodeOverridden &&
      row.episode_number !== null &&
      Number(row.episode_number) !== context.episode
    ) {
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
      // An explicit click may name any row; the refusals are the ones the
      // download route has always reported (excluded / not-yet-confirmed), then
      // the subscription's own floor (`allow_small_files=1` = no floor).
      if (row.verdict === 'excluded') return { candidate: null, reason: 'candidate_excluded' };
      if (row.verdict === 'needs_review' && row.review_state !== 'confirmed') {
        return { candidate: null, reason: 'candidate_needs_confirmation' };
      }
      if (isBelowFloor(row, sizeFloorBytesForSubscription(context.subscription.id))) {
        return { candidate: null, reason: 'size_floor' };
      }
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
  // One floor source in every mode: the subscription's effective floor
  // (`allow_small_files=1` gives 0), never the bare global setting.
  const floorBytes = sizeFloorBytesForSubscription(context.subscription.id);
  const eligible = rows.filter(
    (row) => floorBytes <= 0 || row.size_bytes === null || row.size_bytes >= floorBytes,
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
  | { status: 'retried' | 'retired' | 'duplicate'; taskId: number; task?: TaskRow }
  | { status: 'revivable'; taskId: number; task: TaskRow }
  | { status: 'live'; taskId: number | null; task?: TaskRow }
  | { status: 'none' };

/**
 * Existing-task policy for every mode. Mirrors the historical order of
 * `computeMissingEpisodes`: retryable terminal row → exhausted `awaiting_manual`
 * retirement → liveness → orphan row.
 *
 * An explicit click (`options.revive`) short-circuits the *policy* branches: a
 * revivable terminal row is re-queued in place by `createTask`, and the
 * retirement of an exhausted legacy row is never a side effect of a user click.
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
  // Explicit click on a revivable row (failed / cancelled / media-invalid): the
  // caller revives that exact row in place (`createTask({reviveTerminal})`).
  if (existing && options.revive && isRevivableTask(existing)) {
    return { status: 'revivable', taskId: existing.id, task: existing };
  }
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
    !options.revive &&
    options.retry !== 'none' &&
    existing?.state === 'awaiting_manual' &&
    (existing.scheduler_rebuilds ?? 0) >= SCHEDULER_REBUILD_HARD_CAP
  ) {
    const retired = retireExhaustedTask(existing, options.now, options.onRetired);
    return retired
      ? { status: 'retired', taskId: existing.id }
      : { status: 'duplicate', taskId: existing.id, task: existing };
  }
  const live = findLiveTask(input.dramaId, input.season, input.episode, input.segment);
  if (live) {
    return { status: 'live', taskId: existing?.id ?? live.id, task: existing ?? live };
  }
  if (existing) {
    // `failed` is retryable now; every other state (queued/downloading/...)
    // already represents a tracked episode.
    if (!options.revive && options.retry !== 'none') {
      rebuildFailedTaskOrEscalate(existing, options.now, options.onRetired);
    }
    return { status: 'duplicate', taskId: existing.id, task: existing };
  }
  return { status: 'none' };
}

/* ------------------------------------------------------------------ queueUnit */

/**
 * One unit request. `candidateId`/`segment`/`airedBoundary`/`now`/`create`/
 * `automated` override the same fields of `unit`; everything else about the
 * decision is the mode.
 */
export interface QueueUnitRequest {
  /** `scheduled` = subscription scan, `manual` = user click, `forced` = click that ignores the floor. */
  mode: QueueMode;
  /** Explicitly chosen candidate row; `null` = "the caller holds none". */
  candidateId?: number | null;
  /** Split-期 segment of the requested unit (defaults to `unit.segment`). */
  segment?: number | null;
  /** Aired boundary of this request; absent = no `not_aired` gate. */
  airedBoundary?: number | null;
  now?: Date;
  /** `false` only runs the existing-task policy (never creates). Default `true`. */
  create?: boolean;
  /** `automated` flag of the created task; defaults to `mode === 'scheduled'`. */
  automated?: boolean;
  /** `targetQuality` override of an explicit candidate click. */
  quality?: string | null;
  /**
   * Explicit unit identity for a pinned candidate (`POST /api/candidates/:id/download`
   * body `season`/`episode`). The requested episode wins over the candidate's own
   * parsed number and the mismatch refusal is skipped; `season` defaults to the
   * unit's season. Absent = the candidate must match the unit it is requested for.
   */
  episodeOverride?: { season?: number | null; episode: number } | null;
}

/**
 * Normalised override identity (`null` = no usable override). Season falls back to
 * the requested unit's season, then to 1.
 */
function resolveEpisodeOverride(
  unit: QueueUnit,
  override: QueueUnitRequest['episodeOverride'],
): { season: number; episode: number } | null {
  if (override === undefined || override === null) return null;
  const episode = Math.trunc(Number(override.episode));
  if (!Number.isInteger(episode) || episode <= 0) return null;
  const requestedSeason = override.season ?? unit.season;
  const season = Math.trunc(Number(requestedSeason));
  return {
    season: Number.isInteger(season) && season > 0 ? season : Math.max(1, Math.trunc(unit.season) || 1),
    episode,
  };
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

/**
 * Refusals of a caller-pinned candidate outrank the aired fallback: the caller
 * must learn *why the resource* was refused, not "not aired yet".
 */
const CANDIDATE_REFUSALS: ReadonlySet<BlockedReason> = new Set<BlockedReason>([
  'size_floor',
  'candidate_missing',
  'rejected_candidate',
  'candidate_excluded',
  'candidate_needs_confirmation',
]);

/**
 * Apply the existing-task answer to one unit. Returns `true` when the unit is
 * settled (retried / retired / duplicated / blocked) and `false` when the caller
 * must continue towards `createTask`.
 */
function applyTaskResolution(
  outcome: QueueOutcome,
  entry: UnitOutcome,
  resolution: TaskResolution,
  options: ResolvedOptions,
): boolean {
  if (resolution.status === 'retried') {
    entry.status = 'retried';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    outcome.retried.push(resolution.taskId);
    return true;
  }
  if (resolution.status === 'retired') {
    entry.status = 'retired';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    outcome.retired.push(resolution.taskId);
    return true;
  }
  if (resolution.status === 'live') {
    entry.existingTaskId = resolution.taskId;
    if (options.revive) {
      // An explicit click asked for exactly this unit; a live task is the answer
      // (HTTP 200 duplicate), not a refusal.
      entry.status = 'duplicate';
      entry.taskId = resolution.taskId;
      entry.task = resolution.task ? taskToDto(resolution.task) : null;
      return true;
    }
    block(outcome, entry, 'live_task');
    return true;
  }
  if (resolution.status === 'duplicate') {
    entry.status = 'duplicate';
    entry.taskId = resolution.taskId;
    entry.existingTaskId = resolution.taskId;
    entry.task = resolution.task ? taskToDto(resolution.task) : null;
    return true;
  }
  // `revivable` (explicit click) and `none`: nothing owns the unit yet.
  return false;
}

/**
 * The decision for one unit (`queueUnit`) — shared by every mode so no caller can
 * re-implement a gate. Order of the meaning-preserving steps:
 *
 *   1. availability (`units.alreadyHave`, ADR 0007) — every mode;
 *   2. ownership: a scan resolves the existing task before picking a candidate
 *      (a live task outranks a missing candidate); an explicit click resolves it
 *      after, because a forced key is candidate-scoped and a manual key is
 *      labelled with the candidate's own segment/date;
 *   3. candidate pick (verdict gate, subscription floor, below-floor rescue);
 *   4. aired boundary (a forced below-floor candidate is an explicit override);
 *   5. `ensureEpisode` + `createTask` with the intent's key/automated/revive flags.
 *
 * `episodeOverridden` only relaxes the pinned-candidate identity check: the
 * caller already replaced the unit's episode (see `QueueUnitRequest`).
 */
function requestUnitInto(
  outcome: QueueOutcome,
  subscription: QueueSubscription,
  drama: DramaRow,
  unit: QueueUnit,
  options: ResolvedOptions,
  episodeOverridden = false,
): void {
  const entry = newEntry(unit);
  outcome.units.push(entry);
  const { season, episode } = entry;
  const scanDriven = options.mode === 'scheduled';

  // ADR 0007: one availability answer for the whole system. A unit whose only
  // media rows are `missing` is not "already archived" — it may be re-queued.
  if (
    options.create &&
    alreadyHave({
      dramaId: drama.id,
      mediaType: drama.media_type ?? 'tv',
      season,
      episode,
      segment: entry.segment,
    })
  ) {
    block(outcome, entry, 'already_archived');
    return;
  }

  const scanKey = unitTaskIdempotencyKey(subscription.id, {
    season,
    episode,
    airDate: unit.airDate ?? null,
    part: unit.part ?? null,
    segment: entry.segment,
  });

  if (scanDriven) {
    const resolution = resolveExistingTask({
      dramaId: drama.id,
      season,
      episode,
      segment: entry.segment,
      idempotencyKey: scanKey,
      options,
    });
    if (applyTaskResolution(outcome, entry, resolution, options)) return;
    // Nothing owns the unit. The read half stops here: `create: false` reports the
    // gap instead of writing a task (scheduler catch-up phase).
    if (!options.create) {
      entry.status = 'skipped';
      return;
    }
  }

  // Priority matches the historical route: size floor > aired > "no candidate".
  // A pinned candidate that does not exist is never ranked around.
  const notAired = airedReason(unit, episode, options);
  const choice = chooseCandidate(
    {
      subscription,
      mode: options.mode,
      season,
      episode,
      segment: entry.segment,
      episodeOverridden,
    },
    unit,
  );
  if (!choice.candidate) {
    const reason = choice.reason ?? 'no_candidate';
    block(outcome, entry, CANDIDATE_REFUSALS.has(reason) ? reason : (notAired ?? reason));
    return;
  }
  const candidate = choice.candidate;
  entry.candidate = candidate;
  // An explicit click labels the unit on the candidate row (historical route
  // behaviour: picks were fetched per demanded segment but written per
  // candidate); the scan trusts the unit it computed from the candidate set.
  const segment = scanDriven
    ? entry.segment
    : normalizeSegmentIndex(candidate.segment_index ?? entry.segment);
  if (!scanDriven) entry.segment = segment;
  const airDate = unit.airDate ?? (scanDriven ? null : (candidate.air_date ?? null));
  const part = unit.part ?? (scanDriven ? null : (candidate.part ?? null));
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
      : scanDriven
        ? scanKey
        : unitTaskIdempotencyKey(subscription.id, { season, episode, airDate, part, segment });

  if (!scanDriven) {
    const resolution = resolveExistingTask({
      dramaId: drama.id,
      season,
      episode,
      segment,
      idempotencyKey,
      options,
    });
    if (applyTaskResolution(outcome, entry, resolution, options)) return;
    if (!options.create) {
      entry.status = 'skipped';
      return;
    }
  }

  const episodeRow = ensureEpisode(drama.id, season, episode, airDate, part);
  const result = createTask({
    idempotencyKey,
    candidateId: candidate.id,
    episodeId: episodeRow.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: options.qualityOverride ?? candidate.quality,
    // TV/movie rows stay segment-free (no multi-file semantics); variety
    // persists the segment (1 for single-file units too).
    segmentIndex:
      drama.media_type === 'variety'
        ? scanDriven
          ? segment
          : (candidate.segment_index ?? null)
        : null,
    automated: scanDriven ? options.automated : false,
    // Manual click: a failed / cancelled / media-invalid task is re-queued in
    // place instead of answering "已有任务".
    reviveTerminal: !scanDriven,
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
 * Queue exactly one unit (the seam every download route and the scheduler call).
 * Returns the unit's outcome; the caller only renders it.
 */
export function queueUnit(
  subscription: QueueSubscription,
  drama: DramaRow,
  unit: QueueUnit,
  request: QueueUnitRequest,
): UnitOutcome {
  const options = resolveOptions({
    mode: request.mode,
    now: request.now,
    create: request.create,
    automated: request.automated,
    airedBoundary: request.airedBoundary,
    quality: request.quality,
  });
  const candidateId = request.candidateId === undefined ? unit.candidateId : request.candidateId;
  const segment = request.segment === undefined || request.segment === null
    ? unit.segment
    : request.segment;
  // An explicit identity override replaces the unit the candidate is queued for
  // (the requested episode wins), and relaxes the identity check on the pin.
  const identity = resolveEpisodeOverride(unit, request.episodeOverride);
  const merged: QueueUnit = {
    ...unit,
    ...(identity === null ? {} : { season: identity.season, episode: identity.episode }),
    ...(segment === undefined ? {} : { segment }),
    ...(candidateId === undefined ? {} : { candidateId }),
  };
  const outcome = createOutcome();
  requestUnitInto(outcome, subscription, drama, merged, options, identity !== null);
  const entry = outcome.units[0];
  if (entry === undefined) throw new Error('queueUnit produced no unit outcome');
  return entry;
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
  for (const unit of units) requestUnitInto(outcome, subscription, drama, unit, options);
  return outcome;
}

/* ------------------------------------------------------------- requestMovie */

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
 *
 * `forced` resolves its candidate key *before* the live-task guard, because the
 * forced route treats the exact same request as idempotent (200 duplicate) while
 * a different live task is still an active-task conflict.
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

  if (alreadyHave({ dramaId: drama.id, mediaType: 'movie' })) {
    block(outcome, entry, 'already_archived');
    return outcome;
  }

  if (options.mode === 'forced') {
    const choice = chooseMovieCandidate(subscription, unit, options.mode);
    if (!choice.candidate) {
      block(outcome, entry, choice.reason ?? 'no_candidate');
      return outcome;
    }
    const candidate = choice.candidate;
    entry.candidate = candidate;
    const idempotencyKey = `movie:${drama.id}:${candidate.id}`;
    const existing = getTaskByIdempotencyKey(idempotencyKey);
    if (existing && !isRevivableTask(existing)) {
      entry.status = 'duplicate';
      entry.taskId = existing.id;
      entry.existingTaskId = existing.id;
      entry.task = taskToDto(existing);
      return outcome;
    }
    const live = liveMovieTask(drama.id);
    if (live) {
      entry.existingTaskId = live.id;
      block(outcome, entry, 'live_task');
      return outcome;
    }
    return createMovieTask(outcome, entry, drama, candidate, idempotencyKey, options);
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
  // The subscription scan always uses the historical key (manual or automated);
  // only an explicit click keys on the candidate it picked.
  const scanOwned = options.mode === 'scheduled';
  const idempotencyKey = scanOwned
    ? `subscription:${subscription.id}:movie`
    : `movie:${drama.id}:${candidate.id}`;
  return createMovieTask(outcome, entry, drama, candidate, idempotencyKey, options);
}

/** `ensureEpisode(1,1)` + `createTask` tail shared by every movie mode. */
function createMovieTask(
  outcome: QueueOutcome,
  entry: UnitOutcome,
  drama: DramaRow,
  candidate: CandidateRow,
  idempotencyKey: string,
  options: ResolvedOptions,
): QueueOutcome {
  const anchor = ensureEpisode(drama.id, 1, 1);
  const targetPath = candidateRelativeTargetPath(candidate, drama, 1, 1);
  const result = createTask({
    idempotencyKey,
    candidateId: candidate.id,
    episodeId: anchor.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: candidate.quality,
    automated: options.automated,
    // A manual click may revive a media-invalid/failed/cancelled movie task.
    reviveTerminal: options.mode !== 'scheduled',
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
