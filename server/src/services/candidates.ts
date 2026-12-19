/**
 * candidates — the single owner of "may this candidate be downloaded?".
 *
 * The answer is one predicate: the matcher accepted the row (`verdict='matched'`)
 * or a human confirmed it (`review_state='confirmed'`). Before this module that
 * predicate was hand-copied into coverage, queueing, media-merge, scheduler,
 * size-blocked and the units projection, so every change of policy ("a confirmed
 * row counts even when its verdict is needs_review") had to be repeated six
 * times — and one of the six always disagreed.
 *
 * Interface (read-only; the *write* side that produces `matched`/`excluded`
 * stays in `matcher.ts` and the ingest):
 *
 *  - `isUsable(row)` — the predicate, for callers that already hold a row;
 *  - `usableCandidates(dramaId, scope)` — usable rows of one drama, optionally
 *    narrowed to one subscription / season / unit / date rows;
 *  - `usableEpisodeRefs(dramaId, opts)` — the distinct (season, episode) units a
 *    task could be built from;
 *  - `maxUsableEpisode(dramaId, opts)` — the highest usable episode number.
 *
 * Two deliberate limits keep this module a leaf:
 *
 *  - callers pass *scope options*, never a WHERE fragment or a table alias (no
 *    SQL leaks out of here);
 *  - no import of `queueing` / `coverage` / `scheduler` / `task-queue` (nor of
 *    `units`, which consumes this module) — so the gate can be used by every
 *    layer without a cycle.
 *
 * Unit *identity* (season/期号, date keys, segments) belongs to `units.ts`; this
 * module only reports which rows carry an episode number. A row without one is
 * the single-resource anchor (movie / a post the parser could not number), not a
 * downloadable gap.
 */

import { all, get, run } from '../db/index.ts';
import { minDownloadSizeBytes } from './settings.ts';

/** One `candidates` row. The only declaration of this shape in the codebase. */
export interface CandidateRow {
  id: number;
  subscription_id: number;
  source_id: number;
  drama_id: number;
  message_key: string;
  message_link: string | null;
  raw_text: string;
  /** Typed parser snapshot (migration 018); read by the task-detail DTO. */
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number;
  quality: string | null;
  size_bytes: number | null;
  /** 实测媒体元数据（migration 032）。 */
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  video_codec: string | null;
  attachment_key: string;
  attachment_name: string | null;
  verdict: string;
  reason: string;
  review_state: string;
  season_number: number | null;
  episode_number: number | null;
  /** `YYYY-MM-DD` for date-named variety units (migration 025). */
  air_date: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  /** 1..N split-期 segment (migration 027); `null` = not a segment / non-variety. */
  segment_index?: number | null;
  /** Segment group key shared by seg1/seg2/seg3 of the same 期 upload. */
  segment_base?: string | null;
  first_seen_at: string;
  updated_at: string;
}

export function findCandidate(candidateId: number): CandidateRow | null {
  return get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', candidateId) ?? null;
}

/**
 * The download gate. The literal lives here and only here; `services/**` callers
 * ask for rows through this module instead of re-writing it.
 */
const USABLE_PREDICATE = "(verdict = 'matched' OR review_state = 'confirmed')";

/** Which usable rows a caller needs. Every field narrows; none changes the gate. */
export interface UsableCandidateScope {
  /** One subscription (a drama may have several: primary + per-episode fallbacks). */
  subscriptionId?: number;
  /** Season of the unit, compared as `COALESCE(season_number, 1)`. */
  season?: number | null;
  /** Episode of the unit; a date-named variety 期 carries its synthetic key here. */
  episode?: number | null;
  /** Only date-named variety rows (`air_date` present). */
  dateOnly?: boolean;
  /**
   * Only rows carrying an episode number. Use this where the caller iterates
   * *units*: the single-resource anchor (movie / un-numbered post) has no
   * episode and must never become a gap.
   */
  episodesOnly?: boolean;
}

