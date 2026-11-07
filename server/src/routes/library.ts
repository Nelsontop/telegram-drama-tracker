import type { FastifyInstance } from 'fastify';
import { all, get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { idParam } from '../lib/validate.ts';
import { resolveMediaAbsolutePath } from '../services/archive.ts';

/**
 * Library / media inventory routes (contract §5). A "group" is one drama with
 * its seasons and episodes; each episode lists all archived media files.
 */

export interface MediaFileRow {
  id: number;
  drama_id: number;
  episode_id: number;
  task_id: number | null;
  quality: string | null;
  path: string;
  size_bytes: number;
  sha256: string;
  verify_state: string;
  merged_at?: string | null;
  merged_segment_count?: number | null;
  archived_at: string;
  created_at: string;
}

interface LibraryRow extends MediaFileRow {
  season_number: number;
  episode_number: number;
  episode_title: string | null;
  drama_title: string;
}

export interface MediaFileDTO {
  id: number;
  dramaId: number;
  episodeId: number;
  taskId: number | null;
  quality: string | null;
  path: string;
  absolutePath: string | null;
  sizeBytes: number;
  sha256: string;
  verifyState: string;
  /** Merge product marker / highest merged segment (migration 028, additive). */
  mergedAt?: string | null;
  mergedSegmentCount?: number | null;
  archivedAt: string;
}

export interface LibraryEpisodeDTO {
  episodeNumber: number;
  title: string | null;
  mediaFiles: MediaFileDTO[];
}

export interface LibrarySeasonDTO {
  season: number;
  episodes: LibraryEpisodeDTO[];
}

export interface LibraryGroupDTO {
  dramaId: number;
  title: string;
  seasons: LibrarySeasonDTO[];
}

export function mediaFileDto(row: MediaFileRow): MediaFileDTO {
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

export function buildLibraryGroups(dramaId?: number): LibraryGroupDTO[] {
  const rows =
    dramaId === undefined
      ? all<LibraryRow>(
          `SELECT m.*, e.season_number, e.episode_number, e.title AS episode_title,
                  d.title AS drama_title
             FROM media_files m
             JOIN episodes e ON e.id = m.episode_id
             JOIN dramas d ON d.id = m.drama_id
            ORDER BY d.title COLLATE NOCASE ASC, e.season_number ASC, e.episode_number ASC, m.id ASC`,
        )
      : all<LibraryRow>(
          `SELECT m.*, e.season_number, e.episode_number, e.title AS episode_title,
                  d.title AS drama_title
             FROM media_files m
             JOIN episodes e ON e.id = m.episode_id
             JOIN dramas d ON d.id = m.drama_id
            WHERE m.drama_id = ?
            ORDER BY e.season_number ASC, e.episode_number ASC, m.id ASC`,
          dramaId,
        );

  const groups = new Map<number, LibraryGroupDTO>();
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
  app.get('/api/library', async () => {
    return { groups: buildLibraryGroups() };
  });

  app.get('/api/library/dramas/:id', async (request) => {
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
