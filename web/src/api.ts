/**
 * Single API client for the web UI.
 *
 * - every call sends cookies (`credentials: 'include'`)
 * - every non-GET call carries `x-dsh-client: web` (same-origin guard, server/src/auth/http.ts)
 * - errors are parsed from `{ error: { code, message, details? } }`
 * - a 401 on a protected endpoint notifies the app shell, which returns to login
 * - ambiguous payloads from the contract are normalised here so pages only see
 *   the shapes described in `types.ts`
 */
import type {
  AdminDTO,
  AppEventDTO,
  AppSettings,
  BackupDTO,
  CandidateDTO,
  CandidatePreviewResponse,
  ChannelInfoDTO,
  CoverageHint,
  CoverageRecomputeResponse,
  DevBriefDTO,
  DevJobCreatePayload,
  DevJobDetailResponse,
  DevJobDTO,
  DevJobEventDTO,
  DevJobListResponse,
  DevJobLogsResponse,
  DevJobQuestionDTO,
  DevJobStatus,
  DevJobUpdatePayload,
  DiagnosticsDTO,
  DramaCreatePayload,
  DramaDTO,
  DramaMetadataApplied,
  DramaMetadataSuggestion,
  DramaPatchPayload,
  EpisodeDTO,
  HealthDTO,
  HealthReadyDTO,
  HomeSummary,
  LibraryGroupDTO,
  ManualScanResponse,
  ManualTaskResponse,
  MediaFileDTO,
  MetadataRefreshResponse,
  QqCommandDTO,
  QqConfigPayload,
  QqGroupDTO,
  QqLlmTestIntent,
  QqLlmTestPayload,
  QqLlmTestResponse,
  QqMessagesResponse,
  QqReplyDTO,
  QqStatusDTO,
  QqStatusResponse,
  QqTestPayload,
  QqTestResponse,
  SettingsPatch,
  SetupPayload,
  SetupResult,
  SetupStatus,
  SizeBlockedResource,
  SourceDTO,
  SourceScanResult,
  SourcesResponse,
  StorageDiagnosis,
  StorageKind,
  SubscriptionDTO,
  SubscriptionPayload,
  SystemAlertsResponse,
  TaskDTO,
  TaskDeleteResult,
  TaskDetailDTO,
  TaskPageDTO,
  TelegramDiagnostics,
  TelegramQr,
  TelegramStatusResponse,
} from './types.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof Error) return new ApiError(0, 'unknown', error.message);
  return new ApiError(0, 'unknown', String(error));
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

let unauthorizedHandler: (() => void) | null = null;

/** Registered once by `App`; fires when a protected request returns 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

function notifyUnauthorized(path: string): void {
  // The login/setup/me endpoints are allowed to 401; the caller decides what to do.
  if (path.startsWith('/api/auth/')) return;
  if (path.startsWith('/api/setup')) return;
  // A wrong two-step-verification passcode also returns 401 and must not end the session.
  if (path === '/api/telegram/password') return;
  unauthorizedHandler?.();
}

async function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-dsh-client'] = 'web';
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'include',
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, 'network_error', '无法连接服务，请确认 NAS 上的追剧服务正在运行');
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      payload = text;
    }
  }

  if (!response.ok) {
    const envelope = asRecord(asRecord(payload).error);
    const message =
      typeof envelope.message === 'string' && envelope.message
        ? envelope.message
        : `请求失败（HTTP ${response.status}）`;
    const code = typeof envelope.code === 'string' ? envelope.code : `http_${response.status}`;
    if (response.status === 401) notifyUnauthorized(path);
    throw new ApiError(response.status, code, message, envelope.details);
  }

  return payload as T;
}

/* ------------------------------------------------------------------ */
/* normalisation helpers                                              */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function unwrapList<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  const record = asRecord(payload);
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value as T[];
  }
  return [];
}

function unwrapObject<T>(payload: unknown, keys: string[]): T {
  const record = asRecord(payload);
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as T;
  }
  return payload as T;
}

function normaliseChannels(value: unknown): ChannelInfoDTO[] {
  return asArray(value).map((item) => {
    if (typeof item === 'string') return { channelKey: item, title: item };
    const record = asRecord(item);
    return {
      channelKey: asString(record.channelKey) ?? asString(record.key),
      title: asString(record.title),
      username: asNullableString(record.username),
      accessible: asBoolean(record.accessible),
      reason: asString(record.reason) ?? null,
    };
  });
}

/* ------------------------------------------------------------------ */
/* §2 setup / auth / settings / diagnostics                            */
/* ------------------------------------------------------------------ */

async function getSetupStatus(): Promise<SetupStatus> {
  const data = await request<unknown>('GET', '/api/setup/status');
  const record = asRecord(data);
  return {
    initialized: Boolean(record.initialized),
    adminUsername: typeof record.adminUsername === 'string' ? record.adminUsername : null,
  };
}

async function setup(payload: SetupPayload): Promise<SetupResult> {
  return request<SetupResult>('POST', '/api/setup', payload);
}

async function login(username: string, password: string): Promise<AdminDTO> {
  const data = await request<unknown>('POST', '/api/auth/login', { username, password });
  const admin = unwrapObject<AdminDTO>(data, ['admin']);
  if (typeof admin.id !== 'number') {
    // Some implementations return the admin fields directly at the top level.
    const record = asRecord(data);
    if (typeof record.id === 'number' && typeof record.username === 'string') {
      return { id: record.id, username: record.username };
    }
    throw new ApiError(0, 'bad_response', '登录响应格式异常');
  }
  return admin;
}

async function logout(): Promise<void> {
  await request<unknown>('POST', '/api/auth/logout');
}

async function getMe(): Promise<AdminDTO> {
  const data = await request<unknown>('GET', '/api/auth/me');
  const admin = unwrapObject<AdminDTO>(data, ['admin']);
  if (typeof admin.id === 'number') return admin;
  throw new ApiError(0, 'bad_response', '会话响应格式异常');
}

