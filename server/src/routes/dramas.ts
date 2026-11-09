/**
 * VS03 routes: dramas CRUD, subscription rule draft, candidate preview, human
 * confirmation/rejection, episode listing and coverage recompute.
 * Contract: docs/implementation/api-contract.md §4.
 *
 * Fastify auto-loads every `routes/*.ts` that exports `register()` (see app.ts).
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CANDIDATE_REVIEW_STATES,
  DRAMA_STATUSES,
  confirmCandidate,
  createDrama,
  deleteDrama,
  getDramaDetail,
  listCandidates,
  listDramas,
  listEpisodes,
  previewCandidates,
  recomputeCoverage,
  rejectCandidate,
  saveSubscription,
  updateDrama,
  type DramaInput,
  type DramaPatch,
  type SubscriptionInput,
} from '../services/catalog.ts';
import { QUALITY_INPUT_HINT, formatBytes, normalizeQuality, type Quality } from '../services/matcher.ts';
import { minDownloadSizeBytes } from '../services/settings.ts';
import {
  candidateRelativeTargetPath,
  ensureEpisode,
  findCandidate,
  findDrama,
  type CandidateRow,
} from '../services/download.ts';
import {
  findSubscriptionByDrama,
  hasArchivedEpisode,
  pickCandidateForEpisode,
  refreshCrossSourceCandidates,
  scanSubscriptionNow,
  startMovieDownload,
  unitSegmentDemand,
  unitTaskIdempotencyKey,
  type ManualScanResult,
} from '../services/scheduler.ts';
import { normalizeSegmentIndex } from '../services/archive.ts';
import {
  deriveAiredBoundary,
  resolveDramaVarietyFormat,
  syncAiredCompletion,
} from '../services/coverage.ts';
import {
  findSizeBlockedResource,
  isSizeBlockedCandidate,
  listSizeBlockedResources,
  pickSizeBlockedCandidateForEpisode,
  pickSizeBlockedMovieCandidate,
  sizeFloorBytesForSubscription,
  type SizeBlockedResource,
} from '../services/size-blocked.ts';
import { all, get, run } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';
import {
  applyManualMetadata,
  dramaPosterFile,
  metadataAuditRecord,
  refreshDramaMetadata,
  type ManualMetadataInput,
} from '../services/metadata/index.ts';
import { enqueueDramaMetadata, runMetadataSerial } from '../services/metadata/queue.ts';
import {
  createTask,
  getTaskByIdempotencyKey,
  isRevivableTask,
  taskToDto,
  type TaskState,
} from '../services/task-queue.ts';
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

/** Matcher outcomes accepted by `?verdict=` (excluded = hidden from the default tabs). */
const CANDIDATE_VERDICTS = ['matched', 'needs_review', 'excluded', 'rejected'] as const;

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

