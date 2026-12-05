/**
 * VS03 catalog domain: dramas, subscriptions (rule drafts), candidate preview and
 * human correction. All SQL for the VS03 slice lives here; routes stay thin.
 *
 * Contract: docs/implementation/api-contract.md §4.
 * Preview never creates download tasks — it only upserts `candidates`.
 */

import { realpath, rmdir, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { all, get, getDb, run, transaction } from '../db/index.ts';
import { getAdapter } from '../runtime.ts';
import { isAdapterError, type ScanPage } from '../adapters/types.ts';
import { AppError, errors } from '../lib/errors.ts';
import { resolvePathUnder } from '../lib/media.ts';
import { nowIso } from '../lib/util.ts';
import { recordEvent } from '../events.ts';
import { getSettings } from './settings.ts';
import { cancelTask, isTaskCancellable } from './task-queue.ts';
import { matchContextFor } from './match-context.ts';
import {
  QUALITIES,
  matchMessage,
  parseAirDate,
  type ParsedInfo,
  type Quality,
  type Verdict,
} from './matcher.ts';
import {
  coverageFor,
  dateEpisodeKey,
  deriveAiredBoundary,
  syncAiredCompletion,
  type CoverageDTO,
} from './coverage.ts';
import { cursorState, resetForSourceChange } from './scan-plan.ts';
import { mediaMetaOf, type MediaMeta } from './resolution.ts';
import { unitKey } from './units.ts';
import type { WireDrama, WireDramaProgress } from '../../../shared/wire.ts';

export const DRAMA_STATUSES = ['watching', 'completed', 'paused', 'dropped', 'planned'] as const;
export type DramaStatus = (typeof DRAMA_STATUSES)[number];

export const CANDIDATE_REVIEW_STATES = ['auto', 'needs_review', 'confirmed', 'rejected'] as const;
export type CandidateReviewState = (typeof CANDIDATE_REVIEW_STATES)[number];

const DEFAULT_SCHEDULE_INTERVAL_SECONDS = 3600;
const MAX_PREVIEW_PAGES = 50;
const DEFAULT_PAGE_LIMIT = 20;

/* ------------------------------------------------------------------ rows */

interface DramaRow {
  id: number;
  title: string;
  year: number | null;
  total_episodes: number | null;
  /** Manually known aired episodes (task-21); NULL = derive from observations. */
  aired_episodes: number | null;
  status: string;
  poster_url: string | null;
  notes: string | null;
  /** tv | movie | unknown (schema 007); read-only here, used for progress totals. */
  media_type?: string | null;
  /** 'episode' | 'date' | NULL (migration 025); decides 集 vs 期 wording. */
  variety_format?: string | null;
  created_at: string;
  updated_at: string;
}

interface SubscriptionRow {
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
  /** Automatic source-switch bookkeeping (migration 023; scheduler writes it). */
  auto_switch_probe_at: string | null;
  auto_switch_seen_max: number;
  /** Outcome of the last probe (migration 024; scheduler writes it, manual reset clears it). */
  auto_switch_probe_outcome: string | null;
  auto_switch_at: string | null;
  auto_switch_count: number;
  created_at: string;
  updated_at: string;
}

interface SourceRow {
  id: number;
  channel_key: string;
  title: string;
}

interface CandidateRow {
  id: number;
  subscription_id: number;
  source_id: number;
  drama_id: number;
  message_key: string;
  message_link: string | null;
  raw_text: string;
  /** `parsed_json` snapshot, now one column per field (migration 018). */
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number;
  quality: string | null;
  size_bytes: number | null;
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

interface EpisodeRow {
  id: number;
  drama_id: number;
  season_number: number;
  episode_number: number;
  title: string | null;
  /** `YYYY-MM-DD` for date-named variety units (migration 025). */
  air_date: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  media_file_id?: number | null;
}

/* ------------------------------------------------------------------ DTOs */

/**
 * Library-card ingestion progress. Aggregated for the whole list in bulk (no N+1):
 * `have` is the number of distinct episodes with an archived media file and
 * `missing` sums the `subscription_missing` rows of the drama's enabled
 * primary subscriptions.
 *
 * Declared in `shared/wire.ts` so the web client reads the same shape.
 */
export type DramaProgressDTO = WireDramaProgress;

/**
 * Wire shape of a drama. Declared once in `shared/wire.ts` so the web client and
 * `toDramaDto` cannot drift; kept under the historical name for existing
 * importers.
 */
export type DramaDTO = WireDrama;

export interface SubscriptionDTO {
  id: number;
  dramaId: number;
  sourceId: number;
  include: string[];
  exclude: string[];
  qualityPref: Quality | null;
  startEpisode: number | null;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  ruleVersion: number;
  lastScanAt: string | null;
  nextRunAt: string | null;
  missing: { season: number; episode: number }[];
  /** Older-history sweep already reached the start of the channel. */
  backfillDone: boolean;
  /** Pages the hourly backfill has already read. */
  backfillPages: number;
  /** Pages the first-creation catch-up still has to read (`0` = none pending). */
  initialCatchupRemaining: number;
  /** Temporary per-subscription bypass of the global minimum download size floor. */
  allowSmallFiles: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CandidateDTO {
  id: number;
  dramaId: number;
  subscriptionId: number;
  sourceId: number;
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  attachmentKey: string;
  attachmentName: string | null;
  quality: Quality | null;
  sizeBytes: number | null;
  verdict: Verdict;
  reason: string;
  reviewState: string;
  season: number | null;
  episode: number | null;
  /** Same values as `season`/`episode`, for DTO consumers using the long names. */
  seasonNumber: number | null;
  episodeNumber: number | null;
  /** `YYYY-MM-DD` for date-named variety units (additive). */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  parsed: ParsedInfo | null;
  firstSeenAt: string;
  updatedAt: string;
}

export interface EpisodeDTO {
  id: number;
  dramaId: number;
  season: number;
  episode: number;
  title: string | null;
  /** `YYYY-MM-DD` for date-named variety units (additive). */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); `null` = whole 期. */
  part: number | null;
  hasMedia: boolean;
  mediaFileId: number | null;
}

export interface SeasonSummary {
  number: number;
  episodeCount: number;
}

export interface DramaDetail {
  drama: DramaDTO;
  seasons: SeasonSummary[];
  episodes: EpisodeDTO[];
  subscription: SubscriptionDTO | null;
  candidates: CandidateDTO[];
  coverage: CoverageDTO;
}

export interface DramaInput {
  title: string;
  aliases: string[];
  year: number | null;
  totalEpisodes: number | null;
  status: string;
  posterUrl: string | null;
  notes: string | null;
}

export interface DramaPatch {
  title?: string;
  aliases?: string[];
  year?: number | null;
  totalEpisodes?: number | null;
  /** Manual aired boundary: 0..9999, NULL clears it (derived again). */
  airedEpisodes?: number | null;
  status?: string;
  posterUrl?: string | null;
  notes?: string | null;
}

export interface SubscriptionInput {
  sourceId: number;
  include: string[];
  exclude: string[];
  qualityPref: Quality | null;
  startEpisode: number | null;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  /**
   * Create/keep a temporary bypass of the global size floor. Omitted on an
   * update keeps the stored value (migration 020).
   */
  allowSmallFiles?: boolean;
}

export interface PreviewOptions {
  limit?: number;
  cursor?: string | null;
  maxPages?: number;
}

export interface PreviewResult {
  candidates: CandidateDTO[];
  scanned: { pages: number; messages: number; cursor: string | null };
  buildFingerprint: string | null;
}

export interface ConfirmResult {
  candidate: CandidateDTO;
  episode: EpisodeDTO;
}

/* --------------------------------------------------- child-table helpers */

/**
 * Business JSON → relational tables (phase 2 of
 * docs/implementation/json-to-tables-plan.md). The child tables are the only
 * storage for these business fields: no legacy JSON column is written.
 */

export interface EpisodeRef {
  season: number;
  episode: number;
}

export type SubscriptionKeywordKind = 'include' | 'exclude';

const SUBSCRIPTION_KEYWORD_TABLES: Record<SubscriptionKeywordKind, string> = {
  include: 'subscription_include',
  exclude: 'subscription_exclude',
};

/** Reuse the caller's transaction when there is one (node:sqlite has no nesting). */
function atomically<T>(fn: () => T): T {
  return getDb().isTransaction ? fn() : transaction(fn);
}

/** Ordered, de-duplicated, non-empty strings (mirrors migration 016's trim/filter). */
function uniqueStrings(values: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values ?? []) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function uniqueEpisodes(values: readonly EpisodeRef[] | null | undefined): EpisodeRef[] {
  const seen = new Set<string>();
  const result: EpisodeRef[] = [];
  for (const raw of values ?? []) {
    const season = Math.trunc(Number(raw?.season));
    const episode = Math.trunc(Number(raw?.episode));
    if (!Number.isFinite(season) || !Number.isFinite(episode)) continue;
    const key = unitKey(season, episode);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ season, episode });
  }
  return result.sort((left, right) => left.season - right.season || left.episode - right.episode);
}

