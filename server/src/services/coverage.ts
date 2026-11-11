/**
 * Coverage + "aired boundary" calculation (VS03/VS05, task-21 v2).
 *
 * "已入库" means the episode actually has an archived file (`media_files`), not
 * merely a confirmed `episodes` row. Rows flagged `verify_state='missing'` do not
 * count as available.
 *
 * Aired boundary (Lead rule v2):
 *   1. `dramas.aired_episodes` (manual) wins; `0` means "nothing aired yet";
 *   2. auto-complete: `total_episodes` known and observedMax >= total → boundary =
 *      total (and `syncAiredCompletion()` persists `status='completed'`);
 *   3. manual `status='completed'` with total → boundary = total (manual path is
 *      never auto-reverted);
 *   4. otherwise (serialized/watching) → boundary = observedMax.
 *
 * Movie exception (task-37): `media_type='movie'` is a single resource, so the
 * boundary is driven by archived media instead of episodes — a usable archived
 * media row (`media_files.verify_state <> 'missing'`, the same rule as coverage,
 * QQ and reconcile) means "已完结" (boundary `1`, source `auto_completed`); no
 * such row means "nothing yet" (boundary `0`, source `observed`). Movies never
 * auto-revert.
 *
 * `observedMax` = max episode number seen in matched/confirmed candidates, the
 * `episodes` table or archived `media_files`; 0 when nothing was observed.
 *
 * Limitation (first version, documented in the task report): observedMax is a
 * drama-level global maximum and is not split per season; `total_episodes` is
 * treated as a single-season count. Multi-season boundary handling is future work.
 *
 * Entry point (S6): `coverageFor(dramaId, season?)`. Callers pass the drama id
 * only; the drama row, the primary subscription's start episode, the aired
 * boundary and the downloadable set are read here. `CoverageInput` /
 * `computeCoverage` stay exported as the module-internal pure seam (tested
 * directly, never assembled by `catalog` / `scheduler` / `archive` / `scan-run`).
 */

import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso } from '../lib/util.ts';
import {
  maxUsableEpisode,
  usableCandidates,
  usableEpisodeRefs,
} from './candidates.ts';
import {
  completeEpisodes,
  dateEpisodeKey,
  isUnitCovered,
  multiSegmentUnits,
  segmentMaps,
  unitComplete,
  unitKey,
  unitState,
  type SegmentMaps,
} from './units.ts';

export interface CoverageEpisodeRef {
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for a date-named variety unit; `null`/absent otherwise. */
  airDate?: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part?: number | null;
}

/* ------------------------------------------------------- date identity */
/*
 * Date-named variety (docs/implementation/variety-date-mode-plan.md §2.2):
 * `episodes.season_number = 1` and
 * `episodes.episode_number = YYYYMMDD * 10 + (part ?? 0)` (整期 0 / 上 1 / 下 2),
 * with `air_date = 'YYYY-MM-DD'` and `part = 1 | 2 | NULL`. The key itself is
 * owned by `./units.ts` (identity lives with the coverage projection); it is
 * re-exported here because the scheduler, catalog, alerts and routes import it
 * from this module.
 */

export { dateEpisodeKey } from './units.ts';

/** Date-unit label used by coverage/DTO/UI: `2026-11-05`, `2026-11-05 上`, `2026-11-05 下`. */
export function formatAirDateLabel(airDate: string, part: number | null | undefined): string {
  const base = airDate.trim();
  if (part === 1) return `${base} 上`;
  if (part === 2) return `${base} 下`;
  return base;
}

/** `dramas.variety_format`: `'episode' | 'date'`; `null` = not decided / non-variety. */
export function resolveDramaVarietyFormat(dramaId: number): 'episode' | 'date' | null {
  try {
    const row = get<{ variety_format: string | null }>(
      'SELECT variety_format FROM dramas WHERE id = ?',
      dramaId,
    );
    const value = row?.variety_format;
    return value === 'date' || value === 'episode' ? value : null;
  } catch {
    return null;
  }
}

export type AiredBoundarySource =
  | 'manual'
  | 'completed'
  | 'auto_completed'
  | 'observed'
  | 'cross_observed';

export interface AiredBoundaryInfo {
  /** Highest episode number considered already aired; `0` = nothing aired yet. */
  boundary: number;
  source: AiredBoundarySource;
}

export interface AiredBoundaryInput {
  /** `dramas.aired_episodes`; manual value wins over every other rule. */
  airedEpisodes?: number | null;
  /** `dramas.status`. */
  status?: string | null;
  /** `dramas.total_episodes`. */
  totalEpisodes?: number | null;
  /** Global max episode number observed in candidates/episodes/media. */
  observedMaxEpisode?: number | null;
  /**
   * Max episode number observed in matched/confirmed candidates whose `source_id`
   * differs from the drama's primary subscription source. Raises the observed
   * boundary when another source is ahead of the subscribed one.
   */
  crossObservedMaxEpisode?: number | null;
  /**
   * Max episode number observed in the primary source's own candidates. Internal
   * marker input: `crossObservedMaxEpisode` only becomes the boundary source when
   * it is strictly higher than this value. Absent → no `cross_observed` marker.
   */
  ownSourceMaxEpisode?: number | null;
}

