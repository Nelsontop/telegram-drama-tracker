/**
 * Wire → DTO decoding: the one module that knows how a payload may vary.
 *
 * `api.ts` is left with transport only (method, path, body). Everything a caller
 * would otherwise have to learn about *variant* payloads — the `{ drama }`
 * envelope, `snake_case` twins, `number | boolean` unions, list-or-object
 * replies, legacy string rows — lives here, behind three functions that name the
 * shape instead of describing it. That is also the test surface:
 * `server/test/131-web-decode.test.ts` feeds fixtures through these three
 * functions, with no server and no browser.
 *
 * Two rules keep the module honest:
 *
 * - **DOM-free, dependency-free.** Only DTO types are imported, so Node's type
 *   stripping can load this file directly and a fake payload needs no runtime.
 * - **Unrepairable payloads throw `DecodeError`**, carrying the same
 *   `status` / `code` facts the old inline checks put on `ApiError`; `toApiError`
 *   in `api.ts` maps them, so pages keep seeing one failure type.
 *
 * Naming: a shape is named after the **payload**, not the endpoint — `drama` is
 * "one drama object", `dramas` is "the drama list", `qqStatus` is the status
 * payload that two endpoints (GET/PUT) both return.
 */

import type {
  AdminDTO,
  AppEventDTO,
  AppSettings,
  BackupDTO,
  BotImportResult,
  BotResource,
  BotResourceMetadata,
  BotResultEntry,
  BotSearchPage,
  BotStatusDTO,
  CandidateDTO,
  CandidatePreviewResponse,
  ChannelInfoDTO,
  CoverageHint,
  CoverageRecomputeResponse,
  DevJobDTO,
  DevJobDetailResponse,
  DevJobLogsResponse,
  DramaDTO,
  DramaMetadataApplied,
  DramaMetadataSuggestion,
  EpisodeDTO,
  InventoryScanResultDTO,
  LibraryGroupDTO,
  ManualScanResponse,
  ManualTaskResponse,
  MediaProblemDTO,
  MediaProblemPageDTO,
  MetadataRefreshResponse,
  QqConfigDTO,
  QqDeliveryDTO,
  QqGroupDTO,
  QqLlmTestIntent,
  QqLlmTestResponse,
  QqMessagesResponse,
  QqStatusDTO,
  QqStatusResponse,
  QqTestResponse,
  SetupStatus,
  SizeBlockedResource,
  SourceDTO,
  SourceScanResult,
  StorageDiagnosis,
  SubscriptionDTO,
  TaskDTO,
  TaskDeleteResult,
  TaskDetailDTO,
  TaskPageDTO,
  TelegramDiagnostics,
  TelegramQr,
  TelegramStatusResponse,
  WatchdogIncidentDTO,
  WatchdogIncidentDetailResponse,
  WatchdogSummaryDTO,
} from './types.ts';
import {
  QQ_LLM_DEFAULT_BASE_URL,
  QQ_LLM_DEFAULT_MODEL,
  QQ_LLM_DEFAULT_TIMEOUT_MS,
} from '../../shared/defaults.ts';

/** One decoded shape. Kept as a type so a shape table stays a table. */
export type Decoder<T> = (raw: unknown) => T;

/** A decoder that also needs the request facts the payload may echo. */
type CtxDecoder<T> = (raw: unknown, ctx: ReadContext) => T;

/**
 * Request facts a payload may echo but not repeat: `query`/`page` for a search
 * echo, `token` for a resolve reply, `jobId`/`id` for a row that omits it, and
 * `message` for the copy a specific endpoint uses when the envelope is broken.
 * A shape that needs none of them ignores it.
 */
interface ReadContext {
  readonly query?: string;
  readonly page?: number;
  readonly token?: string;
  readonly jobId?: number;
  readonly id?: number;
  readonly message?: string;
  /** 窗口回显缺失时的请求事实（候选分页读）。 */
  readonly limit?: number;
  readonly offset?: number;
}

/* ------------------------------------------------------------------ */
/* failures                                                            */
/* ------------------------------------------------------------------ */

/** A payload this module cannot repair. `toApiError` lifts it onto `ApiError`. */
class DecodeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'DecodeError';
    this.status = status;
    this.code = code;
  }
}

function badResponse(message: string): DecodeError {
  return new DecodeError(0, 'bad_response', message);
}

/* ------------------------------------------------------------------ */
/* field readers                                                       */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A string field where "absent" and "not a string" both mean `null`. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function spot(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** `Number()` coercion for counters a legacy backend may have sent as strings. */
function coerced(value: unknown, fallback = 0): number {
  return Number(value ?? fallback);
}

/** The `{ shape }` envelope: the inner object when present, else the payload. */
function unwrap(raw: unknown, keys: readonly string[]): unknown {
  const record = asRecord(raw);
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value;
  }
  return raw;
}

/** The `{ shapes: [...] }` envelope: the inner array when present, else the payload. */
function unwrapArray(raw: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = asRecord(raw);
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

/** Strings a list may drop: anything that is not a string becomes `''` and goes. */
function textRows(value: unknown): string[] {
  return asArray(value)
    .map((item) => text(item) ?? '')
    .filter((item) => item !== '');
}

function numbersOnly(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, count] of Object.entries(asRecord(value))) {
    const parsed = spot(count);
    if (parsed !== undefined) result[key] = parsed;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* shapes: one object payload                                          */
/* ------------------------------------------------------------------ */

const decodeAdmin: Decoder<AdminDTO> = (raw) => {
  const inner = asRecord(unwrap(raw, ['admin']));
  if (typeof inner.id === 'number') return inner as unknown as AdminDTO;
  // Some builds answer the admin fields at the top level.
  const record = asRecord(raw);
  if (typeof record.id === 'number' && typeof record.username === 'string') {
    return { id: record.id, username: record.username };
  }
  throw badResponse('登录响应格式异常');
};

const decodeMe: Decoder<AdminDTO> = (raw) => {
  const inner = asRecord(unwrap(raw, ['admin']));
  if (typeof inner.id === 'number') return inner as unknown as AdminDTO;
  throw badResponse('会话响应格式异常');
};

const decodeSetupStatus: Decoder<SetupStatus> = (raw) => {
  const record = asRecord(raw);
  return {
    initialized: Boolean(record.initialized),
    adminUsername: typeof record.adminUsername === 'string' ? record.adminUsername : null,
  };
};

/* ---------------------------- settings ---------------------------- */

function settingsShapeError(): DecodeError {
  return badResponse('设置响应格式异常');
}

function settingsString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw settingsShapeError();
  return value;
}

function settingsNullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'string') throw settingsShapeError();
  return value;
}

function settingsBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') throw settingsShapeError();
  return value;
}

function settingsNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw settingsShapeError();
  return value;
}

function settingsNullableNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw settingsShapeError();
  return value;
}

function settingsStringList(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw settingsShapeError();
  }
  return [...(value as string[])];
}

function settingsEnum<T extends string>(
  record: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const value = record[key];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw settingsShapeError();
  }
  return value as T;
}

/** Strict decoder for the `storage` half of `/api/settings` (both roots diagnosed). */
function decodeSettingsStorageDiagnosis(raw: unknown): StorageDiagnosis {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw settingsShapeError();
  const record = raw as Record<string, unknown>;
  return {
    path: settingsString(record, 'path'),
    kind: settingsEnum(record, 'kind', ['downloads', 'media'] as const),
    ok: settingsBoolean(record, 'ok'),
    writable: settingsBoolean(record, 'writable'),
    readable: settingsBoolean(record, 'readable'),
    identityLabel: settingsNullableString(record, 'identityLabel'),
    identityMatches: settingsBoolean(record, 'identityMatches'),
    freeBytes: settingsNullableNumber(record, 'freeBytes'),
    reason: settingsNullableString(record, 'reason'),
    checkedAt: settingsString(record, 'checkedAt'),
  };
}

/**
 * `/api/settings` response. Accepts the `{ settings }` envelope or the bare body,
 * validates every shared public field, and builds the typed object explicitly so
 * a field added to `WireSettingsResponse` fails `tsc` here instead of passing
 * through. A malformed body raises the unified `DecodeError` (`bad_response`).
 */
const decodeSettings: Decoder<AppSettings> = (raw) => {
  const inner = unwrap(raw, ['settings']);
  if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
    throw settingsShapeError();
  }
  const record = inner as Record<string, unknown>;
  const storageRaw = record.storage;
  if (typeof storageRaw !== 'object' || storageRaw === null || Array.isArray(storageRaw)) {
    throw settingsShapeError();
  }
  const storage = storageRaw as Record<string, unknown>;
  return {
    timezone: settingsString(record, 'timezone'),
    downloadsDir: settingsString(record, 'downloadsDir'),
    mediaDir: settingsString(record, 'mediaDir'),
    mediaIdentityLabel: settingsNullableString(record, 'mediaIdentityLabel'),
    schedulerIntervalSeconds: settingsNumber(record, 'schedulerIntervalSeconds'),
    maxTaskAttempts: settingsNumber(record, 'maxTaskAttempts'),
    autoArchive: settingsBoolean(record, 'autoArchive'),
    minDownloadSizeMb: settingsNumber(record, 'minDownloadSizeMb'),
    preferSmallerSameResolution: settingsBoolean(record, 'preferSmallerSameResolution'),
    allowLanAccess: settingsBoolean(record, 'allowLanAccess'),
    networkProxyEnabled: settingsBoolean(record, 'networkProxyEnabled'),
    networkProxyHost: settingsString(record, 'networkProxyHost'),
    networkProxyPort: settingsNullableNumber(record, 'networkProxyPort'),
    networkProxyProtocol: settingsEnum(record, 'networkProxyProtocol', ['socks5', 'http'] as const),
    qqBotEnabled: settingsBoolean(record, 'qqBotEnabled'),
    qqBotProvider: settingsEnum(record, 'qqBotProvider', ['official'] as const),
    qqBotAppId: settingsString(record, 'qqBotAppId'),
    qqBotGroupAllowlist: settingsStringList(record, 'qqBotGroupAllowlist'),
    qqDefaultSourceId: settingsNullableNumber(record, 'qqDefaultSourceId'),
    qqDefaultQuality: settingsEnum(record, 'qqDefaultQuality', [
      '2160p',
      '1080p',
      '720p',
      '480p',
    ] as const),
    qqNotifyEnabled: settingsBoolean(record, 'qqNotifyEnabled'),
    qqRateLimitPerUserPerMinute: settingsNumber(record, 'qqRateLimitPerUserPerMinute'),
    qqRateLimitPerGroupPerMinute: settingsNumber(record, 'qqRateLimitPerGroupPerMinute'),
    qqLlmEnabled: settingsBoolean(record, 'qqLlmEnabled'),
    qqLlmBaseUrl: settingsString(record, 'qqLlmBaseUrl'),
    qqLlmModel: settingsString(record, 'qqLlmModel'),
    qqLlmTimeoutMs: settingsNumber(record, 'qqLlmTimeoutMs'),
    qqDevEnabled: settingsBoolean(record, 'qqDevEnabled'),
    qqDevGroupAllowlist: settingsStringList(record, 'qqDevGroupAllowlist'),
    qqDevOwnerOpenIds: settingsStringList(record, 'qqDevOwnerOpenIds'),
    qqDevAutoMergeEnabled: settingsBoolean(record, 'qqDevAutoMergeEnabled'),
    qqDevPhaseCEnabled: settingsBoolean(record, 'qqDevPhaseCEnabled'),
    qqDevMaxRuntimeMinutes: settingsNumber(record, 'qqDevMaxRuntimeMinutes'),
    qqDevDailyLimit: settingsNumber(record, 'qqDevDailyLimit'),
    qqDevHourlyPerGroup: settingsNumber(record, 'qqDevHourlyPerGroup'),
    qqDevClarifyTimeoutMinutes: settingsNumber(record, 'qqDevClarifyTimeoutMinutes'),
    qqDevMaxClarifyRounds: settingsNumber(record, 'qqDevMaxClarifyRounds'),
    botQueryEnabled: settingsBoolean(record, 'botQueryEnabled'),
    botQueryUsername: settingsString(record, 'botQueryUsername'),
    botQueryTimeoutMs: settingsNumber(record, 'botQueryTimeoutMs'),
    botQueryCacheTtlSeconds: settingsNumber(record, 'botQueryCacheTtlSeconds'),
    botQueryMaxPages: settingsNumber(record, 'botQueryMaxPages'),
    qqWatchBotFallbackEnabled: settingsBoolean(record, 'qqWatchBotFallbackEnabled'),
    qqBotFallbackQueueEnabled: settingsBoolean(record, 'qqBotFallbackQueueEnabled'),
    opsWatchdogEnabled: settingsBoolean(record, 'opsWatchdogEnabled'),
    opsWatchdogAutoFixEnabled: settingsBoolean(record, 'opsWatchdogAutoFixEnabled'),
    opsWatchdogIntervalSeconds: settingsNumber(record, 'opsWatchdogIntervalSeconds'),
    opsWatchdogSettleMinutes: settingsNumber(record, 'opsWatchdogSettleMinutes'),
    opsWatchdogDailyJobLimit: settingsNumber(record, 'opsWatchdogDailyJobLimit'),
    opsWatchdogProbeUrl: settingsString(record, 'opsWatchdogProbeUrl'),
    webhookEnabled: settingsBoolean(record, 'webhookEnabled'),
    webhookUrl: settingsString(record, 'webhookUrl'),
    webhookEvents: settingsString(record, 'webhookEvents'),
    webhookSecretSet: settingsBoolean(record, 'webhookSecretSet'),
    storage: {
      downloads: decodeSettingsStorageDiagnosis(storage.downloads),
      media: decodeSettingsStorageDiagnosis(storage.media),
    },
  };
};