async function getSettings(): Promise<AppSettings> {
  return request<AppSettings>('GET', '/api/settings');
}

async function updateSettings(patch: SettingsPatch): Promise<AppSettings> {
  const data = await request<unknown>('PUT', '/api/settings', patch);
  const record = asRecord(data);
  return (record.settings ?? record) as AppSettings;
}

async function checkStorage(kind: StorageKind, path?: string): Promise<StorageDiagnosis> {
  const body = path ? { kind, path } : { kind };
  const data = await request<unknown>('POST', '/api/settings/storage/check', body);
  const record = asRecord(data);
  return (record.diagnosis ?? record.storage ?? record) as StorageDiagnosis;
}

async function getSystemAlerts(): Promise<SystemAlertsResponse> {
  return request<SystemAlertsResponse>('GET', '/api/settings/alerts');
}

async function getDiagnostics(): Promise<DiagnosticsDTO> {
  return request<DiagnosticsDTO>('GET', '/api/diagnostics');
}

async function health(): Promise<HealthDTO> {
  return request<HealthDTO>('GET', '/api/health');
}

async function healthReady(): Promise<HealthReadyDTO> {
  return request<HealthReadyDTO>('GET', '/api/health/ready');
}

/* ------------------------------------------------------------------ */
/* §3 Telegram & sources                                              */
/* ------------------------------------------------------------------ */

async function getTelegramStatus(): Promise<TelegramStatusResponse> {
  const data = await request<unknown>('GET', '/api/telegram/status');
  const record = asRecord(data);
  const rawStatus = record.status;
  const status =
    typeof rawStatus === 'string'
      ? { state: rawStatus }
      : (rawStatus as unknown as TelegramStatusResponse['status']);
  return {
    status: status ?? { state: 'disconnected' },
    profile: asRecord(record.profile) as TelegramStatusResponse['profile'],
    sources: asRecord(record.sources) as TelegramStatusResponse['sources'],
  };
}

async function connectTelegram(): Promise<void> {
  await request<unknown>('POST', '/api/telegram/connect');
}

async function getTelegramQr(): Promise<TelegramQr> {
  const data = await request<unknown>('GET', '/api/telegram/qr');
  const qr = asRecord(unwrapObject<Record<string, unknown>>(data, ['qr']));
  if (typeof qr.dataUrl !== 'string') {
    throw new ApiError(404, 'qr_unavailable', '二维码尚未生成');
  }
  return { dataUrl: qr.dataUrl, expiresAt: asString(qr.expiresAt) ?? '' };
}

async function submitTelegramPassword(password: string): Promise<void> {
  await request<unknown>('POST', '/api/telegram/password', { password });
}

async function disconnectTelegram(): Promise<void> {
  await request<unknown>('POST', '/api/telegram/disconnect');
}

async function telegramDiagnostics(): Promise<TelegramDiagnostics> {
  const data = await request<unknown>('POST', '/api/telegram/diagnostics');
  const record = asRecord(data);
  const channels = asRecord(record.channels);
  return {
    adapter: asRecord(record.adapter) as TelegramDiagnostics['adapter'],
    channels: {
      accessible: normaliseChannels(channels.accessible),
      inaccessible: normaliseChannels(channels.inaccessible),
    },
    probe: record.probe,
  };
}

async function listSources(): Promise<SourceDTO[]> {
  const data = await request<SourcesResponse | SourceDTO[]>('GET', '/api/sources');
  return unwrapList<SourceDTO>(data, ['sources']);
}

async function addSource(channel: string): Promise<{ source: SourceDTO | null; duplicate: boolean }> {
  const data = await request<unknown>('POST', '/api/sources', { channel });
  const record = asRecord(data);
  const source = (record.source ?? data) as SourceDTO;
  return {
    source: typeof source.id === 'number' ? source : null,
    duplicate: Boolean(record.duplicate),
  };
}

async function deleteSource(id: number): Promise<void> {
  await request<unknown>('DELETE', `/api/sources/${id}`);
}

async function scanSource(id: number): Promise<SourceScanResult> {
  const data = await request<unknown>('POST', `/api/sources/${id}/scan`);
  const record = asRecord(data);
  const scanned = record.scanned;
  return {
    scanned: typeof scanned === 'boolean' || typeof scanned === 'number' ? scanned : undefined,
    messages: asNumber(record.messages),
    cursor: record.cursor,
    health: asString(record.health),
  };
}

/* ------------------------------------------------------------------ */
/* §4 dramas & candidates                                             */
/* ------------------------------------------------------------------ */

interface ListDramasQuery {
  status?: string;
  q?: string;
}

function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

