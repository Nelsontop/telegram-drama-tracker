import type { FastifyInstance, FastifyRequest } from 'fastify';
import { get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, oneOf, optionalBool, optionalInt } from '../lib/validate.ts';
import {
  INVENTORY_LIMIT_DEFAULT,
  INVENTORY_LIMIT_MAX,
  PROBLEM_LIMIT_DEFAULT,
  PROBLEM_LIMIT_MAX,
  listMediaProblems,
  scanMediaInventory,
  type MediaProblemPage,
} from '../services/inventory.ts';
import { buildLibraryGroups } from '../services/media-file-read.ts';
import { WIRE_MEDIA_PROBLEM_TYPES } from '../../../shared/wire.ts';
import type { WireInventoryScanResult, WireLibraryDrama, WireLibraryResponse } from '../../../shared/wire.ts';

/**
 * Library / media inventory routes (contract §5). A "group" is one drama with
 * its seasons and episodes; each episode lists all archived media files.
 *
 * The `media_files` projection, absolute-path fallback and wire serialization
 * live in `services/media-file-read.ts` (which reuses the single media-root
 * path resolver); this route only validates parameters and wraps the grouped
 * result in the response shape.
 */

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