/** Aliases of one drama, in stored order. */
export function dramaAliases(dramaId: number): string[] {
  return all<{ alias: string }>(
    'SELECT alias FROM drama_aliases WHERE drama_id = ? ORDER BY sort_order ASC, alias ASC',
    dramaId,
  ).map((row) => row.alias);
}

/** Bulk alias load for list responses (no N+1). */
function dramaAliasesByDrama(ids: readonly number[]): Map<number, string[]> {
  const byDrama = new Map<number, string[]>();
  if (ids.length === 0) return byDrama;
  const rows = all<{ drama_id: number; alias: string }>(
    `SELECT drama_id, alias FROM drama_aliases
      WHERE drama_id IN (${ids.map(() => '?').join(', ')})
      ORDER BY drama_id ASC, sort_order ASC, alias ASC`,
    ...ids,
  );
  for (const row of rows) {
    const list = byDrama.get(Number(row.drama_id)) ?? [];
    list.push(row.alias);
    byDrama.set(Number(row.drama_id), list);
  }
  return byDrama;
}

/** Replaces the drama's aliases (order preserved). */
export function replaceDramaAliases(dramaId: number, aliases: string[]): void {
  const values = uniqueStrings(aliases);
  atomically(() => {
    run('DELETE FROM drama_aliases WHERE drama_id = ?', dramaId);
    values.forEach((alias, index) => {
      run(
        'INSERT INTO drama_aliases (drama_id, alias, sort_order) VALUES (?, ?, ?)',
        dramaId,
        alias,
        index,
      );
    });
  });
}

/** Include/exclude keywords of one subscription, in stored order. */
export function subscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
): string[] {
  const table = SUBSCRIPTION_KEYWORD_TABLES[kind];
  return all<{ keyword: string }>(
    `SELECT keyword FROM ${table} WHERE subscription_id = ? ORDER BY sort_order ASC, keyword ASC`,
    subscriptionId,
  ).map((row) => row.keyword);
}

/** Replaces the subscription's include/exclude rows. */
export function replaceSubscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
  keywords: string[],
): void {
  const table = SUBSCRIPTION_KEYWORD_TABLES[kind];
  const values = uniqueStrings(keywords);
  atomically(() => {
    run(`DELETE FROM ${table} WHERE subscription_id = ?`, subscriptionId);
    values.forEach((keyword, index) => {
      run(
        `INSERT INTO ${table} (subscription_id, keyword, sort_order) VALUES (?, ?, ?)`,
        subscriptionId,
        keyword,
        index,
      );
    });
  });
}

/* Rule history snapshots (migration 018): scalars on the revision row, keywords
 * in per-revision child tables. Older revisions are never rewritten. */

const REVISION_KEYWORD_TABLES: Record<SubscriptionKeywordKind, string> = {
  include: 'subscription_revision_include',
  exclude: 'subscription_revision_exclude',
};

/** Include/exclude keywords recorded by one revision, in stored order. */
export function revisionKeywords(
  revisionId: number,
  kind: SubscriptionKeywordKind,
): string[] {
  const table = REVISION_KEYWORD_TABLES[kind];
  return all<{ keyword: string }>(
    `SELECT keyword FROM ${table} WHERE revision_id = ? ORDER BY sort_order ASC, keyword ASC`,
    revisionId,
  ).map((row) => row.keyword);
}

/** Replaces one revision's keywords (revision rows are only written once). */
function replaceRevisionKeywords(
  revisionId: number,
  kind: SubscriptionKeywordKind,
  keywords: readonly string[],
): void {
  const table = REVISION_KEYWORD_TABLES[kind];
  const values = uniqueStrings(keywords);
  atomically(() => {
    run(`DELETE FROM ${table} WHERE revision_id = ?`, revisionId);
    values.forEach((keyword, index) => {
      run(
        `INSERT INTO ${table} (revision_id, keyword, sort_order) VALUES (?, ?, ?)`,
        revisionId,
        keyword,
        index,
      );
    });
  });
}

/**
 * Appends one rule history row. The snapshot is fully relational: scalars on
 * `subscription_revisions`, keywords in the include/exclude child tables.
 */
