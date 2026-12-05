/**
 * Helpers that paper over DTO variants allowed by the contract (e.g. a season may
 * be called `season` or `number`). Only structural normalisation happens here —
 * no default business data is invented.
 *
 * The shapes themselves are declared once in `shared/wire.ts`; the fallbacks
 * here no longer paper over *ghost* fields (a key the server never sent, such as
 * `subscription.missingJson` or `mediaFile.createdAt`). What remains is the
 * deliberate tolerance for two real variants: `season`/`seasonNumber` aliases and
 * the legacy `number | ref` coverage lists.
 */
import type {
  BotResultEntry,
  CandidateDTO,
  CoverageDTO,
  CoverageMissing,
  DramaDTO,
  EpisodeDTO,
  LibraryGroupDTO,
  LibrarySeasonDTO,
  MediaFileDTO,
  SubscriptionDTO,
} from './types.ts';

export function seasonOfEpisode(episode: EpisodeDTO): number {
  return episode.season ?? episode.seasonNumber ?? 1;
}

export function numberOfEpisode(episode: EpisodeDTO): number {
  return episode.episode ?? episode.episodeNumber ?? 0;
}

export function episodeHasMedia(episode: EpisodeDTO): boolean {
  if (typeof episode.hasMedia === 'boolean') return episode.hasMedia;
  if (episode.mediaFileId != null) return true;
  return (episode.mediaFiles?.length ?? 0) > 0;
}

/** Flattens `episodes[]` (or `seasons[].episodes[]`) into one list. */
export function flattenEpisodes(drama: DramaDTO | null): EpisodeDTO[] {
  if (!drama) return [];
  if (Array.isArray(drama.episodes) && drama.episodes.length > 0) return drama.episodes;
  const result: EpisodeDTO[] = [];
  for (const season of drama.seasons ?? []) {
    const seasonNumber = season.number ?? season.season ?? 1;
    for (const episode of season.episodes ?? []) {
      result.push({
        ...episode,
        season: episode.season ?? episode.seasonNumber ?? seasonNumber,
      });
    }
  }
  return result;
}

function coverageEpisodeKeys(items?: Array<number | CoverageMissing>): Set<string> {
  const result = new Set<string>();
  for (const item of items ?? []) {
    let season = 1;
    let episode = 0;
    if (typeof item === 'number') {
      episode = item;
    } else {
      season = item.season ?? 1;
      episode = item.episode ?? item.episodeNumber ?? 0;
    }
    if (episode > 0) result.add(`${season}:${episode}`);
  }
  return result;
}

export function missingEpisodeKeys(coverage?: CoverageDTO | null): Set<string> {
  return coverageEpisodeKeys(coverage?.missing);
}

/** Episodes past the aired boundary; they must not be queued as downloads. */
export function upcomingEpisodeKeys(coverage?: CoverageDTO | null): Set<string> {
  return coverageEpisodeKeys(coverage?.upcoming);
}

export function missingCount(coverage?: CoverageDTO | null): number | null {
  if (!coverage) return null;
  if (typeof coverage.missingTotal === 'number') return coverage.missingTotal;
  if (Array.isArray(coverage.missing)) return coverage.missing.length;
  return null;
}

export function upcomingCount(coverage?: CoverageDTO | null): number | null {
  if (!coverage) return null;
  if (typeof coverage.upcomingCount === 'number') return coverage.upcomingCount;
  if (Array.isArray(coverage.upcoming)) return coverage.upcoming.length;
  return null;
}

