/**
 * Automatic source binding (QQ02, research §3.4 step 3–6; task-11 media types).
 *
 * Strategy:
 *  1. a configured `qqDefaultSourceId` wins;
 *  2. otherwise keyword-search each configured source first (search-first
 *     discovery): build an ordered query plan from title + aliases + optional
 *     LLM translations, run `adapter.search`, and judge the hits with the VS03
 *     matcher; score by distinct matched episodes (tv) / movie files;
 *  3. only when every query returns nothing do we fall back to the legacy
 *     history scan (2 pages × 50) as a safety net;
 *  4. the default quality (4K) is tried first; if a source has no 4K match we
 *     rescan without a quality preference and report the best available quality
 *     so the caller can explain the downgrade;
 *  5. sources with a near-tie score keep the ordered candidate list and the
 *     status `ambiguous`; the QQ workflow auto-picks the first hit (coverage
 *     first, quality as the tie-break) instead of asking the user;
 *  6. task-11 + variety: the drama's media type is passed to the matcher. When it
 *     is still `unknown`, tv rules are tried first, then variety rules (期号),
 *     then movie rules; the rule set that matched is reported as
 *     `inferredMediaType` so the workflow can persist it. Explicit
 *     tv/variety/movie dramas never run the other rule sets.
 *
 * Search hits are also returned as seed messages/keywords so later slices can
 * skip the expensive history catch-up. Pure reuse of `matcher`/adapter — no
 * download logic lives here.
 */

import { getAdapter } from '../../runtime.ts';
import type { WebMessage } from '../../adapters/types.ts';
import {
  matchMessage,
  qualityRank,
  QUALITY_RANK,
  type MatchContext,
  type MatchRules,
  type Quality,
} from '../matcher.ts';
import { listSources, type SourceDto } from '../sources.ts';
import { minDownloadSizeBytes } from '../settings.ts';
import { buildSearchQueries, type SearchQuery, type SearchQueryKind } from './search-plan.ts';
import { translateTitlesForSearch, type TitleTranslation } from './translate.ts';

const MAX_PAGES_PER_SOURCE = 2;
const SCAN_LIMIT = 50;
const MAX_SOURCES = 6;
/** Scores closer than this are reported as ambiguous (ordered by coverage). */
const AMBIGUITY_GAP = 2;

/** Search-first discovery bounds (per source; keep the worst case bounded). */
const SEARCH_LIMIT = 50;
const MAX_SEARCH_PAGES_PER_QUERY = 3;
const MAX_SEARCH_CALLS_PER_SOURCE = 14;
/**
 * Primary (title/alias) queries must leave room for translation queries: with
 * 6 primary keywords × (tagged + plain) = 12 queries, an unpartitioned budget
 * would starve the translations that are the whole point of the fallback.
 */
const MAX_PRIMARY_SEARCH_CALLS = 8;
/** Primary-phase message/time caps; the totals below include translation headroom. */
const MAX_PRIMARY_SEARCH_MESSAGES = 400;
const MAX_SEARCH_MESSAGES_PER_SOURCE = 600;
const PRIMARY_SEARCH_BUDGET_MS = 20_000;
const SEARCH_BUDGET_MS = 30_000;

export { qualityRank, QUALITY_RANK };

export interface MatchedEpisode {
  season: number;
  episode: number;
  quality: Quality | null;
  /**
   * `YYYY-MM-DD` for a date-named variety resource; `null` for a regular
   * 期号/集号 match. Date-identity resources reuse `season=1` and
   * `episode=YYYYMMDD * 10 + (part ?? 0)` as their internal key.
   */
  airDate: string | null;
  /** 上/下 part of a date-named 期 (`1`/`2`); `null` for a whole 期. */
  part: 1 | 2 | null;
}

/**
 * One episode excluded only by the global minimum-size floor (title/include
 * already matched). The QQ watch flow may ask the user to temporarily bypass
 * the floor for a new subscription.
 */
export interface SizeBlockedMatch {
  season: number;
  episode: number;
  quality: Quality | null;
  sizeBytes: number;
  fileName: string;
}

/** One matched movie file: no season/episode semantics (movie mode, task-36). */
export interface MatchedMovieFile {
  fileName: string;
  quality: Quality | null;
}

export type BindMediaType = 'tv' | 'variety' | 'movie' | 'unknown';

/** Matcher rule set for one bind pass (`unknown` is resolved before scanning). */
type RuleMediaType = 'tv' | 'variety' | 'movie';

/** One executed search query (audit trail for diagnostics/tests). */
export interface SearchAuditEntry {
  query: string;
  kind: SearchQueryKind;
  pages: number;
  messages: number;
  matched: number;
  error: string | null;
}