function insertSubscriptionRevision(
  subscriptionId: number,
  ruleVersion: number,
  input: Pick<SubscriptionInput, 'include' | 'exclude' | 'qualityPref' | 'startEpisode'>,
  createdAt: string,
): void {
  // One transaction: a snapshot row without its keywords would be unusable.
  atomically(() => {
    const inserted = run(
      `INSERT INTO subscription_revisions
         (subscription_id, rule_version, quality_pref, start_episode, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      subscriptionId,
      ruleVersion,
      input.qualityPref,
      input.startEpisode,
      createdAt,
    );
    replaceRevisionKeywords(inserted.lastInsertRowid, 'include', input.include);
    replaceRevisionKeywords(inserted.lastInsertRowid, 'exclude', input.exclude);
  });
}

/** Coverage gaps of one subscription (`[{season, episode}]`, ordered). */
export function subscriptionMissing(subscriptionId: number): EpisodeRef[] {
  return all<EpisodeRef>(
    `SELECT season, episode FROM subscription_missing
      WHERE subscription_id = ? ORDER BY season ASC, episode ASC`,
    subscriptionId,
  ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) }));
}

/** Replaces the subscription's missing rows. */
export function replaceSubscriptionMissing(
  subscriptionId: number,
  missing: readonly EpisodeRef[],
): void {
  const values = uniqueEpisodes(missing);
  atomically(() => {
    run('DELETE FROM subscription_missing WHERE subscription_id = ?', subscriptionId);
    for (const item of values) {
      run(
        'INSERT INTO subscription_missing (subscription_id, season, episode) VALUES (?, ?, ?)',
        subscriptionId,
        item.season,
        item.episode,
      );
    }
  });
}

/** Target episodes of a fallback subscription (`kind='fallback'`), ordered. */
export function subscriptionFallbackEpisodes(subscriptionId: number): EpisodeRef[] {
  return all<EpisodeRef>(
    `SELECT season, episode FROM subscription_fallback_episodes
      WHERE subscription_id = ? ORDER BY season ASC, episode ASC`,
    subscriptionId,
  ).map((row) => ({ season: Number(row.season), episode: Number(row.episode) }));
}

/** Replaces fallback targets. */
export function replaceSubscriptionFallbackEpisodes(
  subscriptionId: number,
  episodes: readonly EpisodeRef[],
): void {
  const values = uniqueEpisodes(episodes);
  atomically(() => {
    run('DELETE FROM subscription_fallback_episodes WHERE subscription_id = ?', subscriptionId);
    for (const item of values) {
      run(
        'INSERT INTO subscription_fallback_episodes (subscription_id, season, episode) VALUES (?, ?, ?)',
        subscriptionId,
        item.season,
        item.episode,
      );
    }
  });
}

/* --------------------------------------------------------------- mapping */

function parseQualityValue(raw: string | null): Quality | null {
  return QUALITIES.find((quality) => quality === raw) ?? null;
}

/** Typed `candidates.parsed_*` columns (migration 018). */
export interface CandidateParsedColumns {
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number | null;
}

/**
 * Rebuilds the public `candidates[].parsed` object from the typed columns; the
 * wire shape is unchanged from the old `parsed_json` snapshot.
 */
export function candidateParsed(row: CandidateParsedColumns): ParsedInfo {
  const rangeFrom = row.parsed_range_from === null ? null : Number(row.parsed_range_from);
  const rangeTo = row.parsed_range_to === null ? null : Number(row.parsed_range_to);
  return {
    season: row.parsed_season === null ? null : Number(row.parsed_season),
    episode: row.parsed_episode === null ? null : Number(row.parsed_episode),
    episodeRange:
      rangeFrom !== null && rangeTo !== null ? { from: rangeFrom, to: rangeTo } : null,
    quality: parseQualityValue(row.parsed_quality),
    collection: Number(row.parsed_collection ?? 0) === 1,
  };
}

function toDramaDto(
  row: DramaRow,
  aliases: string[],
  progress: DramaProgressDTO | null = null,
): WireDrama {
  return {
    id: row.id,
    title: row.title,
    year: row.year,
    aliases,
    totalEpisodes: row.total_episodes,
    airedEpisodes: row.aired_episodes,
    status: row.status,
    posterUrl: row.poster_url,
    notes: row.notes,
    progress,
    varietyFormat:
      row.variety_format === 'date' || row.variety_format === 'episode'
        ? row.variety_format
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface SubscriptionCursorFacts {
  backfillDone: boolean;
  backfillPages: number;
  initialCatchupRemaining: number;
}

/** Backfill/catch-up state shown by the detail page (absent row = no data yet). */
function subscriptionCursorFacts(subscriptionId: number): SubscriptionCursorFacts {
  // Cursor facts come from their owner; the DTO field names are unchanged.
  const state = cursorState(subscriptionId);
  return {
    backfillDone: state.backfillDone,
    backfillPages: state.backfillPages,
    initialCatchupRemaining: state.catchUpRemaining ?? 0,
  };
}

function toSubscriptionDto(row: SubscriptionRow): SubscriptionDTO {
  const cursor = subscriptionCursorFacts(row.id);
  return {
    id: row.id,
    dramaId: row.drama_id,
    sourceId: row.source_id,
    include: subscriptionKeywords(row.id, 'include'),
    exclude: subscriptionKeywords(row.id, 'exclude'),
    qualityPref: parseQualityValue(row.quality_pref),
    startEpisode: row.start_episode,
    scheduleIntervalSeconds: row.schedule_interval_seconds,
    timezone: row.timezone,
    enabled: row.enabled === 1,
    ruleVersion: row.rule_version,
    lastScanAt: row.last_scan_at,
    nextRunAt: row.next_run_at,
    missing: subscriptionMissing(row.id),
    backfillDone: cursor.backfillDone,
    backfillPages: cursor.backfillPages,
    initialCatchupRemaining: cursor.initialCatchupRemaining,
    allowSmallFiles: row.allow_small_files === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toCandidateDto(row: CandidateRow): CandidateDTO {
  return {
    id: row.id,
    dramaId: row.drama_id,
    subscriptionId: row.subscription_id,
    sourceId: row.source_id,
    messageKey: row.message_key,
    messageLink: row.message_link,
    rawText: row.raw_text,
    attachmentKey: row.attachment_key,
    attachmentName: row.attachment_name,
    quality: parseQualityValue(row.quality),
    sizeBytes: row.size_bytes,
    verdict: row.verdict as Verdict,
    reason: row.reason,
    reviewState: row.review_state,
    season: row.season_number,
    episode: row.episode_number,
    seasonNumber: row.season_number,
    episodeNumber: row.episode_number,
    airDate: row.air_date ?? null,
    part: row.part ?? null,
    parsed: candidateParsed(row),
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
  };
}

function toEpisodeDto(row: EpisodeRow): EpisodeDTO {
  const mediaFileId = row.media_file_id ?? null;
  return {
    id: row.id,
    dramaId: row.drama_id,
    season: row.season_number,
    episode: row.episode_number,
    title: row.title,
    airDate: row.air_date ?? null,
    part: row.part ?? null,
    hasMedia: mediaFileId !== null,
    mediaFileId,
  };
}

/* --------------------------------------------------------------- dramas */

function getDramaRow(id: number): DramaRow | undefined {
  return get<DramaRow>('SELECT * FROM dramas WHERE id = ?', id);
}

export function getDramaOrThrow(id: number): DramaDTO {
  const row = getDramaRow(id);
  if (!row) throw errors.notFound('剧集不存在');
  return toDramaDto(row, dramaAliases(row.id));
}

export function createDrama(input: DramaInput): DramaDTO {
  const now = nowIso();
  const result = transaction(() => {
    const inserted = run(
      `INSERT INTO dramas (title, year, total_episodes, status, poster_url, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.title,
      input.year,
      input.totalEpisodes,
      input.status,
      input.posterUrl,
      input.notes,
      now,
      now,
    );
    replaceDramaAliases(inserted.lastInsertRowid, input.aliases);
    return inserted;
  });
  const row = getDramaRow(result.lastInsertRowid);
  if (!row) throw errors.internal('创建剧集失败');
  recordEvent({
    category: 'catalog',
    refType: 'drama',
    refId: row.id,
    message: `已创建剧集「${row.title}」`,
  });
  return toDramaDto(row, dramaAliases(row.id));
}

export interface DramaListFilter {
  status?: string | null;
  q?: string | null;
}

/**
 * Total for the card progress bar: the configured episode count, or 1 for a
 * single-resource movie without one. NULL means "unknown" (no denominator).
 */
function resolveProgressTotal(row: DramaRow): number | null {
  if (typeof row.total_episodes === 'number' && row.total_episodes > 0) return row.total_episodes;
  if (row.media_type === 'movie') return 1;
  return null;
}

/** One aggregate query for every drama — avoids N+1 on the library grid. */
function archiveProgressByDrama(): Map<number, { have: number; latest: string | null }> {
  const rows = all<{ drama_id: number; have: number; latest: string | null }>(
    `SELECT drama_id, COUNT(DISTINCT episode_id) AS have, MAX(archived_at) AS latest
     FROM media_files
     GROUP BY drama_id`,
  );
  const byDrama = new Map<number, { have: number; latest: string | null }>();
  for (const row of rows) {
    byDrama.set(Number(row.drama_id), { have: Number(row.have), latest: row.latest ?? null });
  }
  return byDrama;
}

/**
 * Missing episodes of every drama with at least one enabled subscription.
 * Same accounting as `/api/home/summary` `missingTotal`: the number of
 * `subscription_missing` rows (fallbacks never carry coverage gaps).
 */
function missingByDrama(): Map<number, number> {
  // Filtering by kind keeps the totals primary-only even if a legacy fallback
  // row still holds JSON values.
  const rows = all<{ drama_id: number; n: number }>(
    `SELECT s.drama_id AS drama_id, COUNT(m.episode) AS n
       FROM subscriptions s
       JOIN subscription_missing m ON m.subscription_id = s.id
      WHERE s.enabled = 1 AND s.kind = 'primary'
      GROUP BY s.drama_id`,
  );
  const byDrama = new Map<number, number>();
  for (const row of rows) {
    byDrama.set(Number(row.drama_id), Number(row.n));
  }
  return byDrama;
}

export function listDramas(filter: DramaListFilter = {}): DramaDTO[] {
  const clauses: string[] = [];
  const params: (string | number | null)[] = [];
  if (filter.status) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.q) {
    clauses.push(
      `(title LIKE ? OR EXISTS (
         SELECT 1 FROM drama_aliases a WHERE a.drama_id = dramas.id AND a.alias LIKE ?
       ))`,
    );
    params.push(`%${filter.q}%`, `%${filter.q}%`);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  const rows = all<DramaRow>(
    `SELECT * FROM dramas${where} ORDER BY updated_at DESC, id DESC`,
    ...params,
  );
  const archived = archiveProgressByDrama();
  const missing = missingByDrama();
  const aliases = dramaAliasesByDrama(rows.map((row) => row.id));
  return rows.map((row) => {
    const aggregate = archived.get(row.id);
    return toDramaDto(
      row,
      aliases.get(row.id) ?? [],
      {
        have: aggregate?.have ?? 0,
        total: resolveProgressTotal(row),
        latestArchivedAt: aggregate?.latest ?? null,
        missing: missing.get(row.id) ?? 0,
      },
    );
  });
}

export function updateDrama(id: number, patch: DramaPatch): DramaDTO {
  getDramaOrThrow(id);
  const assignments: string[] = [];
  const params: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null): void => {
    assignments.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.title !== undefined) set('title', patch.title);
  if (patch.year !== undefined) set('year', patch.year);
  if (patch.totalEpisodes !== undefined) set('total_episodes', patch.totalEpisodes);
  if (patch.airedEpisodes !== undefined) set('aired_episodes', patch.airedEpisodes);
  if (patch.status !== undefined) set('status', patch.status);
  if (patch.posterUrl !== undefined) set('poster_url', patch.posterUrl);
  if (patch.notes !== undefined) set('notes', patch.notes);
  if (assignments.length === 0 && patch.aliases === undefined) return getDramaOrThrow(id);
  transaction(() => {
    set('updated_at', nowIso());
    params.push(id);
    run(`UPDATE dramas SET ${assignments.join(', ')} WHERE id = ?`, ...params);
    // Aliases live in `drama_aliases` only.
    if (patch.aliases !== undefined) replaceDramaAliases(id, patch.aliases);
  });
  // Changing total/aired episodes can auto-complete (or auto-revert) the drama.
  // Read-only paths never do this; PATCH is an explicit write path.
  if (patch.totalEpisodes !== undefined || patch.airedEpisodes !== undefined) {
    syncAiredCompletion(id);
  }
  const row = getDramaRow(id);
  if (!row) throw errors.internal('更新剧集失败');
  return toDramaDto(row, dramaAliases(id));
}