async function listDramas(query: ListDramasQuery = {}): Promise<DramaDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/dramas${buildQuery({ status: query.status, q: query.q })}`,
  );
  return unwrapList<DramaDTO>(data, ['dramas']);
}

async function getDrama(id: number): Promise<DramaDTO> {
  const data = await request<unknown>('GET', `/api/dramas/${id}`);
  return unwrapObject<DramaDTO>(data, ['drama']);
}

async function createDrama(payload: DramaCreatePayload): Promise<DramaDTO> {
  const data = await request<unknown>('POST', '/api/dramas', payload);
  return unwrapObject<DramaDTO>(data, ['drama']);
}

async function updateDrama(id: number, payload: DramaPatchPayload): Promise<DramaDTO> {
  const data = await request<unknown>('PATCH', `/api/dramas/${id}`, payload);
  return unwrapObject<DramaDTO>(data, ['drama']);
}

async function deleteDrama(id: number): Promise<void> {
  await request<unknown>('DELETE', `/api/dramas/${id}`);
}

/**
 * Resolve the drama poster: only the backend-provided (same-origin) URL is used,
 * so old backends without posters keep the gradient fallback.
 */
export function dramaPosterSrc(drama: { id: number; posterUrl?: string | null }): string | null {
  const raw = typeof drama.posterUrl === 'string' ? drama.posterUrl.trim() : '';
  return raw ? raw : null;
}

function normaliseMetadataSuggestion(value: unknown): DramaMetadataSuggestion | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  return {
    provider: asString(record.provider) ?? null,
    matchedTitle: asString(record.matchedTitle) ?? asString(record.matched_title) ?? null,
    totalEpisodes: asNumber(record.totalEpisodes) ?? asNumber(record.total_episodes) ?? null,
    season: asNumber(record.season) ?? null,
    confidence: asNumber(record.confidence) ?? null,
    ambiguous: asBoolean(record.ambiguous) ?? false,
    note: asString(record.note) ?? null,
    sourceUrl: asString(record.sourceUrl) ?? asString(record.source_url) ?? null,
    fetchedAt: asString(record.fetchedAt) ?? asString(record.fetched_at) ?? null,
  };
}

function normaliseMetadataAppliedTotal(
  value: unknown,
): DramaMetadataApplied['totalEpisodes'] {
  if (typeof value === 'number') return value;
  const record = asRecord(value);
  const after = asNumber(record.after);
  if (after === undefined) return undefined;
  return {
    before: typeof record.before === 'number' ? record.before : null,
    after,
  };
}

function normaliseMetadataAppliedPoster(
  value: unknown,
): DramaMetadataApplied['poster'] {
  if (typeof value === 'boolean') return value;
  const record = asRecord(value);
  return typeof record.replaced === 'boolean' ? { replaced: record.replaced } : undefined;
}

/** Re-run metadata lookup. `force` defaults to false (do not overwrite filled values). */
async function refreshDramaMetadata(id: number, force = false): Promise<MetadataRefreshResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/metadata/refresh`, { force });
  const record = asRecord(data);
  const applied = asRecord(record.applied);
  const suggestions = asArray(record.suggestions)
    .map(normaliseMetadataSuggestion)
    .filter((item): item is DramaMetadataSuggestion => item !== null);
  const suggestion = normaliseMetadataSuggestion(record.suggestion) ?? suggestions[0] ?? null;
  if (suggestion && suggestions.length === 0) suggestions.push(suggestion);
  const totalApplied = normaliseMetadataAppliedTotal(applied.totalEpisodes);
  const posterApplied = normaliseMetadataAppliedPoster(applied.poster);
  return {
    status: asString(record.status) ?? null,
    suggestion,
    suggestions,
    applied:
      totalApplied === undefined && posterApplied === undefined
        ? undefined
        : {
            ...(totalApplied === undefined ? {} : { totalEpisodes: totalApplied }),
            ...(posterApplied === undefined ? {} : { poster: posterApplied }),
          },
    message: asString(record.message) ?? null,
  };
}

/** Manual metadata override (used by the "use suggestion" action). */
async function updateDramaMetadata(
  id: number,
  payload: { totalEpisodes?: number | null },
): Promise<void> {
  await request<unknown>('PUT', `/api/dramas/${id}/metadata`, payload);
}

async function saveSubscription(id: number, payload: SubscriptionPayload): Promise<SubscriptionDTO | null> {
  const data = await request<unknown>('PUT', `/api/dramas/${id}/subscription`, payload);
  const record = asRecord(data);
  const value = record.subscription ?? data;
  return typeof value === 'object' && value !== null ? (value as SubscriptionDTO) : null;
}

async function previewDrama(
  id: number,
  body?: { limit?: number; cursor?: string | null },
): Promise<CandidatePreviewResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/preview`, body ?? {});
  const record = asRecord(data);
  return {
    candidates: unwrapList<CandidateDTO>(record, ['candidates']),
    scanned: asRecord(record.scanned) as CandidatePreviewResponse['scanned'],
    buildFingerprint: asNullableString(record.buildFingerprint),
  };
}

async function listCandidates(
  id: number,
  reviewState?: string,
  verdict?: string,
): Promise<CandidateDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/dramas/${id}/candidates${buildQuery({ reviewState, verdict })}`,
  );
  return unwrapList<CandidateDTO>(data, ['candidates']);
}

async function confirmCandidate(
  id: number,
  payload: { season?: number; episode: number; reviewState?: string },
): Promise<CandidateDTO> {
  const data = await request<unknown>('POST', `/api/candidates/${id}/confirm`, payload);
  return unwrapObject<CandidateDTO>(data, ['candidate']);
}

async function rejectCandidate(id: number, reason?: string): Promise<CandidateDTO> {
  const data = await request<unknown>('POST', `/api/candidates/${id}/reject`, reason ? { reason } : {});
  return unwrapObject<CandidateDTO>(data, ['candidate']);
}

async function downloadCandidate(
  id: number,
  payload: { season?: number; episode?: number; quality?: string | null } = {},
): Promise<{ task: TaskDTO | null; duplicate: boolean }> {
  const data = await request<unknown>('POST', `/api/candidates/${id}/download`, payload);
  const record = asRecord(data);
  const task = (record.task ?? data) as TaskDTO;
  return {
    task: typeof task.id === 'number' ? task : null,
    duplicate: Boolean(record.duplicate),
  };
}

async function getEpisodes(id: number): Promise<EpisodeDTO[]> {
  const data = await request<unknown>('GET', `/api/dramas/${id}/episodes`);
  return unwrapList<EpisodeDTO>(data, ['episodes']);
}

/**
 * `hint` explains why recompute/scan produced no actionable result. It is
 * optional and may be null on older backends, in which case the UI keeps its
 * previous success copy.
 */
function normaliseHint(value: unknown): CoverageHint | null {
  if (value === null || value === undefined) return null;
  const record = asRecord(value);
  const code = asString(record.code);
  const message = asString(record.message) ?? asString(record.reason);
  if (!code && !message) return null;
  const suggestion = asString(record.suggestion) ?? asString(record.tip);
  return {
    code: code ?? 'unknown',
    message: message ?? '',
    ...(suggestion ? { suggestion } : {}),
  };
}

