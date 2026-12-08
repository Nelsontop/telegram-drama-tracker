/**
 * VS03 catalog domain: dramas, subscriptions (rule drafts), candidate preview and
 * human correction. All SQL for the VS03 slice lives here; routes stay thin.
 *
 * Contract: docs/implementation/api-contract.md §4.
 * Preview never creates download tasks — it only upserts `candidates`.
 */

import { realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { all, get, getDb, run, transaction } from '../db/index.ts';
import { getAdapter } from '../runtime.ts';
import { isAdapterError, type ScanPage } from '../adapters/types.ts';
import { AppError, errors } from '../lib/errors.ts';
import { resolvePathUnder } from '../lib/media.ts';
import { nowIso } from '../lib/util.ts';
import { recordEvent } from '../events.ts';
import { getSettings } from './settings.ts';
import { cancelTask, discardTask, isTaskCancellable } from './task-queue.ts';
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
  coverageFacts,
  coverageFor,
  dateEpisodeKey,
  syncAiredCompletion,
  type CoverageDTO,
} from './coverage.ts';
import { cursorState, resetForSourceChange } from './scan-plan.ts';
import { primarySubscriptionOf, progressOf, refreshProgress } from './drama-progress.ts';
import type {
  CandidateRow,
  DramaRow,
  EpisodeRow as CanonicalEpisodeRow,
} from './download.ts';
import {
  fallbackTargets,
  savePrimarySubscription,
  subscriptionKeywords as subscriptionKeywordsOf,
  type SubscriptionKeywordKind,
  type SubscriptionRow,
} from './subscriptions.ts';
import { mediaMetaOf, type MediaMeta } from './resolution.ts';
import type {
  WireCandidate,
  WireDrama,
  WireDramaProgress,
  WireSubscription,
} from '../../../shared/wire.ts';

export const DRAMA_STATUSES = ['watching', 'completed', 'paused', 'dropped', 'planned'] as const;
export type DramaStatus = (typeof DRAMA_STATUSES)[number];

export const CANDIDATE_REVIEW_STATES = ['auto', 'needs_review', 'confirmed', 'rejected'] as const;
export type CandidateReviewState = (typeof CANDIDATE_REVIEW_STATES)[number];

const DEFAULT_SCHEDULE_INTERVAL_SECONDS = 3600;
const MAX_PREVIEW_PAGES = 50;
const DEFAULT_PAGE_LIMIT = 20;

/* ------------------------------------------------------------------ rows */
/*
 * Row shapes are owned by the reader that first learned about the columns
 * (`download.ts`). Drama reads below are `SELECT *`, and the canonical `DramaRow`
 * now declares `aired_episodes` (task-21) and `variety_format` (migration 025)
 * itself, so this module no longer carries a delta type for them.
 *
 * The episode reads below are `e.*` **plus** a correlated `media_file_id`
 * sub-select. That alias is a projection this module computes — no migration adds
 * such a column to `episodes` — so it is named as a projection instead of being
 * glued onto the canonical row (`SELECT *` readers must stay truthful).
 *
 * `SubscriptionRow` is imported from the subscription owner (`subscriptions.ts`,
 * S9b.2) instead of being restated here.
 */

/** `episodes` row + the `media_file_id` alias this module's SELECTs compute. */
interface EpisodeWithMediaFile extends CanonicalEpisodeRow {
  media_file_id: number | null;
}


/**
 * The three `sources` columns the two lookups in this module select (id /
 * channel key / title). `download.SourceRow` is the full row; these queries do
 * not read it, so naming the narrow shape here keeps the type honest.
 */
interface SourceLookupRow {
  id: number;
  channel_key: string;
  title: string;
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

/**
 * Wire shape of a subscription. Declared once in `shared/wire.ts` so the web
 * client and `toSubscriptionDto` cannot drift; kept under the historical name
 * for existing importers.
 */
export type SubscriptionDTO = WireSubscription & {
  /**
   * The server side narrows one field: the row's `quality_pref` is parsed into
   * the quality vocabulary (`parseQualityValue`), so consumers here see
   * `Quality | null`. The web cannot know that union, so `shared/wire.ts` keeps
   * the wider `string | null`; the key set is identical either way.
   */
  qualityPref: Quality | null;
};

/**
 * Wire shape of a candidate. Declared once in `shared/wire.ts`: every endpoint
 * that returns a candidate (drama detail/list/preview, task detail) serialises
 * it through `candidateDto`, so no caller can send a narrower row.
 */
export type CandidateDTO = WireCandidate;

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
  /**
   * One *page* of the drama's candidates — empty unless the caller asked for the
   * list (`?include=candidates`), and never larger than `CANDIDATE_PAGE_MAX`.
   */
  candidates: CandidateDTO[];
  /** Matching candidates in total, ignoring the page (0 without the include). */
  candidatesTotal: number;
  /** `offset + candidates.length < candidatesTotal` (false without the include). */
  candidatesTruncated: boolean;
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

/**
 * Include/exclude keywords of one subscription, in stored order.
 *
 * Forwarder: `subscription_include`/`_exclude` belong to `./subscriptions.ts`
 * (S2c — the same module that gates `rule_version` on them). It stays exported
 * because `scheduler.ts` and the fixture API read it from here.
 */
export function subscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
): string[] {
  return subscriptionKeywordsOf(subscriptionId, kind);
}