const decodeStorageDiagnosis: Decoder<StorageDiagnosis> = (raw) =>
  unwrap(raw, ['diagnosis', 'storage']) as StorageDiagnosis;

const decodeTelegramStatus: Decoder<TelegramStatusResponse> = (raw) => {
  const record = asRecord(raw);
  const rawStatus = record.status;
  const status =
    typeof rawStatus === 'string' ? { state: rawStatus } : (rawStatus as TelegramStatusResponse['status']);
  return {
    status: status ?? { state: 'disconnected' },
    profile: asRecord(record.profile) as TelegramStatusResponse['profile'],
    sources: asRecord(record.sources) as TelegramStatusResponse['sources'],
  };
};

const decodeTelegramQr: Decoder<TelegramQr> = (raw) => {
  const qr = asRecord(unwrap(raw, ['qr']));
  if (typeof qr.dataUrl !== 'string') throw new DecodeError(404, 'qr_unavailable', '二维码尚未生成');
  return { dataUrl: qr.dataUrl, expiresAt: text(qr.expiresAt) ?? '' };
};

/** A channel row: legacy builds sent the bare channel key as a string. */
const decodeChannel: Decoder<ChannelInfoDTO> = (item) => {
  if (typeof item === 'string') return { channelKey: item, title: item };
  const record = asRecord(item);
  return {
    channelKey: text(record.channelKey) ?? text(record.key),
    title: text(record.title),
    username: textOrNull(record.username),
    accessible: flag(record.accessible),
    reason: text(record.reason) ?? null,
  };
};

const decodeTelegramDiagnostics: Decoder<TelegramDiagnostics> = (raw) => {
  const record = asRecord(raw);
  const channels = asRecord(record.channels);
  return {
    adapter: asRecord(record.adapter) as TelegramDiagnostics['adapter'],
    channels: {
      accessible: asArray(channels.accessible).map(decodeChannel),
      inaccessible: asArray(channels.inaccessible).map(decodeChannel),
    },
    probe: record.probe,
  };
};

const decodeSourceAdd: Decoder<{ source: SourceDTO | null; duplicate: boolean }> = (raw) => {
  const record = asRecord(raw);
  const source = (record.source ?? raw) as SourceDTO;
  return {
    source: typeof source.id === 'number' ? source : null,
    duplicate: Boolean(record.duplicate),
  };
};

const decodeSourceScan: Decoder<SourceScanResult> = (raw) => {
  const record = asRecord(raw);
  const scanned = record.scanned;
  return {
    scanned: typeof scanned === 'boolean' || typeof scanned === 'number' ? scanned : undefined,
    messages: spot(record.messages),
    cursor: record.cursor,
    health: text(record.health),
  };
};

const decodeDrama: Decoder<DramaDTO> = (raw) => unwrap(raw, ['drama']) as DramaDTO;

/** One metadata suggestion; an empty record means "no suggestion". */
const decodeMetadataSuggestion: Decoder<DramaMetadataSuggestion | null> = (raw) => {
  const record = asRecord(raw);
  if (Object.keys(record).length === 0) return null;
  return {
    provider: text(record.provider) ?? null,
    matchedTitle: text(record.matchedTitle) ?? text(record.matched_title) ?? null,
    totalEpisodes: spot(record.totalEpisodes) ?? spot(record.total_episodes) ?? null,
    season: spot(record.season) ?? null,
    confidence: spot(record.confidence) ?? null,
    ambiguous: flag(record.ambiguous) ?? false,
    note: text(record.note) ?? null,
    sourceUrl: text(record.sourceUrl) ?? text(record.source_url) ?? null,
    fetchedAt: text(record.fetchedAt) ?? text(record.fetched_at) ?? null,
  };
};

/** `applied.totalEpisodes`: `{before, after}` now, a bare number on old builds. */
function decodeAppliedTotal(value: unknown): DramaMetadataApplied['totalEpisodes'] {
  if (typeof value === 'number') return value;
  const record = asRecord(value);
  const after = spot(record.after);
  if (after === undefined) return undefined;
  return {
    before: typeof record.before === 'number' ? record.before : null,
    after,
  };
}

/** `applied.poster`: `{replaced}` now, a bare boolean on old builds. */
function decodeAppliedPoster(value: unknown): DramaMetadataApplied['poster'] {
  if (typeof value === 'boolean') return value;
  const record = asRecord(value);
  return typeof record.replaced === 'boolean' ? { replaced: record.replaced } : undefined;
}

const decodeMetadataRefresh: Decoder<MetadataRefreshResponse> = (raw) => {
  const record = asRecord(raw);
  const applied = asRecord(record.applied);
  const suggestions = asArray(record.suggestions)
    .map((item) => decodeMetadataSuggestion(item))
    .filter((item): item is DramaMetadataSuggestion => item !== null);
  const suggestion = decodeMetadataSuggestion(record.suggestion) ?? suggestions[0] ?? null;
  if (suggestion && suggestions.length === 0) suggestions.push(suggestion);
  const totalApplied = decodeAppliedTotal(applied.totalEpisodes);
  const posterApplied = decodeAppliedPoster(applied.poster);
  return {
    status: text(record.status) ?? null,
    suggestion,
    suggestions,
    applied:
      totalApplied === undefined && posterApplied === undefined
        ? undefined
        : {
            ...(totalApplied === undefined ? {} : { totalEpisodes: totalApplied }),
            ...(posterApplied === undefined ? {} : { poster: posterApplied }),
          },
    message: text(record.message) ?? null,
  };
};