async function recomputeCoverage(id: number): Promise<CoverageRecomputeResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/coverage/recompute`);
  const record = asRecord(data);
  const coverage = asRecord(record.coverage);
  return {
    coverage:
      Object.keys(coverage).length > 0
        ? (coverage as unknown as CoverageRecomputeResponse['coverage'])
        : undefined,
    hint: normaliseHint(record.hint),
  };
}

function normaliseSizeBlocked(value: unknown): SizeBlockedResource | null {
  const record = asRecord(value);
  const candidateId = asNumber(record.candidateId);
  if (candidateId === undefined) return null;
  return {
    candidateId,
    mediaType:
      record.mediaType === 'movie'
        ? 'movie'
        : record.mediaType === 'variety'
          ? 'variety'
          : 'tv',
    season: asNumber(record.season) ?? null,
    episode: asNumber(record.episode) ?? null,
    airDate: asNullableString(record.airDate) ?? asNullableString(record.air_date),
    part: asNumber(record.part) ?? null,
    sizeBytes: asNumber(record.sizeBytes) ?? 0,
    minSizeBytes: asNumber(record.minSizeBytes) ?? 0,
    quality: asNullableString(record.quality),
    fileName: asNullableString(record.fileName),
    messageLink: asNullableString(record.messageLink),
  };
}

/** Manual scan now (instead of waiting for the scheduler tick). */
async function scanDrama(id: number, queueMissing = true): Promise<ManualScanResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/scan`, { queueMissing });
  const record = asRecord(data);
  const scan = asRecord(record.scan);
  const subscription = asRecord(record.subscription);
  return {
    scan: {
      scanned: Number(scan.scanned ?? 0),
      ingested: Number(scan.ingested ?? 0),
      tasksCreated: Number(scan.tasksCreated ?? 0),
      taskIds: Array.isArray(scan.taskIds) ? (scan.taskIds as number[]) : [],
      tasksRetried: Number(scan.tasksRetried ?? 0),
      retriedTaskIds: Array.isArray(scan.retriedTaskIds) ? (scan.retriedTaskIds as number[]) : [],
    },
    subscription: {
      id: Number(subscription.id ?? 0),
      enabled: Boolean(subscription.enabled),
    },
    hint: normaliseHint(record.hint),
    sizeBlocked: asArray(record.sizeBlocked)
      .map(normaliseSizeBlocked)
      .filter((item): item is SizeBlockedResource => item !== null),
    sizeFloorBytes: asNumber(record.sizeFloorBytes) ?? 0,
  };
}

/** Manually queue one episode download (works even when the subscription is paused). */
async function downloadEpisode(
  dramaId: number,
  season: number,
  episode: number,
  options: { candidateId?: number; scan?: boolean; ignoreSizeFloor?: boolean } = {},
): Promise<ManualTaskResponse> {
  const data = await request<unknown>(
    'POST',
    `/api/dramas/${dramaId}/episodes/${season}/${episode}/download`,
    options,
  );
  const record = asRecord(data);
  return {
    task: record.task as TaskDTO,
    duplicate: Boolean(record.duplicate),
    candidate: asRecord(record.candidate) as ManualTaskResponse['candidate'],
    scan: (record.scan ?? null) as ManualTaskResponse['scan'],
  };
}

/**
 * Queue the single-resource download for a movie. The endpoint is provided by the
 * media-type backend work; if it is not available yet the caller shows a readable error.
 */
async function downloadMovieResource(
  dramaId: number,
  options: { candidateId?: number; ignoreSizeFloor?: boolean } = {},
): Promise<ManualTaskResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${dramaId}/movie/download`, options);
  const record = asRecord(data);
  return {
    task: record.task as TaskDTO,
    duplicate: Boolean(record.duplicate),
    candidate: asRecord(record.candidate) as ManualTaskResponse['candidate'],
    scan: (record.scan ?? null) as ManualTaskResponse['scan'],
  };
}

/* ------------------------------------------------------------------ */
/* §5 tasks / library / home                                          */
/* ------------------------------------------------------------------ */

interface ListTasksQuery {
  state?: string;
  kind?: string;
  limit?: number;
  offset?: number;
}

/** Task rows carry numbers, while older JSON dumps used numeric strings. */
function asTaskNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

/** Adds the schema-009 archive progress fields (absent on historical tasks). */
function normaliseTask(value: unknown): TaskDTO {
  const task = value as TaskDTO;
  const record = asRecord(value);
  const rawPhase = asString(record.archivePhase) ?? asString(record.archive_phase);
  const phase: TaskDTO['archivePhase'] =
    rawPhase === 'copying' || rawPhase === 'verifying' || rawPhase === 'publishing'
      ? rawPhase
      : null;
  return {
    ...task,
    archivePhase: phase,
    archiveProgressBytes:
      asTaskNumber(record.archiveProgressBytes) ??
      asTaskNumber(record.archive_progress_bytes) ??
      0,
    archiveTotalBytes:
      asTaskNumber(record.archiveTotalBytes) ??
      asTaskNumber(record.archive_total_bytes) ??
      null,
  };
}

async function listTasks(query: ListTasksQuery = {}): Promise<TaskDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/tasks${buildQuery({ state: query.state, kind: query.kind, limit: query.limit, offset: query.offset })}`,
  );
  return unwrapList<unknown>(data, ['tasks']).map(normaliseTask);
}

