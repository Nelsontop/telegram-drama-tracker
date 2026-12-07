/**
 * Coverage + "aired boundary" calculation (VS03/VS05, task-21 v2).
 *
 * "已入库" means the episode actually has an archived file (`media_files`), not
 * merely a confirmed `episodes` row. Rows flagged `missing` by reconciliation do
 * not count as available (the rule is `units.usableMediaSql`).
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
 * media row (`units.usableMediaSql`, the same rule as coverage, QQ and
 * reconcile) means "已完结" (boundary `1`, source `auto_completed`); no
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
} from './candidates.ts';
import {
  completeEpisodes,
  completeEpisodesFrom,
  dateEpisodeKey,
  expectedSegmentsFrom,
  segmentMapsWithExpected,
  segmentMaps,
  unitComplete,
  unitKey,
  usableMediaSql,
} from './units.ts';
import { primarySubscriptionOf } from './drama-progress.ts';
import type { WireCoverage } from '../../../shared/wire.ts';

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

/**
 * Date-key threshold: `dateEpisodeKey` is `YYYYMMDD * 10 + part` (9–11 digits,
 * lower bound `202601010`), so any real 集号 is `<= 9999` and a number above it
 * can only be a synthetic date key.
 */
const MAX_EPISODE_COUNT = 9999;

/**
 * `dramas.variety_format`: `'episode' | 'date'`; `null` = not decided / non-variety.
 *
 * When the column is still `NULL` the format is inferred at read time (never
 * written here): a variety drama whose `episodes` already carry a date identity
 * (synthetic key `> 9999` or a non-null `air_date`) is date-named. The inference
 * is scoped to `media_type = 'variety'` and only for `variety_format IS NULL`,
 * so `'episode'` dramas keep their format even with stray `air_date` rows, and a
 * tv drama with legacy `air_date` rows never turns into date mode.
 */