const decodeSubscription: Decoder<SubscriptionDTO | null> = (raw) => {
  const record = asRecord(raw);
  const value = record.subscription ?? raw;
  return typeof value === 'object' && value !== null ? (value as SubscriptionDTO) : null;
};

const decodeCandidatePreview: Decoder<CandidatePreviewResponse> = (raw) => {
  const record = asRecord(raw);
  return {
    candidates: asArray(record.candidates) as CandidateDTO[],
    scanned: asRecord(record.scanned) as CandidatePreviewResponse['scanned'],
    buildFingerprint: textOrNull(record.buildFingerprint),
  };
};

const decodeCandidate: Decoder<CandidateDTO> = (raw) => unwrap(raw, ['candidate']) as CandidateDTO;

/** One verdict-tab page (`GET /api/dramas/:id/candidates`): rows + window echo. */
export interface CandidatePageDTO {
  candidates: CandidateDTO[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
}

const decodeCandidatePage: CtxDecoder<CandidatePageDTO> = (raw, ctx) => {
  const record = asRecord(raw);
  // Same tolerance as the old `readList(data, 'candidates')`: bare array or
  // `{ candidates }`, and a null row is dropped rather than rendered.
  const candidates = unwrapArray(raw, ['candidates']).filter(
    (item) => item !== null,
  ) as CandidateDTO[];
  return {
    candidates,
    total: spot(record.total) ?? candidates.length,
    limit: spot(record.limit) ?? ctx.limit ?? candidates.length,
    offset: spot(record.offset) ?? ctx.offset ?? 0,
    truncated: record.truncated === true,
  };
};

const decodeCandidateDownload: Decoder<{ task: TaskDTO | null; duplicate: boolean }> = (raw) => {
  const record = asRecord(raw);
  const task = (record.task ?? raw) as TaskDTO;
  return {
    task: typeof task.id === 'number' ? task : null,
    duplicate: Boolean(record.duplicate),
  };
};

/** Why a recompute/scan produced no actionable result; absent on older builds. */
const decodeHint: Decoder<CoverageHint | null> = (raw) => {
  if (raw === null || raw === undefined) return null;
  const record = asRecord(raw);
  const code = text(record.code);
  const message = text(record.message) ?? text(record.reason);
  if (!code && !message) return null;
  const suggestion = text(record.suggestion) ?? text(record.tip);
  return {
    code: code ?? 'unknown',
    message: message ?? '',
    ...(suggestion ? { suggestion } : {}),
  };
};

const decodeCoverageRecompute: Decoder<CoverageRecomputeResponse> = (raw) => {
  const record = asRecord(raw);
  const coverage = asRecord(record.coverage);
  return {
    coverage:
      Object.keys(coverage).length > 0
        ? (coverage as unknown as CoverageRecomputeResponse['coverage'])
        : undefined,
    hint: decodeHint(record.hint),
  };
};

/** A resource the size floor rejected; a row without a candidate id is unusable. */
const decodeSizeBlocked: Decoder<SizeBlockedResource | null> = (raw) => {
  const record = asRecord(raw);
  const candidateId = spot(record.candidateId);
  if (candidateId === undefined) return null;
  return {
    candidateId,
    mediaType:
      record.mediaType === 'movie' ? 'movie' : record.mediaType === 'variety' ? 'variety' : 'tv',
    season: spot(record.season) ?? null,
    episode: spot(record.episode) ?? null,
    airDate: textOrNull(record.airDate) ?? textOrNull(record.air_date),
    part: spot(record.part) ?? null,
    sizeBytes: spot(record.sizeBytes) ?? 0,
    minSizeBytes: spot(record.minSizeBytes) ?? 0,
    quality: textOrNull(record.quality),
    fileName: textOrNull(record.fileName),
    messageLink: textOrNull(record.messageLink),
  };
};

const decodeManualScan: Decoder<ManualScanResponse> = (raw) => {
  const record = asRecord(raw);
  const scan = asRecord(record.scan);
  const subscription = asRecord(record.subscription);
  return {
    scan: {
      scanned: coerced(scan.scanned),
      ingested: coerced(scan.ingested),
      tasksCreated: coerced(scan.tasksCreated),
      taskIds: asArray(scan.taskIds) as number[],
      tasksRetried: coerced(scan.tasksRetried),
      retriedTaskIds: asArray(scan.retriedTaskIds) as number[],
    },
    subscription: {
      id: coerced(subscription.id),
      enabled: Boolean(subscription.enabled),
    },
    hint: decodeHint(record.hint),
    sizeBlocked: asArray(record.sizeBlocked)
      .map((item) => decodeSizeBlocked(item))
      .filter((item): item is SizeBlockedResource => item !== null),
    sizeFloorBytes: spot(record.sizeFloorBytes) ?? 0,
  };
};

/** Shared by the episode and movie download replies (same envelope). */
const decodeManualTask: Decoder<ManualTaskResponse> = (raw) => {
  const record = asRecord(raw);
  return {
    task: record.task as TaskDTO,
    duplicate: Boolean(record.duplicate),
    candidate: asRecord(record.candidate) as ManualTaskResponse['candidate'],
    scan: (record.scan ?? null) as ManualTaskResponse['scan'],
  };
};

/** A bot row without a token or index can never be resolved, so it is dropped. */
const decodeBotResult: Decoder<BotResultEntry | null> = (raw) => {
  const record = asRecord(raw);
  const token = text(record.token);
  const index = spot(record.index);
  if (!token || index === undefined) return null;
  return {
    index,
    title: text(record.title) ?? '',
    episode: spot(record.episode) ?? null,
    year: spot(record.year) ?? null,
    region: textOrNull(record.region),
    token,
  };
};

const decodeBotSearch: CtxDecoder<BotSearchPage> = (raw, ctx) => {
  const record = asRecord(raw);
  const results = asArray(record.results)
    .map((item) => decodeBotResult(item))
    .filter((item): item is BotResultEntry => item !== null);
  return {
    query: text(record.query) ?? ctx.query ?? '',
    page: spot(record.page) ?? ctx.page ?? 1,
    totalPages: Math.max(1, spot(record.totalPages) ?? 1),
    totalCount: spot(record.totalCount) ?? results.length,
    results,
    cached: flag(record.cached) ?? false,
    fetchedAt: text(record.fetchedAt) ?? '',
  };
};

const decodeBotMetadata: Decoder<BotResourceMetadata> = (raw) => {
  const record = asRecord(raw);
  return {
    title: textOrNull(record.title),
    aliases: asArray(record.aliases).filter((item): item is string => typeof item === 'string'),
    region: textOrNull(record.region),
    premiere: textOrNull(record.premiere),
    cast: textOrNull(record.cast),
    director: textOrNull(record.director),
    genre: textOrNull(record.genre),
    synopsis: textOrNull(record.synopsis),
  };
};

const decodeBotResource: CtxDecoder<BotResource> = (raw, ctx) => {
  const record = asRecord(raw);
  const fileName = text(record.fileName);
  // The file metadata is what the panel shows; a payload without it is unusable.
  if (!fileName) throw badResponse('资源响应缺少文件名');
  return {
    token: text(record.token) ?? ctx.token ?? '',
    messageKey: text(record.messageKey) ?? '',
    attachmentKey: text(record.attachmentKey) ?? '',
    fileName,
    sizeBytes: spot(record.sizeBytes) ?? null,
    mimeType: textOrNull(record.mimeType),
    caption: text(record.caption) ?? '',
    metadata: decodeBotMetadata(record.metadata),
  };
};

const decodeBotImport: Decoder<BotImportResult> = (raw) => {
  const record = asRecord(raw);
  const dramaId = spot(record.dramaId);
  const episodeId = spot(record.episodeId);
  const candidateId = spot(record.candidateId);
  if (dramaId === undefined || episodeId === undefined || candidateId === undefined) {
    throw badResponse('导入响应格式异常');
  }
  return { dramaId, episodeId, candidateId, duplicate: flag(record.duplicate) ?? false };
};

const decodeBotStatus: Decoder<BotStatusDTO> = (raw) => {
  const record = asRecord(raw);
  return {
    enabled: flag(record.enabled) ?? false,
    sessionReady: flag(record.sessionReady) ?? false,
    botUsername: textOrNull(record.botUsername),
    cachedQueries: spot(record.cachedQueries) ?? 0,
  };
};

/** `GET /api/tasks` page: rows plus server-computed per-state counters. */
const decodeTaskPage: Decoder<TaskPageDTO> = (raw) => {
  const record = asRecord(raw);
  const tasks = asArray(record.tasks) as TaskDTO[];
  return {
    tasks,
    total: spot(record.total) ?? tasks.length,
    counts: numbersOnly(record.counts),
  };
};

const decodeTaskDetail: Decoder<TaskDetailDTO> = (raw) => {
  const record = asRecord(raw);
  if (record.task) return raw as TaskDetailDTO;
  return { task: raw as TaskDTO };
};

const decodeTask: Decoder<TaskDTO> = (raw) => unwrap(raw, ['task']) as TaskDTO;

const decodeTaskDelete: CtxDecoder<TaskDeleteResult> = (raw, ctx) => {
  const record = asRecord(raw);
  return {
    ok: flag(record.ok) ?? true,
    id: spot(record.id) ?? ctx.id ?? 0,
  };
};

/** `GET /api/library/dramas/:id` answers one group, or a list on older builds. */
const decodeLibraryDrama: Decoder<LibraryGroupDTO | null> = (raw) => {
  const record = asRecord(raw);
  const direct = record.group ?? record.library ?? raw;
  const directRecord = asRecord(direct);
  if (typeof directRecord.dramaId === 'number' || typeof directRecord.title === 'string') {
    return direct as LibraryGroupDTO;
  }
  const groups = unwrapArray(raw, ['groups']) as LibraryGroupDTO[];
  return groups.length > 0 ? (groups[0] ?? null) : null;
};

/* ------------------------------------------------------------------ */
/* media inventory (库体检读协议)                                     */
/* ------------------------------------------------------------------ */

/**
 * One problem row. The wire owns its keys (`WIRE_MEDIA_PROBLEM_KEYS`), so the
 * row passes through; a non-object entry is dropped instead of crashing every
 * consumer that reads `problem.mediaFileId`.
 */
const decodeMediaProblem: Decoder<MediaProblemDTO | null> = (raw) => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  return raw as MediaProblemDTO;
};