export interface BindCandidate {
  sourceId: number;
  sourceTitle: string;
  matchedEpisodes: number;
  bestQuality: Quality | null;
  /** True when no 4K match existed and the fallback scan found another quality. */
  qualityFallback: boolean;
  matched: MatchedEpisode[];
  /** Episodes excluded only because they are below the global size floor. */
  sizeBlocked: SizeBlockedMatch[];
  /**
   * Actual source messages that produced the size-blocked decisions. The accept
   * flow re-ingests them under the new subscription, so discovery results are
   * downloadable even when they are older than the initial catch-up window.
   */
  sizeBlockedMessages: WebMessage[];
  /** Movie-rule matches (only populated when this scan used movie rules). */
  movieFiles: MatchedMovieFile[];
  scanError: string | null;
  /** Messages whose attachment decisions matched or need review (seed list). */
  matchedMessages: WebMessage[];
  /** Query keywords that produced at least one `matched` decision. */
  matchedKeywords: string[];
  /** Every query attempted for this source, in execution order. */
  search: SearchAuditEntry[];
  /** True when search found nothing and the legacy history scan was used. */
  usedFallbackScan: boolean;
}

export interface BindInput {
  dramaTitle: string;
  aliases: string[];
  totalEpisodes: number | null;
  defaultSourceId: number | null;
  preferredQuality: Quality;
  /** Other library titles, so same-name-different-drama messages go to review. */
  otherDramaTitles?: string[];
  /**
   * task-11: `dramas.media_type`. `unknown`/omitted keeps the historical tv-first
   * behavior plus the movie-rule fallback; `tv`/`movie` bind that kind only.
   */
  mediaType?: BindMediaType;
}

export type BindStatus = 'bound' | 'ambiguous' | 'no_match' | 'no_sources';

/** Movie resources found by the movie-rule fallback scan (used for hints/audit). */
export interface MovieResourceHint {
  sourceId: number;
  sourceTitle: string;
  count: number;
  examples: string[];
  scanError: string | null;
}

export interface BindResult {
  status: BindStatus;
  sourceId: number | null;
  sourceTitle: string | null;
  matchedEpisodes: number;
  matched: MatchedEpisode[];
  /** Episodes excluded only by the global size floor (aggregated/deduped). */
  sizeBlocked: SizeBlockedMatch[];
  /** Messages behind the size-blocked episodes (selected/aggregated source). */
  sizeBlockedMessages: WebMessage[];
  bestQuality: Quality | null;
  qualityFallback: boolean;
  usedDefaultSource: boolean;
  candidates: BindCandidate[];
  /**
   * Set when the input media type was `unknown` and the auto-detection picked a
   * kind (`tv` → `variety` → `movie`, in that order). The workflow may persist
   * it with a CAS update; `null` means "nothing inferred".
   */
  inferredMediaType: 'tv' | 'variety' | 'movie' | null;
  /** Movie files seen by the movie-rule scan (fallback explanation/audit). */
  movieHints: MovieResourceHint[];
  /** Seed messages for the matched source (slice 4 consumes these). */
  matchedMessages: WebMessage[];
  /** Keywords that produced the match (translation hits included). */
  matchedKeywords: string[];
  /** Audit trail of every search query attempted (selected candidate). */
  search: SearchAuditEntry[];
  /** True when the selected candidate needed the legacy history scan. */
  usedFallbackScan: boolean;
  /** Title translation attempt for this bind call (cached/never throws). */
  translation: { keywords: string[]; source: 'llm' | 'cache' | 'none'; error: string | null };
}

interface ScannedSource {
  matches: MatchedEpisode[];
  sizeBlocked: SizeBlockedMatch[];
  sizeBlockedMessages: WebMessage[];
  movieFiles: MatchedMovieFile[];
  matchedMessages: WebMessage[];
  matchedKeywords: string[];
  search: SearchAuditEntry[];
  usedFallbackScan: boolean;
  error: string | null;
}

function isMovieInput(input: BindInput): boolean {
  return input.mediaType === 'movie';
}

function isUnknownInput(input: BindInput): boolean {
  return input.mediaType === undefined || input.mediaType === 'unknown';
}

/**
 * Rule set for the primary pass. `unknown` is probed with tv rules first (the
 * historical behaviour); explicit tv/variety/movie keep their own rule set.
 */
function primaryRuleMediaType(input: BindInput): RuleMediaType {
  if (input.mediaType === 'movie') return 'movie';
  if (input.mediaType === 'variety') return 'variety';
  return 'tv';
}

