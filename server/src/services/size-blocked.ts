/**
 * Size-floor rescue list: candidates a scan skipped only because the attachment
 * is below the configured download floor (`minDownloadSizeMb`).
 *
 * The drama detail page no longer lists raw candidates; instead the manual scan
 * response carries these resources so the user can force one download. This
 * module is deliberately independent of `scheduler.ts` (no import) to avoid a
 * cycle: it only reads candidates plus the small download/task-queue/settings
 * helpers.
 *
 * Contract: docs/implementation/api-contract.md §4 ("手动扫描与手动任务").
 */

import { all, get } from '../db/index.ts';
import { minDownloadSizeBytes } from './settings.ts';
import type { CandidateRow } from './download.ts';
import { isScanRetryableTask, type TaskState } from './task-queue.ts';
import { alreadyHave, archivedSegmentsByUnit, unitKey } from './units.ts';

/** Matcher reason fragment for "below the size floor" exclusions. */
const SIZE_FLOOR_REASON = '最小下载限制';

export interface SizeBlockedResource {
  candidateId: number;
  mediaType: 'tv' | 'variety' | 'movie';
  season: number | null;
  episode: number | null;
  /** `YYYY-MM-DD` for date-named variety resources (additive). */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  sizeBytes: number;
  minSizeBytes: number;
  quality: string | null;
  fileName: string | null;
  messageLink: string | null;
}

interface SubscriptionFloorRow {
  id: number;
  allow_small_files: number;
  start_episode: number | null;
}

interface DramaSizeRow {
  id: number;
  media_type: string | null;
  total_episodes: number | null;
}