function decodeMediaProblems(value: unknown): MediaProblemDTO[] {
  const rows: MediaProblemDTO[] = [];
  for (const item of asArray(value)) {
    const row = decodeMediaProblem(item);
    if (row !== null) rows.push(row);
  }
  return rows;
}

/**
 * `GET /api/library/problems`: one page plus the three per-kind counters.
 * Same tolerance as the page-local decoder this replaced: missing counters are
 * 0, a missing `total` is the row count, and the window echo falls back to the
 * request facts (then to the page's own 20-row window).
 */
const decodeMediaProblemPage: CtxDecoder<MediaProblemPageDTO> = (raw, ctx) => {
  const record = asRecord(raw);
  const problems = decodeMediaProblems(record.problems);
  const counts = asRecord(record.counts);
  return {
    problems,
    total: spot(record.total) ?? problems.length,
    limit: spot(record.limit) ?? ctx.limit ?? 20,
    offset: spot(record.offset) ?? ctx.offset ?? 0,
    truncated: record.truncated === true,
    counts: {
      missing: spot(counts.missing) ?? 0,
      size_mismatch: spot(counts.size_mismatch) ?? 0,
      hash_mismatch: spot(counts.hash_mismatch) ?? 0,
    },
  };
};

/**
 * `POST /api/library/verify`: one bounded pass. Counters default to 0, the
 * timestamp falls back to "now" (the old decoder's rule), `hash` is strictly
 * boolean, `samples` holds problem rows, and the window echo falls back to the
 * request facts (then to the scan page's own 200-row window).
 */
const decodeInventoryScanResult: CtxDecoder<InventoryScanResultDTO> = (raw, ctx) => {
  const record = asRecord(raw);
  return {
    checked: spot(record.checked) ?? 0,
    ok: spot(record.ok) ?? 0,
    missing: spot(record.missing) ?? 0,
    sizeMismatch: spot(record.sizeMismatch) ?? 0,
    hashMismatch: spot(record.hashMismatch) ?? 0,
    restored: spot(record.restored) ?? 0,
    scannedAt: text(record.scannedAt) ?? new Date().toISOString(),
    limit: spot(record.limit) ?? ctx.limit ?? 200,
    offset: spot(record.offset) ?? ctx.offset ?? 0,
    hash: record.hash === true,
    samples: decodeMediaProblems(record.samples),
  };
};