/** title + aliases, trimmed/deduped, capped at 6 keywords. */
function baseKeywords(input: BindInput): string[] {
  return [...new Set([input.dramaTitle, ...input.aliases])]
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .slice(0, 6);
}

function buildContext(
  input: BindInput,
  qualityPref: Quality | null,
  extraKeywords: string[] = [],
): MatchContext {
  const include = [
    ...new Set([
      ...baseKeywords(input),
      ...extraKeywords.map((value) => value.trim()).filter((value) => value !== ''),
    ]),
  ].slice(0, 10);
  const rules: MatchRules = {
    include,
    exclude: [],
    qualityPref,
    startEpisode: 1,
    totalEpisodes: input.totalEpisodes,
  };
  return {
    dramaTitle: input.dramaTitle,
    aliases: input.aliases,
    rules,
    knownSeasons: [],
    otherDramaTitles: input.otherDramaTitles ?? [],
    // unknown keeps the historical tv semantics for the primary pass; an
    // explicit variety drama uses the 期-aware rule set.
    mediaType: primaryRuleMediaType(input),
    // Same global floor as the scheduler: previews/samples never bind a source.
    minFileSizeBytes: minDownloadSizeBytes(),
  };
}

/**
 * Per-query context: the query keyword joins `rules.include` *and* the aliases.
 * `rules.include` alone is not enough for translation hits — the matcher's title
 * gate only accepts `dramaTitle`/`aliases`, so an English/original-title post
 * would still be excluded even though the query found it.
 */
function buildQueryContext(
  input: BindInput,
  qualityPref: Quality | null,
  keyword: string,
): MatchContext {
  const context = buildContext(input, qualityPref, [keyword]);
  const clean = keyword.trim();
  if (clean === '') return context;
  const aliases = [
    ...new Set([
      ...input.aliases.map((alias) => alias.trim()).filter((alias) => alias !== ''),
      clean,
    ]),
  ];
  return { ...context, aliases };
}

/** Search stops once this many distinct episodes/movie files were matched. */
function targetMatchCount(input: BindInput): number {
  if (isMovieInput(input)) return 1;
  const total = input.totalEpisodes;
  if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
    return Math.min(Math.trunc(total), 100);
  }
  return 20;
}

/**
 * A movie file has no episode/season marker. Files that do carry one are TV
 * episodes: counting them as a movie would bind a series episode as a film, so
 * they are ignored in movie mode (task-11 no-misbind guard).
 */
function looksLikeTvEpisode(decision: {
  parsed: {
    episode: number | null;
    episodeRange: unknown;
    season: number | null;
    airDate?: string | null;
  };
}): boolean {
  return (
    decision.parsed.episode !== null ||
    decision.parsed.episodeRange !== null ||
    decision.parsed.season !== null ||
    // Date-named variety has no 期号; without this guard the movie fallback
    // would count `2026.05.30-正片.mp4` as a single movie file.
    decision.parsed.airDate != null
  );
}

/**
 * `2026-10-24` + part → `20261024 * 10 + part`: the synthetic episode key for
 * date-identity variety (整期 0 / 上 1 / 下 2).
 */
function airDateKey(airDate: string, part: 1 | 2 | null): number {
  return Number.parseInt(airDate.replace(/-/g, ''), 10) * 10 + (part ?? 0);
}

interface MatchCollection {
  found: Map<string, MatchedEpisode>;
  sizeBlocked: Map<string, SizeBlockedMatch>;
  /** Episode key → the message that carried the below-floor attachment. */
  sizeBlockedMessages: Map<string, WebMessage>;
  movieFiles: MatchedMovieFile[];
  matchedMessages: Map<string, WebMessage>;
}

function newCollection(): MatchCollection {
  return {
    found: new Map(),
    sizeBlocked: new Map(),
    sizeBlockedMessages: new Map(),
    movieFiles: [],
    matchedMessages: new Map(),
  };
}

/** Stable dedupe by the platform message key (one message can carry episodes). */
function dedupeMessages(messages: WebMessage[]): WebMessage[] {
  const seen = new Set<string>();
  const result: WebMessage[] = [];
  for (const message of messages) {
    if (seen.has(message.messageKey)) continue;
    seen.add(message.messageKey);
    result.push(message);
  }
  return result;
}

/**
 * Judge a page of messages with the VS03 matcher. Returns the number of usable
 * `matched` decisions and records seed messages (matched *or* needs_review).
 */