function readSubscription(subscriptionId: number): SubscriptionFloorRow | undefined {
  return get<SubscriptionFloorRow>(
    'SELECT id, allow_small_files, start_episode FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
}

/**
 * Effective floor for one subscription: `0` when the global check is disabled or
 * the subscription temporarily bypasses it (`allow_small_files=1`).
 */
export function sizeFloorBytesForSubscription(subscriptionId: number): number {
  const subscription = readSubscription(subscriptionId);
  if (!subscription) return 0;
  if (Number(subscription.allow_small_files ?? 0) === 1) return 0;
  return minDownloadSizeBytes();
}

/** `verdict='matched' OR review_state='confirmed'` — the normal download gate. */
function isDownloadable(candidate: CandidateRow): boolean {
  return candidate.verdict === 'matched' || candidate.review_state === 'confirmed';
}

/** Matcher-excluded only because the file is below the floor. */
function isSizeExcluded(candidate: CandidateRow): boolean {
  return candidate.verdict === 'excluded' && candidate.reason.includes(SIZE_FLOOR_REASON);
}

/** Multi-episode packs never surface as a single episode's rescue resource. */
function isCollectionPack(candidate: CandidateRow): boolean {
  return candidate.parsed_range_from !== null || Number(candidate.parsed_collection ?? 0) === 1;
}

function isBlockedBelowFloor(candidate: CandidateRow, floorBytes: number): boolean {
  if (floorBytes <= 0) return false;
  if (isCollectionPack(candidate)) return false;
  if (!isDownloadable(candidate) && !isSizeExcluded(candidate)) return false;
  const size = candidate.size_bytes;
  return typeof size === 'number' && size > 0 && size < floorBytes;
}

/**
 * True when this candidate belongs to the subscription and is currently held
 * back only by the size floor. Callers use it to validate an explicit
 * `candidateId` sent with `ignoreSizeFloor`.
 */
export function isSizeBlockedCandidate(
  candidate: CandidateRow,
  subscriptionId: number,
): boolean {
  if (candidate.subscription_id !== subscriptionId) return false;
  return isBlockedBelowFloor(candidate, sizeFloorBytesForSubscription(subscriptionId));
}

function seasonOf(candidate: CandidateRow): number {
  return candidate.season_number ?? 1;
}

function episodeKey(season: number, episode: number): string {
  return `${season}:${episode}`;
}

interface TaskLivenessRow {
  state: TaskState;
  error_code: string | null;
}

/**
 * Episode keys that already have a live task.
 *
 * Liveness uses the shared `task-queue.isScanRetryableTask` rule — the same one
 * `queueing.findLiveTask` applies — instead of a private `state NOT IN (...)`:
 * a `failed` or `needs_review(media_invalid)` task no longer owns its unit (the
 * scan may rebuild it), so it must not suppress the rescue offer either.
 * `cancelled` is a user decision the next scan may queue again, so it never owns
 * the unit either.
 */
function liveTaskEpisodeKeys(dramaId: number): Set<string> {
  const rows = all<
    TaskLivenessRow & { season_number: number; episode_number: number }
  >(
    `SELECT e.season_number, e.episode_number, t.state, t.error_code
       FROM download_tasks t
       JOIN episodes e ON e.id = t.episode_id
      WHERE t.drama_id = ?`,
    dramaId,
  );
  return new Set(
    rows
      .filter((row) => row.state !== 'cancelled' && !isScanRetryableTask(row))
      .map((row) => episodeKey(Number(row.season_number), Number(row.episode_number))),
  );
}

/** Same liveness rule for the single movie unit (no episode ladder). */
function hasLiveMovieTask(dramaId: number): boolean {
  const rows = all<TaskLivenessRow>(
    'SELECT state, error_code FROM download_tasks WHERE drama_id = ?',
    dramaId,
  );
  return rows.some((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

/** Largest first, then newest row (ISO timestamps compare lexicographically). */
function bySizeThenRecency(left: CandidateRow, right: CandidateRow): number {
  const sizeDiff = Number(right.size_bytes ?? 0) - Number(left.size_bytes ?? 0);
  if (sizeDiff !== 0) return sizeDiff;
  if (left.updated_at !== right.updated_at) {
    return left.updated_at < right.updated_at ? 1 : -1;
  }
  return right.id - left.id;
}

function toResource(
  candidate: CandidateRow,
  mediaType: 'tv' | 'variety' | 'movie',
  floorBytes: number,
  season: number | null,
  episode: number | null,
): SizeBlockedResource {
  return {
    candidateId: candidate.id,
    mediaType,
    season,
    episode,
    // Date identity is variety-only; a tv/movie row never exposes a stray date.
    airDate: mediaType === 'variety' ? (candidate.air_date ?? null) : null,
    part: mediaType === 'variety' ? (candidate.part ?? null) : null,
    sizeBytes: Number(candidate.size_bytes),
    minSizeBytes: floorBytes,
    quality: candidate.quality,
    fileName: candidate.attachment_name,
    messageLink: candidate.message_link,
  };
}

function candidatesOfSubscription(
  dramaId: number,
  subscriptionId: number,
): CandidateRow[] {
  return all<CandidateRow>(
    'SELECT * FROM candidates WHERE subscription_id = ? AND drama_id = ?',
    subscriptionId,
    dramaId,
  );
}

/**
 * Aired boundary used for the rescue list.
 *
 * `sync/deriveAiredBoundary()` only counts matched/confirmed candidates, so a
 * drama whose only resources are below the floor reports boundary `0`, and a
 * mixed drama stops at the last matched episode. That is exactly the "matched
 * but too small" case this feature exists for: when the boundary is merely
 * *observed* (or its source is unknown), use the max of the incoming boundary
 * and the highest parsed episode across all candidates of the subscription
 * (collection packs excluded). Manual/completed/auto-completed boundaries are
 * authoritative and never fall back.
 */
function effectiveAiredBoundary(input: {
  airedBoundary: number;
  boundarySource?: string;
  rows: CandidateRow[];
  /** Only a variety drama may have date-keyed candidates. */
  variety: boolean;
}): number {
  const source = input.boundarySource;
  // Manual/completed/auto-completed boundaries are authoritative: no fallback.
  if (source !== undefined && source !== 'observed') return input.airedBoundary;
  let maxEpisode = 0;
  for (const row of input.rows) {
    // Date keys are synthetic (YYYYMMDD*10+part), not an episode ladder. A stray
    // `air_date` on a tv/movie row must not be treated as a date unit.
    if (input.variety && row.air_date !== null) continue;
    if (row.episode_number === null) continue;
    if (isCollectionPack(row)) continue;
    if (row.episode_number > maxEpisode) maxEpisode = row.episode_number;
  }
  // Mixed case: earlier episodes matched (boundary > 0) but a later episode was
  // excluded only by size, so the observed boundary must cover that episode too.
  return Math.max(input.airedBoundary, maxEpisode);
}

/** Same episode already has a downloadable candidate at/above the floor. */
function hasQualifyingCandidate(
  rows: CandidateRow[],
  season: number,
  episode: number,
  floorBytes: number,
): boolean {
  return rows.some((row) => {
    if (row.episode_number === null) return false;
    if (row.episode_number !== episode) return false;
    if (seasonOf(row) !== season) return false;
    if (!isDownloadable(row)) return false;
    return row.size_bytes === null || row.size_bytes >= floorBytes;
  });
}

/**
 * All size-blocked resources still worth offering on the detail page.
 *
 * TV: one row per episode (largest, then newest), limited to the subscription
 * window / aired boundary and skipping episodes already archived or downloading.
 * Movie: at most the single best blocked movie candidate, and nothing once the
 * movie has media or a live task.
 */
export function listSizeBlockedResources(input: {
  dramaId: number;
  subscriptionId: number;
  airedBoundary: number;
  /** `AiredBoundarySource`; unknown is treated as `observed` for the fallback. */
  boundarySource?: string;
}): SizeBlockedResource[] {
  const floorBytes = sizeFloorBytesForSubscription(input.subscriptionId);
  if (floorBytes <= 0) return [];
  const drama = get<DramaSizeRow>(
    'SELECT id, media_type, total_episodes FROM dramas WHERE id = ?',
    input.dramaId,
  );
  if (!drama) return [];
  const rows = candidatesOfSubscription(input.dramaId, input.subscriptionId);

  if (drama.media_type === 'movie') {
    // ADR 0007: a movie whose only media rows are `missing` is not had, so the
    // rescue list still offers its below-floor resource.
    if (
      alreadyHave({ dramaId: input.dramaId, mediaType: 'movie' }) ||
      hasLiveMovieTask(input.dramaId)
    ) {
      return [];
    }
    const blocked = rows
      .filter((row) => row.episode_number === null && isBlockedBelowFloor(row, floorBytes))
      .sort(bySizeThenRecency);
    const best = blocked[0];
    return best ? [toResource(best, 'movie', floorBytes, null, null)] : [];
  }

  const subscription = readSubscription(input.subscriptionId);
  const startEpisode = subscription?.start_episode ?? 1;
  const totalEpisodes = drama.total_episodes;
  // One grouped query for the archived side (missing rows excluded, merge
  // products folded in). The per-candidate answer still comes from
  // `units.alreadyHave()` so a partial 期 keeps offering its unarchived
  // segments instead of the whole unit being written off by one row.
  const archivedByUnit = archivedSegmentsByUnit(input.dramaId);
  const live = liveTaskEpisodeKeys(input.dramaId);
  // Only a variety drama can have date-keyed candidates; a tv/movie row that
  // happens to carry `air_date` remains a normal episode.
  const varietyDateMode = drama.media_type === 'variety';
  const boundary = effectiveAiredBoundary({
    airedBoundary: input.airedBoundary,
    boundarySource: input.boundarySource,
    rows,
    variety: varietyDateMode,
  });
  const byEpisode = new Map<string, CandidateRow>();

  for (const row of rows) {
    if (row.episode_number === null) continue;
    if (!isBlockedBelowFloor(row, floorBytes)) continue;
    const episode = row.episode_number;
    // Date units are not part of the [startEpisode..boundary..totalEpisodes]
    // episode ladder; every observed date is offerable.
    const isDateUnit = varietyDateMode && row.air_date !== null;
    if (!isDateUnit) {
      if (episode < startEpisode) continue;
      if (totalEpisodes !== null && episode > totalEpisodes) continue;
      if (episode > boundary) continue;
    }
    const season = seasonOf(row);
    const key = episodeKey(season, episode);
    if (live.has(key)) continue;
    // Cheap negative: nothing usable is archived for this unit, so it cannot be
    // "already had". Otherwise ask the one availability rule per candidate so a
    // partial 期 still offers the segment that is actually missing (the rescued
    // unit is re-downloaded by segment, not by whole 期).
    if (
      (archivedByUnit.get(unitKey(season, episode))?.size ?? 0) > 0 &&
      alreadyHave({
        dramaId: input.dramaId,
        mediaType: drama.media_type ?? 'tv',
        season,
        episode,
        // tv/movie rows are segment-free (`NULL` reads as segment 1).
        segment: row.segment_index,
      })
    ) {
      continue;
    }
    if (hasQualifyingCandidate(rows, season, episode, floorBytes)) continue;
    const current = byEpisode.get(key);
    if (!current || bySizeThenRecency(row, current) < 0) byEpisode.set(key, row);
  }

  // variety reuses the episodic path; report its own kind (only movie is single).
  const episodicMediaType = drama.media_type === 'variety' ? 'variety' : 'tv';
  return [...byEpisode.entries()]
    .sort(([leftKey], [rightKey]) => {
      const [leftSeason, leftEpisode] = leftKey.split(':').map(Number);
      const [rightSeason, rightEpisode] = rightKey.split(':').map(Number);
      return (leftSeason as number) - (rightSeason as number) ||
        (leftEpisode as number) - (rightEpisode as number);
    })
    .map(([, row]) =>
      toResource(row, episodicMediaType, floorBytes, seasonOf(row), row.episode_number),
    );
}

/**
 * Single lookup used by the download endpoints: with `season`/`episode` it
 * narrows the TV list; without them it returns the (single) movie resource.
 */
export function findSizeBlockedResource(input: {
  dramaId: number;
  subscriptionId: number;
  airedBoundary: number;
  boundarySource?: string;
  season?: number;
  episode?: number;
}): SizeBlockedResource | null {
  const resources = listSizeBlockedResources(input);
  if (input.season === undefined || input.episode === undefined) {
    return resources[0] ?? null;
  }
  const season = input.season;
  const episode = input.episode;
  return (
    resources.find(
      (resource) => (resource.season ?? 1) === season && resource.episode === episode,
    ) ?? null
  );
}

/** Best blocked candidate for one episode (`ignoreSizeFloor` fallback). */
export function pickSizeBlockedCandidateForEpisode(
  subscriptionId: number,
  season: number,
  episode: number,
): CandidateRow | null {
  const floorBytes = sizeFloorBytesForSubscription(subscriptionId);
  if (floorBytes <= 0) return null;
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
      WHERE subscription_id = ? AND episode_number = ?
        AND (season_number = ? OR season_number IS NULL)`,
    subscriptionId,
    episode,
    season,
  ).filter((row) => isBlockedBelowFloor(row, floorBytes) && seasonOf(row) === season);
  return rows.sort(bySizeThenRecency)[0] ?? null;
}

/** Best blocked movie candidate (`ignoreSizeFloor` fallback). */
export function pickSizeBlockedMovieCandidate(subscriptionId: number): CandidateRow | null {
  const floorBytes = sizeFloorBytesForSubscription(subscriptionId);
  if (floorBytes <= 0) return null;
  const rows = all<CandidateRow>(
    'SELECT * FROM candidates WHERE subscription_id = ? AND episode_number IS NULL',
    subscriptionId,
  ).filter((row) => isBlockedBelowFloor(row, floorBytes));
  return rows.sort(bySizeThenRecency)[0] ?? null;
}