/** One unit a task could be built from. */
export interface UsableEpisodeRef {
  /** `COALESCE(season_number, 1)`: a date-named 期 is season 1. */
  season: number;
  /** Episode/期号 — the synthetic date key for a date unit. */
  episode: number;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期 / not a date unit. */
  part: number | null;
  /** First usable row of this unit (audit handle for the caller). */
  candidateId: number;
}

/**
 * The one download gate, in row form.
 *
 * `verdict='matched'` is the matcher's own acceptance; `review_state='confirmed'`
 * is a human override that also covers rows the matcher left in `needs_review`.
 * Everything else — `excluded`, `needs_review`+`auto`, `rejected` — is not
 * downloadable.
 */
export function isUsable(row: { verdict: string; review_state: string }): boolean {
  return row.verdict === 'matched' || row.review_state === 'confirmed';
}

/** A retired tombstone (scheduler task retirement): never resurrected by a scan. */
export function isRetiredCandidate(row: { verdict: string; review_state: string }): boolean {
  return row.review_state === 'rejected' || row.verdict === 'excluded';
}

/** Manual-click gate for one explicit candidate (before the subscription floor). */
export function explicitCandidateBlock(row: {
  verdict: string;
  review_state: string;
}): 'candidate_excluded' | 'candidate_needs_confirmation' | null {
  if (row.verdict === 'excluded') return 'candidate_excluded';
  if (row.verdict === 'needs_review' && !isUsable(row)) return 'candidate_needs_confirmation';
  return null;
}

export type CandidateGateMode = 'scheduled' | 'manual' | 'forced';
export type CandidateGateBlock =
  'rejected_candidate' | 'candidate_excluded' | 'candidate_needs_confirmation' | 'size_floor';

/**
 * The one answer a download entry needs for an explicit candidate: may it be
 * queued in this mode, and if not, which blocked reason does the caller report?
 */
export function candidateGateBlock(
  row: CandidateRow,
  input: { mode: CandidateGateMode; subscriptionId: number },
): CandidateGateBlock | null {
  if (input.mode === 'scheduled') {
    return isRetiredCandidate(row) ? 'rejected_candidate' : null;
  }
  if (input.mode === 'manual') {
    const gate = explicitCandidateBlock(row);
    if (gate) return gate;
    if (isBelowSizeFloor(row, sizeFloorBytesForSubscription(input.subscriptionId))) {
      return 'size_floor';
    }
  }
  return null;
}

/** Matcher reason fragment for "below the size floor" exclusions. */
const SIZE_FLOOR_REASON = '最小下载限制';

/** Matcher-excluded only because the file is below the floor. */
export function isSizeFloorExcludedCandidate(candidate: CandidateRow): boolean {
  return candidate.verdict === 'excluded' && candidate.reason.includes(SIZE_FLOOR_REASON);
}

/** True when a candidate's recorded bytes are below the given floor (0 = no floor). */
export function isBelowSizeFloor(candidate: { size_bytes: number | null }, floorBytes: number): boolean {
  if (floorBytes <= 0) return false;
  const size = candidate.size_bytes;
  if (typeof size !== 'number' || size <= 0) return false;
  return size < floorBytes;
}

interface SubscriptionFloorRow {
  id: number;
  allow_small_files: number;
}

/**
 * Effective floor for one subscription: `0` when the global check is disabled or
 * the subscription temporarily bypasses it (`allow_small_files=1`).
 */