export interface CoverageDTO {
  /** Episodes with an archived file within the aired range. */
  have: number;
  /** Missing *aired* episodes (empty when the total is unknown, per VS05). */
  missing: CoverageEpisodeRef[];
  /** Convenience count of `missing` for list/summary UIs. */
  missingTotal: number;
  /** Missing episodes that already have a matched/confirmed candidate. */
  downloadableMissing: CoverageEpisodeRef[];
  /** Count of `downloadableMissing`. */
  downloadableMissingCount: number;
  /** Missing episodes without any candidate (`missingTotal - downloadableMissingCount`). */
  unlocatedMissingCount: number;
  /** Total episodes of the tracked season; equals `have` when unknown. */
  total: number;
  /** False when `dramas.total_episodes` is NULL: callers must not invent gaps. */
  totalKnown: boolean;
  /** Season this coverage refers to. */
  season: number;
  /** Alias of `missing`, kept explicit for API consumers. */
  missingEpisodes: CoverageEpisodeRef[];
  /** Aired boundary used for this calculation (`0` = nothing aired yet). */
  knownAiredEpisode: number;
  /**
   * How the boundary was derived: manual / completed / auto_completed / observed.
   * `cross_observed` means another source's matched/confirmed candidate is ahead
   * of the drama's own subscription source and therefore raised the boundary.
   */
  airedBoundarySource: AiredBoundarySource;
  /** Global max episode number observed (candidates/episodes/media); movie = 0. */
  observedMaxEpisode: number;
  /** Max episode number observed on sources other than the primary one; movie = 0. */
  crossObservedMaxEpisode: number;
  /**
   * True only when the boundary came from the *automatic* completion rule
   * (tv: observedMax >= totalEpisodes; movie: a usable archived media row exists,
   * i.e. `verify_state <> 'missing'`). The web UI shows an "自动判定" badge for it.
   */
  completedAutoDetected: boolean;
  /** Episodes beyond the aired boundary but within the total (未播出，不建任务). */
  upcoming: CoverageEpisodeRef[];
  upcomingCount: number;
  /** Aired-but-not-archived episodes. Unlike `missing` this is also populated when
   * `total_episodes` is unknown (so the UI can show "已播到第 N 集，已知缺集").
   */
  airedMissing: CoverageEpisodeRef[];
  airedMissingCount: number;
  /** task-36: tv/variety/movie/unknown (movie coverage has no episode semantics). */
  mediaType: 'tv' | 'variety' | 'movie' | 'unknown';
  /**
   * task-36: `'movie'` marks the single-resource mode — `missing`/`upcoming` are
   * always empty and episode counters must not be shown by the UI.
   */
  special: 'movie' | null;
  /**
   * Date-named variety (`variety_format='date'`) counts 期 instead of 集.
   * `'date'` means the four `*Dates` arrays are authoritative; the episode
   * counters stay zero/empty so old clients never invent gaps.
   */
  mode: 'episode' | 'date';
  /** Observed-but-unarchived date units (`2026-11-05 上`); empty in episode mode. */
  missingDates: string[];
  /** Subset of `missingDates` that already has a matched/confirmed candidate. */
  downloadableMissingDates: string[];
  /** Every date unit ever observed (candidate/episode), by date+part. */
  observedDates: string[];
  /** Date units with a usable archived media row (`verify_state <> 'missing'`). */
  archivedDates: string[];
}

export interface CoverageInput {
  dramaId: number;
  totalEpisodes: number | null;
  startEpisode: number | null;
  /** Optional explicit season; defaults to the drama's primary season. */
  season?: number | null;
  /**
   * Season-scoped episode numbers that already have archived files. When given
   * (e.g. by the scheduler, which already knows the media set) the DB lookup is
   * skipped; when omitted the canonical `media_files` query runs.
   */
  archivedEpisodes?: readonly number[];
  /**
   * Season-scoped episodes that already have a matched/confirmed candidate (see
   * `queryDownloadableEpisodes`). Intersected with `missing` to distinguish
   * "可补" from "未定位"; omitted/empty means nothing is downloadable.
   */
  downloadableEpisodes?: readonly CoverageEpisodeRef[];
  /** Inputs for the aired-boundary rules (see `computeAiredBoundary`). */
  airedEpisodes?: number | null;
  status?: string | null;
  observedMaxEpisode?: number | null;
  /** Cross-source evidence (other sources' matched/confirmed candidates). */
  crossObservedMaxEpisode?: number | null;
  /** Primary-source candidate max, only used to decide the `cross_observed` marker. */
  ownSourceMaxEpisode?: number | null;
  /** Precomputed boundary (callers that already ran `syncAiredCompletion`). */
  airedBoundary?: number | null;
  airedBoundarySource?: AiredBoundarySource;
  /** task-36: override; defaults to `dramas.media_type`. */
  mediaType?: DramaMediaType;
}