const decodeBackup: Decoder<BackupDTO> = (raw) => unwrap(raw, ['backup']) as BackupDTO;

const decodeBackupVerify: Decoder<Record<string, unknown>> = (raw) =>
  (asRecord(raw).result ?? raw) as Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* §8 QQ bot                                                           */
/* ------------------------------------------------------------------ */

/** One group row; legacy builds sent only the openid as a string. */
const decodeQqGroup: Decoder<QqGroupDTO | null> = (raw) => {
  if (typeof raw === 'string') {
    // Only the openid travelled: timestamps stay empty (not "now") so the UI
    // renders 暂无活跃记录 instead of inventing activity.
    return {
      groupOpenId: raw,
      title: null,
      allowed: false,
      defaultSourceId: null,
      firstSeenAt: '',
      lastSeenAt: '',
    };
  }
  const record = asRecord(raw);
  const groupOpenId =
    text(record.groupOpenId) ?? text(record.group_openid) ?? text(record.openid) ?? text(record.groupId);
  if (!groupOpenId) return null;
  return {
    groupOpenId,
    title: text(record.title) ?? text(record.groupName) ?? text(record.group_name) ?? null,
    allowed: flag(record.allowed) ?? flag(record.whitelist) ?? false,
    defaultSourceId: spot(record.defaultSourceId) ?? spot(record.default_source_id) ?? null,
    firstSeenAt: text(record.firstSeenAt) ?? text(record.first_seen_at) ?? '',
    lastSeenAt:
      text(record.lastSeenAt) ?? text(record.last_seen_at) ?? text(record.updatedAt) ?? '',
  };
};

const decodeQqStatus: Decoder<QqStatusDTO> = (raw) => {
  const record = asRecord(raw);
  const enabled = flag(record.enabled) ?? false;
  return {
    enabled,
    provider: text(record.provider) ?? 'official',
    state: text(record.state) ?? (enabled ? 'error' : 'disabled'),
    running: flag(record.running) ?? false,
    startedAt: text(record.startedAt) ?? text(record.started_at) ?? null,
    connectedAt: text(record.connectedAt) ?? text(record.connected_at) ?? null,
    lastEventAt: text(record.lastEventAt) ?? text(record.last_event_at) ?? null,
    lastError: text(record.lastError) ?? text(record.last_error) ?? null,
    appIdMasked: text(record.appIdMasked) ?? text(record.app_id_masked) ?? null,
    // The wire type pins this to the literal `false`: real platform access is
    // verified on the NAS with live data, never claimed by a response.
    realNetworkVerified: false,
    note: text(record.note) ?? '',
  };
};

const decodeQqConfig: Decoder<QqConfigDTO> = (raw) => {
  const record = asRecord(raw);
  return {
    appIdMasked: text(record.appIdMasked) ?? text(record.app_id_masked) ?? null,
    appSecretMasked: text(record.appSecretMasked) ?? text(record.app_secret_masked) ?? null,
    appSecretConfigured:
      flag(record.appSecretConfigured) ?? flag(record.app_secret_configured) ?? false,
    allowlist: asArray(record.allowlist).filter((item): item is string => typeof item === 'string'),
    defaultSourceId: spot(record.defaultSourceId) ?? spot(record.default_source_id) ?? null,
    defaultQuality: text(record.defaultQuality) ?? text(record.default_quality) ?? '2160p',
    notifyEnabled: flag(record.notifyEnabled) ?? flag(record.notify_enabled) ?? false,
    rateLimitPerUserPerMinute:
      spot(record.rateLimitPerUserPerMinute) ?? spot(record.rate_limit_per_user_per_minute) ?? 5,
    rateLimitPerGroupPerMinute:
      spot(record.rateLimitPerGroupPerMinute) ?? spot(record.rate_limit_per_group_per_minute) ?? 20,
    provider: text(record.provider) ?? 'official',
    credentialsUpdatedAt:
      text(record.credentialsUpdatedAt) ?? text(record.credentials_updated_at) ?? null,
    llmEnabled: flag(record.llmEnabled) ?? flag(record.llm_enabled) ?? false,
    llmBaseUrl: text(record.llmBaseUrl) ?? text(record.llm_base_url) ?? QQ_LLM_DEFAULT_BASE_URL,
    llmModel: text(record.llmModel) ?? text(record.llm_model) ?? QQ_LLM_DEFAULT_MODEL,
    llmTimeoutMs:
      spot(record.llmTimeoutMs) ?? spot(record.llm_timeout_ms) ?? QQ_LLM_DEFAULT_TIMEOUT_MS,
    llmApiKeyConfigured:
      flag(record.llmApiKeyConfigured) ?? flag(record.llm_api_key_configured) ?? false,
    llmApiKeyMasked: text(record.llmApiKeyMasked) ?? text(record.llm_api_key_masked) ?? null,
  };
};

/** Final-reply delivery backlog (counts only; the server sends every key). */
const decodeQqDelivery: Decoder<QqDeliveryDTO> = (raw) => {
  const record = asRecord(raw);
  return {
    pending: spot(record.pending) ?? 0,
    sending: spot(record.sending) ?? 0,
    failed: spot(record.failed) ?? 0,
    sent: spot(record.sent) ?? 0,
    skipped: spot(record.skipped) ?? 0,
    oldestPendingAt: text(record.oldestPendingAt) ?? text(record.oldest_pending_at) ?? null,
  };
};

const decodeQqStatusResponse: Decoder<QqStatusResponse> = (raw) => {
  const record = asRecord(raw);
  const modules = asRecord(record.modules);
  const status = decodeQqStatus(record.status);
  const config = decodeQqConfig(record.config);
  const groups = asArray(record.groups)
    .map((item) => decodeQqGroup(item))
    .filter((item): item is QqGroupDTO => item !== null);
  return {
    status: { ...status, appIdMasked: status.appIdMasked ?? config.appIdMasked },
    config: { ...config, appIdMasked: config.appIdMasked ?? status.appIdMasked },
    groups,
    modules: {
      workflow: flag(modules.workflow) ?? false,
      progress: flag(modules.progress) ?? false,
    },
    // The server sends `groups.length`; the fallback is the same fact.
    groupCount: spot(record.groupCount) ?? spot(record.group_count) ?? groups.length,
    delivery: decodeQqDelivery(record.delivery),
    // No client-side timestamp is invented: unknown stays empty.
    checkedAt: text(record.checkedAt) ?? text(record.checked_at) ?? '',
  };
};