export function knownAiredEpisode(coverage?: CoverageDTO | null): number | null {
  const value = coverage?.knownAiredEpisode;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export interface AiredBoundary {
  episode: number;
  source: 'manual' | 'auto';
  /** `manual`, `auto` (own evidence) or `cross` (another source is ahead). */
  sourceDetail: 'manual' | 'auto' | 'cross';
}

/**
 * Manual `drama.airedEpisodes` wins; otherwise use the backend-inferred boundary.
 * Returns null on old backends where neither field exists.
 */
export function airedBoundary(drama: DramaDTO | null): AiredBoundary | null {
  if (!drama) return null;
  if (typeof drama.airedEpisodes === 'number' && Number.isFinite(drama.airedEpisodes)) {
    return { episode: drama.airedEpisodes, source: 'manual', sourceDetail: 'manual' };
  }
  const inferred = knownAiredEpisode(drama.coverage);
  if (inferred === null) return null;
  const cross = drama.coverage?.airedBoundarySource === 'cross_observed';
  return { episode: inferred, source: 'auto', sourceDetail: cross ? 'cross' : 'auto' };
}

export function coverageTotal(drama: DramaDTO | null): number | null {
  if (!drama) return null;
  return drama.coverage?.total ?? drama.totalEpisodes ?? null;
}

export function subscriptionOf(drama: DramaDTO | null): SubscriptionDTO | null {
  if (!drama) return null;
  if (drama.subscription) return drama.subscription;
  const list = drama.subscriptions;
  return list && list.length > 0 ? (list[0] ?? null) : null;
}

export function candidateSeason(candidate: CandidateDTO): number | null {
  if (typeof candidate.seasonNumber === 'number') return candidate.seasonNumber;
  const parsed = candidate.parsed;
  if (parsed && typeof parsed.season === 'number') return parsed.season;
  return null;
}

export function candidateEpisode(candidate: CandidateDTO): number | null {
  if (typeof candidate.episodeNumber === 'number') return candidate.episodeNumber;
  const parsed = candidate.parsed;
  if (parsed && typeof parsed.episode === 'number') return parsed.episode;
  return null;
}

export function candidateQuality(candidate: CandidateDTO): string | null {
  if (candidate.quality) return candidate.quality;
  const parsed = candidate.parsed;
  return parsed && typeof parsed.quality === 'string' ? parsed.quality : null;
}

export interface LibraryFileRef {
  season: number;
  episode: number;
  file: MediaFileDTO;
}

export function libraryFileRefs(group: LibraryGroupDTO | null): LibraryFileRef[] {
  if (!group) return [];
  const result: LibraryFileRef[] = [];
  for (const season of group.seasons) {
    for (const episode of season.episodes) {
      for (const file of episode.mediaFiles) {
        result.push({ season: season.season, episode: episode.episodeNumber, file });
      }
    }
  }
  return result;
}

export function librarySeasonList(group: LibraryGroupDTO | null): LibrarySeasonDTO[] {
  return group?.seasons ?? [];
}

export function libraryFileCount(group: LibraryGroupDTO | null): number {
  return libraryFileRefs(group).length;
}

export function libraryTotalFiles(groups: LibraryGroupDTO[]): number {
  return groups.reduce((sum, group) => sum + libraryFileCount(group), 0);
}

export function libraryTotalBytes(groups: LibraryGroupDTO[]): number {
  let total = 0;
  for (const group of groups) {
    for (const ref of libraryFileRefs(group)) {
      if (typeof ref.file.sizeBytes === 'number') total += ref.file.sizeBytes;
    }
  }
  return total;
}

/**
 * The bot prints the episode number both in the title and in its own column.
 * Only an explicit marker that repeats `episode` is dropped; a bare trailing
 * number stays, because it may be part of the name rather than an episode.
 */
export function botResultTitle(result: BotResultEntry): string {
  const title = result.title.trim();
  const episode = result.episode;
  if (!title || episode === null) return title;
  const match = /(?:^|[\s·._-]+)(?:第\s*0*(\d{1,4})\s*[集话期]|(?:EP?|E)\.?\s*0*(\d{1,4}))$/i.exec(title);
  if (!match) return title;
  const value = Number(match[1] ?? match[2]);
  if (value !== episode) return title;
  const stripped = title.slice(0, match.index).replace(/[\s·._-]+$/, '').trim();
  return stripped || title;
}