function collectMatches(
  messages: WebMessage[],
  context: MatchContext,
  movieMode: boolean,
  collection: MatchCollection,
): number {
  let matched = 0;
  for (const message of messages) {
    let sawMatch = false;
    let sawReview = false;
    for (const attachment of message.attachments) {
      const decision = matchMessage(context, message, {
        attachmentKey: attachment.attachmentKey,
        fileName: attachment.fileName,
        sizeBytes: attachment.sizeBytes ?? null,
      });
      if (decision.verdict === 'needs_review') sawReview = true;
      if (decision.blockedBy === 'size' && decision.episodeNumber !== null) {
        // Title/include already passed (the floor runs after both), so this is a
        // real episode offered by the source that only the size floor rejected.
        const season = decision.seasonNumber ?? 1;
        const key = `${season}x${decision.episodeNumber}`;
        if (!collection.sizeBlocked.has(key)) {
          collection.sizeBlocked.set(key, {
            season,
            episode: decision.episodeNumber,
            quality: decision.quality,
            sizeBytes: attachment.sizeBytes ?? 0,
            fileName: attachment.fileName,
          });
          // Keep the source message so acceptance can re-ingest it directly.
          collection.sizeBlockedMessages.set(key, message);
        }
      }
      if (decision.verdict !== 'matched') continue;
      if (movieMode) {
        if (looksLikeTvEpisode(decision)) continue;
        sawMatch = true;
        matched += 1;
        if (!collection.movieFiles.some((file) => file.fileName === attachment.fileName)) {
          collection.movieFiles.push({ fileName: attachment.fileName, quality: decision.quality });
        }
        continue;
      }
      // Date identity has no 期号; synthesize the plan's internal key
      // (season 1, episode YYYYMMDD * 10 + part) so 上/下 are distinct units.
      const airDate = decision.airDate;
      const dateIdentity = decision.episodeNumber === null && airDate !== null;
      const seasonNumber = dateIdentity ? 1 : decision.seasonNumber;
      const episodeNumber = dateIdentity
        ? airDateKey(airDate, decision.part)
        : decision.episodeNumber;
      if (seasonNumber === null || episodeNumber === null) continue;
      sawMatch = true;
      matched += 1;
      // 日期身份按 `date:YYYY-MM-DD:part` 去重（同一日期上/下各一条）；
      // 期号身份保持 `sx e`。
      const key = dateIdentity
        ? `date:${airDate}:${decision.part ?? 0}`
        : `${seasonNumber}x${episodeNumber}`;
      const current = collection.found.get(key);
      const quality = decision.quality;
      if (!current) {
        collection.found.set(key, {
          season: seasonNumber,
          episode: episodeNumber,
          quality,
          airDate,
          part: decision.part,
        });
      } else if (qualityRank(quality) > qualityRank(current.quality)) {
        current.quality = quality;
      }
    }
    if ((sawMatch || sawReview) && !collection.matchedMessages.has(message.messageKey)) {
      collection.matchedMessages.set(message.messageKey, message);
    }
  }
  return matched;
}

function matchedCountOf(input: BindInput, collection: MatchCollection): number {
  return isMovieInput(input) ? collection.movieFiles.length : collection.found.size;
}

/**
 * Legacy safety net: read the newest two history pages when every search query
 * returned nothing (e.g. a post only mentions the title in the file name).
 */
