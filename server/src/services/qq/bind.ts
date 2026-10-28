/**
 * Automatic source binding (QQ02, research §3.4 step 3–6; task-11 media types).
 *
 * Strategy:
 *  1. a configured `qqDefaultSourceId` wins;
 *  2. otherwise scan each configured source (max 2 pages) with the VS03 matcher
 *     and score by the number of distinct matched episodes (tv) / movie files;
 *  3. the default quality (4K) is tried first; if a source has no 4K match we
 *     rescan without a quality preference and report the best available quality
 *     so the caller can explain the downgrade;
 *  4. sources with a near-tie score are returned as choices instead of guessing;
 *  5. task-11: the drama's media type is passed to the matcher. When it is still
 *     `unknown`, tv rules are tried first; only if they find nothing do we run a
 *     movie-rule pass and report `inferredMediaType` so the workflow can persist
 *     the detected kind. Explicit tv/movie dramas never run the other rule set.
 *
 * Pure reuse of `matcher`/adapter — no download logic lives here.
 */

import { getAdapter } from '../../runtime.ts';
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

const MAX_PAGES_PER_SOURCE = 2;
const SCAN_LIMIT = 50;
const MAX_SOURCES = 6;
/** Scores closer than this are treated as ambiguous (ask the user). */
const AMBIGUITY_GAP = 2;

export { qualityRank, QUALITY_RANK };

export interface MatchedEpisode {
  season: number;
  episode: number;
  quality: Quality | null;
}

/** One matched movie file: no season/episode semantics (movie mode, task-36). */
export interface MatchedMovieFile {
  fileName: string;
  quality: Quality | null;
}

export type BindMediaType = 'tv' | 'movie' | 'unknown';

export interface BindCandidate {
  sourceId: number;
  sourceTitle: string;
  matchedEpisodes: number;
  bestQuality: Quality | null;
  /** True when no 4K match existed and the fallback scan found another quality. */
  qualityFallback: boolean;
  matched: MatchedEpisode[];
  /** Movie-rule matches (only populated when this scan used movie rules). */
  movieFiles: MatchedMovieFile[];
  scanError: string | null;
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
  bestQuality: Quality | null;
  qualityFallback: boolean;
  usedDefaultSource: boolean;
  candidates: BindCandidate[];
  /**
   * Set when the input media type was `unknown` and the auto-detection picked a
   * kind (`tv` from the primary pass, `movie` from the fallback pass). The
   * workflow may persist it with a CAS update; `null` means "nothing inferred".
   */
  inferredMediaType: 'tv' | 'movie' | null;
  /** Movie files seen by the movie-rule scan (fallback explanation/audit). */
  movieHints: MovieResourceHint[];
}

interface ScannedSource {
  matches: MatchedEpisode[];
  movieFiles: MatchedMovieFile[];
  error: string | null;
}

function isMovieInput(input: BindInput): boolean {
  return input.mediaType === 'movie';
}

function isUnknownInput(input: BindInput): boolean {
  return input.mediaType === undefined || input.mediaType === 'unknown';
}

function buildContext(input: BindInput, qualityPref: Quality | null): MatchContext {
  const keywords = [...new Set([input.dramaTitle, ...input.aliases])]
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .slice(0, 6);
  const rules: MatchRules = {
    include: keywords,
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
    // unknown keeps the historical tv semantics for the primary pass.
    mediaType: isMovieInput(input) ? 'movie' : 'tv',
    // Same global floor as the scheduler: previews/samples never bind a source.
    minFileSizeBytes: minDownloadSizeBytes(),
  };
}

/**
 * A movie file has no episode/season marker. Files that do carry one are TV
 * episodes: counting them as a movie would bind a series episode as a film, so
 * they are ignored in movie mode (task-11 no-misbind guard).
 */
