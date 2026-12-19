/**
 * Single API client for the web UI — the endpoint table plus transport.
 *
 * Three kinds of knowledge live elsewhere on purpose:
 *
 * - The HTTP facts (session cookie name, `x-dsh-client`, `credentials`, no-store,
 *   204, the `{ error: { code, message, details? } }` envelope and the 401
 *   whitelist) live in `shared/http-contract.ts`, together with the `app.inject`
 *   (test) and `fetch` (e2e script) clients.
 * - Wire → DTO variant tolerance lives in `./decode.ts`: every `{ shape }`
 *   envelope, `snake_case` twin, `number | boolean` union and legacy string row
 *   is decoded there by shape name, so a payload rule is testable without HTTP.
 * - URL assembly lives in `./urls.ts` (query strings and the poster source).
 *
 * What is left here is one row per endpoint: method, path, body, and the shape
 * its reply decodes to. `ApiError` + the app-shell 401 hook stay, because they
 * are this tree's failure type.
 *
 * `toApiError` is the single place that turns "something went wrong" into that
 * type, and its rule is deliberately structural, not nominal:
 *
 * > **Any `Error` carrying a numeric `status` and a string `code` — not just an
 * > `instanceof ApiError` — is lifted onto `ApiError` with those two facts.**
 *
 * That is what lets `./decode.ts` report a broken payload without importing
 * this module (a decode → transport import would be the wrong direction, and a
 * cycle besides). Everything else keeps the old behaviour: a plain `Error`
 * becomes `ApiError(0, 'unknown', message)`, a non-`Error` becomes
 * `ApiError(0, 'unknown', String(value))`.
 *
 * `dramaPosterSrc` is re-exported below so pages keep importing `../api.ts`.
 */
import type {
  AdminDTO,
  AppEventDTO,
  AppSettings,
  BackupDTO,
  BotImportResult,
  BotResource,
  BotSearchPage,
  BotStatusDTO,
  CandidateDTO,
  CandidatePreviewResponse,
  ConfirmCandidatePayload,
  CoverageRecomputeResponse,
  DevJobCreatePayload,
  DevJobDTO,
  DevJobDetailResponse,
  DevJobListResponse,
  DevJobLogsResponse,
  DevJobUpdatePayload,
  DiagnosticsDTO,
  DramaCreatePayload,
  DramaDTO,
  DramaPatchPayload,
  EpisodeDTO,
  HealthDTO,
  HealthReadyDTO,
  HomeSummary,
  InventoryScanResultDTO,
  LibraryGroupDTO,
  ManualScanResponse,
  ManualTaskResponse,
  MediaFileDTO,
  MediaProblemPageDTO,
  MediaProblemType,
  MetadataRefreshResponse,
  QqConfigPayload,
  QqGroupDTO,
  QqLlmTestPayload,
  QqLlmTestResponse,
  QqMessagesResponse,
  QqStatusResponse,
  QqTestPayload,
  QqTestResponse,
  SettingsPatch,
  SetupPayload,
  SetupResult,
  SetupStatus,
  SourceDTO,
  SourceScanResult,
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
  WatchdogIncidentDetailResponse,
  WatchdogIncidentDTO,
  WatchdogIncidentListResponse,
  WatchdogSummaryDTO,
} from './types.ts';
import type { CandidateVerdict } from '../../shared/taxonomy.ts';
import {
  callHttp,
  hasNoContent,
  parseErrorEnvelope,
  type HttpAdapter,
  type HttpCallResult,
  type HttpMethod,
} from '../../shared/http-contract.ts';
import { readList, readObject, readPage, type CandidatePageDTO } from './decode.ts';
import { buildQuery, dramaPosterSrc } from './urls.ts';

export { dramaPosterSrc } from './urls.ts';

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
  if (error instanceof Error) {
    // Structural, on purpose (see the module doc): `decode.ts` reports an
    // unrepairable payload as `{ status, code, message }` without importing
    // this module, and flattening it to `unknown` would lose both facts.
    const decoded = error as Error & { status?: unknown; code?: unknown };
    if (typeof decoded.status === 'number' && typeof decoded.code === 'string') {
      return new ApiError(decoded.status, decoded.code, error.message);
    }
    return new ApiError(0, 'unknown', error.message);
  }
  return new ApiError(0, 'unknown', String(error));
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

let unauthorizedHandler: (() => void) | null = null;