/** Replaces the subscription's include/exclude rows (forwarder, see above). */
export function replaceSubscriptionKeywords(
  subscriptionId: number,
  kind: SubscriptionKeywordKind,
  keywords: string[],
): void {
  subscriptionKeywordsOf(subscriptionId, kind, keywords);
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

/**
 * Target episodes of a fallback subscription (`kind='fallback'`), ordered.
 *
 * Forwarder to `subscriptions.fallbackTargets()` (S2c). The shape stays
 * `{ season, episode }[]` because `scheduler`/`queueing` read it from here.
 */
export function subscriptionFallbackEpisodes(subscriptionId: number): EpisodeRef[] {
  return fallbackTargets(subscriptionId);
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

/**
 * The columns `candidateDto` reads, i.e. the row shape a candidate *read*
 * needs. `candidates` is a wide table (it carries `raw_text`, `reason`,
 * `message_link` and four measurement columns no endpoint serialises), so the
 * list reads below name this projection instead of `SELECT *`.
 *
 * `CandidateRow` is assignable to it, which keeps `candidateDto` usable on a
 * whole row (task detail, preview, confirm/reject) without a second serialiser.
 */
export type CandidateDtoRow = Pick<
  CandidateRow,
  | 'id'
  | 'drama_id'
  | 'subscription_id'
  | 'source_id'
  | 'message_key'
  | 'message_link'
  | 'raw_text'
  | 'attachment_key'
  | 'attachment_name'
  | 'quality'
  | 'size_bytes'
  | 'verdict'
  | 'reason'
  | 'review_state'
  | 'season_number'
  | 'episode_number'
  | 'air_date'
  | 'part'
  | 'parsed_season'
  | 'parsed_episode'
  | 'parsed_range_from'
  | 'parsed_range_to'
  | 'parsed_quality'
  | 'parsed_collection'
  | 'first_seen_at'
  | 'updated_at'
>;

/** `CandidateDtoRow` as a SQL projection (one list, so it cannot drift). */
const CANDIDATE_DTO_COLUMNS = `id, drama_id, subscription_id, source_id, message_key,
  message_link, raw_text, attachment_key, attachment_name, quality, size_bytes, verdict,
  reason, review_state, season_number, episode_number, air_date, part, parsed_season,
  parsed_episode, parsed_range_from, parsed_range_to, parsed_quality, parsed_collection,
  first_seen_at, updated_at`;

/**
 * The single candidate serialiser. All endpoints that expose a candidate go
 * through this function (the task routes used to build a narrower copy).
 */
export function candidateDto(row: CandidateDtoRow): CandidateDTO {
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

function toEpisodeDto(row: EpisodeWithMediaFile): EpisodeDTO {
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
  // One batched progress read for the whole grid (`drama-progress.ts` owns both the
  // media aggregate and the persisted gap projection). The library card keeps
  // its historical reading: `availability: 'all'` counts every media row,
  // including the ones reconciliation flagged `missing`.
  const progress = progressOf(
    rows.map((row) => row.id),
    { availability: 'all' },
  );
  const aliases = dramaAliasesByDrama(rows.map((row) => row.id));
  return rows.map((row) => {
    const entry = progress.get(row.id);
    return toDramaDto(row, aliases.get(row.id) ?? [], {
      have: entry?.have ?? 0,
      total: entry?.total ?? null,
      latestArchivedAt: entry?.latest ?? null,
      missing: entry?.missing ?? 0,
    });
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
 *    `cancelTask` contract first (queued / downloading / verifying), then the
 *    rows are discarded through `task-queue.discardTask`: `task_attempts` /
 *    `archive_operations` cascade via FK, `media_files.task_id` detaches, and the
 *    `<downloadsDir>/task-<id>` staging dirs are removed best-effort;
 *  - archived media bytes stay untouched unless `deleteFiles` is true, so the
 *    default is a pure database delete; that filesystem work still runs after the
 *    commit;
 *  - the task discard, however, runs **inside** this function's transaction
 *    (`discardTask` reuses it), so its staging removal cannot roll back with the
 *    rows: a rolled-back delete restores every task row but leaves their staging
 *    directories gone. API and database results are unchanged; the cost is that
 *    such a (rolled-back) task retries without its staged bytes and downloads
 *    once more. The previous order — commit first, then delete directories — had
 *    the mirror-image window (a crash left orphan directories instead); filesystem
 *    work cannot join the transaction, so one side of it has to be picked.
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
    // A drama deletion owns its rows and therefore does not ask the user gate:
    // `discardTask` deletes the row (attempts/operations cascade, media detaches)
    // and drops the staging directory, all inside this transaction.
    for (const task of tasks) discardTask({ taskId: task.id, reason: 'drama_delete' });
    run('DELETE FROM dramas WHERE id = ?', id);
    return tasks.map((task) => task.id);
  });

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
  return primarySubscriptionOf(dramaId) ?? undefined;
}

function getSubscriptionRow(id: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>('SELECT * FROM subscriptions WHERE id = ?', id);
}

export function getSubscriptionForDrama(dramaId: number): SubscriptionDTO | null {
  const row = getSubscriptionRowByDrama(dramaId);
  return row ? toSubscriptionDto(row) : null;
}

/**
 * Saves (upserts) the single subscription rule draft of a drama.
 *
 * The row itself — create, update, the primary↔fallback role swap, `kind`,
 * `rule_version` and the size-floor bypass — belongs to `./subscriptions.ts`
 * (one owner for one table). What stays here is the catalog half: the rule
 * snapshot (`subscription_revisions`, appended inside the same transaction so a
 * version and its snapshot can never disagree), the source-change follow-ups
 * that are *not* subscription columns (cursor reset via `scan-plan`, machine
 * candidate verdicts) and the event.
 */
export function saveSubscription(dramaId: number, input: SubscriptionInput): SubscriptionDTO {
  const drama = getDramaRow(dramaId);
  if (!drama) throw errors.notFound('剧集不存在');
  const source = get<SourceLookupRow>('SELECT id, channel_key, title FROM sources WHERE id = ?', input.sourceId);
  if (!source) throw errors.unprocessable('来源不存在，请先在来源页面添加并授权该频道');

  const existing = getSubscriptionRowByDrama(dramaId);
  const now = nowIso();

  const saved = atomically(() => {
    const result = savePrimarySubscription({
      dramaId,
      sourceId: input.sourceId,
      include: input.include,
      exclude: input.exclude,
      qualityPref: input.qualityPref,
      startEpisode: input.startEpisode,
      scheduleIntervalSeconds: input.scheduleIntervalSeconds,
      timezone: input.timezone,
      enabled: input.enabled,
      ...(input.allowSmallFiles === undefined ? {} : { allowSmallFiles: input.allowSmallFiles }),
      at: now,
    });
    // The snapshot of a new version is written by the same transaction that
    // moved `rule_version` (the swap path used to need this too).
    if (result.rulesChanged) {
      insertSubscriptionRevision(result.subscriptionId, result.ruleVersion, input, now);
    }
    return result;
  });

  if (!saved.swapped && existing && existing.source_id !== input.sourceId) {
    // A source change invalidates the whole scan bookkeeping: the auto-switch
    // baseline restarts (the new channel is the baseline again;
    // `auto_switch_at/count` stay as history — `savePrimarySubscription` already
    // reset the ledger), and the cursors — message positions of the *old*
    // channel — are dropped so the first sweep of the new channel starts over
    // from the head. Both halves are owned by `./scan-plan.ts`.
    resetForSourceChange(existing.id, { at: now });
    // Old candidates point at messages of another channel; keep human decisions,
    // drop machine verdicts so a new preview can rebuild them.
    run(
      `DELETE FROM candidates
       WHERE subscription_id = ? AND review_state IN ('auto', 'needs_review')`,
      existing.id,
    );
  }

  const row = getSubscriptionRow(saved.subscriptionId);
  if (!row) throw errors.internal('保存订阅规则失败');
  recordEvent({
    category: 'subscription',
    refType: 'subscription',
    refId: row.id,
    message: saved.swapped
      ? `已保存「${drama.title}」的订阅规则并切换主来源到「${source.title}」（版本 ${row.rule_version}）`
      : `已保存「${drama.title}」的订阅规则（版本 ${row.rule_version}）`,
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
  return all<CandidateDtoRow>(
    `SELECT ${CANDIDATE_DTO_COLUMNS} FROM candidates WHERE subscription_id = ? ORDER BY id ASC`,
    subscriptionId,
  ).map(candidateDto);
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
  const source = get<SourceLookupRow>(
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

/**
 * 404 gate of the candidate list. The list used to call `getDramaOrThrow`,
 * which read the whole drama row *and* its aliases only to throw the DTO away;
 * an existence probe answers the same 404 with one primary-key lookup.
 */
function assertDramaExists(dramaId: number): void {
  const row = get<{ id: number }>('SELECT id FROM dramas WHERE id = ?', dramaId);
  if (!row) throw errors.notFound('剧集不存在');
}

/**
 * The WHERE fragment both candidate statements share, so a page and its `total`
 * can never disagree about which rows they describe.
 */
function candidateFilter(
  dramaId: number,
  reviewState?: string | null,
  verdict?: string | null,
): { where: string; params: (string | number)[] } {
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
  return { where: conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : '', params };
}

/**
 * Every matching candidate, unpaged.
 *
 * Kept as the full read for internal callers and tests (the wire route pages
 * instead, see `listCandidatesPage`); this is the shape the API had before the
 * endpoint grew a protection cap.
 */
export function listCandidates(
  dramaId: number,
  reviewState?: string | null,
  verdict?: string | null,
): CandidateDTO[] {
  assertDramaExists(dramaId);
  const { where, params } = candidateFilter(dramaId, reviewState, verdict);
  return all<CandidateDtoRow>(
    `SELECT ${CANDIDATE_DTO_COLUMNS} FROM candidates WHERE drama_id = ?${where} ORDER BY id ASC`,
    ...params,
  ).map(candidateDto);
}

/**
 * The candidate outlets' one cap rule.
 *
 * Both readers of this list — `GET /api/dramas/:id/candidates` and the detail
 * payload's `?include=candidates` — must answer the same page for the same
 * request, so the default and the ceiling live here and the clamp is a single
 * function. `1000` rows keep every caller that reads the list whole unchanged
 * (today's largest fixture is 25 rows); `5000` is the hard ceiling a caller may
 * ask for explicitly.
 */
export const CANDIDATE_PAGE_DEFAULT = 1000;
export const CANDIDATE_PAGE_MAX = 5000;

/**
 * Clamp a requested page size into `1..CANDIDATE_PAGE_MAX`.
 *
 * Out-of-range values are clamped rather than rejected (the convention
 * `/api/tasks` uses for its page size), and callers echo the effective value, so
 * a request for "everything" gets a bounded page plus `total`/`truncated`
 * instead of a 400.
 */
export function clampCandidateLimit(raw: number | null | undefined): number {
  return Math.min(Math.max(raw ?? CANDIDATE_PAGE_DEFAULT, 1), CANDIDATE_PAGE_MAX);
}

/**
 * Highest `offset` a caller may ask for. Beyond it a page costs the database a
 * full sort-and-skip over the drama's history (see the module note on
 * `listCandidatesPage`), so the route rejects it and points at `afterId`.
 */
export const CANDIDATE_OFFSET_MAX = 5000;

/** One page of the filtered candidate list. */
export interface CandidatePage {
  /** Rows to return (the route clamps it to `1..5000`). */
  limit: number;
  /** Rows to skip (`0..CANDIDATE_OFFSET_MAX`). Ignored when `afterId` is set. */
  offset: number;
  /**
   * Keyset cursor: return rows with `id > afterId`. O(limit) instead of
   * O(offset), which is what a client walking a long history should use.
   */
  afterId?: number | null;
}

/** A page plus the size of the filtered set it was taken from. */
export interface CandidatePageResult {
  candidates: CandidateDTO[];
  /** Matching rows, ignoring `limit`/`offset`. */
  total: number;
  /**
   * Whether the page **the caller just got** has a successor.
   *
   * Computed per mode, because one formula cannot serve both (this was a real
   * defect: the offset formula `offset + rows.length < total` is true for almost
   * every keyset page, since a keyset page always reports `offset: 0` — a client
   * that walks `truncated` would never stop on a one-row-at-a-time cursor):
   *
   *  - offset page: `offset + rows.length < total` — exact, so the last page
   *    answers `false` even when it is full;
   *  - keyset page: `rows.length === limit` — a short (or empty) page is the tail
   *    by construction, a full one *may* have more. The boundary case (the tail is
   *    exactly `limit` rows) therefore answers `true` once and costs the client
   *    one empty request — accepted, because the alternative is an extra
   *    `id > lastId LIMIT 1` probe on **every** full page, and `total` is always
   *    present so a client never has to guess.
   */
  truncated: boolean;
}

/**
 * One page of candidates for both candidate outlets (the `/candidates` route and
 * the detail's `?include=candidates`).
 *
 * **Two stages, on purpose.** The page is selected by `id` first and the wide
 * row is fetched afterwards:
 *
 * ```sql
 * SELECT <26 columns> FROM candidates
 *  WHERE id IN (
 *    SELECT id FROM candidates
 *     WHERE drama_id = ? [AND reviewState/verdict…] AND id > ?   -- keyset
 *     ORDER BY id ASC LIMIT ? OFFSET ?
 *  )
 *  ORDER BY id ASC
 * ```
 *
 * The single-statement form (`SELECT <26 columns> … ORDER BY id LIMIT ? OFFSET ?`)
 * made SQLite sort every projected row: migration 033 measured no index that
 * could deliver `drama_id`-filtered rows in `id` order, so `ORDER BY id` built a
 * temp B-tree over 26 columns (~25 MB for the largest drama) and `OFFSET 14000`
 * re-fetched 14 100 full rows. Cold, that was seconds per request.
 *
 * With migration 034's `(drama_id, id)` index the inner statement walks the index
 * in `id` order, so no sorter is needed and only the `limit` window is read; the
 * outer statement then does exactly `limit` rowid lookups (`SEARCH … USING
 * INTEGER PRIMARY KEY (rowid=?)`). The filter is built once by
 * `candidateFilter()`, so the two halves cannot drift.
 *
 * One precision, because it was reported wrongly once: the inner scan is
 * *covering* (no table access at all) only for the unfiltered list. With
 * `reviewState=`/`verdict=` the predicate is not part of the index, so those rows
 * are touched to test it — still index-ordered and still sorter-free, but not
 * covering. The sets are tiny there (18 rows for `verdict='matched'` in the
 * reference database), so the distinction costs milliseconds at most.
 *
 * The `id > ?` term is the keyset cursor: `afterId` makes a deep page cost
 * O(limit) instead of O(offset), which is why the route caps `offset` at
 * `CANDIDATE_OFFSET_MAX` and points deep readers here.
 *
 * `total` is a second `COUNT(*)` over the same WHERE rather than
 * `COUNT(*) OVER ()` in the page query: a window count only exists on returned
 * rows, so an offset past the end (a legal request: "is there anything after
 * row N?") would report no total at all and need a second statement anyway. The
 * count is index-only (`EXPLAIN`: `SEARCH … USING COVERING INDEX
 * idx_candidates_drama_id`, ~0.4 ms for 14 258 rows).
 */
export function listCandidatesPage(
  dramaId: number,
  reviewState: string | null | undefined,
  verdict: string | null | undefined,
  page: CandidatePage,
): CandidatePageResult {
  assertDramaExists(dramaId);
  const { where, params } = candidateFilter(dramaId, reviewState, verdict);
  const totalRow = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?${where}`,
    ...params,
  );
  const keyset = page.afterId !== null && page.afterId !== undefined;
  const innerWhere = keyset ? `${where} AND id > ?` : where;
  const innerParams: (string | number)[] = keyset
    ? [...params, Math.trunc(page.afterId as number)]
    : [...params];
  const candidates = all<CandidateDtoRow>(
    `SELECT ${CANDIDATE_DTO_COLUMNS} FROM candidates
      WHERE id IN (
        SELECT id FROM candidates WHERE drama_id = ?${innerWhere}
         ORDER BY id ASC LIMIT ? OFFSET ?
      )
      ORDER BY id ASC`,
    ...innerParams,
    page.limit,
    // A keyset page never skips: the cursor already moved the window.
    keyset ? 0 : page.offset,
  ).map(candidateDto);
  const total = Number(totalRow?.n ?? 0);
  return {
    candidates,
    total,
    // See `CandidatePageResult.truncated`: one formula per mode, and the keyset
    // one converges (a short/empty page is always the tail).
    truncated: keyset
      ? candidates.length === page.limit
      : page.offset + candidates.length < total,
  };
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

function getEpisodeRow(id: number): EpisodeWithMediaFile {
  const row = get<EpisodeWithMediaFile>(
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
    candidate: candidateDto(getCandidateRow(candidate.id)),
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
  return candidateDto(getCandidateRow(candidate.id));
}

/* ------------------------------------------------------------- episodes */

export function listEpisodes(dramaId: number): EpisodeDTO[] {
  // Existence gate only: this used to read the drama row *and* its aliases
  // through `getDramaOrThrow` just to discard the DTO (one wasted query pair per
  // `/api/dramas/:id/episodes` and per drama-detail call).
  assertDramaExists(dramaId);
  const rows = all<EpisodeWithMediaFile>(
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
  // boundary from the stored row (one assembly path for every caller). The
  // projection write is `drama-progress.refreshProgress`'s, so the recompute and the
  // scan/archive paths cannot drift.
  const coverage = coverageFor(dramaId, season);
  refreshProgress(subscription.id, { season });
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

/**
 * What `getDramaDetail()` reads besides the drama itself.
 *
 * The candidate list is opt-in because it is the whole subscription's history:
 * 14 258 rows / 11.8 MB for the largest drama in the reference database, while
 * the detail page reads none of it (`GET /api/dramas/:id/candidates` is the list
 * endpoint, and `web/src/pages/DramaDetail.tsx` never touches
 * `detail.candidates`). The default answer therefore carries the same object
 * without the list, and must not *query* it either — the read is skipped, not
 * filtered afterwards.
 */
export interface DramaDetailOptions {
  /** Include a page of the drama's candidates (`?include=candidates`). */
  includeCandidates?: boolean;
  /** Page size of that list (`?candidateLimit`); clamped by {@link clampCandidateLimit}. */
  candidateLimit?: number | null;
  /** Rows to skip (`?candidateOffset`, `0..CANDIDATE_OFFSET_MAX`). */
  candidateOffset?: number | null;
  /** Keyset cursor of the embedded list (`?candidateAfterId`). */
  candidateAfterId?: number | null;
}

export function getDramaDetail(dramaId: number, options: DramaDetailOptions = {}): DramaDetail {
  const row = getDramaRow(dramaId);
  if (!row) throw errors.notFound('剧集不存在');
  // Read path: derive (not persist) the auto-completed status so the UI shows
  // "已完结" as soon as the boundary is reached. No DB writes/events here.
  //
  // The boundary and the coverage DTO are two projections of the same facts, and
  // this used to derive them twice — `deriveAiredBoundary()` and `coverageFor()`
  // each re-read the drama row, the media type, the observed maximum and the
  // usable-candidate set (one extra full candidate scan per call on a large
  // drama). `coverageFacts()` reads them once and feeds both halves.
  const facts = coverageFacts(dramaId);
  const drama = toDramaDto(row, dramaAliases(row.id));
  if (facts.boundary.source === 'auto_completed' && drama.status === 'watching') {
    drama.status = 'completed';
  }
  const episodes = listEpisodes(dramaId);
  const subscription = getSubscriptionRowByDrama(dramaId);
  // The candidate list is opt-in **and bounded**, through the very function the
  // `/candidates` route serves: same WHERE (the drama), same page window, same
  // default/ceiling. A caller that reads both outlets for one drama therefore
  // gets element-identical rows. The detail used to read `subscription_id`
  // instead of `drama_id`, which silently dropped confirmed candidates left
  // behind by an earlier subscription (a source change retires the row, not the
  // human decisions) — the drama scope is what the endpoint's own name and the
  // `/candidates` route already meant.
  const page =
    options.includeCandidates === true
      ? listCandidatesPage(dramaId, null, null, {
          limit: clampCandidateLimit(options.candidateLimit),
          offset: Math.max(0, Math.trunc(options.candidateOffset ?? 0)),
          afterId: options.candidateAfterId ?? null,
        })
      : null;
  return {
    drama,
    seasons: seasonSummaries(dramaId, episodes),
    episodes,
    subscription: subscription ? toSubscriptionDto(subscription) : null,
    candidates: page?.candidates ?? [],
    // Present-but-zero without the include: omitting them would decode as
    // `undefined` on the client and force every reader to special-case it.
    candidatesTotal: page?.total ?? 0,
    // Same mode-correct rule as the endpoint: `page.truncated` is computed for
    // the window actually requested (offset or keyset).
    candidatesTruncated: page?.truncated ?? false,
    coverage: coverageFor(dramaId, null, facts),
  };
}

export { DEFAULT_SCHEDULE_INTERVAL_SECONDS };