export function sizeFloorBytesForSubscription(subscriptionId: number): number {
  const subscription = get<SubscriptionFloorRow>(
    'SELECT id, allow_small_files FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) return 0;
  if (Number(subscription.allow_small_files ?? 0) === 1) return 0;
  return minDownloadSizeBytes();
}

/** Matched units / needs-review rows of one subscription for the QQ watch facts. */
export function candidateStatsForSubscription(subscriptionId: number): {
  matched: number;
  needsReview: number;
} {
  const matched = get<{ n: number }>(
    `SELECT COUNT(DISTINCT COALESCE(season_number, 1) || 'x' || episode_number) AS n
       FROM candidates
      WHERE subscription_id = ? AND ${USABLE_PREDICATE} AND episode_number IS NOT NULL`,
    subscriptionId,
  );
  const needsReview = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'needs_review'`,
    subscriptionId,
  );
  return {
    matched: Number(matched?.n ?? 0),
    needsReview: Number(needsReview?.n ?? 0),
  };
}

/** Count rows the matcher itself accepted (event wording; not the download gate). */
export function countMatchedCandidates(subscriptionId: number): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = ?',
    subscriptionId,
    'matched',
  );
  return Number(row?.n ?? 0);
}

/** Unit scope clauses of `usableCandidates` (kept next to the gate they extend). */
function scopeClauses(scope: UsableCandidateScope, params: (string | number | null)[]): string[] {
  const clauses = ['drama_id = ?', USABLE_PREDICATE];
  if (scope.subscriptionId !== undefined) {
    clauses.push('subscription_id = ?');
    params.push(Math.trunc(scope.subscriptionId));
  }
  if (scope.season !== null && scope.season !== undefined) {
    clauses.push('COALESCE(season_number, 1) = ?');
    params.push(Math.trunc(scope.season));
  }
  if (scope.episode !== null && scope.episode !== undefined) {
    clauses.push('episode_number = ?');
    params.push(Math.trunc(scope.episode));
  }
  if (scope.dateOnly === true) clauses.push('air_date IS NOT NULL');
  if (scope.episodesOnly === true) clauses.push('episode_number IS NOT NULL');
  return clauses;
}

/**
 * Usable candidate rows of one drama, in unit order (season, episode, id).
 *
 * Callers rank/filter for their own purpose (the scheduler and queueing sort by
 * `updated_at` before applying the quality preference); the order here is the
 * stable unit order so read paths that iterate candidates see the same sequence
 * a coverage gap does.
 */
export function usableCandidates(dramaId: number, scope: UsableCandidateScope = {}): CandidateRow[] {
  const params: (string | number | null)[] = [dramaId];
  const clauses = scopeClauses(scope, params);
  return all<CandidateRow>(
    `SELECT * FROM candidates
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(season_number, 1) ASC, episode_number ASC, id ASC`,
    ...params,
  );
}

/**
 * Distinct (season, episode) units of a drama that already have a usable
 * candidate — i.e. a download task could be built for them.
 *
 * A date-named 期 whose season column is NULL (`season_number IS NULL`) is
 * still found: season falls back to 1 exactly like `units.identify()` and every
 * coverage query does, so a legacy/hand-written row keeps its unit.
 */
export function usableEpisodeRefs(
  dramaId: number,
  opts: { subscriptionId?: number; season?: number | null } = {},
): UsableEpisodeRef[] {
  const scope: UsableCandidateScope = { episodesOnly: true };
  if (opts.subscriptionId !== undefined) scope.subscriptionId = opts.subscriptionId;
  if (opts.season !== undefined) scope.season = opts.season;
  const byUnit = new Map<string, UsableEpisodeRef>();
  for (const row of usableCandidates(dramaId, scope)) {
    const season = row.season_number ?? 1;
    const episode = Number(row.episode_number);
    const key = `${season}x${episode}`;
    if (byUnit.has(key)) continue;
    byUnit.set(key, {
      season,
      episode,
      part: row.part === 1 || row.part === 2 ? row.part : null,
      candidateId: row.id,
    });
  }
  return [...byUnit.values()].sort(
    (left, right) => left.season - right.season || left.episode - right.episode,
  );
}

/**
 * Highest usable episode number of a drama (`0` when there is none).
 *
 * `season` narrows to one season (`COALESCE(season_number, 1)`); `subscriptionId`
 * and `sourceId` narrow to one subscription/source, which is how the scheduler
 * compares "this source's latest" with "the library's latest". Date-named
 * variety keys are excluded by the caller (their synthetic keys are not counts).
 */
export function maxUsableEpisode(
  dramaId: number,
  opts: { season?: number | null; subscriptionId?: number; sourceId?: number } = {},
): number {
  const params: (string | number | null)[] = [dramaId];
  const clauses = ['drama_id = ?', USABLE_PREDICATE, 'episode_number IS NOT NULL'];
  if (opts.season !== null && opts.season !== undefined) {
    clauses.push('COALESCE(season_number, 1) = ?');
    params.push(Math.trunc(opts.season));
  }
  if (opts.subscriptionId !== undefined) {
    clauses.push('subscription_id = ?');
    params.push(Math.trunc(opts.subscriptionId));
  }
  if (opts.sourceId !== undefined) {
    clauses.push('source_id = ?');
    params.push(Math.trunc(opts.sourceId));
  }
  const row = get<{ ep: number | null }>(
    `SELECT MAX(episode_number) AS ep FROM candidates WHERE ${clauses.join(' AND ')}`,
    ...params,
  );
  const value = row?.ep;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/* --------------------------------------------------------- write intents */

export interface CandidateMediaColumns {
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  videoCodec: string | null;
}

export interface PreviewCandidateWrite {
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  parsed: {
    season: number | null;
    episode: number | null;
    episodeRange: { from: number; to: number } | null;
    quality: string | null;
    collection: boolean;
  };
  quality: string | null;
  sizeBytes: number | null;
  media: CandidateMediaColumns;
  attachmentKey: string;
  attachmentName: string | null;
  verdict: string;
  reason: string;
  reviewState: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

/** Preview/upsert (matcher decision for a subscription); human decisions win. */
export function upsertPreviewCandidate(
  subscriptionId: number,
  sourceId: number,
  dramaId: number,
  write: PreviewCandidateWrite,
): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO candidates (
       subscription_id, source_id, drama_id, message_key, message_link, raw_text,
       parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
       parsed_quality, parsed_collection,
       quality, size_bytes, width, height, duration_seconds, video_codec,
       attachment_key, attachment_name, verdict, reason, review_state,
       season_number, episode_number, first_seen_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscription_id, message_key, attachment_key) DO UPDATE SET
       message_link = excluded.message_link,
       raw_text = excluded.raw_text,
       parsed_season = excluded.parsed_season,
       parsed_episode = excluded.parsed_episode,
       parsed_range_from = excluded.parsed_range_from,
       parsed_range_to = excluded.parsed_range_to,
       parsed_quality = excluded.parsed_quality,
       parsed_collection = excluded.parsed_collection,
       quality = excluded.quality,
       size_bytes = excluded.size_bytes,
       -- 实测元数据：新值非空才刷新，预览读不到 document 属性时不会擦掉已有值。
       width = COALESCE(excluded.width, candidates.width),
       height = COALESCE(excluded.height, candidates.height),
       duration_seconds = COALESCE(excluded.duration_seconds, candidates.duration_seconds),
       video_codec = COALESCE(excluded.video_codec, candidates.video_codec),
       attachment_name = excluded.attachment_name,
       verdict = excluded.verdict,
       reason = excluded.reason,
       review_state = CASE
         WHEN candidates.review_state = 'auto' THEN excluded.review_state
         ELSE candidates.review_state
       END,
       season_number = CASE
         WHEN candidates.review_state IN ('confirmed', 'rejected') THEN candidates.season_number
         ELSE excluded.season_number
       END,
       episode_number = CASE
         WHEN candidates.review_state IN ('confirmed', 'rejected') THEN candidates.episode_number
         ELSE excluded.episode_number
       END,
       updated_at = excluded.updated_at`,
    subscriptionId,
    sourceId,
    dramaId,
    write.messageKey,
    write.messageLink,
    write.rawText,
    write.parsed.season,
    write.parsed.episode,
    write.parsed.episodeRange?.from ?? null,
    write.parsed.episodeRange?.to ?? null,
    write.parsed.quality,
    write.parsed.collection ? 1 : 0,
    write.quality,
    write.sizeBytes,
    write.media.width,
    write.media.height,
    write.media.durationSeconds,
    write.media.videoCodec,
    write.attachmentKey,
    write.attachmentName,
    write.verdict,
    write.reason,
    write.reviewState,
    write.seasonNumber,
    write.episodeNumber,
    now,
    now,
  );
}

