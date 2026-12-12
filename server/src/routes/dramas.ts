/**
 * VS03 routes: dramas CRUD, subscription rule draft, candidate preview, human
 * confirmation/rejection, episode listing and coverage recompute.
 * Contract: docs/implementation/api-contract.md §4.
 *
 * Fastify auto-loads every `routes/*.ts` that exports `register()` (see app.ts).
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CANDIDATE_VERDICTS } from '../../../shared/taxonomy.ts';
import {
  CANDIDATE_REVIEW_STATES,
  DRAMA_STATUSES,
  confirmCandidate,
  createDrama,
  deleteDrama,
  getDramaDetail,
  CANDIDATE_OFFSET_MAX,
  clampCandidateLimit,
  listCandidatesPage,
  listDramas,
  listEpisodes,
  previewCandidates,
  recomputeCoverage,
  rejectCandidate,
  saveSubscription,
  updateDrama,
  type DramaInput,
  type DramaPatch,
  type EpisodeDTO,
  type SeasonSummary,
  type SubscriptionInput,
} from '../services/catalog.ts';
import { QUALITY_INPUT_HINT, normalizeQuality, type Quality } from '../services/matcher.ts';
import {
  findSubscriptionByDrama,
  refreshCrossSourceCandidates,
  scanSubscriptionNow,
  type ManualScanResult,
} from '../services/scheduler.ts';
import { deriveAiredBoundary, resolveDramaVarietyFormat } from '../services/coverage.ts';
import {
  listSizeBlockedResources,
  sizeFloorBytesForSubscription,
} from '../services/size-blocked.ts';
import { requestDownload, refusalError } from '../services/download-intent.ts';
import { all, get, run } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';
import {
  applyManualMetadata,
  dramaPosterFile,
  metadataAuditRecord,
  refreshDramaMetadata,
  type ManualMetadataInput,
  type MetadataAuditRecord,
} from '../services/metadata/index.ts';
import type {
  WireCandidate,
  WireCoverage,
  WireDrama,
  WireSizeBlockedResource,
  WireSubscription,
} from '../../../shared/wire.ts';
import { enqueueDramaMetadata, runMetadataSerial } from '../services/metadata/queue.ts';
import { AppError, errors } from '../lib/errors.ts';
import { readFile } from 'node:fs/promises';
import {
  bodyObject,
  idParam,
  oneOf,
  optionalBool,
  optionalInt,
  optionalString,
  optionalStringList,
  requiredString,
} from '../lib/validate.ts';

const CONFIRM_REVIEW_STATES = ['confirmed'] as const;

/** task-36 frontend contract: only these review-state filters are accepted. */
const CANDIDATE_FILTER_STATES = ['needs_review', 'confirmed', 'rejected'] as const;


/**
 * `GET /api/dramas/:id?include=` — what the detail payload must carry beyond the
 * default. `candidates` and its alias `all` opt back into the full candidate
 * list; the vocabulary is closed on purpose (an unknown value is a client error,
 * like every other enumerated query parameter in this router).
 */
const DRAMA_DETAIL_INCLUDE = ['candidates', 'all'] as const;

/** task-35: tv/variety/movie classification vocabulary (unknown = not classified yet). */
const DRAMA_MEDIA_TYPES = ['unknown', 'tv', 'variety', 'movie'] as const;
type DramaMediaType = (typeof DRAMA_MEDIA_TYPES)[number];

function parseMediaTypeField(body: Record<string, unknown>): DramaMediaType | undefined {
  if (body.mediaType === undefined) return undefined;
  return oneOf(body, 'mediaType', DRAMA_MEDIA_TYPES, '媒体类型');
}

function readDramaMediaType(dramaId: number): DramaMediaType {
  const row = get<{ media_type: string }>('SELECT media_type FROM dramas WHERE id = ?', dramaId);
  const value = row?.media_type;
  return value === 'tv' || value === 'variety' || value === 'movie' ? value : 'unknown';
}

function writeDramaMediaType(dramaId: number, value: DramaMediaType): void {
  run('UPDATE dramas SET media_type = ? WHERE id = ?', value, dramaId);
}

/** PATCH is an explicit user action → audit it as provider=manual/confidence=1. */
function writeDramaMediaTypeManual(dramaId: number, value: DramaMediaType): void {
  run(
    `UPDATE dramas SET media_type = ?, metadata_provider = 'manual', metadata_confidence = 1,
       metadata_fetched_at = ?, metadata_note = ?
     WHERE id = ?`,
    value,
    nowIso(),
    '用户手动设置媒体类型',
    dramaId,
  );
}