async function scanHistoryFallback(
  source: SourceDto,
  input: BindInput,
  qualityPref: Quality | null,
  collection: MatchCollection,
): Promise<string | null> {
  const context = buildContext(input, qualityPref);
  const movieMode = isMovieInput(input);
  const adapter = getAdapter();
  try {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES_PER_SOURCE; page += 1) {
      const result = await adapter.scan({
        channelKey: source.channelKey,
        cursor,
        limit: SCAN_LIMIT,
      });
      collectMatches(result.messages, context, movieMode, collection);
      if (result.end || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return null;
  } catch (error) {
    const adapterError = error as { code?: string; message?: string };
    return adapterError.code ?? adapterError.message ?? '扫描失败';
  }
}

/**
 * Search-first discovery for one source: run the ordered query plan, judge the
 * hits, and only fall back to the 2-page history scan when nothing matched.
 */
async function discoverSource(
  source: SourceDto,
  input: BindInput,
  qualityPref: Quality | null,
  queries: SearchQuery[],
): Promise<ScannedSource> {
  const movieMode = isMovieInput(input);
  const adapter = getAdapter();
  const collection = newCollection();
  const matchedKeywords: string[] = [];
  const search: SearchAuditEntry[] = [];
  const target = targetMatchCount(input);
  const startedAt = Date.now();
  const deadline = startedAt + SEARCH_BUDGET_MS;
  const primaryDeadline = startedAt + PRIMARY_SEARCH_BUDGET_MS;
  let calls = 0;
  let primaryCalls = 0;
  let seenMessages = 0;
  let primarySeenMessages = 0;
  let floodError: string | null = null;
  const primaryBudgetExhausted = (): boolean =>
    primaryCalls >= MAX_PRIMARY_SEARCH_CALLS ||
    primarySeenMessages >= MAX_PRIMARY_SEARCH_MESSAGES ||
    Date.now() >= primaryDeadline;

  for (const query of queries) {
    if (matchedCountOf(input, collection) >= target) break;
    if (calls >= MAX_SEARCH_CALLS_PER_SOURCE) break;
    if (seenMessages >= MAX_SEARCH_MESSAGES_PER_SOURCE) break;
    if (Date.now() >= deadline) break;

    const translationQuery =
      query.kind === 'translation-tagged' || query.kind === 'translation-plain';
    // Translation queries are last in the plan. The primary phase is capped so
    // its calls/messages/time cannot consume the translation allowance; skipped
    // primary queries are not executed and never appear in the audit.
    if (!translationQuery && primaryBudgetExhausted()) continue;

    const context = buildQueryContext(input, qualityPref, query.keyword);
    let cursor: string | null = null;
    let pages = 0;
    let messages = 0;
    let matched = 0;
    let queryCalls = 0;
    let error: string | null = null;
    let flooded = false;

    for (let page = 0; page < MAX_SEARCH_PAGES_PER_QUERY; page += 1) {
      if (calls >= MAX_SEARCH_CALLS_PER_SOURCE) break;
      if (!translationQuery && primaryBudgetExhausted()) break;
      if (seenMessages >= MAX_SEARCH_MESSAGES_PER_SOURCE) break;
      if (Date.now() >= deadline) break;
      let result;
      try {
        calls += 1;
        queryCalls += 1;
        if (!translationQuery) primaryCalls += 1;
        result = await adapter.search({
          channelKey: source.channelKey,
          query: query.text,
          cursor,
          limit: SEARCH_LIMIT,
        });
      } catch (caught) {
        const adapterError = caught as { code?: string; message?: string };
        error = adapterError.code ?? adapterError.message ?? '搜索失败';
        flooded = adapterError.code === 'flood_wait';
        break;
      }
      pages += 1;
      messages += result.messages.length;
      seenMessages += result.messages.length;
      if (!translationQuery) primarySeenMessages += result.messages.length;
      matched += collectMatches(result.messages, context, movieMode, collection);
      if (result.end || !result.nextCursor) break;
      cursor = result.nextCursor;
    }

    if (queryCalls === 0) continue;
    search.push({ query: query.text, kind: query.kind, pages, messages, matched, error });
    if (matched > 0 && !matchedKeywords.includes(query.keyword)) {
      matchedKeywords.push(query.keyword);
    }
    if (flooded) {
      // Telegram rate-limits search: stop this source (the history scan would
      // hit the same limit) and report whatever was already collected.
      floodError = error;
      break;
    }
  }

  let usedFallbackScan = false;
  let fallbackError: string | null = null;
  if (matchedCountOf(input, collection) === 0 && floodError === null) {
    usedFallbackScan = true;
    fallbackError = await scanHistoryFallback(source, input, qualityPref, collection);
  }

  return {
    matches: [...collection.found.values()].sort(
      (left, right) => left.season - right.season || left.episode - right.episode,
    ),
    sizeBlocked: [...collection.sizeBlocked.values()].sort(
      (left, right) => left.season - right.season || left.episode - right.episode,
    ),
    sizeBlockedMessages: dedupeMessages([...collection.sizeBlockedMessages.values()]),
    movieFiles: collection.movieFiles,
    matchedMessages: [...collection.matchedMessages.values()],
    matchedKeywords,
    search,
    usedFallbackScan,
    error: usedFallbackScan ? (fallbackError ?? floodError) : floodError,
  };
}

function bestQualityOf(matches: MatchedEpisode[]): Quality | null {
  let best: Quality | null = null;
  for (const match of matches) {
    if (qualityRank(match.quality) > qualityRank(best)) best = match.quality;
  }
  return best;
}

function bestQualityOfFiles(files: MatchedMovieFile[]): Quality | null {
  let best: Quality | null = null;
  for (const file of files) {
    if (qualityRank(file.quality) > qualityRank(best)) best = file.quality;
  }
  return best;
}

function buildCandidate(
  source: SourceDto,
  input: BindInput,
  scan: ScannedSource,
  qualityFallback: boolean,
): BindCandidate {
  const movieMode = isMovieInput(input);
  return {
    sourceId: source.id,
    sourceTitle: source.title,
    matchedEpisodes: movieMode ? scan.movieFiles.length : scan.matches.length,
    bestQuality: movieMode ? bestQualityOfFiles(scan.movieFiles) : bestQualityOf(scan.matches),
    qualityFallback,
    matched: movieMode ? [] : scan.matches,
    sizeBlocked: scan.sizeBlocked,
    sizeBlockedMessages: scan.sizeBlockedMessages,
    movieFiles: movieMode ? scan.movieFiles : [],
    scanError: scan.error,
    matchedMessages: scan.matchedMessages,
    matchedKeywords: scan.matchedKeywords,
    search: scan.search,
    usedFallbackScan: scan.usedFallbackScan,
  };
}

async function evaluateSource(
  source: SourceDto,
  input: BindInput,
  queries: SearchQuery[],
): Promise<BindCandidate> {
  // One pass is enough: the matcher treats the preference as a ceiling plus a
  // downgrade order (2160p → 1080p → 720p → 480p), so lower-resolution posts are
  // matched too and the ranking picks the best available quality per episode.
  const scan = await discoverSource(source, input, input.preferredQuality, queries);
  const candidate = buildCandidate(source, input, scan, false);
  const preferred = input.preferredQuality;
  const qualityFallback =
    preferred !== null &&
    candidate.bestQuality !== null &&
    qualityRank(candidate.bestQuality) < qualityRank(preferred);
  return { ...candidate, qualityFallback };
}

async function evaluateSources(
  sources: SourceDto[],
  input: BindInput,
  queries: SearchQuery[],
): Promise<BindCandidate[]> {
  const candidates: BindCandidate[] = [];
  for (const source of sources) candidates.push(await evaluateSource(source, input, queries));
  return candidates;
}

function selectSources(input: BindInput): { sources: SourceDto[]; usedDefaultSource: boolean } {
  const sources = listSources();
  if (input.defaultSourceId !== null) {
    const defaultSource = sources.find((source) => source.id === input.defaultSourceId);
    if (defaultSource) return { sources: [defaultSource], usedDefaultSource: true };
  }
  return { sources: sources.slice(0, MAX_SOURCES), usedDefaultSource: false };
}

function hintsFromCandidates(candidates: BindCandidate[]): MovieResourceHint[] {
  return candidates
    .filter((candidate) => candidate.movieFiles.length > 0)
    .map((candidate) => ({
      sourceId: candidate.sourceId,
      sourceTitle: candidate.sourceTitle,
      count: candidate.movieFiles.length,
      examples: candidate.movieFiles.slice(0, 3).map((file) => file.fileName),
      scanError: candidate.scanError,
    }));
}

/** Union of per-source size-blocked episodes, deduped by season/episode. */
function aggregateSizeBlocked(candidates: BindCandidate[]): SizeBlockedMatch[] {
  const seen = new Map<string, SizeBlockedMatch>();
  for (const candidate of candidates) {
    for (const match of candidate.sizeBlocked) {
      const key = `${match.season}x${match.episode}`;
      if (!seen.has(key)) seen.set(key, match);
    }
  }
  return [...seen.values()].sort(
    (left, right) => left.season - right.season || left.episode - right.episode,
  );
}

/** Union of per-source size-blocked messages, deduped by message key. */
function aggregateSizeBlockedMessages(candidates: BindCandidate[]): WebMessage[] {
  return dedupeMessages(candidates.flatMap((candidate) => candidate.sizeBlockedMessages));
}

function emptyResult(status: BindStatus, candidates: BindCandidate[] = []): BindResult {
  return {
    status,
    sourceId: null,
    sourceTitle: null,
    matchedEpisodes: 0,
    matched: [],
    sizeBlocked: aggregateSizeBlocked(candidates),
    sizeBlockedMessages: aggregateSizeBlockedMessages(candidates),
    bestQuality: null,
    qualityFallback: false,
    usedDefaultSource: false,
    candidates,
    inferredMediaType: null,
    movieHints: [],
    matchedMessages: [],
    matchedKeywords: [],
    search: [],
    usedFallbackScan: false,
    translation: { keywords: [], source: 'none', error: null },
  };
}

function boundFrom(candidate: BindCandidate, usedDefaultSource: boolean, all: BindCandidate[]): BindResult {
  return {
    status: 'bound',
    sourceId: candidate.sourceId,
    sourceTitle: candidate.sourceTitle,
    matchedEpisodes: candidate.matchedEpisodes,
    matched: candidate.matched,
    sizeBlocked: candidate.sizeBlocked,
    sizeBlockedMessages: candidate.sizeBlockedMessages,
    bestQuality: candidate.bestQuality,
    qualityFallback: candidate.qualityFallback,
    usedDefaultSource,
    candidates: all,
    inferredMediaType: null,
    movieHints: [],
    matchedMessages: candidate.matchedMessages,
    matchedKeywords: candidate.matchedKeywords,
    search: candidate.search,
    usedFallbackScan: candidate.usedFallbackScan,
    translation: { keywords: [], source: 'none', error: null },
  };
}

/** Pick bound/ambiguous/no_match from one rule set's candidate scores. */
function resultFromCandidates(
  candidates: BindCandidate[],
  usedDefaultSource: boolean,
  inferredMediaType: 'tv' | 'variety' | 'movie' | null,
  movieHints: MovieResourceHint[] = [],
): BindResult {
  const hits = candidates
    .filter((candidate) => candidate.matchedEpisodes > 0)
    .sort((left, right) => {
      if (right.matchedEpisodes !== left.matchedEpisodes) {
        return right.matchedEpisodes - left.matchedEpisodes;
      }
      const qualityDiff = qualityRank(right.bestQuality) - qualityRank(left.bestQuality);
      if (qualityDiff !== 0) return qualityDiff;
      return left.sourceId - right.sourceId;
    });
  if (hits.length === 0) {
    return { ...emptyResult('no_match', candidates), inferredMediaType: null, movieHints };
  }
  const top = hits[0] as BindCandidate;
  const second = hits[1];
  if (second && top.matchedEpisodes - second.matchedEpisodes < AMBIGUITY_GAP) {
    return {
      ...emptyResult('ambiguous', hits.slice(0, 5)),
      matchedEpisodes: top.matchedEpisodes,
      matched: top.matched,
      sizeBlocked: top.sizeBlocked,
      sizeBlockedMessages: top.sizeBlockedMessages,
      bestQuality: top.bestQuality,
      qualityFallback: top.qualityFallback,
      matchedMessages: top.matchedMessages,
      matchedKeywords: top.matchedKeywords,
      search: top.search,
      usedFallbackScan: top.usedFallbackScan,
      inferredMediaType,
      movieHints,
    };
  }
  return {
    ...boundFrom(top, usedDefaultSource, candidates),
    inferredMediaType,
    movieHints,
  };
}

interface DiscoveryPlan {
  queries: SearchQuery[];
  translation: TitleTranslation;
}

/**
 * Build the ordered search plan once per bind call (translation is cached and
 * never throws; a disabled/failed LLM simply yields the deterministic plan).
 */
async function buildDiscoveryPlan(input: BindInput): Promise<DiscoveryPlan> {
  const translation = await translateTitlesForSearch({
    title: input.dramaTitle,
    aliases: input.aliases,
  });
  const queries = buildSearchQueries({
    title: input.dramaTitle,
    aliases: input.aliases,
    translations: translation.keywords,
  });
  return { queries, translation };
}

function withTranslation(result: BindResult, translation: TitleTranslation): BindResult {
  return {
    ...result,
    translation: {
      keywords: [...translation.keywords],
      source: translation.source,
      error: translation.error,
    },
  };
}

/**
 * Bind one drama to one explicit source (used by `选 N` on a source choice).
 * Unknown media type runs the same tv → variety → movie detection as the watch
 * path.
 */
export async function bindToSource(input: BindInput, sourceId: number): Promise<BindResult> {
  const { queries, translation } = await buildDiscoveryPlan(input);
  return withTranslation(await bindToSourceWithPlan(input, sourceId, queries), translation);
}

async function bindToSourceWithPlan(
  input: BindInput,
  sourceId: number,
  queries: SearchQuery[],
): Promise<BindResult> {
  const source = listSources().find((item) => item.id === sourceId);
  if (!source) return emptyResult('no_match');
  const primaryCandidate = await evaluateSource(
    source,
    { ...input, mediaType: primaryRuleMediaType(input) },
    queries,
  );
  if (!isUnknownInput(input)) {
    return resultFromCandidates([primaryCandidate], false, null);
  }
  const primaryResult = resultFromCandidates([primaryCandidate], false, 'tv');
  if (primaryResult.status !== 'no_match') return primaryResult;

  // tv rules found nothing: the channel may be posting 期-numbered variety packs.
  const varietyCandidate = await evaluateSource(
    source,
    { ...input, mediaType: 'variety' },
    queries,
  );
  const varietyResult = resultFromCandidates([varietyCandidate], false, 'variety');
  if (varietyResult.status !== 'no_match') return varietyResult;

  const movieCandidate = await evaluateSource(source, { ...input, mediaType: 'movie' }, queries);
  const hints = hintsFromCandidates([movieCandidate]);
  const movieResult = resultFromCandidates([movieCandidate], false, 'movie', hints);
  if (movieResult.status !== 'no_match') return movieResult;
  // Nothing matched: keep the tv candidate list (scanned-source count), but
  // surface variety below-floor hits when the tv pass had none (size prompt).
  const fallback =
    primaryResult.sizeBlocked.length === 0 && varietyResult.sizeBlocked.length > 0
      ? varietyResult
      : primaryResult;
  return { ...fallback, inferredMediaType: null, movieHints: hints };
}

/**
 * Bind a drama to the best matching configured source. Unknown media type:
 * tv rules first (historical behavior), then variety, then movie rules.
 */
export async function bindSourceForDrama(input: BindInput): Promise<BindResult> {
  const { queries, translation } = await buildDiscoveryPlan(input);
  return withTranslation(
    await bindSourceForDramaWithPlan(input, queries),
    translation,
  );
}

async function bindSourceForDramaWithPlan(
  input: BindInput,
  queries: SearchQuery[],
): Promise<BindResult> {
  const { sources, usedDefaultSource } = selectSources(input);
  if (sources.length === 0) return emptyResult('no_sources');
  const primaryCandidates = await evaluateSources(
    sources,
    { ...input, mediaType: primaryRuleMediaType(input) },
    queries,
  );
  if (!isUnknownInput(input)) {
    return resultFromCandidates(primaryCandidates, usedDefaultSource, null);
  }
  const primaryResult = resultFromCandidates(primaryCandidates, usedDefaultSource, 'tv');
  if (primaryResult.status !== 'no_match') return primaryResult;

  // tv rules found nothing: the channel may only carry 期-numbered variety posts.
  const varietyCandidates = await evaluateSources(
    sources,
    { ...input, mediaType: 'variety' },
    queries,
  );
  const varietyResult = resultFromCandidates(varietyCandidates, usedDefaultSource, 'variety');
  if (varietyResult.status !== 'no_match') return varietyResult;

  // Neither tv nor variety: the channel may only carry a single movie file.
  const movieCandidates = await evaluateSources(sources, { ...input, mediaType: 'movie' }, queries);
  const hints = hintsFromCandidates(movieCandidates);
  const movieResult = resultFromCandidates(movieCandidates, usedDefaultSource, 'movie', hints);
  if (movieResult.status !== 'no_match') return movieResult;
  // Nothing matched: keep the tv candidate list (scanned-source count), but
  // surface variety below-floor hits when the tv pass had none (size prompt).
  const fallback =
    primaryResult.sizeBlocked.length === 0 && varietyResult.sizeBlocked.length > 0
      ? varietyResult
      : primaryResult;
  return { ...fallback, inferredMediaType: null, movieHints: hints };
}

/**
 * Extra movie-rule discovery used for the no_match explanation when an
 * explicitly `tv` drama found nothing (the `unknown` path already runs movie
 * rules above). Uses the same query plan without an extra translation call.
 */
export async function scanMovieResourceHints(input: BindInput): Promise<MovieResourceHint[]> {
  const queries = buildSearchQueries({ title: input.dramaTitle, aliases: input.aliases });
  const { sources } = selectSources(input);
  const hints: MovieResourceHint[] = [];
  for (const source of sources) {
    const scanned = await discoverSource(
      source,
      { ...input, mediaType: 'movie' },
      input.preferredQuality,
      queries,
    );
    if (scanned.movieFiles.length === 0) continue;
    hints.push({
      sourceId: source.id,
      sourceTitle: source.title,
      count: scanned.movieFiles.length,
      examples: scanned.movieFiles.slice(0, 3).map((file) => file.fileName),
      scanError: scanned.error,
    });
  }
  return hints;
}

/** Radio of the source choice reply, e.g. `来源A（命中 3 集）`. */
export function describeBindCandidate(candidate: BindCandidate, index: number): string {
  const quality = candidate.bestQuality ? `，${candidate.bestQuality}` : '';
  // Date-identity episodes carry the synthetic YYYYMMDD*10 key (9 digits);
  // 期号 never exceeds three digits, so the threshold is unambiguous.
  const unit =
    candidate.movieFiles.length > 0
      ? '个电影文件'
      : candidate.matched.some((match) => match.episode >= 100000000)
        ? '期'
        : '集';
  return `${index}) ${candidate.sourceTitle}（命中 ${candidate.matchedEpisodes} ${unit}${quality}）`;
}