/** A source change drops machine verdicts; human decisions stay. */
export function deleteMachineCandidates(subscriptionId: number): void {
  run(
    `DELETE FROM candidates
      WHERE subscription_id = ? AND review_state IN ('auto', 'needs_review')`,
    subscriptionId,
  );
}

/** Wrong quality rule: drop every candidate of one subscription before a rescan. */
export function dropSubscriptionCandidates(subscriptionId: number): void {
  run('DELETE FROM candidates WHERE subscription_id = ?', subscriptionId);
}

export interface IngestCandidateInput {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  parsedSeason: number | null;
  parsedEpisode: number | null;
  parsedRangeFrom: number | null;
  parsedRangeTo: number | null;
  parsedQuality: string | null;
  parsedCollection: boolean;
  quality: string | null;
  sizeBytes: number | null;
  media: CandidateMediaColumns;
  attachmentKey: string;
  attachmentName: string | null;
  verdict: string;
  reason: string;
  reviewState: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  airDate: string | null;
  part: number | null;
  segmentIndex: number | null;
  segmentBase: string | null;
  at: string;
}

/**
 * Scan ingest upsert. The `review_state='auto'` CAS keeps every human decision
 * (confirmed/rejected) and the row's identity untouched; only auto rows whose
 * matched facts changed are rewritten.
 */