function toEpisodeCount(value: unknown, max = 9999): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const integer = Math.trunc(value);
  if (integer < 0) return null;
  return Math.min(integer, max);
}

/** `dramas.media_type` as coverage understands it (unknown = not decided). */
type DramaMediaType = 'tv' | 'variety' | 'movie' | 'unknown';

/**
 * task-36: read `dramas.media_type` so every coverage caller (catalog detail,
 * scheduler, QQ status) becomes movie-aware without changing its signature.
 */
function resolveDramaMediaType(dramaId: number): DramaMediaType {
  try {
    const row = get<{ media_type: string | null }>(
      'SELECT media_type FROM dramas WHERE id = ?',
      dramaId,
    );
    const value = row?.media_type;
    if (value === 'movie') return 'movie';
    if (value === 'variety') return 'variety';
    if (value === 'tv') return 'tv';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Pure aired-boundary rule (see module doc); exported for scheduler/route reuse. */
export function computeAiredBoundary(input: AiredBoundaryInput): AiredBoundaryInfo {
  const manual = toEpisodeCount(input.airedEpisodes);
  if (manual !== null) return { boundary: manual, source: 'manual' };

  const total = toEpisodeCount(input.totalEpisodes);
  const crossObserved = toEpisodeCount(input.crossObservedMaxEpisode) ?? 0;
  const ownObserved = toEpisodeCount(input.ownSourceMaxEpisode);
  const globalObserved = toEpisodeCount(input.observedMaxEpisode) ?? 0;
  const observed = Math.max(globalObserved, crossObserved);
  if (total !== null && total > 0 && observed >= total) {
    return { boundary: total, source: 'auto_completed' };
  }
  if (input.status === 'completed' && total !== null) {
    return { boundary: total, source: 'completed' };
  }
  // Only attribute the boundary to another source when cross-source evidence is
  // strictly ahead of the drama's own source *and* is the highest observation.
  // Without an explicit own-source max, fall back to the caller's global max
  // (strictly greater) so direct callers still get the marker.
  const crossDominates =
    crossObserved > 0 &&
    crossObserved >= globalObserved &&
    (ownObserved === null ? crossObserved > globalObserved : crossObserved > ownObserved);
  return { boundary: observed, source: crossDominates ? 'cross_observed' : 'observed' };
}

/**
 * Global max episode number observed for a drama: usable candidates,
 * `episodes` rows and archived media. Returns 0 when nothing was observed.
 * First version: not split per season (single-season semantic).
 */
export function queryObservedMaxEpisode(dramaId: number): number {
  const row = get<{ max_ep: number | null }>(
    `SELECT MAX(ep) AS max_ep FROM (
       SELECT episode_number AS ep FROM episodes WHERE drama_id = ?
       UNION ALL
       SELECT e.episode_number AS ep FROM media_files m
         JOIN episodes e ON e.id = m.episode_id
        WHERE m.drama_id = ?
     )`,
    dramaId,
    dramaId,
  );
  const stored = row?.max_ep;
  const observed =
    typeof stored === 'number' && Number.isFinite(stored) ? Math.max(0, Math.trunc(stored)) : 0;
  // The candidate half of the same rule is owned by `candidates.maxUsableEpisode`.
  return Math.max(observed, maxUsableEpisode(dramaId));
}

export interface CrossSourceEpisodeEvidence {
  /** Max episode in the drama's primary-source candidates (0 when none). */
  ownSourceMaxEpisode: number;
  /** Max episode in candidates from any *other* source (0 when none/ no primary). */
  crossSourceMaxEpisode: number;
}

/**
 * Cross-source evidence in one pass: both maxima are computed from the same
 * usable-candidate set (`candidates.usableCandidates`), split by the drama's
 * primary subscription source. Without a primary subscription both values are 0
 * (no source to compare against).
 */
export function queryCrossSourceEpisodeEvidence(dramaId: number): CrossSourceEpisodeEvidence {
  const primary = get<{ source_id: number }>(
    `SELECT source_id FROM subscriptions
      WHERE drama_id = ? AND kind = 'primary'
      ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  if (!primary) return { ownSourceMaxEpisode: 0, crossSourceMaxEpisode: 0 };
  let ownSourceMaxEpisode = 0;
  let crossSourceMaxEpisode = 0;
  for (const row of usableCandidates(dramaId, { episodesOnly: true })) {
    const episode = Number(row.episode_number);
    if (!Number.isFinite(episode)) continue;
    if (row.source_id === primary.source_id) {
      ownSourceMaxEpisode = Math.max(ownSourceMaxEpisode, Math.trunc(episode));
    } else {
      crossSourceMaxEpisode = Math.max(crossSourceMaxEpisode, Math.trunc(episode));
    }
  }
  return { ownSourceMaxEpisode, crossSourceMaxEpisode };
}

/** Max episode observed on sources other than the drama's primary subscription. */
export function queryCrossSourceMaxEpisode(dramaId: number): number {
  return queryCrossSourceEpisodeEvidence(dramaId).crossSourceMaxEpisode;
}

/**
 * Unique season/episode pairs of a drama that already have a usable candidate
 * (i.e. a download task could be built). Used to split `missing` into "可补"
 * (downloadable) and "未定位" (no candidate yet).
 */
export function queryDownloadableEpisodes(
  dramaId: number,
  season?: number | null,
): CoverageEpisodeRef[] {
  return usableEpisodeRefs(dramaId, season === undefined ? {} : { season }).map((ref) => ({
    season: ref.season,
    episode: ref.episode,
  }));
}

/** Lowest season number that already has episodes; 1 when the drama is empty. */
export function primarySeason(dramaId: number, fallback = 1): number {
  const row = all<{ season: number | null }>(
    'SELECT MIN(season_number) AS season FROM episodes WHERE drama_id = ?',
    dramaId,
  )[0];
  const season = row?.season;
  return typeof season === 'number' && Number.isFinite(season) ? season : fallback;
}

/* ------------------------------------------------ split-期 segment state */
/*
 * A 期 may be uploaded as split videos (`seg1/seg2/seg3`). One episode row keeps
 * representing the whole 期; completeness is decided per observed segment:
 *
 *   expected(unit) = DISTINCT COALESCE(segment_index,1) of matched/confirmed
 *                    candidates (no candidate → {1});
 *   archived(unit) = DISTINCT COALESCE(segment_index,1) of usable media_files
 *                    (`verify_state <> 'missing'`) plus `1..merged_segment_count`
 *                    of a merge product;
 *   unit complete ⇔ expected ⊆ archived.
 *
 * The projection and its SQL live in `./units.ts`; the names below stay exported
 * because media-merge, reconcile, QQ and the tests read them from this module.
 */

/**
 * Bulk segment state for one drama (see `units.segmentMaps`). `expected` comes
 * from matched/confirmed candidates (all subscriptions of the drama);
 * `archived` from usable media rows; `merged` from merge products. Optional
 * `season`/`episode` narrow all three; `dateOnly` restricts them to date-named
 * variety units.
 */
export function queryUnitSegmentMaps(input: {
  dramaId: number;
  season?: number | null;
  episode?: number | null;
  dateOnly?: boolean;
}): SegmentMaps {
  return segmentMaps(input);
}

/** `true` when every expected segment of the unit is covered by media/merge. */
function isUnitComplete(maps: SegmentMaps, key: string): boolean {
  return unitComplete(maps, key);
}

/** Aired/archived state of one episode/date unit (manual download support). */
export interface UnitSegmentState {
  expected: number[];
  archived: number[];
}

export function queryUnitSegmentState(
  dramaId: number,
  season: number,
  episode: number,
): UnitSegmentState {
  const state = unitState({ dramaId, season, episode });
  return { expected: state.expected, archived: state.archived };
}

/** `true` when the unit is a complete 期 (every expected segment archived). */
export function isUnitArchived(dramaId: number, season: number, episode: number): boolean {
  return isUnitCovered({ dramaId, season, episode });
}

/** Unit keys (`${season}x${episode}`) with more than one expected segment. */
export function queryMultiSegmentUnits(dramaId: number): Set<string> {
  return multiSegmentUnits(dramaId);
}

/** Episodes of `season` that are complete units (all expected segments usable). */
function queryArchivedEpisodes(dramaId: number, season: number): Set<number> {
  return completeEpisodes(dramaId, season);
}

/**
 * Sorted distinct episode numbers of `season` that already have a usable
 * archived file (same `verify_state <> 'missing'` rule as coverage).
 *
 * Used by the QQ completion card so it can name the episodes instead of only
 * counting them. Multi-season limitation: coverage is primary-season based, so
 * this returns one season only — callers must pass `coverage.season` and must
 * not sum numbers across seasons.
 */
export function queryArchivedEpisodeNumbers(
  dramaId: number,
  season?: number | null,
): number[] {
  const target = season ?? primarySeason(dramaId);
  return [...queryArchivedEpisodes(dramaId, target)].sort((left, right) => left - right);
}

interface DramaStateRow {
  id: number;
  status: string;
  total_episodes: number | null;
  aired_episodes: number | null;
}

function getDramaState(dramaId: number): DramaStateRow | undefined {
  return get<DramaStateRow>(
    'SELECT id, status, total_episodes, aired_episodes FROM dramas WHERE id = ?',
    dramaId,
  );
}

const AUTO_COMPLETED_EVENT_PREFIX = '已自动识别完结';
const AUTO_REVERT_EVENT_PREFIX = '已自动回退';

/**
 * task-37: movie completion anchor. A movie is a single resource, so the first
 * usable archived `media_files` row means "已完结".
 *
 * "Archived" uses the system-wide rule `verify_state <> 'missing'` (same as
 * `queryArchivedEpisodes`, QQ's `countArchivedMedia` and `reconcile`, which flags
 * lost files as `missing`): a row whose file disappeared must not complete the
 * movie.
 */
function firstArchivedMediaFileId(dramaId: number): number | null {
  const row = get<{ id: number }>(
    `SELECT id FROM media_files
      WHERE drama_id = ? AND verify_state <> 'missing'
      ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  const value = row?.id;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** True when the most recent auto-boundary event says "auto completed" (not reverted). */
function wasAutoCompleted(dramaId: number): boolean {
  const row = get<{ message: string }>(
    `SELECT message FROM events
      WHERE ref_type = 'drama' AND ref_id = ?
        AND (message LIKE ? OR message LIKE ?)
      ORDER BY id DESC LIMIT 1`,
    String(dramaId),
    `${AUTO_COMPLETED_EVENT_PREFIX}%`,
    `${AUTO_REVERT_EVENT_PREFIX}%`,
  );
  return row?.message.startsWith(AUTO_COMPLETED_EVENT_PREFIX) === true;
}

export interface AiredSyncResult {
  statusChanged: 'watching' | 'completed' | null;
  observedMaxEpisode: number;
  crossObservedMaxEpisode: number;
  totalEpisodes: number | null;
  boundary: AiredBoundaryInfo;
}

/**
 * task-37: persists the movie rule — a usable archived file (the
 * `verify_state <> 'missing'` rule above) means "已完结".
 *
 * Only `watching` moves; `paused`/`dropped`/`planned` keep their status. A
 * completed movie is never auto-reverted, not even when its media row becomes
 * `missing` (movies have no episode arithmetic, so there is no "total grew"
 * signal). Idempotent: the event is written only on the watching → completed
 * flip.
 */
function syncMovieCompletion(dramaId: number, drama: DramaStateRow): AiredSyncResult {
  const observed = queryObservedMaxEpisode(dramaId);
  const mediaFileId = firstArchivedMediaFileId(dramaId);
  let statusChanged: 'watching' | 'completed' | null = null;
  if (mediaFileId !== null && drama.status === 'watching') {
    run(
      'UPDATE dramas SET status = ?, updated_at = ? WHERE id = ?',
      'completed',
      nowIso(),
      dramaId,
    );
    recordEvent({
      category: 'catalog',
      refType: 'drama',
      refId: dramaId,
      message: `${AUTO_COMPLETED_EVENT_PREFIX}：电影已入库`,
      data: { autoCompletion: true, mediaType: 'movie', mediaFileId },
    });
    statusChanged = 'completed';
  }
  return {
    statusChanged,
    observedMaxEpisode: observed,
    crossObservedMaxEpisode: 0,
    totalEpisodes: drama.total_episodes,
    boundary:
      mediaFileId === null
        ? { boundary: 0, source: 'observed' }
        : { boundary: 1, source: 'auto_completed' },
  };
}

/**
 * Persists the *automatic* completion decision (watching → completed) or the
 * automatic revert when `total_episodes` grew beyond what was observed.
 *
 * Idempotent: events are only written when the status actually flips. Manual
 * completions (no auto-completion event marker) are never auto-reverted.
 * Callers: scheduler scan, coverage/recompute, manual scan, manual download,
 * PATCH (total/aired changes). GET detail must NOT call this (read paths use
 * `deriveAiredBoundary()` without writing).
 */
export function syncAiredCompletion(dramaId: number): AiredSyncResult {
  const drama = getDramaState(dramaId);
  if (!drama) {
    return {
      statusChanged: null,
      observedMaxEpisode: 0,
      crossObservedMaxEpisode: 0,
      totalEpisodes: null,
      boundary: { boundary: 0, source: 'observed' },
    };
  }
  // task-37: movies complete on archived media, never on an episode count, and
  // never auto-revert (removing the file keeps the completed status).
  const mediaType = resolveDramaMediaType(dramaId);
  if (mediaType === 'movie') {
    return syncMovieCompletion(dramaId, drama);
  }
  // Date-named variety has no reliable episode denominator (synthetic keys are
  // not counts), so it never auto-completes and reports no aired boundary.
  if (mediaType === 'variety' && resolveDramaVarietyFormat(dramaId) === 'date') {
    return {
      statusChanged: null,
      observedMaxEpisode: 0,
      crossObservedMaxEpisode: 0,
      totalEpisodes: drama.total_episodes,
      boundary: { boundary: 0, source: 'observed' },
    };
  }
  const observed = queryObservedMaxEpisode(dramaId);
  const evidence = queryCrossSourceEpisodeEvidence(dramaId);
  const total = drama.total_episodes;
  let status = drama.status;
  let statusChanged: 'watching' | 'completed' | null = null;

  if (total !== null && total > 0 && observed >= total) {
    if (status === 'watching') {
      run(
        'UPDATE dramas SET status = ?, updated_at = ? WHERE id = ?',
        'completed',
        nowIso(),
        dramaId,
      );
      recordEvent({
        category: 'catalog',
        refType: 'drama',
        refId: dramaId,
        message: `${AUTO_COMPLETED_EVENT_PREFIX}：追踪到第 ${observed} 集 = 总集数 ${total}`,
        data: { autoCompletion: true, observedMax: observed, totalEpisodes: total },
      });
      status = 'completed';
      statusChanged = 'completed';
    }
  } else if (
    total !== null &&
    status === 'completed' &&
    observed < total &&
    wasAutoCompleted(dramaId)
  ) {
    run('UPDATE dramas SET status = ?, updated_at = ? WHERE id = ?', 'watching', nowIso(), dramaId);
    recordEvent({
      category: 'catalog',
      severity: 'warning',
      refType: 'drama',
      refId: dramaId,
      message: `${AUTO_REVERT_EVENT_PREFIX}为连载中：追踪到第 ${observed} 集 < 总集数 ${total}`,
      data: { autoCompletion: false, observedMax: observed, totalEpisodes: total },
    });
    status = 'watching';
    statusChanged = 'watching';
  }

  return {
    statusChanged,
    observedMaxEpisode: observed,
    crossObservedMaxEpisode: evidence.crossSourceMaxEpisode,
    totalEpisodes: total,
    boundary: computeAiredBoundary({
      airedEpisodes: drama.aired_episodes,
      status,
      totalEpisodes: total,
      observedMaxEpisode: observed,
      crossObservedMaxEpisode: evidence.crossSourceMaxEpisode,
      ownSourceMaxEpisode: evidence.ownSourceMaxEpisode,
    }),
  };
}

/**
 * Derives the boundary without writing anything: used by read paths (drama
 * detail) and by callers that already synced the status.
 */
export function deriveAiredBoundary(
  dramaId: number,
  input: {
    status?: string | null;
    totalEpisodes?: number | null;
    airedEpisodes?: number | null;
  } = {},
): AiredSyncResult {
  return deriveBoundary(dramaId, getDramaState(dramaId), resolveDramaMediaType(dramaId), input);
}

/**
 * `deriveAiredBoundary` with the drama row / media type already read, so
 * `coverageFor` does not re-query them (S6).
 */
function deriveBoundary(
  dramaId: number,
  drama: DramaStateRow | undefined,
  mediaType: DramaMediaType,
  input: {
    status?: string | null;
    totalEpisodes?: number | null;
    airedEpisodes?: number | null;
  } = {},
): AiredSyncResult {
  const observed = queryObservedMaxEpisode(dramaId);
  const status = input.status !== undefined ? input.status : (drama?.status ?? null);
  const total =
    input.totalEpisodes !== undefined ? input.totalEpisodes : (drama?.total_episodes ?? null);
  const aired =
    input.airedEpisodes !== undefined ? input.airedEpisodes : (drama?.aired_episodes ?? null);
  // task-37: a movie boundary is its single archived resource, not an episode count.
  if (mediaType === 'movie') {
    return {
      statusChanged: null,
      observedMaxEpisode: observed,
      crossObservedMaxEpisode: 0,
      totalEpisodes: total,
      boundary:
        firstArchivedMediaFileId(dramaId) === null
          ? { boundary: 0, source: 'observed' }
          : { boundary: 1, source: 'auto_completed' },
    };
  }
  // Date-named variety: synthetic date keys are not counts → no aired boundary.
  if (mediaType === 'variety' && resolveDramaVarietyFormat(dramaId) === 'date') {
    return {
      statusChanged: null,
      observedMaxEpisode: 0,
      crossObservedMaxEpisode: 0,
      totalEpisodes: total,
      boundary: { boundary: 0, source: 'observed' },
    };
  }
  const evidence = queryCrossSourceEpisodeEvidence(dramaId);
  return {
    statusChanged: null,
    observedMaxEpisode: observed,
    crossObservedMaxEpisode: evidence.crossSourceMaxEpisode,
    totalEpisodes: total,
    boundary: computeAiredBoundary({
      airedEpisodes: aired,
      status,
      totalEpisodes: total,
      observedMaxEpisode: observed,
      crossObservedMaxEpisode: evidence.crossSourceMaxEpisode,
      ownSourceMaxEpisode: evidence.ownSourceMaxEpisode,
    }),
  };
}

/** `candidates`/`episodes` projection of one date unit. */
interface DateUnitRow {
  air_date: string | null;
  part: number | null;
  episode_number: number | null;
}

interface DateUnit {
  airDate: string;
  part: number | null;
  episode: number;
}

/** De-duplicates by synthetic episode key and orders by (date, part). */
function collectDateUnits(rows: readonly DateUnitRow[]): DateUnit[] {
  const byEpisode = new Map<number, DateUnit>();
  for (const row of rows) {
    const airDate = row.air_date?.trim();
    if (!airDate) continue;
    const part = row.part === 1 || row.part === 2 ? row.part : null;
    const episode = row.episode_number ?? dateEpisodeKey(airDate, part);
    if (!byEpisode.has(episode)) byEpisode.set(episode, { airDate, part, episode });
  }
  return [...byEpisode.values()].sort(
    (left, right) =>
      left.airDate.localeCompare(right.airDate) || (left.part ?? 0) - (right.part ?? 0),
  );
}

function dateUnitRef(unit: DateUnit): CoverageEpisodeRef {
  return { season: 1, episode: unit.episode, airDate: unit.airDate, part: unit.part };
}

/**
 * Date-named variety coverage: every observed date unit (matched/confirmed
 * candidate or `episodes` row) is a cell; a usable archived media row makes it
 * 已入库. `missing`/`downloadableMissing` keep the synthetic refs (so
 * `subscription_missing` and old clients still count correctly), while the
 * `*Dates` arrays carry the display labels.
 */
function computeDateCoverage(dramaId: number): CoverageDTO {
  // One usable-candidate read serves both sides: the observed date cells and the
  // "already has a usable candidate" subset are the same rows.
  const candidateDates = usableCandidates(dramaId, { dateOnly: true, episodesOnly: true });
  const observed = collectDateUnits([
    ...candidateDates,
    ...all<DateUnitRow>(
      `SELECT air_date, part, episode_number FROM episodes
        WHERE drama_id = ? AND air_date IS NOT NULL AND episode_number IS NOT NULL`,
      dramaId,
    ),
  ]);
  // Only a date unit whose every observed segment is archived counts as 已入库;
  // a partial 期 stays in `missing` (plan §5.1).
  const segmentMaps = queryUnitSegmentMaps({ dramaId, dateOnly: true });
  const archived = observed.filter((unit) => isUnitComplete(segmentMaps, unitKey(1, unit.episode)));
  const downloadableKeys = new Set(collectDateUnits(candidateDates).map((unit) => unit.episode));
  const archivedKeys = new Set(archived.map((unit) => unit.episode));
  const missing = observed.filter((unit) => !archivedKeys.has(unit.episode));
  const downloadableMissing = missing.filter((unit) => downloadableKeys.has(unit.episode));
  return {
    have: archived.length,
    missing: missing.map(dateUnitRef),
    missingTotal: missing.length,
    downloadableMissing: downloadableMissing.map(dateUnitRef),
    downloadableMissingCount: downloadableMissing.length,
    unlocatedMissingCount: missing.length - downloadableMissing.length,
    total: observed.length,
    totalKnown: observed.length > 0,
    season: 1,
    missingEpisodes: missing.map(dateUnitRef),
    knownAiredEpisode: 0,
    airedBoundarySource: 'observed',
    observedMaxEpisode: 0,
    crossObservedMaxEpisode: 0,
    completedAutoDetected: false,
    upcoming: [],
    upcomingCount: 0,
    airedMissing: [],
    airedMissingCount: 0,
    mediaType: 'variety',
    special: null,
    mode: 'date',
    missingDates: missing.map((unit) => formatAirDateLabel(unit.airDate, unit.part)),
    downloadableMissingDates: downloadableMissing.map((unit) =>
      formatAirDateLabel(unit.airDate, unit.part),
    ),
    observedDates: observed.map((unit) => formatAirDateLabel(unit.airDate, unit.part)),
    archivedDates: archived.map((unit) => formatAirDateLabel(unit.airDate, unit.part)),
  };
}

export function computeCoverage(input: CoverageInput): CoverageDTO {
  const season = input.season ?? primarySeason(input.dramaId);
  const archived = input.archivedEpisodes
    ? new Set(input.archivedEpisodes.map((episode) => Math.trunc(episode)))
    : queryArchivedEpisodes(input.dramaId, season);
  const startEpisode = Math.max(1, Math.trunc(input.startEpisode ?? 1));
  const mediaType = input.mediaType ?? resolveDramaMediaType(input.dramaId);

  // task-36: a movie is a single resource. It has no missing/upcoming episodes and
  // never participates in aired-boundary accounting; `have` counts archived files
  // (the internal single-resource anchor) only.
  // task-37: a usable archived file (`verify_state <> 'missing'`) is what makes a
  // movie "已完结" (auto-detected).
  if (mediaType === 'movie') {
    const completed = firstArchivedMediaFileId(input.dramaId) !== null;
    return {
      have: archived.size,
      missing: [],
      missingTotal: 0,
      downloadableMissing: [],
      downloadableMissingCount: 0,
      unlocatedMissingCount: 0,
      total: archived.size,
      totalKnown: false,
      season,
      missingEpisodes: [],
      knownAiredEpisode: 0,
      airedBoundarySource: completed ? 'auto_completed' : 'observed',
      observedMaxEpisode: 0,
      crossObservedMaxEpisode: 0,
      completedAutoDetected: completed,
      upcoming: [],
      upcomingCount: 0,
      airedMissing: [],
      airedMissingCount: 0,
      mediaType: 'movie',
      special: 'movie',
      mode: 'episode',
      missingDates: [],
      downloadableMissingDates: [],
      observedDates: [],
      archivedDates: [],
    };
  }

  // Date-named variety: count 期, never 集 (synthetic keys are not a denominator).
  if (mediaType === 'variety' && resolveDramaVarietyFormat(input.dramaId) === 'date') {
    return computeDateCoverage(input.dramaId);
  }

  // The DTO reports both the global observation and the cross-source evidence,
  // even when the boundary itself was precomputed by a caller.
  const crossProvided =
    typeof input.crossObservedMaxEpisode === 'number'
      ? (toEpisodeCount(input.crossObservedMaxEpisode) ?? 0)
      : null;
  const ownProvided =
    typeof input.ownSourceMaxEpisode === 'number'
      ? (toEpisodeCount(input.ownSourceMaxEpisode) ?? 0)
      : null;
  const queriedEvidence =
    crossProvided === null || ownProvided === null
      ? queryCrossSourceEpisodeEvidence(input.dramaId)
      : null;
  const crossObservedMaxEpisode = crossProvided ?? queriedEvidence?.crossSourceMaxEpisode ?? 0;
  const ownSourceMaxEpisode = ownProvided ?? queriedEvidence?.ownSourceMaxEpisode ?? 0;
  const observedMaxEpisode =
    typeof input.observedMaxEpisode === 'number'
      ? (toEpisodeCount(input.observedMaxEpisode) ?? 0)
      : queryObservedMaxEpisode(input.dramaId);

  const boundaryInfo: AiredBoundaryInfo =
    typeof input.airedBoundary === 'number'
      ? {
          boundary: toEpisodeCount(input.airedBoundary) ?? 0,
          source: input.airedBoundarySource ?? 'observed',
        }
      : computeAiredBoundary({
          airedEpisodes: input.airedEpisodes,
          status: input.status,
          totalEpisodes: input.totalEpisodes,
          observedMaxEpisode,
          crossObservedMaxEpisode,
          ownSourceMaxEpisode,
        });
  const aired = boundaryInfo.boundary;
  const total = toEpisodeCount(input.totalEpisodes);
  const totalKnown = total !== null;

  // Aired-but-missing range: [startEpisode .. aired] (also used when total unknown).
  const airedEnd = totalKnown ? Math.min(total, aired) : aired;
  const airedMissing: CoverageEpisodeRef[] = [];
  let have = 0;
  for (let episode = startEpisode; episode <= airedEnd; episode += 1) {
    if (archived.has(episode)) have += 1;
    else airedMissing.push({ season, episode });
  }

  // Unaired range: (aired .. total] — never turned into tasks.
  const upcoming: CoverageEpisodeRef[] = [];
  if (totalKnown) {
    for (
      let episode = Math.max(startEpisode, Math.max(0, aired) + 1);
      episode <= total;
      episode += 1
    ) {
      upcoming.push({ season, episode });
    }
  }

  // Contract/VS05: unknown total must not invent missing episodes (`missing=[]`).
  const missing = totalKnown ? airedMissing : [];
  const downloadableKeys = new Set(
    (input.downloadableEpisodes ?? []).map(
      (ref) => `${Math.trunc(ref.season ?? 1)}x${Math.trunc(ref.episode)}`,
    ),
  );
  const downloadableMissing = missing.filter((ref) =>
    downloadableKeys.has(`${ref.season}x${ref.episode}`),
  );

  return {
    have,
    missing,
    missingTotal: missing.length,
    downloadableMissing,
    downloadableMissingCount: downloadableMissing.length,
    unlocatedMissingCount: missing.length - downloadableMissing.length,
    total: totalKnown ? total : archived.size,
    totalKnown,
    season,
    missingEpisodes: missing,
    knownAiredEpisode: aired,
    airedBoundarySource: boundaryInfo.source,
    observedMaxEpisode,
    crossObservedMaxEpisode,
    completedAutoDetected: boundaryInfo.source === 'auto_completed',
    upcoming,
    upcomingCount: upcoming.length,
    airedMissing,
    airedMissingCount: airedMissing.length,
    mediaType,
    special: null,
    mode: 'episode',
    missingDates: [],
    downloadableMissingDates: [],
    observedDates: [],
    archivedDates: [],
  };
}

/**
 * S6: the one entry point for "what is this drama's coverage right now?".
 *
 * Callers pass the drama id (plus an optional season) and nothing else. Before
 * this, four call sites (catalog detail / recompute / scan, archive) each
 * assembled their own `CoverageInput`, so the same "missing" had four assembly
 * paths that could — and did — drift apart (`archive` never passed the
 * downloadable set, the movie scan passed `totalEpisodes: null`, …).
 *
 * Read-only. A caller that must persist the automatic completion decision runs
 * `syncAiredCompletion()` first; the boundary derived here then reads the row it
 * just wrote and returns the same boundary/source.
 */
export function coverageFor(dramaId: number, season?: number | null): CoverageDTO {
  const drama = getDramaState(dramaId);
  const mediaType = resolveDramaMediaType(dramaId);
  const subscription = get<{ start_episode: number | null }>(
    `SELECT start_episode FROM subscriptions
      WHERE drama_id = ? AND kind = 'primary'
      ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  const boundary = deriveBoundary(dramaId, drama, mediaType);
  return computeCoverage({
    dramaId,
    totalEpisodes: drama?.total_episodes ?? null,
    startEpisode: subscription?.start_episode ?? null,
    season: season ?? null,
    mediaType,
    downloadableEpisodes: queryDownloadableEpisodes(dramaId, season ?? null),
    airedBoundary: boundary.boundary.boundary,
    airedBoundarySource: boundary.boundary.source,
    observedMaxEpisode: boundary.observedMaxEpisode,
    crossObservedMaxEpisode: boundary.crossObservedMaxEpisode,
  });
}