/** Registered once by `App`; fires when a protected request returns 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/**
 * `fetch` itself failed (connection/protocol). Only this becomes `network_error`;
 * a failing body read is re-thrown as it is (HEAD boundary).
 */
class TransportUnavailable extends Error {
  constructor() {
    super('network_error');
    this.name = 'TransportUnavailable';
  }
}

/** Transport adapter: the browser `fetch`. Everything else is `shared/http-contract.ts`. */
const fetchAdapter: HttpAdapter = async (input) => {
  let response: Response;
  try {
    response = await fetch(input.path, {
      method: input.method,
      headers: input.headers,
      credentials: input.credentials,
      body: input.bodyText,
      cache: input.cache,
    });
  } catch {
    throw new TransportUnavailable();
  }
  // 读体失败不是「连不上服务」：按原样冒泡（HEAD 的 fetch/read 边界）。
  return { status: response.status, text: await response.text() };
};

/**
 * Reads that are already on the wire, keyed by `METHOD path`.
 *
 * Two components that mount in the same tick — or one component that React
 * StrictMode mounts twice — ask for the same read once and share the answer.
 * Only overlapping requests merge: the entry is dropped as soon as the request
 * settles, so a later reload still reaches the server.
 */
const inflightReads = new Map<string, Promise<unknown>>();

/**
 * The web client's half of the HTTP contract: run the shared semantics, then map
 * their result onto this tree's failure type (`ApiError`) and the 401 hook.
 *
 * `GET` goes through the in-flight table above; mutations never do, because two
 * POSTs are two writes and merging them would change what the server sees.
 */
export async function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  if (method !== 'GET') return performRequest<T>(method, path, body);
  const key = `GET ${path}`;
  const shared = inflightReads.get(key);
  if (shared) return shared as Promise<T>;
  const pending = performRequest<T>(method, path);
  inflightReads.set(key, pending);
  try {
    return await pending;
  } finally {
    inflightReads.delete(key);
  }
}

async function performRequest<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  let result: HttpCallResult;
  try {
    result = await callHttp(fetchAdapter, { method, path, body });
  } catch (error) {
    if (error instanceof TransportUnavailable) {
      throw new ApiError(0, 'network_error', '无法连接服务，请确认 NAS 上的追剧服务正在运行');
    }
    throw error;
  }

  if (hasNoContent(result.status)) return undefined as T;

  if (!result.ok) {
    // 登录/初始化/两步验证口令的 401 由调用方处理；白名单归 contract 所有。
    if (result.unauthorized) unauthorizedHandler?.();
    const failure = result.error ?? parseErrorEnvelope(result.status, result.body);
    throw new ApiError(result.status, failure.code, failure.message, failure.details);
  }

  return result.body as T;
}

/* ------------------------------------------------------------------ */
/* §2 setup / auth / settings / diagnostics                            */
/* ------------------------------------------------------------------ */

export async function getSetupStatus(): Promise<SetupStatus> {
  return readObject(await request<unknown>('GET', '/api/setup/status'), 'setupStatus');
}

async function setup(payload: SetupPayload): Promise<SetupResult> {
  return request<SetupResult>('POST', '/api/setup', payload);
}

async function login(username: string, password: string): Promise<AdminDTO> {
  const data = await request<unknown>('POST', '/api/auth/login', { username, password });
  return readObject(data, 'admin');
}

export async function logout(): Promise<void> {
  await request<unknown>('POST', '/api/auth/logout');
}

export async function getMe(): Promise<AdminDTO> {
  return readObject(await request<unknown>('GET', '/api/auth/me'), 'me');
}

async function getSettings(): Promise<AppSettings> {
  return readObject(await request<unknown>('GET', '/api/settings'), 'settings');
}

async function updateSettings(patch: SettingsPatch): Promise<AppSettings> {
  return readObject(await request<unknown>('PUT', '/api/settings', patch), 'settings');
}

async function checkStorage(kind: StorageKind, path?: string): Promise<StorageDiagnosis> {
  const body = path ? { kind, path } : { kind };
  return readObject(await request<unknown>('POST', '/api/settings/storage/check', body), 'storageDiagnosis');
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
  return readObject(await request<unknown>('GET', '/api/telegram/status'), 'telegramStatus');
}

async function connectTelegram(): Promise<void> {
  await request<unknown>('POST', '/api/telegram/connect');
}