/** Paginated variant: keeps `total` and server-computed per-state `counts`. */
async function listTasksPage(query: ListTasksQuery = {}): Promise<TaskPageDTO> {
  const data = await request<unknown>(
    'GET',
    `/api/tasks${buildQuery({ state: query.state, kind: query.kind, limit: query.limit, offset: query.offset })}`,
  );
  const record = asRecord(data);
  const tasks = unwrapList<unknown>(record, ['tasks']).map(normaliseTask);
  const counts: Record<string, number> = {};
  for (const [state, value] of Object.entries(asRecord(record.counts))) {
    const n = asNumber(value);
    if (n !== undefined) counts[state] = n;
  }
  return {
    tasks,
    total: asNumber(record.total) ?? tasks.length,
    counts,
  };
}

async function getTask(id: number): Promise<TaskDetailDTO> {
  const data = await request<unknown>('GET', `/api/tasks/${id}`);
  const record = asRecord(data);
  if (record.task) {
    const detail = data as TaskDetailDTO;
    return { ...detail, task: normaliseTask(detail.task) };
  }
  return { task: normaliseTask(data) };
}

async function cancelTask(id: number): Promise<TaskDTO> {
  const data = await request<unknown>('POST', `/api/tasks/${id}/cancel`);
  return normaliseTask(unwrapObject<unknown>(data, ['task']));
}

async function retryTask(id: number): Promise<TaskDTO> {
  const data = await request<unknown>('POST', `/api/tasks/${id}/retry`);
  return normaliseTask(unwrapObject<unknown>(data, ['task']));
}

/**
 * DELETE /api/tasks/:id — removes the task row only; downloaded files stay on disk.
 * Terminal states only: the server answers 409 while a task is queued/running.
 */
async function deleteTask(id: number): Promise<TaskDeleteResult> {
  const data = await request<unknown>('DELETE', `/api/tasks/${id}`);
  const record = asRecord(data);
  return {
    ok: asBoolean(record.ok) ?? true,
    id: asNumber(record.id) ?? id,
  };
}

async function getLibrary(): Promise<LibraryGroupDTO[]> {
  const data = await request<unknown>('GET', '/api/library');
  return unwrapList<LibraryGroupDTO>(data, ['groups']);
}

async function getLibraryDrama(id: number): Promise<LibraryGroupDTO | null> {
  const data = await request<unknown>('GET', `/api/library/dramas/${id}`);
  const record = asRecord(data);
  const direct = record.group ?? record.library ?? data;
  const directRecord = asRecord(direct);
  if (typeof directRecord.dramaId === 'number' || typeof directRecord.title === 'string') {
    return direct as LibraryGroupDTO;
  }
  const groups = unwrapList<LibraryGroupDTO>(data, ['groups']);
  return groups.length > 0 ? (groups[0] ?? null) : null;
}

async function getHomeSummary(): Promise<HomeSummary> {
  return request<HomeSummary>('GET', '/api/home/summary');
}

async function getRecentEvents(limit = 20): Promise<AppEventDTO[]> {
  const data = await request<unknown>('GET', `/api/events/recent${buildQuery({ limit })}`);
  return unwrapList<AppEventDTO>(data, ['events']);
}

/* ------------------------------------------------------------------ */
/* §7 backup                                                          */
/* ------------------------------------------------------------------ */

async function createBackup(): Promise<BackupDTO> {
  const data = await request<unknown>('POST', '/api/backup');
  return unwrapObject<BackupDTO>(data, ['backup']);
}

async function listBackups(): Promise<BackupDTO[]> {
  const data = await request<unknown>('GET', '/api/backups');
  return unwrapList<BackupDTO>(data, ['backups', 'items']);
}

async function verifyBackup(id: number): Promise<Record<string, unknown>> {
  const data = await request<unknown>('POST', `/api/backups/${id}/verify`);
  const record = asRecord(data);
  return (record.result ?? record) as Record<string, unknown>;
}

async function getBackup(id: number): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('GET', `/api/backups/${id}`);
}

/* ------------------------------------------------------------------ */
/* §8 QQ bot                                                          */
/* ------------------------------------------------------------------ */

function numericId(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number.parseInt(value, 10);
  return undefined;
}

function normaliseQqGroup(value: unknown): QqGroupDTO | null {
  if (typeof value === 'string') return { groupOpenId: value, title: null, allowed: false, lastSeenAt: null };
  const record = asRecord(value);
  const groupOpenId =
    asString(record.groupOpenId) ??
    asString(record.group_openid) ??
    asString(record.openid) ??
    asString(record.groupId);
  if (!groupOpenId) return null;
  return {
    groupOpenId,
    title: asString(record.title) ?? asString(record.groupName) ?? asString(record.group_name) ?? null,
    allowed: asBoolean(record.allowed) ?? asBoolean(record.whitelist) ?? false,
    lastSeenAt:
      asString(record.lastSeenAt) ?? asString(record.last_seen_at) ?? asString(record.updatedAt) ?? null,
  };
}

function normaliseQqGroups(value: unknown): QqGroupDTO[] {
  return asArray(value)
    .map(normaliseQqGroup)
    .filter((group): group is QqGroupDTO => group !== null);
}

function normaliseQqReply(value: unknown): QqReplyDTO | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  const commandId =
    numericId(record.commandId) ??
    numericId(record.command_id) ??
    numericId(record.command);
  return {
    id: asNumber(record.id),
    commandId,
    msgSeq: asNumber(record.msgSeq) ?? asNumber(record.msg_seq),
    kind: asString(record.kind) ?? asString(record.type) ?? null,
    text: asString(record.text) ?? asString(record.content) ?? null,
    sentAt:
      asString(record.sentAt) ??
      asString(record.sent_at) ??
      asString(record.createdAt) ??
      asString(record.created_at) ??
      null,
    error: asString(record.error) ?? null,
  };
}