const decodeQqTest: Decoder<QqTestResponse> = (raw) => {
  const record = asRecord(raw);
  const messageId = text(record.messageId) ?? text(record.message_id) ?? null;
  return {
    ok: flag(record.ok) ?? messageId !== null,
    messageId,
    error: text(record.error) ?? text(record.message) ?? null,
  };
};

const decodeQqMessages: Decoder<QqMessagesResponse> = (raw) => {
  const record = asRecord(raw);
  return {
    commands: Array.isArray(record.commands) ? (record.commands as QqMessagesResponse['commands']) : [],
    replies: Array.isArray(record.replies) ? (record.replies as QqMessagesResponse['replies']) : [],
  };
};

const decodeQqLlmTestIntent: Decoder<QqLlmTestIntent | undefined> = (raw) => {
  const record = asRecord(raw);
  if (Object.keys(record).length === 0) return undefined;
  const dramaTitle = text(record.dramaTitle) ?? text(record.drama_title) ?? text(record.title);
  const choiceIndex = spot(record.choiceIndex) ?? spot(record.choice_index);
  return {
    kind: text(record.kind) ?? text(record.intent),
    dramaTitle: dramaTitle ?? null,
    choiceIndex: choiceIndex ?? null,
    reason: text(record.reason) ?? null,
    source: text(record.source),
    model: text(record.model) ?? null,
    latencyMs: spot(record.latencyMs) ?? spot(record.latency_ms) ?? null,
    error: text(record.error) ?? null,
  };
};

const decodeQqLlmTest: Decoder<QqLlmTestResponse> = (raw) => {
  const record = asRecord(raw);
  return {
    ok: flag(record.ok) ?? false,
    text: text(record.text),
    model: text(record.model),
    checkedAt: text(record.checkedAt) ?? text(record.checked_at),
    intent: decodeQqLlmTestIntent(record.intent),
  };
};

/* ------------------------------------------------------------------ */
/* §10 dev agent                                                       */
/* ------------------------------------------------------------------ */

/**
 * Every dev endpoint answers `{ job }`; a payload whose id is not a number is a
 * broken envelope, not a job. The copy stays per endpoint via `ctx.message`.
 */
const decodeDevJob: CtxDecoder<DevJobDTO> = (raw, ctx) => {
  const record = asRecord(raw);
  const candidate = record.job ?? raw;
  const isJob =
    typeof candidate === 'object' && candidate !== null && typeof (candidate as { id?: unknown }).id === 'number';
  if (!isJob) throw badResponse(ctx.message ?? '开发任务响应格式异常');
  return candidate as DevJobDTO;
};

const decodeDevJobDetail: CtxDecoder<DevJobDetailResponse> = (raw, ctx) => {
  const record = asRecord(raw);
  return {
    job: decodeDevJob(raw, ctx),
    questions: Array.isArray(record.questions) ? (record.questions as DevJobDetailResponse['questions']) : [],
    events: Array.isArray(record.events) ? (record.events as DevJobDetailResponse['events']) : [],
  };
};

const decodeDevLogs: CtxDecoder<DevJobLogsResponse> = (raw, ctx) => {
  const record = asRecord(raw);
  const rawLines = textRows(record.lines);
  const content = text(record.text) ?? rawLines.join('\n');
  const lines = rawLines.length > 0 ? rawLines : content === '' ? [] : content.split(/\r?\n/);
  return {
    jobId: spot(record.jobId) ?? ctx.jobId ?? 0,
    files: textRows(record.files),
    lines,
    text: content,
    empty: flag(record.empty) ?? lines.length === 0,
    truncated: flag(record.truncated) ?? false,
    updatedAt: textOrNull(record.updatedAt),
  };
};

/* ------------------------------------------------------------------ */
/* §12 ops watchdog                                                    */
/* ------------------------------------------------------------------ */

const decodeWatchdogIncident: Decoder<WatchdogIncidentDetailResponse> = (raw) => {
  const record = asRecord(raw);
  if (!record.incident || typeof record.incident !== 'object') {
    throw badResponse('值守异常响应格式异常');
  }
  return {
    incident: record.incident as WatchdogIncidentDTO,
    events: asArray(record.events) as WatchdogIncidentDetailResponse['events'],
  };
};

const decodeWatchdogScan: Decoder<{ result: unknown; summary: WatchdogSummaryDTO }> = (raw) => {
  const record = asRecord(raw);
  if (!record.summary || typeof record.summary !== 'object') {
    throw badResponse('值守扫描响应格式异常');
  }
  return { result: record.result ?? null, summary: record.summary as WatchdogSummaryDTO };
};

const decodeWatchdogMute: Decoder<{ incident: WatchdogIncidentDTO }> = (raw) => {
  const record = asRecord(raw);
  if (!record.incident || typeof record.incident !== 'object') {
    throw badResponse('静音值守异常的响应格式异常');
  }
  return { incident: record.incident as WatchdogIncidentDTO };
};

const decodeWatchdogRetryFix: Decoder<{ jobId: number; incident: WatchdogIncidentDTO }> = (raw) => {
  const record = asRecord(raw);
  const jobId = spot(record.jobId);
  if (jobId === undefined || !record.incident || typeof record.incident !== 'object') {
    throw badResponse('重试值守修复的响应格式异常');
  }
  return { jobId, incident: record.incident as WatchdogIncidentDTO };
};

/* ------------------------------------------------------------------ */
/* the shape tables                                                    */
/* ------------------------------------------------------------------ */