export function upsertIngestedCandidate(input: IngestCandidateInput): boolean {
  const inserted = run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
        parsed_quality, parsed_collection,
        quality, size_bytes, width, height, duration_seconds, video_codec,
        attachment_key, attachment_name, verdict, reason, review_state,
        season_number, episode_number, air_date, part, segment_index, segment_base,
        first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscription_id, message_key, attachment_key) DO UPDATE SET
       verdict = excluded.verdict,
       reason = excluded.reason,
       quality = excluded.quality,
       parsed_season = excluded.parsed_season,
       parsed_episode = excluded.parsed_episode,
       parsed_range_from = excluded.parsed_range_from,
       parsed_range_to = excluded.parsed_range_to,
       parsed_quality = excluded.parsed_quality,
       parsed_collection = excluded.parsed_collection,
       season_number = excluded.season_number,
       episode_number = excluded.episode_number,
       air_date = excluded.air_date,
       part = excluded.part,
       segment_index = excluded.segment_index,
       segment_base = excluded.segment_base,
       width = COALESCE(excluded.width, candidates.width),
       height = COALESCE(excluded.height, candidates.height),
       duration_seconds = COALESCE(excluded.duration_seconds, candidates.duration_seconds),
       video_codec = COALESCE(excluded.video_codec, candidates.video_codec),
       updated_at = excluded.updated_at
     WHERE candidates.review_state = 'auto'
       AND (candidates.verdict <> excluded.verdict
            OR candidates.quality IS NOT excluded.quality
            OR candidates.season_number IS NOT excluded.season_number
            OR candidates.episode_number IS NOT excluded.episode_number
            OR candidates.air_date IS NOT excluded.air_date
            OR candidates.part IS NOT excluded.part
            OR candidates.segment_index IS NOT excluded.segment_index
            OR candidates.segment_base IS NOT excluded.segment_base
            OR (excluded.width IS NOT NULL AND candidates.width IS NOT excluded.width)
            OR (excluded.height IS NOT NULL AND candidates.height IS NOT excluded.height)
            OR (excluded.duration_seconds IS NOT NULL
                AND candidates.duration_seconds IS NOT excluded.duration_seconds)
            OR (excluded.video_codec IS NOT NULL AND candidates.video_codec IS NOT excluded.video_codec))`,
    input.subscriptionId,
    input.sourceId,
    input.dramaId,
    input.messageKey,
    input.messageLink,
    input.rawText,
    input.parsedSeason,
    input.parsedEpisode,
    input.parsedRangeFrom,
    input.parsedRangeTo,
    input.parsedQuality,
    input.parsedCollection ? 1 : 0,
    input.quality,
    input.sizeBytes,
    input.media.width,
    input.media.height,
    input.media.durationSeconds,
    input.media.videoCodec,
    input.attachmentKey,
    input.attachmentName,
    input.verdict,
    input.reason,
    input.reviewState,
    input.seasonNumber,
    input.episodeNumber,
    input.airDate,
    input.part,
    input.segmentIndex,
    input.segmentBase,
    input.at,
    input.at,
  );
  return inserted.changes > 0;
}

export interface ReusedCandidateInput {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  parsedSeason: number | null;
  parsedEpisode: number | null;
  parsedRangeFrom: number | null;
  parsedRangeTo: number | null;
  parsedQuality: string | null;
  parsedCollection: boolean;
  quality: string | null;
  sizeBytes: number | null;
  media: CandidateMediaColumns;
  attachmentKey: string;
  attachmentName: string | null;
  reason: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  at: string;
}

/** Cross-source reuse: insert a matched/auto row, never overwrite an existing one. */
export function insertReusedCandidate(input: ReusedCandidateInput): boolean {
  const inserted = run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
        parsed_quality, parsed_collection,
        quality, size_bytes, width, height, duration_seconds, video_codec,
        attachment_key, attachment_name, verdict, reason, review_state,
        season_number, episode_number, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 'auto', ?, ?, ?, ?)
     ON CONFLICT(subscription_id, message_key, attachment_key) DO NOTHING`,
    input.subscriptionId,
    input.sourceId,
    input.dramaId,
    input.messageKey,
    input.messageLink,
    input.rawText,
    input.parsedSeason,
    input.parsedEpisode,
    input.parsedRangeFrom,
    input.parsedRangeTo,
    input.parsedQuality,
    input.parsedCollection ? 1 : 0,
    input.quality,
    input.sizeBytes,
    input.media.width,
    input.media.height,
    input.media.durationSeconds,
    input.media.videoCodec,
    input.attachmentKey,
    input.attachmentName,
    input.reason,
    input.seasonNumber,
    input.episodeNumber,
    input.at,
    input.at,
  );
  return inserted.changes > 0;
}

