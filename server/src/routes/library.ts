import type { FastifyInstance, FastifyRequest } from 'fastify';
import { all, get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, oneOf, optionalBool, optionalInt } from '../lib/validate.ts';
import { resolveMediaAbsolutePath, type MediaFileRow } from '../services/archive.ts';
import {
  INVENTORY_LIMIT_DEFAULT,
  INVENTORY_LIMIT_MAX,
  PROBLEM_LIMIT_DEFAULT,
  PROBLEM_LIMIT_MAX,
  listMediaProblems,
  scanMediaInventory,
  type MediaProblemPage,
} from '../services/inventory.ts';
import { WIRE_MEDIA_PROBLEM_TYPES } from '../../../shared/wire.ts';
import type {
  WireInventoryScanResult,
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

interface LibraryRow extends MediaFileDtoRow {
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
            ORDER BY d.title COLLATE NOCASE ASC, e.season_number ASC, e.episode_number ASC, m.id ASC`,
        )
      : all<LibraryRow>(
          `${projection}
            WHERE m.drama_id = ?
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

function readQuery(request: FastifyRequest): Record<string, string | undefined> {
  return (request.query ?? {}) as Record<string, string | undefined>;
}

/** A body that may be absent: no body is the same as `{}` (the defaults apply). */
function optionalBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  return bodyObject(body);
}

/**
 * `limit` is a protection cap, not a knob: out of range is a 400 with the range
 * in the message (the same convention `/api/dramas/:id/candidates` uses), so a
 * caller never silently gets a different window than it asked for.
 */
function boundedInt(
  source: Record<string, unknown>,
  field: string,
  fallback: number,
  max: number,
  label: string,
): number {
  const value = optionalInt(source, field, { min: 1, max, label });
  if (value === undefined || value === null) return fallback;
  return value;
}

export function register(app: FastifyInstance): void {
  app.get('/api/library', async (): Promise<WireLibraryResponse> => {
    return { groups: buildLibraryGroups() };
  });

  /**
   * `POST /api/library/verify` — one bounded inventory pass.
   *
   * Admin session + the `x-dsh-client` mutation header are enforced globally by
   * `app.ts` (this router never repeats them). The body is optional: with none,
   * the pass is the first window of the whole library, `stat` only.
   */
  app.post('/api/library/verify', async (request): Promise<WireInventoryScanResult> => {
    const body = optionalBody(request.body);
    const dramaId = optionalInt(body, 'dramaId', { min: 1, label: '剧集' }) ?? null;
    const limit = boundedInt(body, 'limit', INVENTORY_LIMIT_DEFAULT, INVENTORY_LIMIT_MAX, '每批条数');
    const offset = optionalInt(body, 'offset', { min: 0, label: '偏移' }) ?? 0;
    const hash = optionalBool(body, 'hash', '哈希校验') ?? false;
    return scanMediaInventory({ dramaId, limit, offset, hash });
  });

  /**
   * `GET /api/library/problems?type=&limit=&offset=` — problem rows, paged.
   *
   * `type` is one of `missing|size_mismatch|hash_mismatch`; the answer carries the
   * three per-kind counts so the page can label its tabs without extra requests.
   */
  app.get('/api/library/problems', async (request): Promise<MediaProblemPage> => {
    const query = readQuery(request);
    const type = oneOf({ type: query.type }, 'type', WIRE_MEDIA_PROBLEM_TYPES, '问题类型') ?? 'missing';
    const limit = boundedInt(query, 'limit', PROBLEM_LIMIT_DEFAULT, PROBLEM_LIMIT_MAX, '每页条数');
    const offset = optionalInt(query, 'offset', { min: 0, label: '偏移' }) ?? 0;
    const dramaId = optionalInt(query, 'dramaId', { min: 1, label: '剧集' }) ?? null;
    return listMediaProblems({ type, limit, offset, dramaId });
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
