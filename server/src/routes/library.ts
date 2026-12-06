import type { FastifyInstance } from 'fastify';
import { all, get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { idParam } from '../lib/validate.ts';
import { resolveMediaAbsolutePath, type MediaFileRow } from '../services/archive.ts';
import type {
  WireLibraryDrama,
  WireLibraryEpisode,
  WireLibraryGroup,
  WireLibraryResponse,
  WireLibrarySeason,
  WireMediaFile,
} from '../../../shared/wire.ts';

/**
 * Library / media inventory routes (contract §5). A "group" is one drama with
 * its seasons and episodes; each episode lists all archived media files.
 *
 * The `media_files` row shape (segment/merge columns included) is the archive
 * module's type; this route only projects it into the DTO, so it never declares
 * the columns again.
 */

export type { MediaFileRow } from '../services/archive.ts';

interface LibraryRow extends MediaFileRow {
  season_number: number;
  episode_number: number;
  episode_title: string | null;
  episode_air_date: string | null;
  episode_part: number | null;
  drama_title: string;
}

/**
 * The library shapes are declared once in `shared/wire.ts` (`mediaFileDto` /
 * `buildLibraryGroups` name them as return types, the web client re-uses them);
 * the historical names stay for existing importers.
 */
export type MediaFileDTO = WireMediaFile;
export type LibraryEpisodeDTO = WireLibraryEpisode;
export type LibrarySeasonDTO = WireLibrarySeason;
export type LibraryGroupDTO = WireLibraryGroup;

export function mediaFileDto(row: MediaFileRow): WireMediaFile {
  let absolutePath: string | null = null;
  try {
    absolutePath = resolveMediaAbsolutePath(row.path);
  } catch {
    absolutePath = null;
  }
  return {
    id: row.id,
    dramaId: row.drama_id,
    episodeId: row.episode_id,
    taskId: row.task_id,
    quality: row.quality,
    path: row.path,
    absolutePath,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    verifyState: row.verify_state,
    mergedAt: row.merged_at ?? null,
    mergedSegmentCount: row.merged_segment_count ?? null,
    archivedAt: row.archived_at,
  };
}

export function buildLibraryGroups(dramaId?: number): WireLibraryGroup[] {
  const rows =
    dramaId === undefined
      ? all<LibraryRow>(
          `SELECT m.*, e.season_number, e.episode_number, e.title AS episode_title,
                  e.air_date AS episode_air_date, e.part AS episode_part,
                  d.title AS drama_title
             FROM media_files m
             JOIN episodes e ON e.id = m.episode_id
             JOIN dramas d ON d.id = m.drama_id
            ORDER BY d.title COLLATE NOCASE ASC, e.season_number ASC, e.episode_number ASC, m.id ASC`,
        )
      : all<LibraryRow>(
          `SELECT m.*, e.season_number, e.episode_number, e.title AS episode_title,
                  e.air_date AS episode_air_date, e.part AS episode_part,
                  d.title AS drama_title
             FROM media_files m
             JOIN episodes e ON e.id = m.episode_id
             JOIN dramas d ON d.id = m.drama_id
            WHERE m.drama_id = ?
            ORDER BY e.season_number ASC, e.episode_number ASC, m.id ASC`,
          dramaId,
        );

  const groups = new Map<number, WireLibraryGroup>();
  for (const row of rows) {
    let group = groups.get(row.drama_id);
    if (!group) {
      group = { dramaId: row.drama_id, title: row.drama_title, seasons: [] };
      groups.set(row.drama_id, group);
    }
    let season = group.seasons.find((item) => item.season === row.season_number);
    if (!season) {
      season = { season: row.season_number, episodes: [] };
      group.seasons.push(season);
    }
    let episode = season.episodes.find((item) => item.episodeNumber === row.episode_number);
    if (!episode) {
      episode = {
        episodeNumber: row.episode_number,
        title: row.episode_title,
        airDate: row.episode_air_date ?? null,
        part: row.episode_part ?? null,
        mediaFiles: [],
      };
      season.episodes.push(episode);
    }
    episode.mediaFiles.push(mediaFileDto(row));
  }
  for (const group of groups.values()) {
    group.seasons.sort((a, b) => a.season - b.season);
    for (const season of group.seasons) {
      season.episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    }
  }
  return [...groups.values()];
}

export function register(app: FastifyInstance): void {
  app.get('/api/library', async (): Promise<WireLibraryResponse> => {
    return { groups: buildLibraryGroups() };
  });

  app.get('/api/library/dramas/:id', async (request): Promise<WireLibraryDrama> => {
    const dramaId = idParam((request.params as { id?: string }).id);
    const drama = get<{ id: number; title: string }>('SELECT id, title FROM dramas WHERE id = ?', dramaId);
    if (!drama) throw errors.notFound('剧集不存在');
    const group = buildLibraryGroups(dramaId)[0];
    return {
      dramaId: drama.id,
      title: drama.title,
      seasons: group?.seasons ?? [],
    };
  });
}