function countRows(sql: string, ...params: (string | number | null)[]): number {
  const row = get<{ total: number }>(sql, ...params);
  return row ? Number(row.total) : 0;
}

/** How many unremovable paths the delete summary keeps (event payload). */
const MAX_LEFTOVER_PATHS = 5;

export interface DeleteDramaOptions {
  /** Also unlink the archived bytes registered in `media_files` (default false). */
  deleteFiles?: boolean;
}

/** What one delete actually did; mirrored into the `已删除剧集` event. */
export interface DeleteDramaSummary {
  /** Registered `media_files` rows at delete time. */
  mediaFiles: number;
  /** `download_tasks` rows removed together with the drama. */
  deletedTasks: number;
  deleteFiles: boolean;
  /** First few registered paths that could not be removed (escape / I/O error). */
  leftovers: string[];
}

/**
 * Unlink one drama's archived files and prune the folders they emptied.
 *
 * Only paths registered in `media_files` are touched, each one must resolve
 * inside the media root, and a folder is pruned only by `rmdir` — a directory
 * that still holds anything simply fails and stays. The media root itself is
 * never removed: files living directly in it are unlinked in place. Skipped or
 * failed paths come back as `leftovers` instead of being guessed at.
 *
 * `resolvePathUnder` is a lexical guard, and media volumes routinely contain
 * symlinks to other disks, so both the file and every folder to prune are
 * resolved again with `realpath` and must still live under the real media root;
 * a link that leaves it is reported as a leftover and never followed.
 */
async function removeDramaMediaFiles(mediaPaths: string[]): Promise<string[]> {
  const mediaDir = path.resolve(getSettings().mediaDir);
  const realRoot = await realPathOr(mediaDir);
  const leftovers: string[] = [];
  const emptied = new Set<string>();
  for (const mediaPath of mediaPaths) {
    let absolute: string;
    try {
      absolute = resolvePathUnder(mediaDir, mediaPath);
    } catch {
      // Escape attempt: never delete outside the media volume.
      leftovers.push(mediaPath);
      continue;
    }
    const resolved = path.resolve(absolute);
    if (resolved === mediaDir) {
      leftovers.push(mediaPath);
      continue;
    }
    let real: string;
    try {
      real = await realpath(resolved);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Already gone is not a failure, but its folders may still be prunable.
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        collectParentDirs(resolved, mediaDir, emptied);
        continue;
      }
      leftovers.push(mediaPath);
      continue;
    }
    if (!isStrictlyInside(realRoot, real)) {
      // A symlink below the media root can still point outside of it.
      leftovers.push(mediaPath);
      continue;
    }
    try {
      await unlink(resolved);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Already gone (or replaced by a file: not our concern) is not a failure.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        leftovers.push(mediaPath);
        continue;
      }
    }
    collectParentDirs(resolved, mediaDir, emptied);
  }
  const prunable = new Set<string>();
  for (const dir of emptied) {
    let real: string;
    try {
      real = await realpath(dir);
    } catch {
      continue;
    }
    if (isStrictlyInside(realRoot, real)) prunable.add(real);
  }
  const deepestFirst = [...prunable].sort(
    (left, right) => right.split(path.sep).length - left.split(path.sep).length,
  );
  for (const dir of deepestFirst) {
    // `rmdir` succeeds only on an empty directory; a failure means the folder
    // still holds something this deletion must not touch.
    await rmdir(dir).catch(() => undefined);
  }
  return leftovers.slice(0, MAX_LEFTOVER_PATHS);
}