/**
 * `POST /api/dramas/:id/scan` — the scan outcome plus the detail-page rescue
 * list. `sizeBlocked` is the one wire declaration of that resource
 * (`services/size-blocked.ts` produces it).
 */
type DramaScanPayload = {
  scan: ManualScanResult;
  subscription: { id: number; enabled: boolean };
  sizeBlocked: WireSizeBlockedResource[];
  sizeFloorBytes: number;
  hint?: ScanHint | null;
};

/**
 * `GET /api/dramas/:id` — one copy of the drama (no nested `drama` duplicate:
 * the flat object *is* the drama), the flat metadata audit and the aggregates.
 * Composed from the owners' declarations instead of restating any of them.
 *
 * `candidates` is present but **empty by default**: the list is the whole
 * subscription history (14 258 rows / 11.8 MB for the largest drama in the
 * reference database) and no page reads it from here. `?include=candidates`
 * (alias `?include=all`) opts back into the full list; see
 * `catalog.getDramaDetail()`.
 */
type DramaDetailPayload = WireDrama &
  MetadataAuditRecord & {
    seasons: SeasonSummary[];
    episodes: EpisodeDTO[];
    subscription: WireSubscription | null;
    /** One page (default 1000, max 5000); empty without `?include=candidates`. */
    candidates: WireCandidate[];
    /** Matching candidates in total, ignoring the page; `0` without the include. */
    candidatesTotal: number;
    /** `candidateOffset + candidates.length < candidatesTotal`; `false` without the include. */
    candidatesTruncated: boolean;
    coverage: WireCoverage;
  };

/** `GET /api/dramas` — a list row is the drama plus two metadata columns. */
type DramaListPayload = { dramas: (WireDrama & Pick<MetadataAuditRecord, 'mediaType' | 'synopsis'>)[] };

function attachListMetadata<T extends { id: number }>(
  dramas: T[],
): (T & { mediaType: DramaMediaType; synopsis: string | null })[] {
  const rows = all<{ id: number; media_type: string; synopsis: string | null }>(
    'SELECT id, media_type, synopsis FROM dramas',
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return dramas.map((drama) => {
    const row = byId.get(drama.id);
    const value = row?.media_type;
    return {
      ...drama,
      mediaType: value === 'tv' || value === 'variety' || value === 'movie' ? value : 'unknown',
      synopsis: row?.synopsis ?? null,
    };
  });
}

function pathId(params: unknown): number {
  return idParam((params as { id?: string }).id);
}

function optionalBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  return bodyObject(body);
}

function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw errors.badRequest('时区不合法（例如 Asia/Shanghai）');
  }
}

export type ScanHintCode = 'no_messages_scanned' | 'no_candidates_matched' | 'no_missing_to_queue';

/** Actionable feedback for the "立即扫描补集" button (additive, no contract change). */
export interface ScanHint {
  code: ScanHintCode;
  message: string;
  suggestion?: string;
  /** Episodes beyond the aired boundary (unaired); never queued as tasks. */
  upcomingCount?: number;
  /** Aired boundary used by this scan (`0` = nothing aired yet). */
  airedBoundary?: number;
}