export interface ConfirmCandidateIdentityInput {
  candidateId: number;
  seasonNumber: number;
  episodeNumber: number;
  airDate: string | null;
  part: number | null;
  at: string;
}

/** Human confirmation owns the identity and sets `review_state='confirmed'`. */
export function confirmCandidateIdentity(input: ConfirmCandidateIdentityInput): void {
  run(
    `UPDATE candidates
        SET season_number = ?, episode_number = ?, air_date = ?, part = ?,
            review_state = 'confirmed', updated_at = ?
      WHERE id = ?`,
    input.seasonNumber,
    input.episodeNumber,
    input.airDate,
    input.part,
    input.at,
    input.candidateId,
  );
}

/** Human rejection: keeps the machine reason traceable, marks the candidate rejected. */
export function rejectCandidateRow(candidateId: number, humanReason: string, at: string): void {
  run(
    `UPDATE candidates SET review_state = 'rejected', reason = ?, updated_at = ? WHERE id = ?`,
    humanReason,
    at,
    candidateId,
  );
}

/** Human quality correction (the route's confirmation tail). */
export function updateCandidateQuality(candidateId: number, quality: string | null, at: string): void {
  run('UPDATE candidates SET quality = ?, updated_at = ? WHERE id = ?', quality, at, candidateId);
}

export function findCandidateIdByAttachment(
  subscriptionId: number,
  messageKey: string,
  attachmentKey: string,
): number | null {
  const row = get<{ id: number }>(
    `SELECT id FROM candidates
      WHERE subscription_id = ? AND message_key = ? AND attachment_key = ?`,
    subscriptionId,
    messageKey,
    attachmentKey,
  );
  return row ? Number(row.id) : null;
}