function attachMediaTypes<T extends { id: number }>(dramas: T[]): (T & { mediaType: DramaMediaType })[] {
  const rows = all<{ id: number; media_type: string }>('SELECT id, media_type FROM dramas');
  const byId = new Map(rows.map((row) => [row.id, row.media_type]));
  return dramas.map((drama) => {
    const value = byId.get(drama.id);
    return {
      ...drama,
      mediaType: value === 'tv' || value === 'variety' || value === 'movie' ? value : 'unknown',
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

/**
 * Additive 409 payload for "blocked only by the size floor": the UI uses it to
 * offer the explicit force download instead of a dead end.
 */
function sizeFloorDetails(
  resource: SizeBlockedResource,
  overrides: { season?: number; episode?: number } = {},
): Record<string, unknown> {
  return {
    reason: 'size_floor',
    candidateId: resource.candidateId,
    season: resource.season ?? overrides.season ?? null,
    episode: resource.episode ?? overrides.episode ?? null,
    airDate: resource.airDate,
    part: resource.part,
    sizeBytes: resource.sizeBytes,
    minSizeBytes: resource.minSizeBytes,
    quality: resource.quality,
    messageLink: resource.messageLink,
  };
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

  app.get('/api/dramas', async (request) => {
    const query = readQuery(request);
    const status = oneOf({ status: query.status }, 'status', DRAMA_STATUSES, '状态') ?? null;
    const q = optionalString({ q: query.q }, 'q', { max: 200, label: '搜索词' }) ?? null;
    return { dramas: attachMediaTypes(listDramas({ status, q })) };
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

  app.get('/api/dramas/:id', async (request) => {
    const dramaId = pathId(request.params);
    const detail = getDramaDetail(dramaId);
    const metadata = metadataAuditRecord(dramaId);
    // task-36: movie details are single-resource — no seasons/episodes are exposed.
    const isMovie = metadata.mediaType === 'movie';
    // Detail aggregates are returned flat (the web client's `getDrama` unwraps a
    // full DramaDTO) and additionally nested under `drama` for API consumers.
    const merged = {
      ...detail.drama,
      ...metadata,
      seasons: isMovie ? [] : detail.seasons,
      episodes: isMovie ? [] : detail.episodes,
      subscription: detail.subscription,
      candidates: detail.candidates,
      coverage: detail.coverage,
    };
    return { ...merged, drama: merged };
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

  app.delete('/api/dramas/:id', async (request, reply) => {
    await deleteDrama(pathId(request.params));
    return reply.code(204).send();
  });

  /* -------------------------------------------------------- subscription */

  app.put('/api/dramas/:id/subscription', async (request) => {
    const id = pathId(request.params);
    const input = parseSubscriptionInput(bodyObject(request.body));
    return { subscription: saveSubscription(id, input) };
  });

  /* ------------------------------------------------------------- preview */

  app.post('/api/dramas/:id/preview', async (request) => {
    const id = pathId(request.params);
    const body = optionalBody(request.body);
    const limit = optionalInt(body, 'limit', { min: 1, max: 100, label: '每页条数' }) ?? 20;
    const cursor = optionalString(body, 'cursor', { max: 128, label: '游标' }) ?? null;
    return previewCandidates(id, { limit, cursor });
  });

  /* ---------------------------------------------------------- candidates */

  app.get('/api/dramas/:id/candidates', async (request) => {
    const id = pathId(request.params);
    const query = readQuery(request);
    // Optional `?verdict=` narrows to one matcher outcome (e.g. `excluded` shows
    // the size-blocked candidates the default tabs hide). Combines with reviewState.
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
    return { candidates: listCandidates(id, reviewState, verdict) };
  });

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
    const reviewState =
      oneOf(body, 'reviewState', CONFIRM_REVIEW_STATES, '审核状态') ?? 'confirmed';
    return confirmCandidate(candidateId, {
      season,
      ...(episode !== undefined && episode !== null ? { episode } : {}),
      ...(airDate !== undefined && airDate !== null ? { airDate } : {}),
      ...(part !== undefined && part !== null ? { part } : {}),
      reviewState,
    });
  });

  app.post('/api/candidates/:id/reject', async (request) => {
    const candidateId = pathId(request.params);
    const body = optionalBody(request.body);
    const reason = optionalString(body, 'reason', { max: 500, label: '排除原因' }) ?? null;
    return { candidate: rejectCandidate(candidateId, reason) };
  });

  /* ------------------------------------------------------------ episodes */

  app.get('/api/dramas/:id/episodes', async (request) => {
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
  app.post('/api/dramas/:id/scan', async (request) => {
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
    const candidateId = optionalInt(body, 'candidateId', { min: 1, label: '候选 ID' }) ?? null;
    const ignoreSizeFloor = optionalBool(body, 'ignoreSizeFloor', '忽略体积下限') ?? false;

    if (ignoreSizeFloor) {
      const drama = findDrama(dramaId);
      if (!drama) throw errors.badRequest('剧集不存在');
      if (drama.media_type !== 'movie') {
        throw errors.badRequest('该剧不是电影类型（mediaType=movie），请使用剧集下载接口');
      }
      const subscription = findSubscriptionByDrama(dramaId);
      if (!subscription) {
        throw errors.conflict('请先保存该剧的订阅规则（来源与匹配规则）');
      }
      const archived = get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?',
        dramaId,
      );
      if (Number(archived?.n ?? 0) > 0) {
        throw errors.conflict('该电影已入库，无需重复下载');
      }

      const candidate =
        candidateId !== null
          ? findCandidate(candidateId)
          : pickSizeBlockedMovieCandidate(subscription.id);
      if (!candidate) {
        throw errors.conflict('未找到被体积下限挡住的小体积电影资源');
      }
      if (candidate.drama_id !== dramaId || candidate.subscription_id !== subscription.id) {
        throw errors.conflict('该候选不属于这部电影的订阅');
      }
      if (!isSizeBlockedCandidate(candidate, subscription.id)) {
        throw errors.conflict('该候选不是被体积下限挡住的小体积资源，无法强制下载');
      }

      // Idempotency first: a repeated force request must return the same task
      // (200) instead of colliding with the "active task" guard below. A
      // terminal row is revivable on purpose (manual re-download).
      const idempotencyKey = `movie:${dramaId}:${candidate.id}`;
      const existing = getTaskByIdempotencyKey(idempotencyKey);
      if (existing && !isRevivableTask(existing)) {
        void reply.code(200);
        return {
          taskId: existing.id,
          message: '该电影已有下载任务',
          created: false,
          targetPath: existing.target_path,
          task: taskToDto(existing),
        };
      }

      const liveTask = all<{ id: number; state: TaskState; error_code: string | null }>(
        `SELECT id, state, error_code FROM download_tasks
          WHERE drama_id = ? ORDER BY id ASC LIMIT 20`,
        dramaId,
      ).find((row) => row.state !== 'cancelled' && !isRevivableTask(row));
      if (liveTask) throw errors.conflict('该电影已有进行中的下载任务');

      const anchor = ensureEpisode(dramaId, 1, 1);
      const targetPath = candidateRelativeTargetPath(candidate, drama, 1, 1);
      const result = createTask({
        idempotencyKey,
        candidateId: candidate.id,
        episodeId: anchor.id,
        dramaId,
        targetPath,
        targetQuality: candidate.quality,
        automated: false,
        reviveTerminal: true,
      });
      void reply.code(result.duplicate ? 200 : 201);
      return {
        taskId: result.task.id,
        message: result.duplicate ? '该电影已有下载任务' : '已创建电影下载任务，开始下载',
        created: !result.duplicate,
        targetPath,
        task: result.task,
      };
    }

    const result = startMovieDownload(dramaId, { automated: false });
    if (!result.ok) {
      if (result.code === 'not_movie') throw errors.badRequest(result.message);
      if (result.code === 'no_candidate') {
        const subscription = findSubscriptionByDrama(dramaId);
        const blocked = subscription
          ? findSizeBlockedResource({
              dramaId,
              subscriptionId: subscription.id,
              airedBoundary: 0,
            })
          : null;
        if (blocked) {
          throw errors.conflict(
            `文件仅 ${formatBytes(blocked.sizeBytes)}，小于最小下载限制 ${formatBytes(blocked.minSizeBytes)}；可强制下载该小体积资源`,
            sizeFloorDetails(blocked),
          );
        }
      }
      throw errors.conflict(result.message);
    }
    void reply.code(result.created ? 201 : 200);
    return {
      taskId: result.taskId,
      message: result.message,
      created: result.created,
      targetPath: result.targetPath,
      task: result.task,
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
      const candidateId = optionalInt(body, 'candidateId', { min: 1, label: '候选 ID' }) ?? null;
      const allowScan = optionalBool(body, 'scan', '自动刷新来源') ?? true;
      const ignoreSizeFloor = optionalBool(body, 'ignoreSizeFloor', '忽略体积下限') ?? false;

      const drama = findDrama(dramaId);
      if (!drama) throw errors.notFound('剧集不存在');
      const subscription = findSubscriptionByDrama(dramaId);
      if (!subscription) {
        throw errors.conflict('请先保存该剧的订阅规则（来源与匹配规则）后再手动下载');
      }
      // "Already archived" means the whole 期 is complete: a partial split-期
      // (seg1 only) must still allow the remaining segments to be downloaded.
      if (hasArchivedEpisode(dramaId, season, episode)) {
        throw errors.conflict('该集已入库，无需重复下载');
      }

      let scanResult: ManualScanResult | null = null;
      let scanError: string | null = null;
      let explicitCandidate: CandidateRow | null = null;
      if (candidateId !== null) {
        explicitCandidate = findCandidate(candidateId);
        if (!explicitCandidate) throw errors.notFound('候选资源不存在');
        if (explicitCandidate.subscription_id !== subscription.id) {
          throw errors.conflict('该候选不属于这部剧的订阅');
        }
        if (explicitCandidate.episode_number !== null && explicitCandidate.episode_number !== episode) {
          throw errors.conflict('候选的集号与请求不一致');
        }
      }

      const pickForSegments = (segments: readonly number[]): CandidateRow[] =>
        segments
          .map((segment) => pickCandidateForEpisode(subscription.id, season, episode, segment))
          .filter((candidate): candidate is CandidateRow => candidate !== null);

      let demand = unitSegmentDemand(subscription.id, dramaId, season, episode);
      let picks: CandidateRow[] = explicitCandidate
        ? [explicitCandidate]
        : pickForSegments(demand.missing);
      if (picks.length === 0 && allowScan && explicitCandidate === null) {
        try {
          scanResult = await scanSubscriptionNow(subscription.id, { queueMissing: false });
        } catch (error) {
          scanError = (error as Error).message;
        }
        demand = unitSegmentDemand(subscription.id, dramaId, season, episode);
        picks = pickForSegments(demand.missing);
      }

      // task-21 v2: check the aired boundary *after* the optional source refresh
      // (the scan may have just observed this episode and persisted auto-completion).
      // `syncAiredCompletion()` is a write path (may persist the auto-completed
      // status); read-only endpoints use the derived boundary instead.
      const aired = syncAiredCompletion(dramaId);
      const airedBoundary = aired.boundary.boundary;

      if (picks.length === 0 && ignoreSizeFloor) {
        // Force path: fall back to the best below-floor candidate for this episode.
        const forced = pickSizeBlockedCandidateForEpisode(subscription.id, season, episode);
        if (forced) picks = [forced];
      }

      if (picks.length === 0 && !ignoreSizeFloor) {
        // Only a size-floor skip is actionable; tell the client which resource
        // could be force-downloaded instead of a generic "no candidate". This
        // lookup runs before the aired-boundary guard so an observed-only `0`
        // boundary (all resources below the floor) still yields size_floor.
        const blocked = findSizeBlockedResource({
          dramaId,
          subscriptionId: subscription.id,
          airedBoundary,
          boundarySource: aired.boundary.source,
          season,
          episode,
        });
        if (blocked) {
          throw errors.conflict(
            `文件仅 ${formatBytes(blocked.sizeBytes)}，小于最小下载限制 ${formatBytes(blocked.minSizeBytes)}；可强制下载该小体积资源`,
            sizeFloorDetails(blocked, { season, episode }),
          );
        }
      }

      // An explicit force for a below-floor candidate is an intentional override:
      // it must not be blocked by a boundary that only counted downloadable rows.
      const forcedBlocked =
        picks.length === 1 &&
        ignoreSizeFloor &&
        isSizeBlockedCandidate(picks[0] as CandidateRow, subscription.id);
      // Date-named variety has no aired boundary (0 = synthetic keys are not
      // counts), so the 集 boundary guard must not apply to it.
      const dateMode =
        readDramaMediaType(dramaId) === 'variety' &&
        resolveDramaVarietyFormat(dramaId) === 'date';
      if (!dateMode && episode > airedBoundary && !forcedBlocked) {
        throw errors.conflict(
          `第 ${episode} 集尚未在来源中出现（可能尚未播出），已跳过（已播边界=${airedBoundary}）；未找到第 ${episode} 集可下载候选`,
        );
      }

      if (picks.length === 0) {
        throw errors.conflict(
          scanError
            ? `未找到第 ${episode} 集可下载候选，且刷新来源失败：${scanError}`
            : `未找到第 ${episode} 集可下载候选：请确认频道中存在该集，或稍后重试`,
        );
      }

      for (const candidate of picks) {
        if (ignoreSizeFloor) {
          // Explicit candidate ids must be a real size-blocked candidate; implicit
          // picks may also be a normal downloadable candidate.
          if (candidateId !== null && !isSizeBlockedCandidate(candidate, subscription.id)) {
            throw errors.conflict('该候选不是被体积下限挡住的小体积资源，无法强制下载');
          }
          const downloadable =
            candidate.verdict === 'matched' || candidate.review_state === 'confirmed';
          if (!downloadable && !isSizeBlockedCandidate(candidate, subscription.id)) {
            throw errors.conflict('该候选处于待核对状态，请先在详情页确认后再下载');
          }
        } else {
          if (candidate.verdict !== 'matched' && candidate.review_state !== 'confirmed') {
            throw errors.conflict('该候选处于待核对状态，请先在详情页确认后再下载');
          }
          // Uniform floor (settings: minDownloadSizeMb) applies to manual downloads too.
          const minBytes = minDownloadSizeBytes();
          if (
            minBytes > 0 &&
            typeof candidate.size_bytes === 'number' &&
            candidate.size_bytes > 0 &&
            candidate.size_bytes < minBytes
          ) {
            throw errors.conflict(
              `文件仅 ${formatBytes(candidate.size_bytes)}，小于最小下载限制 ${formatBytes(minBytes)}，已跳过`,
              { sizeBytes: candidate.size_bytes, minSizeBytes: minBytes },
            );
          }
        }
      }

      const episodeRow = ensureEpisode(
        dramaId,
        season,
        episode,
        picks[0]?.air_date ?? null,
        picks[0]?.part ?? null,
      );
      const results = picks.map((candidate) => {
        const segment = normalizeSegmentIndex(candidate.segment_index);
        const targetPath = candidateRelativeTargetPath(candidate, drama, season, episode, {
          segment,
        });
        const result = createTask({
          // The force path keys on the candidate so a previous failed subscription
          // task is not reused for a different (below-floor) resource.
          idempotencyKey: ignoreSizeFloor
            ? `candidate:${candidate.id}:${targetPath}`
            : unitTaskIdempotencyKey(subscription.id, {
                season,
                episode,
                airDate: candidate.air_date,
                part: candidate.part,
                segment,
              }),
          candidateId: candidate.id,
          episodeId: episodeRow.id,
          dramaId,
          targetPath,
          targetQuality: candidate.quality,
          segmentIndex: drama.media_type === 'variety' ? candidate.segment_index ?? null : null,
          automated: false,
          // Manual click: a failed / cancelled / media-invalid task is re-queued
          // in place instead of answering "已有任务".
          reviveTerminal: true,
        });
        return { candidate, result };
      });
      const first = results[0] as (typeof results)[number];
      reply.code(results.some((entry) => !entry.result.duplicate) ? 201 : 200);
      return {
        task: first.result.task,
        duplicate: first.result.duplicate,
        candidate: {
          id: first.candidate.id,
          messageKey: first.candidate.message_key,
          messageLink: first.candidate.message_link,
          quality: first.candidate.quality,
          season,
          episode,
        },
        scan: scanResult,
        // Additive: every task created for this unit (one per missing segment).
        tasks: results.map((entry) => entry.result.task),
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