/** Payload name → the object it decodes to. */
interface ObjectShapes {
  admin: AdminDTO;
  me: AdminDTO;
  setupStatus: SetupStatus;
  settings: AppSettings;
  storageDiagnosis: StorageDiagnosis;
  telegramStatus: TelegramStatusResponse;
  telegramQr: TelegramQr;
  telegramDiagnostics: TelegramDiagnostics;
  sourceAdd: { source: SourceDTO | null; duplicate: boolean };
  sourceScan: SourceScanResult;
  drama: DramaDTO;
  metadataRefresh: MetadataRefreshResponse;
  subscription: SubscriptionDTO | null;
  candidatePreview: CandidatePreviewResponse;
  candidate: CandidateDTO;
  candidatePage: CandidatePageDTO;
  candidateDownload: { task: TaskDTO | null; duplicate: boolean };
  coverageRecompute: CoverageRecomputeResponse;
  manualScan: ManualScanResponse;
  manualTask: ManualTaskResponse;
  botSearch: BotSearchPage;
  botResource: BotResource;
  botImport: BotImportResult;
  botStatus: BotStatusDTO;
  taskPage: TaskPageDTO;
  taskDetail: TaskDetailDTO;
  task: TaskDTO;
  taskDelete: TaskDeleteResult;
  libraryDrama: LibraryGroupDTO | null;
  mediaProblemPage: MediaProblemPageDTO;
  inventoryScanResult: InventoryScanResultDTO;
  backup: BackupDTO;
  backupVerify: Record<string, unknown>;
  qqStatus: QqStatusResponse;
  qqTest: QqTestResponse;
  qqMessages: QqMessagesResponse;
  qqLlmTest: QqLlmTestResponse;
  devJob: DevJobDTO;
  devJobDetail: DevJobDetailResponse;
  devLogs: DevJobLogsResponse;
  watchdogIncident: WatchdogIncidentDetailResponse;
  watchdogScan: { result: unknown; summary: WatchdogSummaryDTO };
  watchdogMute: { incident: WatchdogIncidentDTO };
  watchdogRetryFix: { jobId: number; incident: WatchdogIncidentDTO };
}

/** Payload name → the row type a list holds. `null` drops a malformed row. */
interface ListShapes {
  sources: SourceDTO;
  dramas: DramaDTO;
  candidates: CandidateDTO;
  episodes: EpisodeDTO;
  tasks: TaskDTO;
  libraryGroups: LibraryGroupDTO;
  events: AppEventDTO;
  backups: BackupDTO;
  qqGroups: QqGroupDTO;
}

/** Payload name → the row type a page holds. */
interface PageShapes {
  devJobs: DevJobDTO;
  watchdogIncidents: WatchdogIncidentDTO;
}

/** Rows a page passes through unchanged: the wire owns their keys. */
function asIs<T>(item: unknown): T {
  return item as T;
}

const objects: { [K in keyof ObjectShapes]: CtxDecoder<ObjectShapes[K]> } = {
  admin: decodeAdmin,
  me: decodeMe,
  setupStatus: decodeSetupStatus,
  settings: decodeSettings,
  storageDiagnosis: decodeStorageDiagnosis,
  telegramStatus: decodeTelegramStatus,
  telegramQr: decodeTelegramQr,
  telegramDiagnostics: decodeTelegramDiagnostics,
  sourceAdd: decodeSourceAdd,
  sourceScan: decodeSourceScan,
  drama: decodeDrama,
  metadataRefresh: decodeMetadataRefresh,
  subscription: decodeSubscription,
  candidatePreview: decodeCandidatePreview,
  candidate: decodeCandidate,
  candidatePage: decodeCandidatePage,
  candidateDownload: decodeCandidateDownload,
  coverageRecompute: decodeCoverageRecompute,
  manualScan: decodeManualScan,
  manualTask: decodeManualTask,
  botSearch: decodeBotSearch,
  botResource: decodeBotResource,
  botImport: decodeBotImport,
  botStatus: decodeBotStatus,
  taskPage: decodeTaskPage,
  taskDetail: decodeTaskDetail,
  task: decodeTask,
  taskDelete: decodeTaskDelete,
  libraryDrama: decodeLibraryDrama,
  mediaProblemPage: decodeMediaProblemPage,
  inventoryScanResult: decodeInventoryScanResult,
  backup: decodeBackup,
  backupVerify: decodeBackupVerify,
  qqStatus: decodeQqStatusResponse,
  qqTest: decodeQqTest,
  qqMessages: decodeQqMessages,
  qqLlmTest: decodeQqLlmTest,
  devJob: decodeDevJob,
  devJobDetail: decodeDevJobDetail,
  devLogs: decodeDevLogs,
  watchdogIncident: decodeWatchdogIncident,
  watchdogScan: decodeWatchdogScan,
  watchdogMute: decodeWatchdogMute,
  watchdogRetryFix: decodeWatchdogRetryFix,
};

const lists: {
  [K in keyof ListShapes]: { keys: readonly string[]; decode: (item: unknown) => ListShapes[K] | null };
} = {
  sources: { keys: ['sources'], decode: asIs<SourceDTO> },
  dramas: { keys: ['dramas'], decode: asIs<DramaDTO> },
  candidates: { keys: ['candidates'], decode: asIs<CandidateDTO> },
  episodes: { keys: ['episodes'], decode: asIs<EpisodeDTO> },
  tasks: { keys: ['tasks'], decode: asIs<TaskDTO> },
  libraryGroups: { keys: ['groups'], decode: asIs<LibraryGroupDTO> },
  events: { keys: ['events'], decode: asIs<AppEventDTO> },
  backups: { keys: ['backups', 'items'], decode: asIs<BackupDTO> },
  qqGroups: { keys: ['groups'], decode: decodeQqGroup },
};

const pages: { [K in keyof PageShapes]: { items: readonly string[]; total: readonly string[] } } = {
  devJobs: { items: ['jobs'], total: ['total'] },
  watchdogIncidents: { items: ['items'], total: ['total'] },
};

/* ------------------------------------------------------------------ */
/* the interface                                                       */
/* ------------------------------------------------------------------ */

/** Decode one object payload; `shape` names it, `ctx` fills request echoes. */
export function readObject<K extends keyof ObjectShapes>(
  raw: unknown,
  shape: K,
  ctx: ReadContext = {},
): ObjectShapes[K] {
  return objects[shape](raw, ctx);
}

/** Decode one list payload: `{ shape: [...] }`, a bare array, or `[]`. */
export function readList<K extends keyof ListShapes>(raw: unknown, shape: K): ListShapes[K][] {
  const spec = lists[shape];
  const rows: ListShapes[K][] = [];
  for (const item of unwrapArray(raw, spec.keys)) {
    const row = spec.decode(item);
    if (row !== null) rows.push(row);
  }
  return rows;
}

/** Decode one page payload: rows plus a total that defaults to the row count. */
export function readPage<K extends keyof PageShapes>(
  raw: unknown,
  shape: K,
): { items: PageShapes[K][]; total: number } {
  const spec = pages[shape];
  const rows = unwrapArray(raw, spec.items) as PageShapes[K][];
  const record = asRecord(raw);
  let total = rows.length;
  for (const key of spec.total) {
    const parsed = spot(record[key]);
    if (parsed !== undefined) {
      total = parsed;
      break;
    }
  }
  return { items: rows, total };
}