export interface BotCandidateInput {
  existingId: number | null;
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  messageLink: string;
  rawText: string;
  sizeBytes: number | null;
  attachmentKey: string;
  attachmentName: string | null;
  episodeNumber: number;
  at: string;
}

/** QQ bot import: confirmed/matched candidate; same attachment updates in place. */
export function upsertBotCandidate(input: BotCandidateInput): number {
  if (input.existingId !== null) {
    run(
      `UPDATE candidates SET
         drama_id = ?, message_link = ?, raw_text = ?, size_bytes = ?, attachment_name = ?,
         verdict = 'matched', reason = ?, review_state = 'confirmed',
         season_number = 1, episode_number = ?, parsed_season = 1, parsed_episode = ?,
         updated_at = ?
       WHERE id = ?`,
      input.dramaId,
      input.messageLink,
      input.rawText,
      input.sizeBytes,
      input.attachmentName,
      '机器人查询导入',
      input.episodeNumber,
      input.episodeNumber,
      input.at,
      input.existingId,
    );
    return input.existingId;
  }
  const inserted = run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        quality, size_bytes, width, height, duration_seconds, video_codec,
        attachment_key, attachment_name, verdict, reason, review_state,
        season_number, episode_number, parsed_season, parsed_episode, parsed_quality,
        parsed_collection, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?, ?, 'matched', ?, 'confirmed', 1, ?, 1, ?, NULL, 0, ?, ?)`,
    input.subscriptionId,
    input.sourceId,
    input.dramaId,
    input.messageKey,
    input.messageLink,
    input.rawText,
    input.sizeBytes,
    input.attachmentKey,
    input.attachmentName,
    '机器人查询导入',
    input.episodeNumber,
    input.episodeNumber,
    input.at,
    input.at,
  );
  return Number(inserted.lastInsertRowid);
}

export function isAutoCandidate(row: { review_state: string }): boolean {
  return row.review_state === 'auto';
}

/** An untouched matcher-excluded row (the only kind ingest/relink may rewrite). */
export function isExcludedAutoCandidate(row: { verdict: string; review_state: string }): boolean {
  return row.verdict === 'excluded' && row.review_state === 'auto';
}

/** Task retirement CAS: only an untouched auto candidate may be tombstoned. */
export function retireAutoCandidate(candidateId: number, reason: string, at: string): boolean {
  const updated = run(
    `UPDATE candidates
        SET verdict = 'excluded', review_state = 'rejected', reason = ?, updated_at = ?
      WHERE id = ? AND review_state = 'auto'`,
    reason,
    at,
    candidateId,
  );
  return updated.changes > 0;
}

export function backfillCandidateSegmentMetadata(
  candidateId: number,
  segmentIndex: number,
  segmentBase: string,
): void {
  run(
    'UPDATE candidates SET segment_index = ?, segment_base = ? WHERE id = ?',
    segmentIndex,
    segmentBase,
    candidateId,
  );
}

export interface RelinkContinuationInput {
  candidateId: number;
  seasonNumber: number | null;
  episodeNumber: number | null;
  airDate: string | null;
  part: number | null;
  segmentIndex: number;
  segmentBase: string;
  reason: string;
  at: string;
}

/** Historical segment continuation relink: only untouched excluded rows flip. */
export function relinkExcludedContinuation(input: RelinkContinuationInput): boolean {
  const updated = run(
    `UPDATE candidates
        SET verdict = ?, season_number = ?, episode_number = ?, air_date = ?,
            part = ?, segment_index = ?, segment_base = ?, reason = ?, updated_at = ?
      WHERE id = ? AND verdict = 'excluded' AND review_state = 'auto'`,
    'matched',
    input.seasonNumber,
    input.episodeNumber,
    input.airDate,
    input.part,
    input.segmentIndex,
    input.segmentBase,
    input.reason,
    input.at,
    input.candidateId,
  );
  return updated.changes > 0;
}