function buildScanHint(scan: ManualScanResult, dateMode = false): ScanHint | null {
  if (scan.scanned === 0) {
    return {
      code: 'no_messages_scanned',
      message:
        '本次扫描未读到任何消息：可能是 Web 适配器版本问题（0 条扫描问题修复中）、频道为空或来源不可访问',
      suggestion: '前往「来源管理」对该频道执行「诊断」，确认频道可访问、适配器版本匹配后重试',
    };
  }
  // A manual scan that re-queued failed tasks did do something: never answer
  // "没有可补的缺集".
  if (scan.tasksRetried > 0) return null;
  // task-36: movie mode has no episodes — explain single-resource state instead of
  // "缺集".
  if (scan.mediaType === 'movie') {
    if (scan.tasksCreated > 0) return null;
    // `ingested` only counts new/changed rows: a repeat scan of an already
    // matched movie has 0 there but still holds a candidate.
    if (scan.ingested === 0 && scan.matchedCandidates === 0) {
      return {
        code: 'no_candidates_matched',
        message: `本次读取到 ${scan.scanned} 条消息，但没有匹配到电影资源：请检查剧名/别名与画质偏好`,
        suggestion: '确认电影资源标题包含剧名或别名；必要时调整画质偏好后重新扫描',
      };
    }
    return {
      code: 'no_missing_to_queue',
      message: `已发现 ${Math.max(scan.ingested, scan.matchedCandidates)} 条电影候选，但未创建任务（可能已入库或已有进行中的任务）`,
      suggestion: '如需重新下载，请先在任务中心确认现有任务状态',
    };
  }
  // `ingested === 0` alone is not "no match": an unchanged channel re-scan
  // re-reports the candidates that are already stored (matchedCandidates).
  if (scan.ingested === 0 && scan.matchedCandidates === 0) {
    return {
      code: 'no_candidates_matched',
      message: `本次读取到 ${scan.scanned} 条消息，但没有匹配到新候选：请检查剧名/别名、包含/排除词与画质偏好`,
      suggestion: '在剧集详情页确认规则（别名、关键词、画质偏好）后重新扫描',
    };
  }
  if (scan.tasksCreated === 0) {
    // Date-named variety counts 期: there is no episode ladder, so talk about 缺期.
    if (dateMode) {
      return {
        code: 'no_missing_to_queue',
        message: `已发现 ${Math.max(scan.ingested, scan.matchedCandidates)} 条候选，但没有可补的缺期（可能已入库或不在订阅范围内）`,
        suggestion: '检查订阅规则，点击缺期格重试或重新扫描',
      };
    }
    const upcomingNote =
      scan.upcomingCount > 0
        ? `；已播到第 ${scan.airedBoundary} 集，第 ${scan.airedBoundary + 1} 集起共 ${scan.upcomingCount} 集尚未播出，不会创建任务`
        : '';
    return {
      code: 'no_missing_to_queue',
      message: `已发现 ${Math.max(scan.ingested, scan.matchedCandidates)} 条候选，但没有可补的缺集（可能已入库或不在订阅范围内）${upcomingNote}`,
      suggestion:
        scan.upcomingCount > 0
          ? '未播出的集会等来源更新（或手动设置已播集数）后再补；可在「编辑剧集」填写已播集数'
          : '检查订阅起始集/总集数，点击缺集格重试或检查订阅规则',
      upcomingCount: scan.upcomingCount,
      airedBoundary: scan.airedBoundary,
    };
  }
  return null;
}

/** Candidate selection for the manual "download this episode" action. */

function telegramScanError(error: unknown): AppError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('尚未授权') || message.includes('维护')) {
    return errors.conflict(message);
  }
  return errors.serviceUnavailable(`手动扫描失败：${message}`);
}

function parseDramaInput(body: Record<string, unknown>): DramaInput {
  return {
    title: requiredString(body, 'title', { min: 1, max: 200, label: '剧名' }),
    aliases:
      optionalStringList(body, 'aliases', { maxItems: 20, maxLength: 64, label: '别名' }) ?? [],
    year: optionalInt(body, 'year', { min: 1900, max: 2100, label: '年份' }) ?? null,
    totalEpisodes:
      optionalInt(body, 'totalEpisodes', { min: 1, max: 10000, label: '总集数' }) ?? null,
    status: oneOf(body, 'status', DRAMA_STATUSES, '状态') ?? 'watching',
    posterUrl: optionalString(body, 'posterUrl', { max: 2048, label: '海报地址' }) ?? null,
    notes: optionalString(body, 'notes', { max: 2000, label: '备注' }) ?? null,
  };
}

function parseDramaPatch(body: Record<string, unknown>): DramaPatch {
  const patch: DramaPatch = {};
  if (body.title !== undefined) {
    patch.title = requiredString(body, 'title', { min: 1, max: 200, label: '剧名' });
  }
  if (body.aliases !== undefined) {
    patch.aliases =
      optionalStringList(body, 'aliases', { maxItems: 20, maxLength: 64, label: '别名' }) ?? [];
  }
  if (body.year !== undefined) {
    patch.year = optionalInt(body, 'year', { min: 1900, max: 2100, label: '年份' }) ?? null;
  }
  if (body.totalEpisodes !== undefined) {
    patch.totalEpisodes =
      optionalInt(body, 'totalEpisodes', { min: 1, max: 10000, label: '总集数' }) ?? null;
  }
  if (body.airedEpisodes !== undefined) {
    // task-21: manual aired boundary; `0` = nothing aired yet, `null` clears it.
    patch.airedEpisodes =
      optionalInt(body, 'airedEpisodes', { min: 0, max: 9999, label: '已播集数' }) ?? null;
  }
  if (body.status !== undefined) {
    patch.status = oneOf(body, 'status', DRAMA_STATUSES, '状态');
  }
  if (body.posterUrl !== undefined) {
    patch.posterUrl = optionalString(body, 'posterUrl', { max: 2048, label: '海报地址' }) ?? null;
  }
  if (body.notes !== undefined) {
    patch.notes = optionalString(body, 'notes', { max: 2000, label: '备注' }) ?? null;
  }
  return patch;
}

/**
 * Accepts canonical quality values plus the `4K` input alias and returns only the
 * canonical value (`2160p`) for storage. Absent/`null` means "no preference".
 */