/** `realpath` with a lexical fallback; the media volume may not exist yet. */
async function realPathOr(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/** Strict containment: the root itself never counts as inside. */
function isStrictlyInside(root: string, candidate: string): boolean {
  if (candidate === root) return false;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

/** Lexical parent folders of `file`, up to (excluding) the media root. */
function collectParentDirs(file: string, mediaDir: string, into: Set<string>): void {
  for (let dir = path.dirname(file); path.resolve(dir) !== mediaDir; ) {
    into.add(dir);
    const parent = path.dirname(dir);
    // Stop at the filesystem root if a path ever resolves unexpectedly.
    if (parent === dir) break;
    dir = parent;
  }
}

/**
 * Delete a drama record together with its download records.
 *
 * Deleting never blocks: the old 「仍有媒体文件 / 下载任务」 409 guards are gone.
 *  - every `download_tasks` row of the drama is cancelled through the shared
 *    `cancelTask` contract first (queued / downloading / verifying), then all
 *    task rows are deleted; `task_attempts` / `archive_operations` cascade via
 *    FK and the `<downloadsDir>/task-<id>` staging dirs are cleaned best-effort;
 *  - archived media bytes stay untouched unless `deleteFiles` is true, so the
 *    default is a pure database delete;
 *  - all database changes commit first and the filesystem work runs after, so a
 *    rolled-back transaction can never leave bytes deleted for a live drama.
 */
export async function deleteDrama(
  id: number,
  options: DeleteDramaOptions = {},
): Promise<DeleteDramaSummary> {
  const deleteFiles = options.deleteFiles === true;
  getDramaOrThrow(id);
  const mediaPaths = all<{ path: string }>(
    'SELECT path FROM media_files WHERE drama_id = ?',
    id,
  ).map((row) => row.path);

  const taskIds = transaction(() => {
    const tasks = all<{ id: number; state: string }>(
      'SELECT id, state FROM download_tasks WHERE drama_id = ? ORDER BY id ASC',
      id,
    );
    for (const task of tasks) {
      // Same cancellable set as `DELETE /api/tasks/:id`; cancelTask clears the
      // worker lease so nothing writes the row we are about to remove.
      if (isTaskCancellable(task.state)) cancelTask(task.id);
    }
    if (tasks.length > 0) run('DELETE FROM download_tasks WHERE drama_id = ?', id);
    run('DELETE FROM dramas WHERE id = ?', id);
    return tasks.map((task) => task.id);
  });

  const downloadsDir = getSettings().downloadsDir;
  await Promise.all(
    taskIds.map((taskId) =>
      rm(path.join(downloadsDir, `task-${taskId}`), { recursive: true, force: true }).catch(
        () => undefined,
      ),
    ),
  );

  const leftovers = deleteFiles ? await removeDramaMediaFiles(mediaPaths) : [];
  recordEvent({
    category: 'catalog',
    refType: 'drama',
    refId: id,
    message: '已删除剧集',
    data: {
      mediaFiles: mediaPaths.length,
      deletedTasks: taskIds.length,
      deleteFiles,
      leftovers,
    },
  });
  return {
    mediaFiles: mediaPaths.length,
    deletedTasks: taskIds.length,
    deleteFiles,
    leftovers,
  };
}

/* -------------------------------------------------------- subscriptions */

function getSubscriptionRowByDrama(dramaId: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
    dramaId,
  );
}

function getSubscriptionRow(id: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>('SELECT * FROM subscriptions WHERE id = ?', id);
}

export function getSubscriptionForDrama(dramaId: number): SubscriptionDTO | null {
  const row = getSubscriptionRowByDrama(dramaId);
  return row ? toSubscriptionDto(row) : null;
}

function rulesSignature(row: SubscriptionRow | null): string | null {
  if (!row) return null;
  return JSON.stringify({
    include: subscriptionKeywords(row.id, 'include'),
    exclude: subscriptionKeywords(row.id, 'exclude'),
    qualityPref: row.quality_pref,
    startEpisode: row.start_episode,
  });
}

/**
 * Saves (upserts) the single subscription rule draft of a drama. Rules live in
 * `subscription_include` / `subscription_exclude` / `quality_pref` /
 * `start_episode`; every rule change bumps `rule_version` and appends a
 * `subscription_revisions` row.
 */
export function saveSubscription(dramaId: number, input: SubscriptionInput): SubscriptionDTO {
  const drama = getDramaRow(dramaId);
  if (!drama) throw errors.notFound('剧集不存在');
  const source = get<SourceRow>('SELECT id, channel_key, title FROM sources WHERE id = ?', input.sourceId);
  if (!source) throw errors.unprocessable('来源不存在，请先在来源页面添加并授权该频道');

  const existing = getSubscriptionRowByDrama(dramaId);
  const now = nowIso();
  const requestedSignature = JSON.stringify({
    include: input.include,
    exclude: input.exclude,
    qualityPref: input.qualityPref,
    startEpisode: input.startEpisode,
  });

  // Source switch to a channel that already has a per-episode fallback row
  // (migration 015): swap the two rows' roles in one transaction instead of
  // rewriting `source_id`, which would violate UNIQUE(drama_id, source_id).
  // Candidates and tasks stay attached to their original subscription row.
  if (existing && existing.source_id !== input.sourceId) {
    const promotedId = transaction(() => {
      // Re-read inside the transaction so a concurrent switch cannot corrupt
      // the pair (the loser sees a row that is no longer primary/fallback).
      const currentPrimary = getSubscriptionRow(existing.id);
      const target = get<SubscriptionRow>(
        'SELECT * FROM subscriptions WHERE drama_id = ? AND source_id = ?',
        dramaId,
        input.sourceId,
      );
      if (
        !currentPrimary ||
        currentPrimary.kind !== 'primary' ||
        !target ||
        target.kind !== 'fallback'
      ) {
        return null;
      }
      const rulesChanged = rulesSignature(target) !== requestedSignature;
      const ruleVersion = target.rule_version + (rulesChanged ? 1 : 0);
      run(
        `UPDATE subscriptions
            SET kind = 'fallback', enabled = 0, updated_at = ?
          WHERE id = ? AND kind = 'primary'`,
        now,
        currentPrimary.id,
      );
      replaceSubscriptionFallbackEpisodes(currentPrimary.id, []);
      const promoted = run(
        `UPDATE subscriptions
            SET kind = 'primary', source_id = ?,
                quality_pref = ?, start_episode = ?, schedule_interval_seconds = ?,
                timezone = ?, enabled = ?, rule_version = ?, allow_small_files = ?,
                auto_switch_probe_at = NULL, auto_switch_seen_max = 0,
                auto_switch_probe_outcome = NULL,
                updated_at = ?
          WHERE id = ? AND kind = 'fallback'`,
        input.sourceId,
        input.qualityPref,
        input.startEpisode,
        input.scheduleIntervalSeconds,
        input.timezone,
        input.enabled ? 1 : 0,
        ruleVersion,
        input.allowSmallFiles === undefined
          ? target.allow_small_files
          : input.allowSmallFiles
            ? 1
            : 0,
        now,
        target.id,
      );
      if (promoted.changes !== 1) {
        throw errors.internal('切换主订阅失败，请重试');
      }
      replaceSubscriptionKeywords(target.id, 'include', input.include);
      replaceSubscriptionKeywords(target.id, 'exclude', input.exclude);
      if (rulesChanged) {
        insertSubscriptionRevision(target.id, ruleVersion, input, now);
      }
      return target.id;
    });
    if (promotedId !== null) {
      const row = getSubscriptionRow(promotedId);
      if (!row) throw errors.internal('保存订阅规则失败');
      recordEvent({
        category: 'subscription',
        refType: 'subscription',
        refId: row.id,
        message: `已保存「${drama.title}」的订阅规则并切换主来源到「${source.title}」（版本 ${row.rule_version}）`,
      });
      return toSubscriptionDto(row);
    }
    // No fallback row to swap with: fall through to the regular source change.
  }

  let subscriptionId: number;
  if (existing) {
    const signatureBefore = rulesSignature(existing);
    const signatureAfter = JSON.stringify({
      include: input.include,
      exclude: input.exclude,
      qualityPref: input.qualityPref,
      startEpisode: input.startEpisode,
    });
    const rulesChanged = signatureBefore !== signatureAfter;
    const ruleVersion = existing.rule_version + (rulesChanged ? 1 : 0);
    run(
      `UPDATE subscriptions
       SET source_id = ?, quality_pref = ?,
           start_episode = ?, schedule_interval_seconds = ?, timezone = ?, enabled = ?,
           rule_version = ?, allow_small_files = ?, updated_at = ?
       WHERE id = ?`,
      input.sourceId,
      input.qualityPref,
      input.startEpisode,
      input.scheduleIntervalSeconds,
      input.timezone,
      input.enabled ? 1 : 0,
      ruleVersion,
      input.allowSmallFiles === undefined
        ? existing.allow_small_files
        : input.allowSmallFiles
          ? 1
          : 0,
      now,
      existing.id,
    );
    replaceSubscriptionKeywords(existing.id, 'include', input.include);
    replaceSubscriptionKeywords(existing.id, 'exclude', input.exclude);
    subscriptionId = existing.id;
    if (rulesChanged) {
      insertSubscriptionRevision(existing.id, ruleVersion, input, now);
    }
    if (existing.source_id !== input.sourceId) {
      // A source change invalidates the whole scan bookkeeping, and both halves
      // are owned by `./scan-plan.ts`: the auto-switch baseline restarts (the
      // new channel is the baseline again; `auto_switch_at/count` stay as
      // history), and the cursors — message positions of the *old* channel —
      // are dropped so the first sweep of the new channel starts over from the
      // head (its backfill position was never written, same as an automatic
      // source switch).
      resetForSourceChange(existing.id, { at: now });
      // Old candidates point at messages of another channel; keep human decisions,
      // drop machine verdicts so a new preview can rebuild them.
      run(
        `DELETE FROM candidates
         WHERE subscription_id = ? AND review_state IN ('auto', 'needs_review')`,
        existing.id,
      );
    }
  } else {
    const inserted = run(
      `INSERT INTO subscriptions (
         drama_id, source_id, quality_pref, start_episode,
         schedule_interval_seconds, timezone, enabled, rule_version,
         allow_small_files, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      dramaId,
      input.sourceId,
      input.qualityPref,
      input.startEpisode,
      input.scheduleIntervalSeconds,
      input.timezone,
      input.enabled ? 1 : 0,
      input.allowSmallFiles === true ? 1 : 0,
      now,
      now,
    );
    subscriptionId = inserted.lastInsertRowid;
    replaceSubscriptionKeywords(subscriptionId, 'include', input.include);
    replaceSubscriptionKeywords(subscriptionId, 'exclude', input.exclude);
    insertSubscriptionRevision(subscriptionId, 1, input, now);
  }

  const row = getSubscriptionRow(subscriptionId);
  if (!row) throw errors.internal('保存订阅规则失败');
  recordEvent({
    category: 'subscription',
    refType: 'subscription',
    refId: row.id,
    message: `已保存「${drama.title}」的订阅规则（版本 ${row.rule_version}）`,
  });
  return toSubscriptionDto(row);
}

/* ------------------------------------------------------------- preview */

function mapAdapterError(error: unknown): unknown {
  if (!isAdapterError(error)) return error;
  switch (error.code) {
    case 'not_connected':
    case 'unauthorized':
      return new AppError(409, 'not_connected', 'Telegram 尚未授权，请先在来源页面完成授权后重试');
    case 'flood_wait':
      return new AppError(
        429,
        'rate_limited',
        `Telegram 请求过于频繁，请 ${error.retryAfterSeconds ?? 60} 秒后重试`,
        { retryAfterSeconds: error.retryAfterSeconds ?? 60 },
      );
    case 'network':
      return new AppError(503, 'service_unavailable', '读取 Telegram 消息失败：网络不可用');
    case 'web_changed':
      return new AppError(503, 'service_unavailable', 'Telegram Web 适配待更新，暂时无法读取消息');
    default:
      return new AppError(503, 'service_unavailable', `读取 Telegram 消息失败：${error.message}`);
  }
}

interface CandidateWrite {
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  parsed: ParsedInfo;
  quality: Quality | null;
  sizeBytes: number | null;
  /** 实测分辨率/时长/编码（migration 032）；适配器没给就是 `null`。 */
  media: MediaMeta;
  attachmentKey: string;
  attachmentName: string | null;
  verdict: Verdict;
  reason: string;
  reviewState: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
}

function upsertCandidate(subscriptionId: number, sourceId: number, dramaId: number, write: CandidateWrite): void {
  const now = nowIso();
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

function listCandidatesBySubscription(subscriptionId: number): CandidateDTO[] {
  return all<CandidateRow>(
    'SELECT * FROM candidates WHERE subscription_id = ? ORDER BY id ASC',
    subscriptionId,
  ).map(toCandidateDto);
}

/**
 * Reads the subscription's source through the adapter (跨页 until end / cursor),
 * matches every message×attachment and upserts candidates. Never writes tasks.
 */
export async function previewCandidates(
  dramaId: number,
  options: PreviewOptions = {},
): Promise<PreviewResult> {
  const drama = getDramaRow(dramaId);
  if (!drama) throw errors.notFound('剧集不存在');
  const subscription = getSubscriptionRowByDrama(dramaId);
  if (!subscription) throw errors.conflict('该剧尚未保存订阅规则，请先保存规则再预览');
  const source = get<SourceRow>(
    'SELECT id, channel_key, title FROM sources WHERE id = ?',
    subscription.source_id,
  );
  if (!source) throw errors.conflict('订阅引用的来源不存在，请重新选择来源');

  // Same context as the scan that would run this subscription: media type,
  // global size floor and the season source are not preview-local choices.
  const context = matchContextFor({ drama, subscription });
  const adapter = getAdapter();
  const limit = Math.max(1, Math.min(100, options.limit ?? DEFAULT_PAGE_LIMIT));
  const maxPages = Math.max(1, options.maxPages ?? MAX_PREVIEW_PAGES);

  let cursor = options.cursor ?? null;
  let pages = 0;
  let messageCount = 0;
  let buildFingerprint: string | null = null;
  const seenCursors = new Set<string>();

  for (;;) {
    if (pages >= maxPages) break;
    let page: ScanPage;
    try {
      page = await adapter.scan({ channelKey: source.channel_key, cursor, limit });
    } catch (error) {
      throw mapAdapterError(error);
    }
    pages += 1;
    messageCount += page.messages.length;
    if (page.buildFingerprint) buildFingerprint = page.buildFingerprint;

    const writes: CandidateWrite[] = [];
    for (const message of page.messages) {
      // Real adapters may omit `link`; keep a stable reference to the source message.
      const messageLink =
        message.link ?? `https://t.me/${source.channel_key}/${message.messageKey}`;
      for (const attachment of message.attachments) {
        const decision = matchMessage(
          context,
          {
            messageKey: message.messageKey,
            link: message.link,
            text: message.text,
            attachments: message.attachments,
          },
          attachment,
        );
        writes.push({
          messageKey: message.messageKey,
          messageLink,
          rawText: message.text,
          parsed: decision.parsed,
          quality: decision.quality,
          sizeBytes: attachment.sizeBytes,
          media: mediaMetaOf(attachment),
          attachmentKey: attachment.attachmentKey,
          attachmentName: attachment.fileName,
          verdict: decision.verdict,
          reason: decision.reason,
          reviewState: decision.verdict === 'needs_review' ? 'needs_review' : 'auto',
          seasonNumber: decision.seasonNumber,
          episodeNumber: decision.episodeNumber,
        });
      }
    }
    if (writes.length > 0) {
      transaction(() => {
        for (const write of writes) {
          upsertCandidate(subscription.id, source.id, drama.id, write);
        }
      });
    }

    cursor = page.nextCursor;
    if (page.end || cursor === null) break;
    if (seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
  }

  const candidates = listCandidatesBySubscription(subscription.id);
  recordEvent({
    category: 'catalog',
    refType: 'drama',
    refId: drama.id,
    message: `预演完成：「${drama.title}」扫描 ${messageCount} 条消息，共 ${candidates.length} 条候选`,
    data: { pages, messages: messageCount },
  });
  return {
    candidates,
    scanned: { pages, messages: messageCount, cursor },
    buildFingerprint,
  };
}

/* ----------------------------------------------------------- candidates */

export function listCandidates(
  dramaId: number,
  reviewState?: string | null,
  verdict?: string | null,
): CandidateDTO[] {
  getDramaOrThrow(dramaId);
  const conditions: string[] = [];
  const params: (string | number)[] = [dramaId];
  if (reviewState) {
    conditions.push('review_state = ?');
    params.push(reviewState);
  }
  if (verdict) {
    conditions.push('verdict = ?');
    params.push(verdict);
  }
  const where = conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : '';
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates WHERE drama_id = ?${where} ORDER BY id ASC`,
    ...params,
  );
  return rows.map(toCandidateDto);
}

function getCandidateRow(id: number): CandidateRow {
  const row = get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', id);
  if (!row) throw errors.notFound('候选不存在或已被清理');
  return row;
}

export function ensureEpisode(
  dramaId: number,
  season: number,
  episode: number,
  title: string | null = null,
  airDate: string | null = null,
  part: number | null = null,
): number {
  run(
    'INSERT INTO seasons (drama_id, number) VALUES (?, ?) ON CONFLICT(drama_id, number) DO NOTHING',
    dramaId,
    season,
  );
  run(
    `INSERT INTO episodes (drama_id, season_number, episode_number, title, air_date, part)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(drama_id, season_number, episode_number) DO UPDATE SET
       air_date = COALESCE(episodes.air_date, excluded.air_date),
       part = COALESCE(episodes.part, excluded.part)`,
    dramaId,
    season,
    episode,
    title,
    airDate,
    part,
  );
  const row = get<{ id: number }>(
    'SELECT id FROM episodes WHERE drama_id = ? AND season_number = ? AND episode_number = ?',
    dramaId,
    season,
    episode,
  );
  if (!row) throw errors.internal('创建集数记录失败');
  return Number(row.id);
}

function getEpisodeRow(id: number): EpisodeRow {
  const row = get<EpisodeRow>(
    `SELECT e.*, (
       SELECT m.id FROM media_files m WHERE m.episode_id = e.id ORDER BY m.id ASC LIMIT 1
     ) AS media_file_id
     FROM episodes e WHERE e.id = ?`,
    id,
  );
  if (!row) throw errors.internal('读取集数记录失败');
  return row;
}

export interface ConfirmInput {
  season: number | null;
  /** 期号/集号; may be omitted for a date-named candidate. */
  episode?: number | null;
  /** Date identity override; defaults to the candidate's own `air_date`. */
  airDate?: string | null;
  /** 上/下 part override; defaults to the candidate's own `part`. */
  part?: number | null;
  reviewState?: 'confirmed';
}

/**
 * Confirms the human season/episode mapping and idempotently creates the episode row.
 * Date-named variety candidates may be confirmed with just `airDate`/`part` (or
 * nothing, read from the candidate): their identity is the synthetic date key.
 */
export function confirmCandidate(candidateId: number, input: ConfirmInput): ConfirmResult {
  const candidate = getCandidateRow(candidateId);
  // Date identity is variety-only: a stray `air_date` on a tv/movie candidate
  // (legacy rows) must not turn a normal episode confirmation into a date key.
  const dramaMediaType = getDramaRow(candidate.drama_id)?.media_type ?? null;
  const requestedAirDate =
    dramaMediaType === 'variety'
      ? input.airDate !== undefined
        ? input.airDate
        : (candidate.air_date ?? null)
      : null;
  const season = input.season ?? candidate.season_number ?? 1;
  let episode: number;
  let airDate: string | null = null;
  let part: number | null = null;
  let dateLabel: string | null = null;
  if (requestedAirDate !== null) {
    const normalized = parseAirDate(requestedAirDate);
    if (normalized === null) throw errors.badRequest('日期格式必须是 YYYY-MM-DD');
    airDate = normalized;
    part = input.part !== undefined ? input.part : (candidate.part ?? null);
    if (part !== null && part !== 1 && part !== 2) {
      throw errors.badRequest('上/下部分只能是 1（上）或 2（下）');
    }
    episode = dateEpisodeKey(airDate, part);
    dateLabel = part === 1 ? `${airDate} 上` : part === 2 ? `${airDate} 下` : airDate;
  } else {
    if (input.episode === undefined || input.episode === null) {
      throw errors.badRequest('集号不能为空');
    }
    episode = input.episode;
  }
  if (!Number.isInteger(season) || season < 1 || season > 99) {
    throw errors.badRequest('季号必须是 1–99 的整数');
  }
  if (!Number.isInteger(episode) || episode < 1 || (dateLabel === null && episode > 9999)) {
    throw errors.badRequest('集号必须是 1–9999 的整数');
  }
  if (dateLabel !== null && season !== 1) {
    throw errors.badRequest('日期型综艺的季号固定为 1');
  }

  const episodeId = transaction(() => {
    const id = ensureEpisode(candidate.drama_id, season, episode, null, airDate, part);
    run(
      `UPDATE candidates
       SET season_number = ?, episode_number = ?, air_date = ?, part = ?,
           review_state = 'confirmed', updated_at = ?
       WHERE id = ?`,
      season,
      episode,
      airDate,
      part,
      nowIso(),
      candidate.id,
    );
    // A human-confirmed date candidate is first-hand evidence that this variety
    // drama is date-named. Record it in the same transaction so coverage never
    // has to guess from the synthetic key alone; the CAS keeps an already
    // decided `'episode'` format intact (mixed state stays with the existing
    // logic in `scan-run`). Non-date confirmations leave the column alone.
    if (dateLabel !== null) {
      run(
        `UPDATE dramas SET variety_format = 'date', updated_at = ?
          WHERE id = ? AND variety_format IS NULL`,
        nowIso(),
        candidate.drama_id,
      );
    }
    return id;
  });

  recordEvent({
    category: 'catalog',
    refType: 'candidate',
    refId: candidate.id,
    message:
      dateLabel !== null
        ? `候选已确认：${dateLabel} 期`
        : `候选已确认：第 ${season} 季第 ${episode} 集`,
  });
  return {
    candidate: toCandidateDto(getCandidateRow(candidate.id)),
    episode: toEpisodeDto(getEpisodeRow(episodeId)),
  };
}

/** Human rejection: keeps the machine reason traceable and marks the candidate rejected. */
export function rejectCandidate(candidateId: number, reason: string | null): CandidateDTO {
  const candidate = getCandidateRow(candidateId);
  const trimmed = (reason ?? '').trim();
  const humanReason = trimmed === '' ? '人工排除（未填写原因）' : `人工排除：${trimmed}`;
  run(
    `UPDATE candidates SET review_state = 'rejected', reason = ?, updated_at = ? WHERE id = ?`,
    humanReason,
    nowIso(),
    candidate.id,
  );
  recordEvent({
    category: 'catalog',
    refType: 'candidate',
    refId: candidate.id,
    message: `候选已排除：${trimmed === '' ? '未填写原因' : trimmed}`,
  });
  return toCandidateDto(getCandidateRow(candidate.id));
}

/* ------------------------------------------------------------- episodes */

export function listEpisodes(dramaId: number): EpisodeDTO[] {
  getDramaOrThrow(dramaId);
  const rows = all<EpisodeRow>(
    `SELECT e.*, (
       SELECT m.id FROM media_files m WHERE m.episode_id = e.id ORDER BY m.id ASC LIMIT 1
     ) AS media_file_id
     FROM episodes e
     WHERE e.drama_id = ?
     ORDER BY e.season_number ASC, e.episode_number ASC`,
    dramaId,
  );
  return rows.map(toEpisodeDto);
}

function seasonSummaries(dramaId: number, episodes: EpisodeDTO[]): SeasonSummary[] {
  const counts = new Map<number, number>();
  for (const row of all<{ number: number }>(
    'SELECT number FROM seasons WHERE drama_id = ? ORDER BY number ASC',
    dramaId,
  )) {
    counts.set(Number(row.number), 0);
  }
  for (const episode of episodes) {
    counts.set(episode.season, (counts.get(episode.season) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([number, episodeCount]) => ({ number, episodeCount }))
    .sort((left, right) => left.number - right.number);
}

/* ------------------------------------------------------------- coverage */

export function computeDramaCoverage(dramaId: number, season?: number | null): CoverageDTO {
  const drama = getDramaRow(dramaId);
  if (!drama) throw errors.notFound('剧集不存在');
  // Read-only: `coverageFor` derives the boundary (auto-completed display
  // included) without persisting status or writing events (Lead rule v2, point 3).
  return coverageFor(dramaId, season);
}

export type CoverageHintCode = 'total_episodes_unknown' | 'no_episode_records' | 'ok';

/**
 * Actionable feedback for the "重算缺集" button. `coverage` semantics are
 * unchanged (the contract forbids inventing gaps when `total_episodes` is NULL);
 * the hint explains *why* an empty result happened, the aired boundary and how
 * many episodes are still upcoming (unaired, never queued as tasks).
 */
export interface CoverageHint {
  code: CoverageHintCode;
  message: string;
  suggestion?: string;
  /** Episodes beyond the aired boundary (unaired) — never turned into tasks. */
  upcomingCount?: number;
  /** Aired boundary used by this calculation (`0` = nothing aired yet). */
  knownAiredEpisode?: number;
  /** manual / completed / auto_completed / observed / cross_observed. */
  airedBoundarySource?: string;
  /** Cross-source observed max (additive; only meaningful for cross_observed). */
  crossObservedMaxEpisode?: number;
}

export interface CoverageRecomputeResult {
  coverage: CoverageDTO;
  hint: CoverageHint;
}

const SET_TOTAL_EPISODES_SUGGESTION = '在剧集详情页点「编辑剧集」，填写总集数（如 24）后再次重算缺集';

function upcomingHintSuffix(coverage: CoverageDTO): string {
  if (coverage.upcomingCount === 0) return '';
  const boundary = coverage.knownAiredEpisode;
  return `；第 ${boundary + 1}–${coverage.total} 集尚未播出，暂不计入缺集（${coverage.upcomingCount} 集）`;
}

/** Additive note when another source is ahead of the subscribed one. */
function crossSourceHintSuffix(coverage: CoverageDTO): string {
  if (coverage.airedBoundarySource !== 'cross_observed') return '';
  return `（其它来源已到第 ${coverage.crossObservedMaxEpisode} 集）`;
}

function buildCoverageHint(drama: DramaRow, coverage: CoverageDTO): CoverageHint {
  const boundaryFields = {
    knownAiredEpisode: coverage.knownAiredEpisode,
    airedBoundarySource: coverage.airedBoundarySource,
    crossObservedMaxEpisode: coverage.crossObservedMaxEpisode,
  };
  const crossSuffix = crossSourceHintSuffix(coverage);
  // Date-named variety has no total-episode denominator; report 期 counts.
  if (coverage.mode === 'date') {
    return {
      code: 'ok',
      message: `缺期计算完成：已入库 ${coverage.have} 期，已知 ${coverage.observedDates.length} 期，缺 ${coverage.missingTotal} 期`,
      ...(coverage.downloadableMissingCount > 0
        ? { suggestion: `其中 ${coverage.downloadableMissingCount} 期已有可下载资源` }
        : {}),
      ...boundaryFields,
    };
  }
  if (drama.total_episodes === null) {
    const episodeCount = countRows(
      'SELECT COUNT(*) AS total FROM episodes WHERE drama_id = ?',
      drama.id,
    );
    if (episodeCount === 0) {
      return {
        code: 'no_episode_records',
        message:
          '未设置总集数，且目前还没有任何集数记录，无法判断缺哪几集；请先填写总集数（如 24）后再重算' +
          crossSuffix,
        suggestion: SET_TOTAL_EPISODES_SUGGESTION,
        ...boundaryFields,
      };
    }
    const airedSuffix =
      coverage.knownAiredEpisode > 0
        ? `已播到第 ${coverage.knownAiredEpisode} 集，其中已知缺 ${coverage.airedMissingCount} 集`
        : '尚未观察到已播出集数';
    return {
      code: 'total_episodes_unknown',
      message: `未设置总集数，按现有规则不会推断未播集数（${airedSuffix}，已入库 ${coverage.have} 集）；请先填写总集数（如 24）后再重算${crossSuffix}`,
      suggestion: SET_TOTAL_EPISODES_SUGGESTION,
      ...boundaryFields,
    };
  }
  return {
    code: 'ok',
    message:
      `缺集计算完成：总集数 ${coverage.total}，已播到第 ${coverage.knownAiredEpisode} 集，` +
      `已入库 ${coverage.have} 集，缺 ${coverage.missingTotal} 集${upcomingHintSuffix(coverage)}${crossSuffix}`,
    ...(coverage.upcomingCount > 0
      ? { suggestion: `自动补集只处理已播出的集；未播出的 ${coverage.upcomingCount} 集会等更新后再补` }
      : {}),
    upcomingCount: coverage.upcomingCount,
    ...boundaryFields,
  };
}

/** Recomputes missing episodes, persists them to `subscription_missing`. */
export function recomputeCoverage(dramaId: number, season?: number | null): CoverageRecomputeResult {
  if (!getDramaRow(dramaId)) throw errors.notFound('剧集不存在');
  const subscription = getSubscriptionRowByDrama(dramaId);
  if (!subscription) throw errors.conflict('该剧尚未保存订阅规则，无法计算缺集');
  // Write path: may persist `status='completed'` when the auto-completion rule fires.
  syncAiredCompletion(dramaId);
  const drama = getDramaRow(dramaId);
  if (!drama) throw errors.notFound('剧集不存在');
  // The sync above persisted the decision; `coverageFor` now derives the same
  // boundary from the stored row (one assembly path for every caller).
  const coverage = coverageFor(dramaId, season);
  replaceSubscriptionMissing(subscription.id, coverage.missingEpisodes);
  const hint = buildCoverageHint(drama, coverage);
  recordEvent({
    category: 'catalog',
    refType: 'subscription',
    refId: subscription.id,
    message: `缺集已重算：已有 ${coverage.have} 集，缺 ${coverage.missingTotal} 集（已播到第 ${coverage.knownAiredEpisode} 集，未播出 ${coverage.upcomingCount} 集）`,
    data: {
      total: coverage.total,
      totalKnown: coverage.totalKnown,
      hint: hint.code,
      knownAiredEpisode: coverage.knownAiredEpisode,
      airedBoundarySource: coverage.airedBoundarySource,
      upcomingCount: coverage.upcomingCount,
    },
  });
  return { coverage, hint };
}

/* --------------------------------------------------------------- detail */

export function getDramaDetail(dramaId: number): DramaDetail {
  const row = getDramaRow(dramaId);
  if (!row) throw errors.notFound('剧集不存在');
  // Read path: derive (not persist) the auto-completed status so the UI shows
  // "已完结" as soon as the boundary is reached. No DB writes/events here.
  const boundary = deriveAiredBoundary(dramaId);
  const drama = toDramaDto(row, dramaAliases(row.id));
  if (boundary.boundary.source === 'auto_completed' && drama.status === 'watching') {
    drama.status = 'completed';
  }
  const episodes = listEpisodes(dramaId);
  const subscription = getSubscriptionRowByDrama(dramaId);
  return {
    drama,
    seasons: seasonSummaries(dramaId, episodes),
    episodes,
    subscription: subscription ? toSubscriptionDto(subscription) : null,
    candidates: listCandidatesBySubscription(subscription?.id ?? -1),
    coverage: coverageFor(dramaId),
  };
}

export { DEFAULT_SCHEDULE_INTERVAL_SECONDS };