async function getTelegramQr(): Promise<TelegramQr> {
  return readObject(await request<unknown>('GET', '/api/telegram/qr'), 'telegramQr');
}

async function submitTelegramPassword(password: string): Promise<void> {
  await request<unknown>('POST', '/api/telegram/password', { password });
}

async function disconnectTelegram(): Promise<void> {
  await request<unknown>('POST', '/api/telegram/disconnect');
}

async function telegramDiagnostics(): Promise<TelegramDiagnostics> {
  return readObject(await request<unknown>('POST', '/api/telegram/diagnostics'), 'telegramDiagnostics');
}

async function listSources(): Promise<SourceDTO[]> {
  return readList(await request<unknown>('GET', '/api/sources'), 'sources');
}

async function addSource(channel: string): Promise<{ source: SourceDTO | null; duplicate: boolean }> {
  return readObject(await request<unknown>('POST', '/api/sources', { channel }), 'sourceAdd');
}

async function deleteSource(id: number): Promise<void> {
  await request<unknown>('DELETE', `/api/sources/${id}`);
}

async function scanSource(id: number): Promise<SourceScanResult> {
  return readObject(await request<unknown>('POST', `/api/sources/${id}/scan`), 'sourceScan');
}

/* ------------------------------------------------------------------ */
/* §4 dramas & candidates                                             */
/* ------------------------------------------------------------------ */

interface ListDramasQuery {
  status?: string;
  q?: string;
}

async function listDramas(query: ListDramasQuery = {}): Promise<DramaDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/dramas${buildQuery({ status: query.status, q: query.q })}`,
  );
  return readList(data, 'dramas');
}

async function getDrama(id: number): Promise<DramaDTO> {
  return readObject(await request<unknown>('GET', `/api/dramas/${id}`), 'drama');
}

async function createDrama(payload: DramaCreatePayload): Promise<DramaDTO> {
  return readObject(await request<unknown>('POST', '/api/dramas', payload), 'drama');
}

async function updateDrama(id: number, payload: DramaPatchPayload): Promise<DramaDTO> {
  return readObject(await request<unknown>('PATCH', `/api/dramas/${id}`, payload), 'drama');
}

async function deleteDrama(
  id: number,
  options: { deleteFiles?: boolean } = {},
): Promise<void> {
  const query = options.deleteFiles ? '?deleteFiles=1' : '';
  await request<unknown>('DELETE', `/api/dramas/${id}${query}`);
}

/** Re-run metadata lookup. `force` defaults to false (do not overwrite filled values). */
async function refreshDramaMetadata(id: number, force = false): Promise<MetadataRefreshResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/metadata/refresh`, { force });
  return readObject(data, 'metadataRefresh');
}

/** Manual metadata override (used by the "use suggestion" action). */
async function updateDramaMetadata(
  id: number,
  payload: { totalEpisodes?: number | null },
): Promise<void> {
  await request<unknown>('PUT', `/api/dramas/${id}/metadata`, payload);
}

async function saveSubscription(id: number, payload: SubscriptionPayload): Promise<SubscriptionDTO | null> {
  return readObject(await request<unknown>('PUT', `/api/dramas/${id}/subscription`, payload), 'subscription');
}

async function previewDrama(
  id: number,
  body?: { limit?: number; cursor?: string | null },
): Promise<CandidatePreviewResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/preview`, body ?? {});
  return readObject(data, 'candidatePreview');
}

async function listCandidates(
  id: number,
  reviewState?: string,
  verdict?: CandidateVerdict,
): Promise<CandidateDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/dramas/${id}/candidates${buildQuery({ reviewState, verdict })}`,
  );
  return readList(data, 'candidates');
}

/** One verdict tab page: rows, filtered total, window echo, and whether more follow. */
export interface ListCandidatesPageQuery {
  verdict: CandidateVerdict;
  limit: number;
  offset?: number | null;
  afterId?: number | null;
}

async function listCandidatesPage(
  id: number,
  query: ListCandidatesPageQuery,
): Promise<CandidatePageDTO> {
  const data = await request<unknown>(
    'GET',
    `/api/dramas/${id}/candidates${buildQuery({
      verdict: query.verdict,
      limit: query.limit,
      offset: query.offset,
      afterId: query.afterId,
    })}`,
  );
  return readObject(data, 'candidatePage', { limit: query.limit, offset: query.offset ?? 0 });
}