/** Tolerant parse of the audit intent: object, JSON string (`intent_json`), or null. */
function asIntentRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function normaliseQqCommand(value: unknown): QqCommandDTO | null {
  const record = asRecord(value);
  const id =
    numericId(record.id) ?? numericId(record.commandId) ?? numericId(record.command_id);
  const groupOpenId =
    asString(record.groupOpenId) ?? asString(record.group_openid) ?? asString(record.groupId);
  const rawText =
    asString(record.rawText) ??
    asString(record.raw_text) ??
    asString(record.text) ??
    asString(record.content) ??
    asString(record.command);
  if (id === undefined && !groupOpenId && !rawText) return null;
  return {
    id,
    commandId: id,
    groupOpenId,
    groupName: asString(record.groupName) ?? asString(record.group_name) ?? null,
    memberOpenId:
      asString(record.memberOpenId) ?? asString(record.member_openid) ?? asString(record.member),
    memberName: asString(record.memberName) ?? asString(record.member_name) ?? null,
    rawText: rawText ?? '',
    state: asString(record.state) ?? asString(record.status) ?? 'unknown',
    result:
      asString(record.result) ??
      asString(record.reply) ??
      asString(record.replyText) ??
      asString(record.error) ??
      null,
    intentSource:
      asString(record.intentSource) ?? asString(record.intent_source) ?? null,
    intent:
      asIntentRecord(record.intent) ??
      asIntentRecord(record.intentJson) ??
      asIntentRecord(record.intent_json) ??
      null,
    createdAt:
      asString(record.createdAt) ??
      asString(record.created_at) ??
      asString(record.timestamp) ??
      null,
    replies: asArray(record.replies)
      .map(normaliseQqReply)
      .filter((reply): reply is QqReplyDTO => reply !== null),
  };
}

function normaliseQqStatus(payload: unknown): QqStatusDTO {
  const record = asRecord(payload);
  const enabled = asBoolean(record.enabled) ?? false;
  return {
    enabled,
    provider: asString(record.provider) ?? 'official',
    state: asString(record.state) ?? (enabled ? 'error' : 'disabled'),
    connectedAt: asString(record.connectedAt) ?? asString(record.connected_at) ?? null,
    lastEventAt: asString(record.lastEventAt) ?? asString(record.last_event_at) ?? null,
    lastError: asString(record.lastError) ?? asString(record.last_error) ?? null,
    appIdMasked: asString(record.appIdMasked) ?? asString(record.app_id_masked) ?? null,
  };
}

function normaliseQqConfig(payload: unknown): QqStatusResponse['config'] {
  const record = asRecord(payload);
  return {
    appIdMasked: asString(record.appIdMasked) ?? asString(record.app_id_masked) ?? null,
    allowlist: asArray(record.allowlist).filter((item): item is string => typeof item === 'string'),
    defaultSourceId:
      asNumber(record.defaultSourceId) ??
      asNumber(record.default_source_id) ??
      null,
    defaultQuality: asString(record.defaultQuality) ?? asString(record.default_quality) ?? '2160p',
    notifyEnabled: asBoolean(record.notifyEnabled) ?? asBoolean(record.notify_enabled) ?? false,
    rateLimitPerUserPerMinute:
      asNumber(record.rateLimitPerUserPerMinute) ??
      asNumber(record.rate_limit_per_user_per_minute) ??
      5,
    rateLimitPerGroupPerMinute:
      asNumber(record.rateLimitPerGroupPerMinute) ??
      asNumber(record.rate_limit_per_group_per_minute) ??
      20,
    llmEnabled: asBoolean(record.llmEnabled) ?? asBoolean(record.llm_enabled) ?? false,
    llmBaseUrl:
      asString(record.llmBaseUrl) ??
      asString(record.llm_base_url) ??
      'https://api.deepseek.com/v1',
    llmModel: asString(record.llmModel) ?? asString(record.llm_model) ?? 'deepseek-chat',
    llmTimeoutMs: asNumber(record.llmTimeoutMs) ?? asNumber(record.llm_timeout_ms) ?? 6000,
    llmApiKeyConfigured:
      asBoolean(record.llmApiKeyConfigured) ??
      asBoolean(record.llm_api_key_configured) ??
      false,
    llmApiKeyMasked:
      asString(record.llmApiKeyMasked) ?? asString(record.llm_api_key_masked) ?? null,
  };
}

function normaliseQqStatusResponse(payload: unknown): QqStatusResponse {
  const record = asRecord(payload);
  const modules = asRecord(record.modules);
  const status = normaliseQqStatus(record.status);
  const config = normaliseQqConfig(record.config);
  return {
    status: { ...status, appIdMasked: status.appIdMasked ?? config.appIdMasked },
    config: { ...config, appIdMasked: config.appIdMasked ?? status.appIdMasked },
    groups: normaliseQqGroups(record.groups),
    modules: {
      workflow: asBoolean(modules.workflow) ?? false,
      progress: asBoolean(modules.progress) ?? false,
    },
  };
}

async function getQqStatus(): Promise<QqStatusResponse> {
  const data = await request<unknown>('GET', '/api/qq/status');
  return normaliseQqStatusResponse(data);
}

async function updateQqConfig(payload: QqConfigPayload): Promise<QqStatusResponse> {
  const data = await request<unknown>('PUT', '/api/qq/config', payload);
  // The PUT response may omit groups/modules; callers reload `getQqStatus` for the
  // full picture. Keep normalisation tolerant so a partial response never crashes.
  return normaliseQqStatusResponse(data);
}

async function sendQqTest(payload: QqTestPayload): Promise<QqTestResponse> {
  const data = await request<unknown>('POST', '/api/qq/test', payload);
  const record = asRecord(data);
  const messageId = asString(record.messageId) ?? asString(record.message_id) ?? null;
  const error = asString(record.error) ?? asString(record.message) ?? null;
  return {
    ok: asBoolean(record.ok) ?? messageId !== null,
    messageId,
    error,
  };
}

async function getQqMessages(limit = 50): Promise<QqMessagesResponse> {
  const data = await request<unknown>('GET', `/api/qq/messages${buildQuery({ limit })}`);
  const record = asRecord(data);
  return {
    commands: asArray(record.commands)
      .map(normaliseQqCommand)
      .filter((command): command is QqCommandDTO => command !== null),
    replies: asArray(record.replies)
      .map(normaliseQqReply)
      .filter((reply): reply is QqReplyDTO => reply !== null),
  };
}

