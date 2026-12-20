/**
 * Media-file read model — the one owner of how a stored `media_files` row is
 * read and exposed on the wire: the serialised columns, the `WireMediaFile`
 * shape, the media-root escape rule at the wire boundary (`absolutePath`), the
 * library grouping, and the task-detail read.
 *
 * Why this module exists: the library route carried the serializer and the
 * tasks route imported it while restating the same SQL projection. Keeping the
 * projection and serializer here means a new wire field moves one column list
 * and one serializer, and both endpoints stay in step.
 */

import { all, get } from '../db/index.ts';
import { resolveMediaAbsolutePath } from './archive.ts';
import { visibleMediaSql, type MediaFileRow } from './media-files.ts';
import type {
  WireLibraryEpisode,
  WireLibraryGroup,
  WireLibrarySeason,
  WireMediaFile,
} from '../../../shared/wire.ts';

/** The `media_files` columns `mediaFileDto` reads (`segment_index`/`duration_seconds`/`created_at` are not serialised). */
export type MediaFileDtoRow = Pick<
  MediaFileRow,
  | 'id'
  | 'drama_id'
  | 'episode_id'
  | 'task_id'
  | 'quality'
  | 'path'
  | 'size_bytes'
  | 'sha256'
  | 'verify_state'
  | 'merged_at'
  | 'merged_segment_count'
  | 'archived_at'
>;

/** `MediaFileDtoRow` as a SQL projection (one list, so it cannot drift from the DTO). */
const MEDIA_FILE_COLUMNS = `m.id, m.drama_id, m.episode_id, m.task_id, m.quality, m.path,
  m.size_bytes, m.sha256, m.verify_state, m.merged_at, m.merged_segment_count, m.archived_at`;

/** One `media_files` row as the API exposes it; a path escaping the media root becomes `null`. */
export function mediaFileDto(row: MediaFileDtoRow): WireMediaFile {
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

interface LibraryRow extends MediaFileDtoRow {
  season_number: number;
  episode_number: number;
  episode_title: string | null;
  episode_air_date: string | null;
  episode_part: number | null;
  drama_title: string;
}

/**
 * The library groups (`GET /api/library` when `dramaId` is omitted, or one
 * drama's seasons for `GET /api/library/dramas/:id`).
 */
export function buildLibraryGroups(dramaId?: number): WireLibraryGroup[] {
  const projection = `SELECT ${MEDIA_FILE_COLUMNS}, e.season_number, e.episode_number,
                  e.title AS episode_title,
                  e.air_date AS episode_air_date, e.part AS episode_part,
                  d.title AS drama_title
             FROM media_files m
             JOIN episodes e ON e.id = m.episode_id
             JOIN dramas d ON d.id = m.drama_id`;
  const rows =
    dramaId === undefined
      ? all<LibraryRow>(
          `${projection}
            WHERE ${visibleMediaSql('m')}
            ORDER BY d.title COLLATE NOCASE ASC, e.season_number ASC, e.episode_number ASC, m.id ASC`,
        )
      : all<LibraryRow>(
          `${projection}
            WHERE m.drama_id = ? AND ${visibleMediaSql('m')}
            ORDER BY e.season_number ASC, e.episode_number ASC, m.id ASC`,
          dramaId,
        );

  // Keyed index, not `Array.find`: the previous version scanned each group's
  // season list and each season's episode list once per media row, i.e. O(rows ×
  // units) — invisible at 141 rows, quadratic as the library grows.
  interface SeasonBuilder {
    dto: WireLibrarySeason;
    episodes: Map<number, WireLibraryEpisode>;
  }
  const groups = new Map<number, { group: WireLibraryGroup; seasons: Map<number, SeasonBuilder> }>();
  for (const row of rows) {
    let builder = groups.get(row.drama_id);
    if (!builder) {
      builder = {
        group: { dramaId: row.drama_id, title: row.drama_title, seasons: [] },
        seasons: new Map(),
      };
      groups.set(row.drama_id, builder);
    }
    let season = builder.seasons.get(row.season_number);
    if (!season) {
      season = { dto: { season: row.season_number, episodes: [] }, episodes: new Map() };
      builder.seasons.set(row.season_number, season);
    }
    let episode = season.episodes.get(row.episode_number);
    if (!episode) {
      episode = {
        episodeNumber: row.episode_number,
        title: row.episode_title,
        airDate: row.episode_air_date ?? null,
        part: row.episode_part ?? null,
        mediaFiles: [],
      };
      season.episodes.set(row.episode_number, episode);
      season.dto.episodes.push(episode);
    }
    episode.mediaFiles.push(mediaFileDto(row));
  }
  for (const { group, seasons } of groups.values()) {
    for (const { dto } of seasons.values()) group.seasons.push(dto);
    group.seasons.sort((a, b) => a.season - b.season);
    for (const season of group.seasons) {
      season.episodes.sort((a, b) => a.episodeNumber - b.episodeNumber);
    }
  }
  return [...groups.values()].map((entry) => entry.group);
}

/**
 * The media file the task detail exposes (`GET /api/tasks/:id`'s `mediaFile`),
 * or `null` when the task has none. A task owns at most one archived file; the
 * lowest id is read when legacy rows happen to share a task id.
 */
export function getTaskMediaFile(taskId: number): WireMediaFile | null {
  const row = get<MediaFileDtoRow>(
    `SELECT ${MEDIA_FILE_COLUMNS}
       FROM media_files AS m
      WHERE m.task_id = ? AND ${visibleMediaSql('m')}
      ORDER BY m.id ASC
      LIMIT 1`,
    taskId,
  );
  return row ? mediaFileDto(row) : null;
}