function parseQualityInput(
  body: Record<string, unknown>,
  field: string,
  label: string,
): Quality | null {
  const raw = optionalString(body, field, { max: 32, label });
  if (raw === undefined || raw === null) return null;
  const quality = normalizeQuality(raw);
  if (quality === null) {
    throw errors.badRequest(`${label}必须是 ${QUALITY_INPUT_HINT} 之一（4K 等价于 2160p）`);
  }
  return quality;
}

function parseSubscriptionInput(body: Record<string, unknown>): SubscriptionInput {
  const sourceId = optionalInt(body, 'sourceId', { min: 1, label: '来源' });
  if (sourceId === undefined || sourceId === null) throw errors.badRequest('来源不能为空');
  const qualityPref = parseQualityInput(body, 'qualityPref', '画质偏好');
  const timezoneRaw = optionalString(body, 'timezone', { max: 64, label: '时区' });
  const timezone =
    timezoneRaw === undefined || timezoneRaw === null ? 'Asia/Shanghai' : timezoneRaw;
  assertTimezone(timezone);
  return {
    sourceId,
    include: optionalStringList(body, 'include', { maxItems: 20, maxLength: 64, label: '包含词' }) ?? [],
    exclude: optionalStringList(body, 'exclude', { maxItems: 20, maxLength: 64, label: '排除词' }) ?? [],
    qualityPref,
    startEpisode: optionalInt(body, 'startEpisode', { min: 1, max: 9999, label: '起始集' }) ?? null,
    scheduleIntervalSeconds:
      optionalInt(body, 'scheduleIntervalSeconds', {
        min: 60,
        max: 86400,
        label: '检查间隔',
      }) ?? 3600,
    timezone,
    enabled: optionalBool(body, 'enabled', '启用状态') ?? false,
  };
}

function readQuery(request: FastifyRequest): Record<string, string | undefined> {
  return (request.query ?? {}) as Record<string, string | undefined>;
}