async function getQqGroups(): Promise<QqGroupDTO[]> {
  const data = await request<unknown>('GET', '/api/qq/groups');
  const record = asRecord(data);
  return normaliseQqGroups(record.groups ?? data);
}

function normaliseQqLlmTestIntent(value: unknown): QqLlmTestIntent | undefined {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return undefined;
  const dramaTitle =
    asString(record.dramaTitle) ?? asString(record.drama_title) ?? asString(record.title);
  const choiceIndex = asNumber(record.choiceIndex) ?? asNumber(record.choice_index);
  return {
    kind: asString(record.kind) ?? asString(record.intent),
    dramaTitle: dramaTitle ?? null,
    choiceIndex: choiceIndex ?? null,
    reason: asString(record.reason) ?? null,
    source: asString(record.source),
    model: asString(record.model) ?? null,
    latencyMs: asNumber(record.latencyMs) ?? asNumber(record.latency_ms) ?? null,
    error: asString(record.error) ?? null,
  };
}

/**
 * POST /api/qq/llm/test — analyses one sentence with the stored LLM config.
 * Analysis only: the server never executes the intent, so there are no side effects.
 */
async function testQqLlmIntent(payload: QqLlmTestPayload): Promise<QqLlmTestResponse> {
  const data = await request<unknown>('POST', '/api/qq/llm/test', payload);
  const record = asRecord(data);
  return {
    ok: asBoolean(record.ok) ?? false,
    text: asString(record.text),
    model: asString(record.model),
    checkedAt: asString(record.checkedAt) ?? asString(record.checked_at),
    intent: normaliseQqLlmTestIntent(record.intent),
  };
}

/* ------------------------------------------------------------------ */
/* §10 dev agent                                                      */
/* ------------------------------------------------------------------ */

const DEV_JOB_STATUS_SET = new Set<string>([
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'interrupted',
  'deploy_interrupted',
]);

function normaliseDevStatus(value: unknown): DevJobStatus {
  return typeof value === 'string' && DEV_JOB_STATUS_SET.has(value)
    ? (value as DevJobStatus)
    : 'failed';
}

function normaliseDevBrief(value: unknown): DevBriefDTO | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  const pick = (key: string): string => asString(record[key]) ?? '';
  return {
    goal: pick('goal'),
    current: pick('current'),
    expected: pick('expected'),
    acceptance: pick('acceptance'),
    outOfScope: pick('outOfScope'),
    risk: pick('risk'),
  };
}

function normaliseDevQuestion(value: unknown): DevJobQuestionDTO | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  return {
    sortOrder: asNumber(record.sortOrder) ?? asNumber(record.sort_order) ?? 0,
    question: asString(record.question) ?? '',
    answer: asNullableString(record.answer),
    answeredAt:
      asNullableString(record.answeredAt) ?? asNullableString(record.answered_at),
  };
}

function normaliseDevEvent(value: unknown): DevJobEventDTO | null {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) return null;
  return {
    id: asNumber(record.id) ?? 0,
    jobId: asNumber(record.jobId) ?? asNumber(record.job_id) ?? 0,
    kind: asString(record.kind) ?? 'note',
    message: asString(record.message) ?? '',
    data: record.data ?? null,
    createdAt:
      asString(record.createdAt) ?? asString(record.created_at) ?? '',
  };
}

function normaliseDevJob(value: unknown): DevJobDTO | null {
  const record = asRecord(value);
  const id = asNumber(record.id);
  if (id === undefined) return null;
  return {
    id,
    groupOpenId: asString(record.groupOpenId) ?? '',
    requesterOpenId: asString(record.requesterOpenId) ?? '',
    requesterRole: asString(record.requesterRole) ?? '',
    sourceMessageId: asString(record.sourceMessageId) ?? '',
    commandId: asNumber(record.commandId) ?? null,
    title: asString(record.title) ?? '',
    requestText: asString(record.requestText) ?? '',
    brief: normaliseDevBrief(record.brief),
    risk: asNullableString(record.risk),
    status: normaliseDevStatus(record.status),
    clarifyRound: asNumber(record.clarifyRound) ?? 0,
    clarifyExpiresAt: asNullableString(record.clarifyExpiresAt),
    branch: asNullableString(record.branch),
    worktreePath: asNullableString(record.worktreePath),
    baseSha: asNullableString(record.baseSha),
    headSha: asNullableString(record.headSha),
    prevMainSha: asNullableString(record.prevMainSha),
    mergeSha: asNullableString(record.mergeSha),
    opencodeSessionId: asNullableString(record.opencodeSessionId),
    opencodePid: asNumber(record.opencodePid) ?? null,
    attempt: asNumber(record.attempt) ?? 0,
    leaseOwner: asNullableString(record.leaseOwner),
    leaseExpiresAt: asNullableString(record.leaseExpiresAt),
    heartbeatAt: asNullableString(record.heartbeatAt),
    deadlineAt: asNullableString(record.deadlineAt),
    verifyLevel: asNullableString(record.verifyLevel),
    logPath: asNullableString(record.logPath),
    error: asNullableString(record.error),
    createdAt: asString(record.createdAt) ?? '',
    updatedAt: asString(record.updatedAt) ?? '',
    finishedAt: asNullableString(record.finishedAt),
  };
}