function looksLikeTvEpisode(decision: {
  parsed: { episode: number | null; episodeRange: unknown; season: number | null };
}): boolean {
  return (
    decision.parsed.episode !== null ||
    decision.parsed.episodeRange !== null ||
    decision.parsed.season !== null
  );
}

async function scanSource(
  source: SourceDto,
  input: BindInput,
  qualityPref: Quality | null,
): Promise<ScannedSource> {
  const context = buildContext(input, qualityPref);
  const movieMode = isMovieInput(input);
  const adapter = getAdapter();
  const found = new Map<string, MatchedEpisode>();
  const movieFiles: MatchedMovieFile[] = [];
  try {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES_PER_SOURCE; page += 1) {
      const result = await adapter.scan({
        channelKey: source.channelKey,
        cursor,
        limit: SCAN_LIMIT,
      });
      for (const message of result.messages) {
        for (const attachment of message.attachments) {
          const decision = matchMessage(context, message, {
            attachmentKey: attachment.attachmentKey,
            fileName: attachment.fileName,
            sizeBytes: attachment.sizeBytes ?? null,
          });
          if (decision.verdict !== 'matched') continue;
          if (movieMode) {
            if (looksLikeTvEpisode(decision)) continue;
            if (!movieFiles.some((file) => file.fileName === attachment.fileName)) {
              movieFiles.push({ fileName: attachment.fileName, quality: decision.quality });
            }
            continue;
          }
          if (decision.seasonNumber === null || decision.episodeNumber === null) continue;
          const key = `${decision.seasonNumber}x${decision.episodeNumber}`;
          const current = found.get(key);
          const quality = decision.quality;
          if (!current) {
            found.set(key, {
              season: decision.seasonNumber,
              episode: decision.episodeNumber,
              quality,
            });
          } else if (qualityRank(quality) > qualityRank(current.quality)) {
            current.quality = quality;
          }
        }
      }
      if (result.end || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
  } catch (error) {
    const adapterError = error as { code?: string; message?: string };
    return {
      matches: [...found.values()],
      movieFiles,
      error: adapterError.code ?? adapterError.message ?? '扫描失败',
    };
  }
  return {
    matches: [...found.values()].sort(
      (left, right) => left.season - right.season || left.episode - right.episode,
    ),
    movieFiles,
    error: null,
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
    movieFiles: movieMode ? scan.movieFiles : [],
    scanError: scan.error,
  };
}

async function evaluateSource(source: SourceDto, input: BindInput): Promise<BindCandidate> {
  // One scan is enough: the matcher treats the preference as a ceiling plus a
  // downgrade order (2160p → 1080p → 720p → 480p), so lower-resolution posts are
  // matched too and the ranking picks the best available quality per episode.
  const scan = await scanSource(source, input, input.preferredQuality);
  const candidate = buildCandidate(source, input, scan, false);
  const preferred = input.preferredQuality;
  const qualityFallback =
    preferred !== null &&
    candidate.bestQuality !== null &&
    qualityRank(candidate.bestQuality) < qualityRank(preferred);
  return { ...candidate, qualityFallback };
}

async function evaluateSources(sources: SourceDto[], input: BindInput): Promise<BindCandidate[]> {
  const candidates: BindCandidate[] = [];
  for (const source of sources) candidates.push(await evaluateSource(source, input));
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

function emptyResult(status: BindStatus, candidates: BindCandidate[] = []): BindResult {
  return {
    status,
    sourceId: null,
    sourceTitle: null,
    matchedEpisodes: 0,
    matched: [],
    bestQuality: null,
    qualityFallback: false,
    usedDefaultSource: false,
    candidates,
    inferredMediaType: null,
    movieHints: [],
  };
}

function boundFrom(candidate: BindCandidate, usedDefaultSource: boolean, all: BindCandidate[]): BindResult {
  return {
    status: 'bound',
    sourceId: candidate.sourceId,
    sourceTitle: candidate.sourceTitle,
    matchedEpisodes: candidate.matchedEpisodes,
    matched: candidate.matched,
    bestQuality: candidate.bestQuality,
    qualityFallback: candidate.qualityFallback,
    usedDefaultSource,
    candidates: all,
    inferredMediaType: null,
    movieHints: [],
  };
}

/** Pick bound/ambiguous/no_match from one rule set's candidate scores. */
function resultFromCandidates(
  candidates: BindCandidate[],
  usedDefaultSource: boolean,
  inferredMediaType: 'tv' | 'movie' | null,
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
      bestQuality: top.bestQuality,
      qualityFallback: top.qualityFallback,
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

/**
 * Bind one drama to one explicit source (used by `选 N` on a source choice).
 * Unknown media type runs the same tv-then-movie detection as the watch path.
 */
export async function bindToSource(input: BindInput, sourceId: number): Promise<BindResult> {
  const source = listSources().find((item) => item.id === sourceId);
  if (!source) return emptyResult('no_match');
  const primaryInput: BindInput = {
    ...input,
    mediaType: isMovieInput(input) ? 'movie' : 'tv',
  };
  const primaryCandidate = await evaluateSource(source, primaryInput);
  if (!isUnknownInput(input)) {
    return resultFromCandidates([primaryCandidate], false, null);
  }
  const primaryResult = resultFromCandidates([primaryCandidate], false, 'tv');
  if (primaryResult.status !== 'no_match') return primaryResult;

  const movieInput: BindInput = { ...input, mediaType: 'movie' };
  const movieCandidate = await evaluateSource(source, movieInput);
  const hints = hintsFromCandidates([movieCandidate]);
  const movieResult = resultFromCandidates([movieCandidate], false, 'movie', hints);
  if (movieResult.status !== 'no_match') return movieResult;
  return { ...primaryResult, inferredMediaType: null, movieHints: hints };
}

/**
 * Bind a drama to the best matching configured source. Unknown media type:
 * tv rules first (historical behavior), movie rules as a fallback only.
 */
export async function bindSourceForDrama(input: BindInput): Promise<BindResult> {
  const { sources, usedDefaultSource } = selectSources(input);
  if (sources.length === 0) return emptyResult('no_sources');
  const primaryInput: BindInput = {
    ...input,
    mediaType: isMovieInput(input) ? 'movie' : 'tv',
  };
  const primaryCandidates = await evaluateSources(sources, primaryInput);
  if (!isUnknownInput(input)) {
    return resultFromCandidates(primaryCandidates, usedDefaultSource, null);
  }
  const primaryResult = resultFromCandidates(primaryCandidates, usedDefaultSource, 'tv');
  if (primaryResult.status !== 'no_match') return primaryResult;

  // tv rules found nothing: the channel may only carry a single movie file.
  const movieCandidates = await evaluateSources(sources, { ...input, mediaType: 'movie' });
  const hints = hintsFromCandidates(movieCandidates);
  const movieResult = resultFromCandidates(movieCandidates, usedDefaultSource, 'movie', hints);
  if (movieResult.status !== 'no_match') return movieResult;
  return { ...primaryResult, inferredMediaType: null, movieHints: hints };
}

/**
 * Extra movie-rule scan used for the no_match explanation when an explicitly
 * `tv` drama found nothing (the `unknown` path already scans movie rules above).
 * Each source is scanned at most once with the preferred quality (≤2 pages/50).
 */
export async function scanMovieResourceHints(input: BindInput): Promise<MovieResourceHint[]> {
  const { sources } = selectSources(input);
  const hints: MovieResourceHint[] = [];
  for (const source of sources) {
    const scanned = await scanSource(
      source,
      { ...input, mediaType: 'movie' },
      input.preferredQuality,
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
  const unit = candidate.movieFiles.length > 0 ? '个电影文件' : '集';
  return `${index}) ${candidate.sourceTitle}（命中 ${candidate.matchedEpisodes} ${unit}${quality}）`;
}