async function confirmCandidate(
  id: number,
  payload: ConfirmCandidatePayload,
): Promise<CandidateDTO> {
  return readObject(await request<unknown>('POST', `/api/candidates/${id}/confirm`, payload), 'candidate');
}

async function rejectCandidate(id: number, reason?: string): Promise<CandidateDTO> {
  const data = await request<unknown>('POST', `/api/candidates/${id}/reject`, reason ? { reason } : {});
  return readObject(data, 'candidate');
}

async function downloadCandidate(
  id: number,
  payload: { season?: number; episode?: number; quality?: string | null } = {},
): Promise<{ task: TaskDTO | null; duplicate: boolean }> {
  const data = await request<unknown>('POST', `/api/candidates/${id}/download`, payload);
  return readObject(data, 'candidateDownload');
}

async function getEpisodes(id: number): Promise<EpisodeDTO[]> {
  return readList(await request<unknown>('GET', `/api/dramas/${id}/episodes`), 'episodes');
}

async function recomputeCoverage(id: number): Promise<CoverageRecomputeResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/coverage/recompute`);
  return readObject(data, 'coverageRecompute');
}

/** Manual scan now (instead of waiting for the scheduler tick). */
async function scanDrama(id: number, queueMissing = true): Promise<ManualScanResponse> {
  const data = await request<unknown>('POST', `/api/dramas/${id}/scan`, { queueMissing });
  return readObject(data, 'manualScan');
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
  return readObject(data, 'manualTask');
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
  return readObject(data, 'manualTask');
}

/* ------------------------------------------------------------------ */
/* §4.5 机器人搜片（@Youxiu_bot）                                       */
/* ------------------------------------------------------------------ */

async function searchBot(query: string, page = 1): Promise<BotSearchPage> {
  const data = await request<unknown>('POST', '/api/bot/search', { query, page });
  return readObject(data, 'botSearch', { query, page });
}

async function resolveBot(token: string): Promise<BotResource> {
  const data = await request<unknown>('POST', '/api/bot/resolve', { token });
  return readObject(data, 'botResource', { token });
}

async function importBot(payload: {
  token: string;
  dramaId?: number | null;
  episode?: number | null;
}): Promise<BotImportResult> {
  return readObject(await request<unknown>('POST', '/api/bot/import', payload), 'botImport');
}

async function getBotStatus(): Promise<BotStatusDTO> {
  return readObject(await request<unknown>('GET', '/api/bot/status'), 'botStatus');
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

async function listTasks(query: ListTasksQuery = {}): Promise<TaskDTO[]> {
  const data = await request<unknown>(
    'GET',
    `/api/tasks${buildQuery({ state: query.state, kind: query.kind, limit: query.limit, offset: query.offset })}`,
  );
  return readList(data, 'tasks');
}

/** Paginated variant: keeps `total` and server-computed per-state `counts`. */
async function listTasksPage(query: ListTasksQuery = {}): Promise<TaskPageDTO> {
  const data = await request<unknown>(
    'GET',
    `/api/tasks${buildQuery({ state: query.state, kind: query.kind, limit: query.limit, offset: query.offset })}`,
  );
  return readObject(data, 'taskPage');
}

async function getTask(id: number): Promise<TaskDetailDTO> {
  return readObject(await request<unknown>('GET', `/api/tasks/${id}`), 'taskDetail');
}

async function cancelTask(id: number): Promise<TaskDTO> {
  return readObject(await request<unknown>('POST', `/api/tasks/${id}/cancel`), 'task');
}

async function retryTask(id: number): Promise<TaskDTO> {
  return readObject(await request<unknown>('POST', `/api/tasks/${id}/retry`), 'task');
}

/**
 * PATCH /api/tasks/:id — 队列优先级（-10..10，越大越先认领）。
 * 只有非终态任务可改：服务端对已结束的任务回 409，越界回 400。
 */
async function setTaskPriority(id: number, priority: number): Promise<TaskDTO> {
  return readObject(await request<unknown>('PATCH', `/api/tasks/${id}`, { priority }), 'task');
}

/**
 * DELETE /api/tasks/:id — removes the task row only; downloaded files stay on disk.
 * Terminal states only: the server answers 409 while a task is queued/running.
 */
async function deleteTask(id: number): Promise<TaskDeleteResult> {
  return readObject(await request<unknown>('DELETE', `/api/tasks/${id}`), 'taskDelete', { id });
}

async function getLibrary(): Promise<LibraryGroupDTO[]> {
  return readList(await request<unknown>('GET', '/api/library'), 'libraryGroups');
}

async function getLibraryDrama(id: number): Promise<LibraryGroupDTO | null> {
  return readObject(await request<unknown>('GET', `/api/library/dramas/${id}`), 'libraryDrama');
}

/** `GET /api/library/problems` 的一次读：问题页 + 三类计数。 */
export interface ListMediaProblemsQuery {
  type: MediaProblemType;
  limit: number;
  offset: number;
}

async function listMediaProblems(query: ListMediaProblemsQuery): Promise<MediaProblemPageDTO> {
  const data = await request<unknown>(
    'GET',
    `/api/library/problems${buildQuery({
      type: query.type,
      limit: query.limit,
      offset: query.offset,
    })}`,
  );
  return readObject(data, 'mediaProblemPage', { limit: query.limit, offset: query.offset });
}

/** `POST /api/library/verify` 的一个窗口；`hash` 只在显式要求时带上。 */
export interface ScanMediaInventoryQuery {
  limit: number;
  offset: number;
  hash?: boolean;
}

async function scanMediaInventory(query: ScanMediaInventoryQuery): Promise<InventoryScanResultDTO> {
  const body: { limit: number; offset: number; hash?: boolean } = {
    limit: query.limit,
    offset: query.offset,
  };
  if (query.hash !== undefined) body.hash = query.hash;
  const data = await request<unknown>('POST', '/api/library/verify', body);
  return readObject(data, 'inventoryScanResult', { limit: query.limit, offset: query.offset });
}

async function getHomeSummary(): Promise<HomeSummary> {
  return request<HomeSummary>('GET', '/api/home/summary');
}

async function getRecentEvents(limit = 20): Promise<AppEventDTO[]> {
  const data = await request<unknown>('GET', `/api/events/recent${buildQuery({ limit })}`);
  return readList(data, 'events');
}

/* ------------------------------------------------------------------ */
/* §7 backup                                                          */
/* ------------------------------------------------------------------ */

async function createBackup(): Promise<BackupDTO> {
  return readObject(await request<unknown>('POST', '/api/backup'), 'backup');
}

async function listBackups(): Promise<BackupDTO[]> {
  return readList(await request<unknown>('GET', '/api/backups'), 'backups');
}

async function verifyBackup(id: number): Promise<Record<string, unknown>> {
  return readObject(await request<unknown>('POST', `/api/backups/${id}/verify`), 'backupVerify');
}

async function getBackup(id: number): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('GET', `/api/backups/${id}`);
}

/* ------------------------------------------------------------------ */
/* §8 QQ bot                                                          */
/* ------------------------------------------------------------------ */

async function getQqStatus(): Promise<QqStatusResponse> {
  return readObject(await request<unknown>('GET', '/api/qq/status'), 'qqStatus');
}

async function updateQqConfig(payload: QqConfigPayload): Promise<QqStatusResponse> {
  // The PUT response may omit groups/modules; callers reload `getQqStatus` for the
  // full picture. The decoder keeps a partial response from crashing.
  return readObject(await request<unknown>('PUT', '/api/qq/config', payload), 'qqStatus');
}

async function sendQqTest(payload: QqTestPayload): Promise<QqTestResponse> {
  return readObject(await request<unknown>('POST', '/api/qq/test', payload), 'qqTest');
}

async function getQqMessages(limit = 50): Promise<QqMessagesResponse> {
  const data = await request<unknown>('GET', `/api/qq/messages${buildQuery({ limit })}`);
  return readObject(data, 'qqMessages');
}

async function getQqGroups(): Promise<QqGroupDTO[]> {
  return readList(await request<unknown>('GET', '/api/qq/groups'), 'qqGroups');
}

/**
 * POST /api/qq/llm/test — analyses one sentence with the stored LLM config.
 * Analysis only: the server never executes the intent, so there are no side effects.
 */
async function testQqLlmIntent(payload: QqLlmTestPayload): Promise<QqLlmTestResponse> {
  return readObject(await request<unknown>('POST', '/api/qq/llm/test', payload), 'qqLlmTest');
}

/* ------------------------------------------------------------------ */
/* §10 dev agent                                                      */
/* ------------------------------------------------------------------ */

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
  const page = readPage(data, 'devJobs');
  return { jobs: page.items, total: page.total };
}

async function getDevJob(id: number): Promise<DevJobDetailResponse> {
  return readObject(await request<unknown>('GET', `/api/dev/jobs/${id}`), 'devJobDetail');
}

async function cancelDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/cancel`);
  return readObject(data, 'devJob', { message: '取消开发任务的响应格式异常' });
}