function normaliseDevLogs(value: unknown, jobId: number): DevJobLogsResponse {
  const record = asRecord(value);
  const rawLines = asArray(record.lines)
    .map((line) => (typeof line === 'string' ? line : ''))
    .filter((line) => line !== '');
  const text = asString(record.text) ?? rawLines.join('\n');
  const lines = rawLines.length > 0 ? rawLines : text === '' ? [] : text.split(/\r?\n/);
  return {
    jobId: asNumber(record.jobId) ?? jobId,
    files: asArray(record.files)
      .map((file) => (typeof file === 'string' ? file : ''))
      .filter((file) => file !== ''),
    lines,
    text,
    empty: asBoolean(record.empty) ?? lines.length === 0,
    truncated: asBoolean(record.truncated) ?? false,
    updatedAt: asNullableString(record.updatedAt),
  };
}

interface ListDevJobsQuery {
  status?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

async function listDevJobs(query: ListDevJobsQuery = {}): Promise<DevJobListResponse> {
  const data = await request<unknown>(
    'GET',
    `/api/dev/jobs${buildQuery({
      status: query.status,
      q: query.q,
      limit: query.limit,
      offset: query.offset,
    })}`,
  );
  const record = asRecord(data);
  const jobs = asArray(record.jobs)
    .map(normaliseDevJob)
    .filter((job): job is DevJobDTO => job !== null);
  return { jobs, total: asNumber(record.total) ?? jobs.length };
}

async function getDevJob(id: number): Promise<DevJobDetailResponse> {
  const data = await request<unknown>('GET', `/api/dev/jobs/${id}`);
  const record = asRecord(data);
  const job = normaliseDevJob(record.job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '开发任务响应格式异常');
  return {
    job,
    questions: asArray(record.questions)
      .map(normaliseDevQuestion)
      .filter((item): item is DevJobQuestionDTO => item !== null),
    events: asArray(record.events)
      .map(normaliseDevEvent)
      .filter((item): item is DevJobEventDTO => item !== null),
  };
}

async function cancelDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/cancel`);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '取消开发任务的响应格式异常');
  return job;
}

async function createDevJob(payload: DevJobCreatePayload): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', '/api/dev/jobs', payload);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '创建开发任务的响应格式异常');
  return job;
}

async function updateDevJob(id: number, payload: DevJobUpdatePayload): Promise<DevJobDTO> {
  const data = await request<unknown>('PATCH', `/api/dev/jobs/${id}`, payload);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '更新开发任务的响应格式异常');
  return job;
}

async function deleteDevJob(id: number): Promise<void> {
  await request<unknown>('DELETE', `/api/dev/jobs/${id}`);
}

async function pauseDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/pause`);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '暂停开发任务的响应格式异常');
  return job;
}

async function retryDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/retry`);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '重试开发任务的响应格式异常');
  return job;
}

async function getDevJobStatus(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('GET', `/api/dev/jobs/${id}/status`);
  const job = normaliseDevJob(asRecord(data).job ?? data);
  if (!job) throw new ApiError(0, 'bad_response', '开发任务状态响应格式异常');
  return job;
}

async function getDevJobLogs(id: number): Promise<DevJobLogsResponse> {
  const data = await request<unknown>('GET', `/api/dev/jobs/${id}/logs`);
  return normaliseDevLogs(data, id);
}

/* ------------------------------------------------------------------ */
/* SSE                                                                */
/* ------------------------------------------------------------------ */

export interface EventStreamHandlers {
  onOpen?: () => void;
  onEvent?: (event: AppEventDTO) => void;
  onError?: () => void;
}

/**
 * Subscribes to `/api/events` (contract §1). Callers fall back to polling when
 * the stream errors; this helper only owns the EventSource lifecycle.
 */
export function openEventStream(handlers: EventStreamHandlers): () => void {
  let source: EventSource;
  try {
    source = new EventSource('/api/events', { withCredentials: true });
  } catch {
    handlers.onError?.();
    return () => undefined;
  }
  source.addEventListener('open', () => handlers.onOpen?.());
  source.addEventListener('app-event', (event) => {
    const message = event as MessageEvent<string>;
    try {
      handlers.onEvent?.(JSON.parse(message.data) as AppEventDTO);
    } catch {
      /* A malformed event must not break the page; the next REST poll heals it. */
    }
  });
  source.addEventListener('error', () => handlers.onError?.());
  return () => source.close();
}

/* ------------------------------------------------------------------ */
/* exported facade                                                    */
/* ------------------------------------------------------------------ */

export const api = {
  // setup / auth
  getSetupStatus,
  setup,
  login,
  logout,
  getMe,
  // settings / diagnostics
  getSettings,
  updateSettings,
  checkStorage,
  getSystemAlerts,
  getDiagnostics,
  health,
  healthReady,
  // telegram / sources
  getTelegramStatus,
  connectTelegram,
  getTelegramQr,
  submitTelegramPassword,
  disconnectTelegram,
  telegramDiagnostics,
  listSources,
  addSource,
  deleteSource,
  scanSource,
  // dramas / candidates
  listDramas,
  getDrama,
  createDrama,
  updateDrama,
  deleteDrama,
  dramaPosterSrc,
  refreshDramaMetadata,
  updateDramaMetadata,
  saveSubscription,
  previewDrama,
  listCandidates,
  confirmCandidate,
  rejectCandidate,
  downloadCandidate,
  getEpisodes,
  recomputeCoverage,
  scanDrama,
  downloadEpisode,
  downloadMovieResource,
  // tasks / library / home
  listTasks,
  listTasksPage,
  getTask,
  cancelTask,
  retryTask,
  deleteTask,
  getLibrary,
  getLibraryDrama,
  getHomeSummary,
  getRecentEvents,
  // backup
  createBackup,
  listBackups,
  verifyBackup,
  getBackup,
  // qq bot
  getQqStatus,
  updateQqConfig,
  sendQqTest,
  testQqLlmIntent,
  getQqMessages,
  getQqGroups,
  // dev agent
  listDevJobs,
  getDevJob,
  getDevJobStatus,
  getDevJobLogs,
  createDevJob,
  updateDevJob,
  deleteDevJob,
  pauseDevJob,
  retryDevJob,
  cancelDevJob,
} as const;

export type { MediaFileDTO };