export function register(app: FastifyInstance): void {
  /* ------------------------------------------------------------- dramas */

  app.get('/api/dramas', async (request): Promise<DramaListPayload> => {
    const query = readQuery(request);
    const status = oneOf({ status: query.status }, 'status', DRAMA_STATUSES, '状态') ?? null;
    const q = optionalString({ q: query.q }, 'q', { max: 200, label: '搜索词' }) ?? null;
    return { dramas: attachListMetadata(listDramas({ status, q })) };
  });

  app.post('/api/dramas', async (request, reply) => {
    const body = bodyObject(request.body);
    const mediaType = parseMediaTypeField(body);
    const drama = createDrama(parseDramaInput(body));
    // task-35: media_type is not part of the catalog DramaInput (kept separate to
    // avoid touching catalog.ts); persist it right after creation.
    if (mediaType !== undefined && mediaType !== 'unknown') {
      writeDramaMediaType(drama.id, mediaType);
    }
    // Background enrichment: never blocks the create request (task-24).
    void enqueueDramaMetadata(drama.id).catch(() => undefined);
    void reply.code(201);
    return { drama: { ...drama, mediaType: mediaType ?? 'unknown' } };
  });

  app.get('/api/dramas/:id', async (request): Promise<DramaDetailPayload> => {
    const dramaId = pathId(request.params);
    const query = readQuery(request);
    // Absent/unknown handling follows the rest of this router: an enumerated
    // query value outside the vocabulary is a 400, an absent one is the default.
    const include = oneOf(
      { include: query.include },
      'include',
      DRAMA_DETAIL_INCLUDE,
      '包含内容',
    );
    // `candidateLimit` / `candidateOffset` page the embedded list. They are named
    // apart from this endpoint's future generic paging on purpose, and follow the
    // identical clamp/offset rules as `GET /api/dramas/:id/candidates` — one
    // shared `clampCandidateLimit`, one page window, element-identical rows.
    const candidateLimit = clampCandidateLimit(
      optionalInt(query, 'candidateLimit', { label: '候选每页条数' }),
    );
    const candidateOffset = optionalInt(query, 'candidateOffset', { min: 0, label: '候选偏移' }) ?? 0;
    const candidateAfterId = optionalInt(query, 'candidateAfterId', { min: 1, label: '候选游标' }) ?? null;
    if (candidateOffset > CANDIDATE_OFFSET_MAX) {
      throw errors.badRequest(
        `候选偏移不能大于 ${CANDIDATE_OFFSET_MAX}，大范围翻页请用 ?candidateAfterId=${CANDIDATE_OFFSET_MAX}`,
      );
    }
    if (candidateAfterId !== null && candidateOffset > 0) {
      throw errors.badRequest('candidateOffset 与 candidateAfterId 只能二选一');
    }
    const detail = getDramaDetail(dramaId, {
      includeCandidates: include !== undefined,
      candidateLimit,
      candidateOffset,
      candidateAfterId,
    });
    const metadata = metadataAuditRecord(dramaId);
    // task-36: movie details are single-resource — no seasons/episodes are exposed.
    const isMovie = metadata.mediaType === 'movie';
    // One copy of the drama: the flat object *is* the drama (the detail used to
    // repeat everything under a nested `drama` key as well).
    return {
      ...detail.drama,
      ...metadata,
      seasons: isMovie ? [] : detail.seasons,
      episodes: isMovie ? [] : detail.episodes,
      subscription: detail.subscription,
      candidates: detail.candidates,
      candidatesTotal: detail.candidatesTotal,
      candidatesTruncated: detail.candidatesTruncated,
      coverage: detail.coverage,
    };
  });

  /* -------------------------------------------------------- metadata (task-24) */

  app.post('/api/dramas/:id/metadata/refresh', async (request) => {
    const dramaId = pathId(request.params);
    const body = optionalBody(request.body);
    const force = optionalBool(body, 'force', '强制刷新') ?? false;
    // Joined to the global serial queue: never runs concurrently with creation
    // enrichment or another manual refresh.
    const result = await runMetadataSerial(() => refreshDramaMetadata(dramaId, { force }));
    const detail = getDramaDetail(dramaId);
    const metadata = metadataAuditRecord(dramaId);
    return { ...result, metadata, drama: { ...detail.drama, ...metadata } };
  });

  app.put('/api/dramas/:id/metadata', async (request) => {
    const dramaId = pathId(request.params);
    const body = bodyObject(request.body);
    const hasTotal = body.totalEpisodes !== undefined;
    const posterField = body.poster !== undefined ? 'poster' : body.posterUrl !== undefined ? 'posterUrl' : null;
    const hasExtra =
      body.synopsis !== undefined ||
      body.cast !== undefined ||
      body.directors !== undefined ||
      body.firstAirDate !== undefined ||
      body.genres !== undefined ||
      body.region !== undefined ||
      body.language !== undefined ||
      body.episodeRuntime !== undefined ||
      body.mediaType !== undefined;
    if (!hasTotal && posterField === null && !hasExtra) {
      throw errors.badRequest('请至少提供一个可覆盖字段（总集数/封面/媒体类型/简介/主演/导演/上线日期/类型/地区/语言/单集时长）');
    }
    const input: ManualMetadataInput = {};
    // task-35: manual tv/movie/unknown (provider=manual, confidence=1).
    const manualMediaType = parseMediaTypeField(body);
    if (manualMediaType !== undefined) input.mediaType = manualMediaType;
    if (hasTotal) {
      input.totalEpisodes =
        optionalInt(body, 'totalEpisodes', { min: 1, max: 10000, label: '总集数' }) ?? null;
    }
    if (posterField !== null) {
      const raw = optionalString(body, posterField, {
        max: 2048,
        label: '封面地址',
        allowEmpty: true,
      });
      if (raw === undefined || raw === null || raw === '') {
        input.poster = null;
      } else {
        if (!/^(https?:\/\/|\/)/.test(raw)) {
          throw errors.badRequest('封面地址必须是 http(s) URL 或应用内绝对路径');
        }
        input.poster = raw;
      }
    }
    if (body.synopsis !== undefined) {
      input.synopsis = optionalString(body, 'synopsis', {
        max: 2000,
        allowEmpty: true,
        label: '剧情简介',
      }) ?? null;
    }
    if (body.cast !== undefined) {
      input.cast = optionalStringList(body, 'cast', { maxItems: 30, maxLength: 60, label: '主演' }) ?? [];
    }
    if (body.directors !== undefined) {
      input.directors =
        optionalStringList(body, 'directors', { maxItems: 20, maxLength: 60, label: '导演' }) ?? [];
    }
    if (body.genres !== undefined) {
      input.genres = optionalStringList(body, 'genres', { maxItems: 20, maxLength: 30, label: '类型' }) ?? [];
    }
    if (body.firstAirDate !== undefined) {
      const raw = optionalString(body, 'firstAirDate', {
        max: 32,
        allowEmpty: true,
        label: '上线日期',
      });
      if (raw === undefined || raw === null || raw === '') {
        input.firstAirDate = null;
      } else {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          throw errors.badRequest('上线日期格式必须是 YYYY-MM-DD');
        }
        input.firstAirDate = raw;
      }
    }
    const stringExtras: Array<[keyof ManualMetadataInput, string, string]> = [
      ['region', 'region', '地区'],
      ['language', 'language', '语言'],
      ['episodeRuntime', 'episodeRuntime', '单集时长'],
    ];
    for (const [target, field, label] of stringExtras) {
      if (body[field] === undefined) continue;
      const raw = optionalString(body, field, { max: 64, allowEmpty: true, label });
      (input as Record<string, unknown>)[target] = raw === undefined || raw === null || raw === '' ? null : raw;
    }
    const metadata = await applyManualMetadata(dramaId, input);
    const detail = getDramaDetail(dramaId);
    return { metadata, drama: { ...detail.drama, ...metadata } };
  });

  app.get('/api/dramas/:id/poster', async (request, reply) => {
    const dramaId = pathId(request.params);
    const file = await dramaPosterFile(dramaId);
    if (!file) throw errors.notFound('该剧暂无本地封面');
    const buffer = await readFile(file.absolutePath);
    void reply.header('cache-control', 'private, max-age=300');
    return reply.type(file.mimeType).send(buffer);
  });

  app.patch('/api/dramas/:id', async (request) => {
    const id = pathId(request.params);
    const body = bodyObject(request.body);
    const mediaType = parseMediaTypeField(body);
    const drama = updateDrama(id, parseDramaPatch(body));
    if (mediaType !== undefined) writeDramaMediaTypeManual(id, mediaType);
    return { drama: { ...drama, mediaType: mediaType ?? readDramaMediaType(id) } };
  });

  /**
   * DELETE /api/dramas/:id[?deleteFiles=1] — delete the record and its download
   * records. Archived bytes are kept unless `?deleteFiles=1` opts in.
   */
  app.delete('/api/dramas/:id', async (request, reply) => {
    const query = readQuery(request);
    await deleteDrama(pathId(request.params), { deleteFiles: query.deleteFiles === '1' });
    return reply.code(204).send();
  });

  /* -------------------------------------------------------- subscription */

  app.put(
    '/api/dramas/:id/subscription',
    async (request): Promise<{ subscription: WireSubscription }> => {
      const id = pathId(request.params);
      const input = parseSubscriptionInput(bodyObject(request.body));
      return { subscription: saveSubscription(id, input) };
    },
  );

  /* ------------------------------------------------------------- preview */

  app.post('/api/dramas/:id/preview', async (request) => {
    const id = pathId(request.params);
    const body = optionalBody(request.body);
    const limit = optionalInt(body, 'limit', { min: 1, max: 100, label: '每页条数' }) ?? 20;
    const cursor = optionalString(body, 'cursor', { max: 128, label: '游标' }) ?? null;
    return previewCandidates(id, { limit, cursor });
  });

  /* ---------------------------------------------------------- candidates */

  app.get(
    '/api/dramas/:id/candidates',
    async (request): Promise<{
      candidates: WireCandidate[];
      total: number;
      limit: number;
      offset: number;
      truncated: boolean;
    }> => {
      const id = pathId(request.params);
      const query = readQuery(request);
      // Optional `?verdict=` narrows to one matcher outcome (e.g. `excluded` shows
      // the size-blocked candidates the default tabs hide). Combines with reviewState.
      // The accepted values are `CANDIDATE_VERDICTS` (`shared/taxonomy.ts`) — the
      // matcher's outcomes, i.e. what the column can actually hold. `rejected` is a
      // *review* state, never a stored verdict, so it answers 400 here.
      const verdict =
        oneOf({ verdict: query.verdict }, 'verdict', CANDIDATE_VERDICTS, '判定结果') ?? null;
      // task-36: server-side filter `?reviewState=needs_review|confirmed|rejected`
      // (invalid values are a client error; absent = all). With `?verdict=` the state
      // facet also accepts `auto` — that is the state matcher-excluded rows carry, so
      // `?verdict=excluded&reviewState=auto` can isolate untouched size-blocked candidates.
      const reviewState =
        oneOf(
          { reviewState: query.reviewState },
          'reviewState',
          verdict ? CANDIDATE_REVIEW_STATES : CANDIDATE_FILTER_STATES,
          '审核状态',
        ) ?? null;
      // `limit` is a protection cap, not a user knob: out of range is clamped (the
      // same convention `/api/tasks` uses) and echoed, so a caller that asked for
      // more sees what it got. `offset` is a plain cursor — negative is a 400.
      // `clampCandidateLimit` is the one rule both candidate outlets share.
      const limit = clampCandidateLimit(optionalInt(query, 'limit', { label: '每页条数' }));
      const offset = optionalInt(query, 'offset', { min: 0, label: '偏移' }) ?? 0;
      const afterId = optionalInt(query, 'afterId', { min: 1, label: '游标' }) ?? null;
      // A deep `offset` costs an O(offset) skip inside the database; beyond the
      // ceiling the answer is a 400 naming the O(limit) alternative, not a slow query.
      if (offset > CANDIDATE_OFFSET_MAX) {
        throw errors.badRequest(
          `偏移不能大于 ${CANDIDATE_OFFSET_MAX}，大范围翻页请用 ?afterId=${CANDIDATE_OFFSET_MAX}`,
        );
      }
      // Two ways to move the window, so exactly one may be given: silently
      // preferring one would answer a page the caller did not ask for.
      if (afterId !== null && offset > 0) {
        throw errors.badRequest('offset 与 afterId 只能二选一（afterId 用于大范围翻页）');
      }
      const page = listCandidatesPage(id, reviewState, verdict, { limit, offset, afterId });
      return {
        candidates: page.candidates,
        // Additive fields: an existing caller that only reads `candidates` keeps
        // working, and `total`/`truncated` are how it learns the list was capped.
        total: page.total,
        limit,
        offset,
        // Mode-correct (offset vs keyset) — computed by the reader, not here.
        truncated: page.truncated,
      };
    },
  );

  app.post('/api/candidates/:id/confirm', async (request) => {
    const candidateId = pathId(request.params);
    const body = bodyObject(request.body);
    const season = optionalInt(body, 'season', { min: 1, max: 99, label: '季号' }) ?? null;
    // Date-named variety: a synthetic episode key is 9 digits, so the field is
    // bounded loosely here and the 1–9999 rule is enforced for episode identities
    // inside `confirmCandidate()`.
    const episode = optionalInt(body, 'episode', { min: 1, max: 999_999_999, label: '集号' });
    // `airDate`/`part` may be omitted entirely: a date candidate reads its own.
    const airDate = optionalString(body, 'airDate', { max: 20, label: '播出日期' });
    const part = optionalInt(body, 'part', { min: 1, max: 2, label: '上/下部分' });
    // Optional human correction of the matcher's quality guess. `quality` is the
    // one candidate field the confirm sheet edits besides 季/集 (the parsed value
    // is a guess from the file name); absent = keep it, `null`/`''` = clear it.
    // Parsed *before* the mutation so an invalid value answers 400 without
    // confirming anything.
    const qualityGiven = body.quality !== undefined;
    const quality = qualityGiven ? parseQualityInput(body, 'quality', '画质') : null;
    const reviewState =
      oneOf(body, 'reviewState', CONFIRM_REVIEW_STATES, '审核状态') ?? 'confirmed';
    const confirmed = confirmCandidate(candidateId, {
      season,
      ...(episode !== undefined && episode !== null ? { episode } : {}),
      ...(airDate !== undefined && airDate !== null ? { airDate } : {}),
      ...(part !== undefined && part !== null ? { part } : {}),
      reviewState,
    });
    if (!qualityGiven) return confirmed;
    // `catalog.confirmCandidate` owns the row's identity (季/集/日期) and does not
    // touch quality, so the correction is written here — the same place the route
    // already writes facts `catalog` has no setter for (`writeDramaMediaType`).
    run(
      'UPDATE candidates SET quality = ?, updated_at = ? WHERE id = ?',
      quality,
      nowIso(),
      candidateId,
    );
    return { ...confirmed, candidate: { ...confirmed.candidate, quality } };
  });

  app.post('/api/candidates/:id/reject', async (request) => {
    const candidateId = pathId(request.params);
    const body = optionalBody(request.body);
    const reason = optionalString(body, 'reason', { max: 500, label: '排除原因' }) ?? null;
    return { candidate: rejectCandidate(candidateId, reason) };
  });

  /* ------------------------------------------------------------ episodes */

  app.get('/api/dramas/:id/episodes', async (request): Promise<{ episodes: EpisodeDTO[] }> => {
    const id = pathId(request.params);
    // task-36: movie mode has no episode list (single-resource semantics).
    if (readDramaMediaType(id) === 'movie') return { episodes: [] };
    return { episodes: listEpisodes(id) };
  });

  /* --------------------------------------------------- manual scan/tasks */

  /**
   * Manual scan (VS05 extension): run the subscription scan right now instead of
   * waiting for the scheduler. `queueMissing=true` also creates manual tasks for
   * episodes that have a downloadable candidate.
   */
  app.post('/api/dramas/:id/scan', async (request): Promise<DramaScanPayload> => {
    const dramaId = pathId(request.params);
    const body = optionalBody(request.body);
    const queueMissing = optionalBool(body, 'queueMissing', '自动补缺集') ?? true;
    const subscription = findSubscriptionByDrama(dramaId);
    if (!subscription) {
      throw errors.conflict('请先保存该剧的订阅规则（来源与匹配规则）后再手动扫描');
    }
    try {
      const scan = await scanSubscriptionNow(subscription.id, { queueMissing });
      // Read after the scan: the first matched candidate may have just decided
      // `variety_format`.
      const dateMode =
        readDramaMediaType(dramaId) === 'variety' &&
        resolveDramaVarietyFormat(dramaId) === 'date';
      const hint = buildScanHint(scan, dateMode);
      // Detail-page rescue list: resources the scan skipped only because they are
      // below the size floor (the raw candidate section is gone). Additive fields.
      // `deriveAiredBoundary` is read-only and supplies the boundary *source* so
      // the rescue list can recover from an observed-only `0` boundary.
      const boundary = deriveAiredBoundary(dramaId);
      const sizeBlocked = listSizeBlockedResources({
        dramaId,
        subscriptionId: subscription.id,
        airedBoundary: scan.airedBoundary,
        boundarySource: boundary.boundary.source,
      });
      return {
        scan,
        subscription: { id: subscription.id, enabled: subscription.enabled === 1 },
        sizeBlocked,
        sizeFloorBytes: sizeFloorBytesForSubscription(subscription.id),
        ...(hint ? { hint } : {}),
      };
    } catch (error) {
      throw telegramScanError(error);
    }
  });

  /**
   * task-36: one-click movie download (frontend contract, no body). Creates or
   * reuses the single movie resource task; returns `{taskId, message, ...}`.
   *
   * Size-floor extension: when the only candidate is below the floor the route
   * answers 409 `{reason:'size_floor', ...}`; the client can retry with
   * `ignoreSizeFloor=true` (+ optional `candidateId`) to force that candidate.
   */
  app.post('/api/dramas/:id/movie/download', async (request, reply) => {
    const dramaId = pathId(request.params);
    const body = optionalBody(request.body);
    const outcome = await requestDownload({
      surface: 'movie',
      dramaId,
      candidateId: optionalInt(body, 'candidateId', { min: 1, label: '候选 ID' }) ?? null,
      ignoreSizeFloor: optionalBool(body, 'ignoreSizeFloor', '忽略体积下限') ?? false,
    });
    if (!outcome.ok) throw refusalError(outcome);
    void reply.code(outcome.created ? 201 : 200);
    return {
      taskId: outcome.task.id,
      message: outcome.message,
      created: outcome.created,
      targetPath: outcome.targetPath,
      task: outcome.task,
    };
  });

  /**
   * Manual download for one episode: uses an existing matched/confirmed
   * candidate, refreshing the source once if needed. Creates a real task
   * (`automated=0`) so tracking is no longer limited to scheduled polling.
   */
  app.post(
    '/api/dramas/:id/episodes/:season/:episode/download',
    async (request, reply) => {
      const params = request.params as { id?: string; season?: string; episode?: string };
      const dramaId = idParam(params.id);
      const season = idParam(params.season);
      const episode = idParam(params.episode);
      const body = optionalBody(request.body);
      const outcome = await requestDownload({
        surface: 'episode',
        dramaId,
        season,
        episode,
        candidateId: optionalInt(body, 'candidateId', { min: 1, label: '候选 ID' }) ?? null,
        allowScan: optionalBool(body, 'scan', '自动刷新来源') ?? true,
        ignoreSizeFloor: optionalBool(body, 'ignoreSizeFloor', '忽略体积下限') ?? false,
      });
      if (!outcome.ok) throw refusalError(outcome);
      reply.code(outcome.created ? 201 : 200);
      return {
        task: outcome.task,
        duplicate: outcome.duplicate,
        candidate: {
          id: outcome.candidate.id,
          messageKey: outcome.candidate.message_key,
          messageLink: outcome.candidate.message_link,
          quality: outcome.candidate.quality,
          season,
          episode,
        },
        scan: outcome.scan,
        // Additive: every task created for this unit (one per missing segment).
        tasks: outcome.tasks,
      };
    },
  );

  /* ------------------------------------------------------------ coverage */

  app.post('/api/dramas/:id/coverage/recompute', async (request) => {
    const id = pathId(request.params);
    const body = optionalBody(request.body);
    const season = optionalInt(body, 'season', { min: 1, max: 99, label: '季号' }) ?? null;
    // Reuse messages other dramas already stored so a missing episode can be
    // filled without waiting for a source change (plan §C). Additive field.
    const cross = refreshCrossSourceCandidates(id);
    // `{ coverage, hint }`: coverage structure is unchanged; `hint` explains why an
    // empty result happened (e.g. totalEpisodes unknown) and what to do next.
    return { ...recomputeCoverage(id, season), crossIngested: cross.ingested };
  });
}