async function createDevJob(payload: DevJobCreatePayload): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', '/api/dev/jobs', payload);
  return readObject(data, 'devJob', { message: '创建开发任务的响应格式异常' });
}

async function updateDevJob(id: number, payload: DevJobUpdatePayload): Promise<DevJobDTO> {
  const data = await request<unknown>('PATCH', `/api/dev/jobs/${id}`, payload);
  return readObject(data, 'devJob', { message: '更新开发任务的响应格式异常' });
}

async function deleteDevJob(id: number): Promise<void> {
  await request<unknown>('DELETE', `/api/dev/jobs/${id}`);
}

async function pauseDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/pause`);
  return readObject(data, 'devJob', { message: '暂停开发任务的响应格式异常' });
}

async function retryDevJob(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('POST', `/api/dev/jobs/${id}/retry`);
  return readObject(data, 'devJob', { message: '重试开发任务的响应格式异常' });
}

async function getDevJobStatus(id: number): Promise<DevJobDTO> {
  const data = await request<unknown>('GET', `/api/dev/jobs/${id}/status`);
  return readObject(data, 'devJob', { message: '开发任务状态响应格式异常' });
}

async function getDevJobLogs(id: number): Promise<DevJobLogsResponse> {
  return readObject(await request<unknown>('GET', `/api/dev/jobs/${id}/logs`), 'devLogs', { jobId: id });
}

/* ------------------------------------------------------------------ */
/* ops watchdog (docs/implementation/ops-watchdog-plan.md §7)         */
/* ------------------------------------------------------------------ */

interface ListWatchdogIncidentsQuery {
  status?: string;
  kind?: string;
  limit?: number;
  offset?: number;
}

async function getWatchdogSummary(): Promise<WatchdogSummaryDTO> {
  return request<WatchdogSummaryDTO>('GET', '/api/watchdog/summary');
}

async function listWatchdogIncidents(
  query: ListWatchdogIncidentsQuery = {},
): Promise<WatchdogIncidentListResponse> {
  const data = await request<unknown>(
    'GET',
    `/api/watchdog/incidents${buildQuery({
      status: query.status,
      kind: query.kind,
      limit: query.limit,
      offset: query.offset,
    })}`,
  );
  return readPage(data, 'watchdogIncidents');
}

async function getWatchdogIncident(id: number): Promise<WatchdogIncidentDetailResponse> {
  return readObject(await request<unknown>('GET', `/api/watchdog/incidents/${id}`), 'watchdogIncident');
}

async function scanWatchdog(): Promise<{ result: unknown; summary: WatchdogSummaryDTO }> {
  return readObject(await request<unknown>('POST', '/api/watchdog/scan'), 'watchdogScan');
}

async function muteWatchdogIncident(
  id: number,
  minutes: number,
): Promise<{ incident: WatchdogIncidentDTO }> {
  const data = await request<unknown>('POST', `/api/watchdog/incidents/${id}/mute`, { minutes });
  return readObject(data, 'watchdogMute');
}

async function retryWatchdogFix(
  id: number,
): Promise<{ jobId: number; incident: WatchdogIncidentDTO }> {
  const data = await request<unknown>('POST', `/api/watchdog/incidents/${id}/retry-fix`);
  return readObject(data, 'watchdogRetryFix');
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
  listCandidatesPage,
  confirmCandidate,
  rejectCandidate,
  downloadCandidate,
  getEpisodes,
  recomputeCoverage,
  scanDrama,
  downloadEpisode,
  downloadMovieResource,
  // bot query
  searchBot,
  resolveBot,
  importBot,
  getBotStatus,
  // tasks / library / home
  listTasks,
  listTasksPage,
  getTask,
  cancelTask,
  retryTask,
  setTaskPriority,
  deleteTask,
  getLibrary,
  getLibraryDrama,
  listMediaProblems,
  scanMediaInventory,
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
  // ops watchdog
  getWatchdogSummary,
  listWatchdogIncidents,
  getWatchdogIncident,
  scanWatchdog,
  muteWatchdogIncident,
  retryWatchdogFix,
} as const;

export type { MediaFileDTO };