export function resolveDramaVarietyFormat(dramaId: number): 'episode' | 'date' | null {
  try {
    const row = get<{ variety_format: string | null; media_type: string | null }>(
      'SELECT variety_format, media_type FROM dramas WHERE id = ?',
      dramaId,
    );
    const value = row?.variety_format;
    if (value === 'date' || value === 'episode') return value;
    // An unexpected (non-NULL) value stays undecided instead of being inferred.
    if (value !== null && value !== undefined) return null;
    if (row?.media_type !== 'variety') return null;
    const dateRow = get<{ one: number }>(
      `SELECT 1 AS one FROM episodes
        WHERE drama_id = ? AND (episode_number > ? OR air_date IS NOT NULL)
        LIMIT 1`,
      dramaId,
      MAX_EPISODE_COUNT,
    );
    return dateRow ? 'date' : null;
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

/**
 * Wire shape of a coverage payload. Declared once in `shared/wire.ts` so the web
 * client and `computeCoverage` cannot drift; kept under the historical name for
 * existing importers.
 */
export type CoverageDTO = WireCoverage;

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
   * Season-scoped episodes that already have a matched/confirmed candidate
   * (`candidates.usableEpisodeRefs` is the owner of that readable set).
   * Intersected with `missing` to distinguish "可补" from "未定位";
   * omitted/empty means nothing is downloadable.
   */
  downloadableEpisodes?: readonly CoverageEpisodeRef[];
  /**
   * Expected segments per unit, when the caller already read the usable
   * candidates (`units.expectedSegmentsFrom`). Supplying it skips the projection's
   * own candidate scan; the merged answer is identical because it is the same
   * rows fed to the same fold.
   */
  expectedSegments?: ReadonlyMap<string, ReadonlySet<number>>;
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
 *
 * Synthetic date keys (`> 9999`, see `MAX_EPISODE_COUNT`) are not 集号 and never
 * enter the count: a web-confirmed date candidate can leave `variety_format` NULL
 * for a moment, and a `202612032` key must not be mistaken for "episode 202 million"
 * (it would turn into a giant aired-missing payload). Both halves are clamped, so
 * the result is always `<= 9999`.
 */
export function queryObservedMaxEpisode(dramaId: number): number {
  // The candidate half of the same rule is owned by `candidates.maxUsableEpisode`.
  const fromCandidates = toEpisodeCount(maxUsableEpisode(dramaId)) ?? 0;
  return Math.max(observedMaxFromStores(dramaId), fromCandidates);
}

/**
 * The `episodes` + `media_files` half of {@link queryObservedMaxEpisode}, without
 * the candidate aggregate. `coverageFacts()` reads the candidates itself and needs
 * only this part, so the two halves are named separately instead of scanning the
 * same table twice.
 */
function observedMaxFromStores(dramaId: number): number {
  const row = get<{ max_ep: number | null }>(
    `SELECT MAX(ep) AS max_ep FROM (
       SELECT episode_number AS ep FROM episodes
        WHERE drama_id = ? AND episode_number <= ?
       UNION ALL
       SELECT e.episode_number AS ep FROM media_files m
         JOIN episodes e ON e.id = m.episode_id
        WHERE m.drama_id = ? AND e.episode_number <= ?
     )`,
    dramaId,
    MAX_EPISODE_COUNT,
    dramaId,
    MAX_EPISODE_COUNT,
  );
  return toEpisodeCount(row?.max_ep) ?? 0;
}

export interface CrossSourceEpisodeEvidence {
  /** Max episode in the drama's primary-source candidates (0 when none). */
  ownSourceMaxEpisode: number;
  /** Max episode in candidates from any *other* source (0 when none/ no primary). */
  crossSourceMaxEpisode: number;
}

/**
 * The drama's primary subscription source (`NULL` when it has none). The oldest
 * primary row wins, which is the row `primarySubscriptionOf()` reports too.
 */
function primarySourceIdOf(dramaId: number): number | null {
  const row = get<{ source_id: number }>(
    `SELECT source_id FROM subscriptions
      WHERE drama_id = ? AND kind = 'primary'
      ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  return row ? Number(row.source_id) : null;
}

/**
 * Cross-source evidence in one pass: both maxima are computed from the same
 * usable-candidate set (`candidates.usableCandidates`), split by the drama's
 * primary subscription source. Without a primary subscription both values are 0
 * (no source to compare against).
 */
export function queryCrossSourceEpisodeEvidence(dramaId: number): CrossSourceEpisodeEvidence {
  const primarySourceId = primarySourceIdOf(dramaId);
  if (primarySourceId === null) return { ownSourceMaxEpisode: 0, crossSourceMaxEpisode: 0 };
  let ownSourceMaxEpisode = 0;
  let crossSourceMaxEpisode = 0;
  for (const row of usableCandidates(dramaId, { episodesOnly: true })) {
    const episode = Number(row.episode_number);
    if (!Number.isFinite(episode)) continue;
    if (row.source_id === primarySourceId) {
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

/** Lowest season number that already has episodes; 1 when the drama is empty. */
export function primarySeason(dramaId: number, fallback = 1): number {
  const row = all<{ season: number | null }>(
    'SELECT MIN(season_number) AS season FROM episodes WHERE drama_id = ?',
    dramaId,
  )[0];
  const season = row?.season;
  return typeof season === 'number' && Number.isFinite(season) ? season : fallback;
}

/*
 * Split-期 segment state (a 期 uploaded as `seg1/seg2/seg3`) is *not* modelled
 * here: the projection, its SQL and the per-unit answers live in `./units.ts`
 * (`segmentMaps` / `unitComplete` / `multiSegmentUnits` / `completeEpisodes`).
 * S9d removed the last two forwarders this module kept for `reconcile` and the QQ
 * completion card; both call `units.ts` directly now, so this file is back to
 * its own semantics: aired boundary, completion sync, coverage DTO.
 */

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
 * "Archived" uses the one availability rule (`units.usableMediaSql`, ADR 0007; the
 * same answer `units.alreadyHave` gives the download decisions): a row whose file
 * disappeared must not complete the movie.
 */
function firstArchivedMediaFileId(dramaId: number): number | null {
  const row = get<{ id: number }>(
    `SELECT id FROM media_files
      WHERE drama_id = ? AND ${usableMediaSql('media_files')}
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
 * `units.usableMediaSql` rule above) means "已完结".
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
  return boundaryFromFacts(queryBoundaryFacts(dramaId), input);
}

/**
 * The boundary inputs of one drama, read exactly once. `coverageFacts()` builds
 * the same structure from the candidate read it already needs, so neither caller
 * pays for the other's queries.
 */
interface BoundaryFacts {
  drama: DramaStateRow | undefined;
  mediaType: DramaMediaType;
  /** Global max episode number (candidates + episodes + media, clamped). */
  observedMaxEpisode: number;
  ownSourceMaxEpisode: number;
  crossSourceMaxEpisode: number;
  /** Date-named variety: synthetic keys are not a denominator. */
  varietyDate: boolean;
  /** A movie already has a usable archived file (task-37 anchor). */
  movieArchived: boolean;
}

/** {@link BoundaryFacts} for a caller that has read nothing yet. */
function queryBoundaryFacts(dramaId: number): BoundaryFacts {
  const mediaType = resolveDramaMediaType(dramaId);
  const observedMaxEpisode = queryObservedMaxEpisode(dramaId);
  // Only the episodic path needs the cross-source evidence; the movie and
  // date-variety rules report 0 for it (as they always have).
  if (mediaType === 'movie') {
    return {
      drama: getDramaState(dramaId),
      mediaType,
      observedMaxEpisode,
      ownSourceMaxEpisode: 0,
      crossSourceMaxEpisode: 0,
      varietyDate: false,
      movieArchived: firstArchivedMediaFileId(dramaId) !== null,
    };
  }
  const varietyDate = mediaType === 'variety' && resolveDramaVarietyFormat(dramaId) === 'date';
  const evidence = varietyDate
    ? { ownSourceMaxEpisode: 0, crossSourceMaxEpisode: 0 }
    : queryCrossSourceEpisodeEvidence(dramaId);
  return {
    drama: getDramaState(dramaId),
    mediaType,
    observedMaxEpisode,
    ownSourceMaxEpisode: evidence.ownSourceMaxEpisode,
    crossSourceMaxEpisode: evidence.crossSourceMaxEpisode,
    varietyDate,
    movieArchived: false,
  };
}

/** The aired-boundary rules over already-read facts (pure, no queries). */
function boundaryFromFacts(
  facts: BoundaryFacts,
  input: {
    status?: string | null;
    totalEpisodes?: number | null;
    airedEpisodes?: number | null;
  } = {},
): AiredSyncResult {
  const { drama, mediaType } = facts;
  const status = input.status !== undefined ? input.status : (drama?.status ?? null);
  const total =
    input.totalEpisodes !== undefined ? input.totalEpisodes : (drama?.total_episodes ?? null);
  const aired =
    input.airedEpisodes !== undefined ? input.airedEpisodes : (drama?.aired_episodes ?? null);
  // task-37: a movie boundary is its single archived resource, not an episode count.
  if (mediaType === 'movie') {
    return {
      statusChanged: null,
      observedMaxEpisode: facts.observedMaxEpisode,
      crossObservedMaxEpisode: 0,
      totalEpisodes: total,
      boundary: facts.movieArchived
        ? { boundary: 1, source: 'auto_completed' }
        : { boundary: 0, source: 'observed' },
    };
  }
  // Date-named variety: synthetic date keys are not counts → no aired boundary.
  if (mediaType === 'variety' && facts.varietyDate) {
    return {
      statusChanged: null,
      observedMaxEpisode: 0,
      crossObservedMaxEpisode: 0,
      totalEpisodes: total,
      boundary: { boundary: 0, source: 'observed' },
    };
  }
  return {
    statusChanged: null,
    observedMaxEpisode: facts.observedMaxEpisode,
    crossObservedMaxEpisode: facts.crossSourceMaxEpisode,
    totalEpisodes: total,
    boundary: computeAiredBoundary({
      airedEpisodes: aired,
      status,
      totalEpisodes: total,
      observedMaxEpisode: facts.observedMaxEpisode,
      crossObservedMaxEpisode: facts.crossSourceMaxEpisode,
      ownSourceMaxEpisode: facts.ownSourceMaxEpisode,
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
function computeDateCoverage(dramaId: number): WireCoverage {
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
  const maps = segmentMaps({ dramaId, dateOnly: true });
  const archived = observed.filter((unit) => unitComplete(maps, unitKey(1, unit.episode)));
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

export function computeCoverage(input: CoverageInput): WireCoverage {
  const season = input.season ?? primarySeason(input.dramaId);
  const archived = input.archivedEpisodes
    ? new Set(input.archivedEpisodes.map((episode) => Math.trunc(episode)))
    : input.expectedSegments === undefined
      ? completeEpisodes(input.dramaId, season)
      : // Same projection, with its candidate half already read by the caller.
        completeEpisodesFrom(
          segmentMapsWithExpected(
            { dramaId: input.dramaId, season },
            new Map(
              [...input.expectedSegments].map(([key, segments]) => [key, new Set(segments)]),
            ),
          ),
          season,
        );
  const startEpisode = Math.max(1, Math.trunc(input.startEpisode ?? 1));
  const mediaType = input.mediaType ?? resolveDramaMediaType(input.dramaId);

  // task-36: a movie is a single resource. It has no missing/upcoming episodes and
  // never participates in aired-boundary accounting; `have` counts archived files
  // (the internal single-resource anchor) only.
  // task-37: a usable archived file (`units.usableMediaSql`) is what makes a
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
  // Defensive clamp: `computeAiredBoundary` already runs every input (manual /
  // total / observed / cross-observed) through `toEpisodeCount`, so a boundary
  // `> 9999` only reaches here if a *precomputed* boundary skipped that helper.
  // Clamping both ends keeps the missing-range loop bounded no matter what a
  // stale synthetic date key (e.g. `202612032`) reports.
  const aired = toEpisodeCount(boundaryInfo.boundary) ?? 0;
  const total = toEpisodeCount(input.totalEpisodes);
  const totalKnown = total !== null;

  // Aired-but-missing range: [startEpisode .. aired] (also used when total unknown).
  const airedEnd = toEpisodeCount(totalKnown ? Math.min(total, aired) : aired) ?? 0;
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
 * Everything one candidate read can tell about a drama's coverage inputs.
 *
 * `coverageFor()` used to derive these facts twice (its own drama/media-type
 * read, `deriveBoundary`'s evidence scan, and `completeEpisodes`' expected-segment
 * scan — three usable-candidate reads of the same rows on a large drama). A
 * caller that needs the boundary *and* the DTO reads them once and passes them
 * in; every value is the one the individual readers produced before.
 */
export interface CoverageFacts {
  drama: DramaStateRow | undefined;
  mediaType: DramaMediaType;
  /** Distinct usable (season, episode) units — the downloadable set. */
  downloadableEpisodes: CoverageEpisodeRef[];
  /** Expected segments per unit (`units.expectedSegmentsFrom` of the same rows). */
  expectedSegments: Map<string, Set<number>>;
  observedMaxEpisode: number;
  ownSourceMaxEpisode: number;
  crossSourceMaxEpisode: number;
  /** Derived boundary (the same rule `deriveAiredBoundary()` applies). */
  boundary: AiredBoundaryInfo;
}

/**
 * Reads one drama's coverage inputs with a single usable-candidate scan.
 *
 * The three projections of those rows — the downloadable unit set, the expected
 * segments, and the own/cross-source maxima — used to be three separate reads
 * (`usableEpisodeRefs`, `units.segmentMaps`, `queryCrossSourceEpisodeEvidence`).
 */
export function coverageFacts(dramaId: number): CoverageFacts {
  const drama = getDramaState(dramaId);
  const mediaType = resolveDramaMediaType(dramaId);
  const rows = usableCandidates(dramaId, { episodesOnly: true });
  const primarySourceId = primarySourceIdOf(dramaId);
  const byUnit = new Map<string, CoverageEpisodeRef>();
  let candidateMax = 0;
  let ownSourceMaxEpisode = 0;
  let crossSourceMaxEpisode = 0;
  for (const row of rows) {
    const season = row.season_number ?? 1;
    const episode = Number(row.episode_number);
    if (!Number.isFinite(episode)) continue;
    const unit = Math.trunc(episode);
    const key = unitKey(season, unit);
    if (!byUnit.has(key)) byUnit.set(key, { season, episode: unit });
    if (unit > candidateMax) candidateMax = unit;
    if (primarySourceId === null) continue;
    if (row.source_id === primarySourceId) {
      ownSourceMaxEpisode = Math.max(ownSourceMaxEpisode, unit);
    } else {
      crossSourceMaxEpisode = Math.max(crossSourceMaxEpisode, unit);
    }
  }
  // `usableEpisodeRefs` order: season, then episode.
  const downloadableEpisodes = [...byUnit.values()].sort(
    (left, right) => left.season - right.season || (left.episode - right.episode),
  );
  const facts: BoundaryFacts = {
    drama,
    mediaType,
    // `queryObservedMaxEpisode`, with the candidate half already in hand.
    observedMaxEpisode: Math.max(
      observedMaxFromStores(dramaId),
      toEpisodeCount(candidateMax) ?? 0,
    ),
    ownSourceMaxEpisode,
    crossSourceMaxEpisode,
    varietyDate: mediaType === 'variety' && resolveDramaVarietyFormat(dramaId) === 'date',
    movieArchived: mediaType === 'movie' && firstArchivedMediaFileId(dramaId) !== null,
  };
  const derived = boundaryFromFacts(facts);
  return {
    drama,
    mediaType,
    downloadableEpisodes,
    expectedSegments: expectedSegmentsFrom(rows),
    observedMaxEpisode: derived.observedMaxEpisode,
    ownSourceMaxEpisode,
    crossSourceMaxEpisode: derived.crossObservedMaxEpisode,
    boundary: derived.boundary,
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
 *
 * `facts` is optional: passing the result of `coverageFacts()` (as the drama
 * detail does, because it needs the boundary too) skips the second candidate
 * read. Omitted, the facts are read here exactly as before.
 */
export function coverageFor(
  dramaId: number,
  season?: number | null,
  facts?: CoverageFacts,
): CoverageDTO {
  const resolved = facts ?? coverageFacts(dramaId);
  // The primary subscription (oldest row) has one owner: `drama-progress.ts`.
  const subscription = primarySubscriptionOf(dramaId);
  return computeCoverage({
    dramaId,
    totalEpisodes: resolved.drama?.total_episodes ?? null,
    startEpisode: subscription?.start_episode ?? null,
    season: season ?? null,
    mediaType: resolved.mediaType,
    // Readable set = matched/confirmed candidates, drama-wide by default
    // (`season: null` = every season). Only season/episode reach the coverage
    // accounting; the candidate id and the date-unit part stay candidate-side.
    downloadableEpisodes: resolved.downloadableEpisodes,
    // The expected-segment half of `units.segmentMaps` comes from the same rows,
    // so the projection does not scan the candidates a second time.
    expectedSegments: resolved.expectedSegments,
    airedBoundary: resolved.boundary.boundary,
    airedBoundarySource: resolved.boundary.source,
    observedMaxEpisode: resolved.observedMaxEpisode,
    crossObservedMaxEpisode: resolved.crossSourceMaxEpisode,
  });
}
