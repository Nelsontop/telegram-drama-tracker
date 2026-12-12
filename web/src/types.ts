/**
 * API DTOs.
 *
 * Every type here mirrors `docs/implementation/api-contract.md`. Fields that the
 * contract does not pin down exactly are optional or `unknown`-tolerant, and the
 * API client normalises the ambiguous payloads. The UI never invents data: a
 * missing field renders as a dash / empty state instead of a fake value.
 */

import type { DevJobStatus } from './devStatus.ts';
import type { TaskState } from './taskStatus.ts';
import type {
  WireCandidate,
  WireCandidateParsed,
  WireCoverage,
  WireDevBrief,
  WireDevJob,
  WireDevJobEvent,
  WireDevJobQuestion,
  WireDevJobStatus,
  WireDrama,
  WireDramaProgress,
  WireHomeSummary,
  WireInventoryScanResult,
  WireLibraryEpisode,
  WireLibraryGroup,
  WireLibrarySeason,
  WireMediaFile,
  WireMediaProblem,
  WireMediaProblemType,
  WireQqCommand,
  WireQqConfig,
  WireQqDelivery,
  WireQqGroup,
  WireQqModules,
  WireQqReply,
  WireQqStatus,
  WireQqStatusPayload,
  WireSizeBlockedResource,
  WireSource,
  WireSubscription,
  WireTask,
  WireTaskAttempt,
  WireTaskDetail,
  WireTaskDetailEpisode,
  WireTaskPage,
  WireTaskSource,
  WireWatchdogIncident,
  WireWatchdogIncidentEvent,
  WireWatchdogSummary,
} from '../../shared/wire.ts';

/* ------------------------------------------------------------------ */
/* §1 public infrastructure                                            */
/* ------------------------------------------------------------------ */

export interface AppEventDTO {
  id?: number;
  createdAt?: string;
  severity?: 'info' | 'warning' | 'error' | string;
  category?: string;
  refType?: string | null;
  refId?: string | null;
  message?: string;
  data?: unknown;
}

export interface HealthDTO {
  status?: string;
  version?: string;
  schemaVersion?: string;
  uptimeSeconds?: number;
  adapter?: { mode?: string } | null;
  startedAt?: string;
}

export interface HealthReadyDTO {
  status?: string;
  schemaVersion?: string;
  checks?: {
    database?: boolean;
    frontendBuilt?: boolean;
    mediaVisible?: boolean;
  };
}

/* ------------------------------------------------------------------ */
/* §2 setup / auth / settings / diagnostics                            */
/* ------------------------------------------------------------------ */

export interface AdminDTO {
  id: number;
  username: string;
  createdAt?: string;
}

export interface SetupStatus {
  initialized: boolean;
  adminUsername?: string | null;
}

export interface SetupPayload {
  username: string;
  password: string;
  timezone?: string;
  downloadsDir?: string;
  mediaDir?: string;
  establishMedia?: boolean;
}

export interface SetupResult {
  admin?: AdminDTO;
  settings?: AppSettings;
  storage?: { downloads?: StorageDiagnosis; media?: StorageDiagnosis };
}

export type StorageKind = 'downloads' | 'media';

export interface StorageDiagnosis {
  path?: string;
  kind?: StorageKind | string;
  ok?: boolean;
  writable?: boolean;
  readable?: boolean;
  identityLabel?: string | null;
  identityMatches?: boolean;
  freeBytes?: number | null;
  reason?: string | null;
  checkedAt?: string;
}

export interface AppSettings {
  timezone: string;
  downloadsDir: string;
  mediaDir: string;
  mediaIdentityLabel?: string | null;
  schedulerIntervalSeconds: number;
  maxTaskAttempts: number;
  autoArchive: boolean;
  minDownloadSizeMb: number;
  allowLanAccess: boolean;
  networkProxyEnabled?: boolean;
  networkProxyHost?: string;
  networkProxyPort?: number | null;
  networkProxyProtocol?: 'socks5' | 'http' | string;
  /** Dev agent settings (additive; older backends omit them, UI defaults apply). */
  qqDevEnabled?: boolean;
  qqDevGroupAllowlist?: string[];
  qqDevOwnerOpenIds?: string[];
  qqDevAutoMergeEnabled?: boolean;
  qqDevPhaseCEnabled?: boolean;
  qqDevMaxRuntimeMinutes?: number;
  qqDevDailyLimit?: number;
  qqDevHourlyPerGroup?: number;
  qqDevClarifyTimeoutMinutes?: number;
  qqDevMaxClarifyRounds?: number;
  /** Ops watchdog settings (additive; older backends omit them, UI defaults apply). */
  opsWatchdogEnabled?: boolean;
  opsWatchdogAutoFixEnabled?: boolean;
  opsWatchdogIntervalSeconds?: number;
  opsWatchdogSettleMinutes?: number;
  opsWatchdogDailyJobLimit?: number;
  /** Empty = egress probe off; only http/https, no credentials. */
  opsWatchdogProbeUrl?: string;
  /** 切片 8：webhook 通知。`webhookSecret` 是机密封装字段，只回 `webhookSecretSet`。 */
  webhookEnabled?: boolean;
  webhookUrl?: string | null;
  /** 逗号分隔的事件类别串（`alert,incident`），由 `webhookEventsFrom()` 解析。 */
  webhookEvents?: string | null;
  /** 是否已设置签名密钥（明文永不回读）。 */
  webhookSecretSet?: boolean;
  storage?: {
    downloads?: StorageDiagnosis;
    media?: StorageDiagnosis;
  } | null;
}

export interface SettingsPatch {
  timezone?: string;
  downloadsDir?: string;
  mediaDir?: string;
  schedulerIntervalSeconds?: number;
  maxTaskAttempts?: number;
  autoArchive?: boolean;
  minDownloadSizeMb?: number;
  allowLanAccess?: boolean;
  networkProxyEnabled?: boolean;
  networkProxyHost?: string;
  networkProxyPort?: number | null;
  networkProxyProtocol?: 'socks5' | 'http';
  /** Dev agent settings; ignored by older backends without the dev feature. */
  qqDevEnabled?: boolean;
  qqDevGroupAllowlist?: string[];
  qqDevOwnerOpenIds?: string[];
  qqDevAutoMergeEnabled?: boolean;
  qqDevPhaseCEnabled?: boolean;
  qqDevMaxRuntimeMinutes?: number;
  qqDevDailyLimit?: number;
  qqDevHourlyPerGroup?: number;
  qqDevClarifyTimeoutMinutes?: number;
  qqDevMaxClarifyRounds?: number;
  /** Ops watchdog settings; ignored by older backends without the watchdog. */
  opsWatchdogEnabled?: boolean;
  opsWatchdogAutoFixEnabled?: boolean;
  opsWatchdogIntervalSeconds?: number;
  opsWatchdogSettleMinutes?: number;
  opsWatchdogDailyJobLimit?: number;
  opsWatchdogProbeUrl?: string;
  /** 切片 8：webhook 通知。 */
  webhookEnabled?: boolean;
  webhookUrl?: string;
  webhookEvents?: WebhookEventCategory[];
  /** 只写：明文密钥，服务端加密封存后不再回读。 */
  webhookSecret?: string;
  /** 只写：清除已封存的密钥。 */
  clearWebhookSecret?: boolean;
}

export interface SystemAlertDTO {
  id: number;
  level: 'P0' | 'P1' | string;
  eventType: string;
  title: string;
  content: string;
  state: 'pending' | 'sent' | 'skipped' | string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
}

export interface SystemAlertsResponse {
  counts: { pending: number; sent: number; skipped: number; total: number };
  recent: SystemAlertDTO[];
  lastError: string | null;
  lastSentAt: string | null;
}

export interface DiagnosticsDTO {
  node?: string;
  platform?: string;
  arch?: string;
  sqlite?: { schemaVersion?: string; version?: string } | string | null;
  versions?: { node?: string; sqlite?: string; playwright?: string };
  adapter?: { mode?: string; ok?: boolean; reason?: string | null } | string | null;
  storage?: {
    downloads?: StorageDiagnosis;
    media?: StorageDiagnosis;
  };
  counts?: {
    dramas?: number;
    sources?: number;
    tasks?: number;
    mediaFiles?: number;
  };
}

/* ------------------------------------------------------------------ */
/* §3 Telegram authorization & sources                                 */
/* ------------------------------------------------------------------ */

export type TelegramConnectionState =
  | 'disconnected'
  | 'starting'
  | 'qr_pending'
  | 'password_pending'
  | 'ready'
  | 'error';

export interface TelegramStatus {
  state: TelegramConnectionState | string;
  mode?: string;
  accountLabel?: string | null;
  accountId?: string | null;
  lastError?: string | null;
  lastStateAt?: string;
  buildFingerprint?: string | null;
}

export interface TelegramStatusResponse {
  status: TelegramStatus;
  profile?: { dirLabel?: string; persisted?: boolean };
  sources?: { count?: number; healthy?: number };
}

export interface TelegramQr {
  dataUrl: string;
  expiresAt: string;
}

export interface ChannelInfoDTO {
  channelKey?: string;
  title?: string;
  username?: string | null;
  accessible?: boolean;
  reason?: string | null;
}

export interface TelegramDiagnostics {
  adapter?: { ok?: boolean; reason?: string | null };
  channels?: {
    accessible?: ChannelInfoDTO[];
    inaccessible?: ChannelInfoDTO[];
  };
  probe?: unknown;
}

/** Source row — one declaration in `shared/wire.ts` (`sources.ts` `toDto`). */
export type SourceDTO = WireSource;

export interface SourcesResponse {
  sources: SourceDTO[];
}

export interface SourceScanResult {
  /** Whether a scan ran; the source service returns a boolean here. */
  scanned?: boolean | number;
  messages?: number;
  cursor?: unknown;
  health?: string;
}

/* ------------------------------------------------------------------ */
/* §4 dramas, rules, candidates                                       */
/* ------------------------------------------------------------------ */

export type DramaStatus = 'watching' | 'completed' | 'paused' | string;

/**
 * Archived media file — one declaration in `shared/wire.ts` (`mediaFileDto`).
 * The web used to declare three fields the server never sent (`createdAt`) and
 * to miss three it does (`absolutePath` / `mergedAt` / `mergedSegmentCount`).
 */
export type MediaFileDTO = WireMediaFile;

/**
 * One episode row. `season`/`episode` are the only names on the wire — the old
 * `seasonNumber`/`episodeNumber` aliases are gone (S6.5), which is also what
 * `GET /api/tasks/:id`'s `episode` and the download bodies use.
 */
export interface EpisodeDTO {
  id?: number;
  season?: number;
  episode?: number;
  title?: string | null;
  /** `YYYY-MM-DD` for variety episodes named by air date (additive). */
  airDate?: string | null;
  /** Split part of a date episode: 1 = 上, 2 = 下, null = whole episode. */
  part?: number | null;
  hasMedia?: boolean;
  mediaFileId?: number | null;
  mediaFiles?: MediaFileDTO[];
}

export interface SeasonDTO {
  id?: number;
  number?: number;
  season?: number;
  episodes?: EpisodeDTO[];
}

export interface CoverageMissing {
  season?: number;
  episode?: number;
  episodeNumber?: number;
}

/**
 * Coverage of one drama/season. Every field (counts, boundary evidence, date
 * arrays) comes from `shared/wire.ts`; only the three episode lists keep the
 * web-side legacy tolerance for backends that sent bare episode numbers. The
 * helpers in `dto.ts` and the drama grid still branch on `typeof item === 'number'`.
 */
export interface CoverageDTO
  extends Omit<WireCoverage, 'missing' | 'downloadableMissing' | 'upcoming'> {
  missing?: Array<number | CoverageMissing>;
  /** Missing episodes that already have a matched/confirmed candidate. */
  downloadableMissing?: CoverageMissing[];
  /** Episodes beyond the known-aired boundary: not downloadable yet. */
  upcoming?: Array<number | CoverageMissing>;
}

/** Why a coverage recompute produced no (or only partial) missing episodes. */
export type CoverageHintCode = 'total_episodes_unknown' | 'no_episode_records' | 'ok' | string;

export interface CoverageHint {
  code: CoverageHintCode;
  message: string;
  suggestion?: string;
}

/** Why a manual scan did not queue any missing episodes. */
export type ScanHintCode =
  | 'no_messages_scanned'
  | 'no_candidates_matched'
  | 'no_missing_to_queue'
  | string;

export interface ScanHint {
  code: ScanHintCode;
  message: string;
  suggestion?: string;
}

export interface CoverageRecomputeResponse {
  coverage?: CoverageDTO;
  hint?: CoverageHint | null;
}

/**
 * Subscription rule draft — one declaration in `shared/wire.ts`
 * (`toSubscriptionDto`). The web used to guess `sourceId: number | null`, miss
 * `allowSmallFiles` / `createdAt` / `updatedAt` and invent `missingJson`.
 */
export type SubscriptionDTO = WireSubscription;

/**
 * `candidates[].parsed` — one declaration in `shared/wire.ts`. The web guessed
 * `episodeRange` as a tuple although the API has always sent `{from,to}`, and
 * carried an index signature that hid missing fields.
 */
export type CandidateParsed = WireCandidateParsed;

/** Candidate row — one declaration in `shared/wire.ts` (`candidateDto`). */
export type CandidateDTO = WireCandidate;

export type MetadataProvider = 'baike' | 'douban' | 'manual' | string;

/**
 * Catalog media classification; unknown means "let metadata detection decide".
 * variety uses the episodic flow and parses 「第N期」 as the episode number.
 */
export type MediaType = 'unknown' | 'tv' | 'variety' | 'movie' | string;

export interface DramaMetadataSuggestion {
  provider?: MetadataProvider | null;
  matchedTitle?: string | null;
  totalEpisodes?: number | null;
  season?: number | null;
  confidence?: number | null;
  ambiguous?: boolean;
  note?: string | null;
  sourceUrl?: string | null;
  fetchedAt?: string | null;
}

export interface DramaMetadataApplied {
  /** New shape ({before,after}) or legacy number for older backends. */
  totalEpisodes?: MetadataTotalEpisodesApplied | number | null;
  /** New shape ({replaced}) or legacy boolean for older backends. */
  poster?: MetadataPosterApplied | boolean;
}

export interface MetadataTotalEpisodesApplied {
  before?: number | null;
  after: number;
}

export interface MetadataPosterApplied {
  replaced: boolean;
}

export type MetadataRefreshStatus = 'applied' | 'suggested' | 'no_match' | string;

export interface MetadataRefreshResponse {
  status?: MetadataRefreshStatus | null;
  suggestion?: DramaMetadataSuggestion | null;
  suggestions?: DramaMetadataSuggestion[];
  applied?: DramaMetadataApplied | null;
  message?: string | null;
}

/** Library-card ingestion progress (list responses). Null = not aggregated here. */
export type DramaProgressDTO = WireDramaProgress;

/**
 * Drama row: the wire fields come from `shared/wire.ts` (single declaration
 * shared with the server). The extras are metadata/joins the detail and list
 * routes add on top of `toDramaDto` for rendering.
 */
export interface DramaDTO extends WireDrama {
  /** tv | variety | movie | unknown (missing on old backends → treat as tv UI). */
  mediaType?: MediaType;
  metadataProvider?: MetadataProvider | null;
  metadataConfidence?: number | null;
  metadataFetchedAt?: string | null;
  metadataNote?: string | null;
  /** Rich metadata supplied by the catalog lookup (all optional for old backends). */
  synopsis?: string | null;
  cast?: string[];
  directors?: string[];
  firstAirDate?: string | null;
  genres?: string[];
  region?: string | null;
  language?: string | null;
  episodeRuntime?: string | null;
  coverage?: CoverageDTO | null;
  subscription?: SubscriptionDTO | null;
  subscriptions?: SubscriptionDTO[];
  seasons?: SeasonDTO[];
  episodes?: EpisodeDTO[];
  candidates?: CandidateDTO[];
}

export interface DramaListResponse {
  dramas: DramaDTO[];
}

export interface DramaCreatePayload {
  title: string;
  year?: number | null;
  aliases?: string[];
  totalEpisodes?: number | null;
  airedEpisodes?: number | null;
  status?: DramaStatus;
  mediaType?: MediaType;
  posterUrl?: string | null;
  notes?: string | null;
}

export type DramaPatchPayload = Partial<DramaCreatePayload>;

export interface SubscriptionPayload {
  sourceId: number;
  include?: string[];
  exclude?: string[];
  qualityPref?: string | null;
  startEpisode?: number | null;
  scheduleIntervalSeconds?: number;
  timezone?: string;
  enabled?: boolean;
}

export interface CandidatePreviewResponse {
  candidates?: CandidateDTO[];
  scanned?: { pages?: number; messages?: number; cursor?: string | null };
  buildFingerprint?: string | null;
}

export interface ConfirmCandidatePayload {
  season?: number;
  /**
   * Omitted for date-named variety: the server derives the synthetic episode
   * key from the candidate's own `airDate`/`part`, so the sheet sends no
   * episode there (`POST /api/candidates/:id/confirm` treats it as optional).
   */
  episode?: number;
  reviewState?: string;
  /**
   * Human correction of the matcher's quality guess — three states, mirroring
   * the endpoint:
   * - absent → leave the parsed value untouched;
   * - `null` → clear it (empty input in the confirm sheet);
   * - a value → validated and normalized by the server (`4K` → `2160p`); an
   *   invalid one answers 400 and writes nothing.
   */
  quality?: string | null;
}

export interface DownloadCandidatePayload {
  season?: number;
  episode?: number;
  quality?: string | null;
}

/* ------------------------------------------------------------------ */
/* §5 tasks / library / home                                          */
/* ------------------------------------------------------------------ */

/** Derived from `taskStatus.ts`, which owns the single list of states. */
export type { TaskState };

/** `source` join of a task row — `shared/wire.ts` (`WireTaskSource`). */
export type TaskSourceDTO = WireTaskSource;

/**
 * Task row: the wire fields come from `shared/wire.ts` (single declaration
 * shared with the server). The extras are joins the task list/detail routes add
 * on top of `taskToDto` for rendering.
 */
export interface TaskDTO extends WireTask {
  dramaTitle?: string | null;
  drama?: { id?: number; title?: string } | null;
  candidate?: CandidateDTO | null;
  episode?: EpisodeDTO | null;
  source?: TaskSourceDTO | null;
}

/** Paginated task list: `total`/`counts` describe the server-side filtered set. */
/**
 * `GET /api/tasks` — one declaration in `shared/wire.ts` (`WireTaskPage`). The
 * server literal, this type and the test template used to be three hand-written
 * copies of the same three keys.
 */
export type TaskPageDTO = Omit<WireTaskPage, 'tasks'> & { tasks: TaskDTO[] };

/** Result of a user-triggered scan (no need to wait for the scheduler). */
export interface ManualScanResult {
  scanned: number;
  ingested: number;
  tasksCreated: number;
  taskIds: number[];
  /** Retryable terminal tasks re-queued in place by this scan. */
  tasksRetried: number;
  retriedTaskIds: number[];
}

/** Resource rejected by the minimum-size floor; downloading it needs an explicit override. */
/**
 * Resource rejected by the minimum-size floor — one declaration in
 * `shared/wire.ts` (`services/size-blocked.ts` produces it).
 */
export type SizeBlockedResource = WireSizeBlockedResource;

export interface ManualScanResponse {
  scan: ManualScanResult;
  subscription: { id: number; enabled: boolean };
  hint?: ScanHint | null;
  sizeBlocked?: SizeBlockedResource[];
  sizeFloorBytes?: number;
}

/** Result of "download this episode now" from the drama detail page. */
export interface ManualTaskResponse {
  task: TaskDTO;
  duplicate: boolean;
  candidate: {
    id: number;
    messageKey?: string | null;
    messageLink?: string | null;
    quality?: string | null;
    season?: number;
    episode?: number;
  };
  scan?: ManualScanResult | null;
}

/** One attempt of a task, shared with the server via `shared/wire.ts`. */
export type TaskAttemptDTO = WireTaskAttempt;

/** `GET /api/tasks/:id` — one declaration in `shared/wire.ts`. */
export type TaskDetailDTO = Omit<
  WireTaskDetail,
  'task' | 'attempts' | 'candidate' | 'episode' | 'mediaFile'
> & {
  task: TaskDTO;
  /** Absent when the client only knows the task row (`api.getTask` fallback). */
  attempts?: TaskAttemptDTO[];
  candidate?: CandidateDTO | null;
  /** The detail route sends the wire episode (`season`/`episode`, plus `dramaId`). */
  episode?: WireTaskDetailEpisode | null;
  mediaFile?: MediaFileDTO | null;
};

/** Result of DELETE /api/tasks/:id — the task row is gone, downloaded files are kept. */
export interface TaskDeleteResult {
  ok: boolean;
  id: number;
}

/**
 * Library buckets — one declaration in `shared/wire.ts`. The web was missing
 * `LibraryEpisodeDTO.title` (the episode's own title, a different field from the
 * drama title), so the library table could never show it.
 */
export type LibraryEpisodeDTO = Omit<WireLibraryEpisode, 'title'> & { title?: string | null };
export type LibrarySeasonDTO = Omit<WireLibrarySeason, 'episodes'> & {
  episodes: LibraryEpisodeDTO[];
};
export type LibraryGroupDTO = Omit<WireLibraryGroup, 'seasons'> & {
  seasons: LibrarySeasonDTO[];
};

export interface LibraryResponse {
  groups: LibraryGroupDTO[];
}

/**
 * One webhook notification category（切片 8：webhook 通知设置）。
 *
 * 词表的 owner 是 `server/src/services/settings.ts` 的 `WEBHOOK_EVENT_CATEGORIES`；
 * 浏览器端不能 import 服务端模块，所以这里镜像同一组三个值 —— 改词表时两边要一起改。
 */
export type WebhookEventCategory = 'alert' | 'incident' | 'daily';

/* ------------------------------------------------------------------ */
/* §5b media inventory（媒体库体检）                                   */
/* ------------------------------------------------------------------ */

export type MediaProblemType = WireMediaProblemType;

/** One problem row — one declaration in `shared/wire.ts`. */
export type MediaProblemDTO = WireMediaProblem;

/** `POST /api/library/verify` — one bounded pass; `samples` holds its first problems. */
export type InventoryScanResultDTO = WireInventoryScanResult;

/**
 * `GET /api/library/problems` envelope. The three per-kind counts ride along
 * with every page (classification already walked the problem rows), so the tab
 * labels never cost an extra request.
 */
export interface MediaProblemPageDTO {
  problems: MediaProblemDTO[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  counts: Record<MediaProblemType, number>;
}

/** `GET /api/home/summary` — one declaration in `shared/wire.ts`. */
export type HomeSummary = WireHomeSummary;

/* ------------------------------------------------------------------ */
/* §7 backup                                                          */
/* ------------------------------------------------------------------ */

export interface BackupDTO {
  id: number;
  path?: string;
  state?: string;
  sizeBytes?: number;
  notes?: string | null;
  manifest?: unknown;
  createdAt?: string;
  completedAt?: string | null;
}

export interface BackupsResponse {
  backups?: BackupDTO[];
}

/* ------------------------------------------------------------------ */
/* §8 QQ bot                                                          */
/* ------------------------------------------------------------------ */

/**
 * QQ status/config/group payloads: one declaration in `shared/wire.ts`. The
 * client's `normaliseQq*` functions produce exactly these shapes (they used to
 * fill only a subset, which is why the web kept a second, looser declaration).
 */
export type QqStatusDTO = WireQqStatus;
export type QqConfigDTO = WireQqConfig;
export type QqGroupDTO = WireQqGroup;
export type QqModulesDTO = WireQqModules;
export type QqDeliveryDTO = WireQqDelivery;

/** `GET /api/qq/status` (and the `PUT /api/qq/config` reply, same payload). */
export type QqStatusResponse = WireQqStatusPayload;

export interface QqConfigPayload {
  enabled?: boolean;
  appId?: string;
  /** Empty/omitted means "keep the currently stored secret" (contract). */
  appSecret?: string;
  allowlist?: string[];
  defaultSourceId?: number | null;
  defaultQuality?: string;
  notifyEnabled?: boolean;
  rateLimitPerUserPerMinute?: number;
  rateLimitPerGroupPerMinute?: number;
  llmEnabled?: boolean;
  llmBaseUrl?: string;
  llmModel?: string;
  llmTimeoutMs?: number;
  /** Empty/omitted keeps the stored key; never echoed back by the API. */
  llmApiKey?: string;
  /** true clears the stored key; must not be combined with `llmApiKey`. */
  clearLlmApiKey?: boolean;
}

export interface QqTestPayload {
  groupOpenId?: string;
  text?: string;
}

export interface QqTestResponse {
  ok: boolean;
  messageId?: string | null;
  error?: string | null;
}

/** Admin "test parse" probe: analyses one sentence, never executes it. */
export interface QqLlmTestPayload {
  text?: string;
}

export interface QqLlmTestIntent {
  kind?: string;
  dramaTitle?: string | null;
  choiceIndex?: number | null;
  reason?: string | null;
  source?: string;
  model?: string | null;
  latencyMs?: number | null;
  error?: string | null;
}

export interface QqLlmTestResponse {
  ok: boolean;
  text?: string;
  model?: string;
  checkedAt?: string;
  intent?: QqLlmTestIntent;
}

/** One QQ audit reply; wire shape shared with the server (`routes/qq.ts`). */
export type QqReplyDTO = WireQqReply;

/**
 * One QQ command audit row. The shared shape carries every key the server
 * serialises; the web no longer guesses optional aliases for them.
 */
export type QqCommandDTO = WireQqCommand;

export interface QqMessagesResponse {
  commands: QqCommandDTO[];
  replies: QqReplyDTO[];
}

export interface QqGroupsResponse {
  groups: QqGroupDTO[];
}

/* ------------------------------------------------------------------ */
/* §8.5 机器人搜片（@Youxiu_bot）                                      */
/* ------------------------------------------------------------------ */

/** One row of a bot result message. `token` is the `/start` payload, never rendered. */
export interface BotResultEntry {
  index: number;
  title: string;
  /** Episode number printed in the row; null for movies / unknown. */
  episode: number | null;
  year: number | null;
  region: string | null;
  token: string;
}

export interface BotSearchPage {
  query: string;
  page: number;
  totalPages: number;
  totalCount: number;
  results: BotResultEntry[];
  cached: boolean;
  fetchedAt: string;
}

export interface BotResourceMetadata {
  title: string | null;
  aliases: string[];
  region: string | null;
  premiere: string | null;
  cast: string | null;
  director: string | null;
  genre: string | null;
  synopsis: string | null;
}

/** Media behind one result token (`POST /api/bot/resolve`). */
export interface BotResource {
  token: string;
  messageKey: string;
  attachmentKey: string;
  fileName: string;
  sizeBytes: number | null;
  mimeType: string | null;
  caption: string;
  metadata: BotResourceMetadata;
}

/** `POST /api/bot/import` — the rows the bot resource produced. */
export interface BotImportResult {
  dramaId: number;
  episodeId: number;
  candidateId: number;
  duplicate: boolean;
}

export interface BotStatusDTO {
  enabled: boolean;
  sessionReady: boolean;
  botUsername: string | null;
  cachedQueries: number;
}

/* ------------------------------------------------------------------ */
/* §10 dev agent (QQ owner auto-development)                          */
/* ------------------------------------------------------------------ */

/**
 * Mirrors `server/src/services/dev/types.ts`; every field comes from the shared
 * wire contract. The status union is derived from `devStatus.ts`, which owns the
 * single list of statuses and is pinned to `WireDevJobStatus` below.
 */
export type { DevJobStatus };

/* `devStatus.ts` and the shared wire union must stay identical. */
type DevJobStatusWireGaps = Exclude<DevJobStatus, WireDevJobStatus>;
type DevJobStatusServerGaps = Exclude<WireDevJobStatus, DevJobStatus>;
const _devJobStatusWireGaps: DevJobStatusWireGaps[] = [];
const _devJobStatusServerGaps: DevJobStatusServerGaps[] = [];
void _devJobStatusWireGaps;
void _devJobStatusServerGaps;

/** Structured brief; declared once in `shared/wire.ts`. */
export type DevBriefDTO = WireDevBrief;

/** Clarification question; declared once in `shared/wire.ts`. */
export type DevJobQuestionDTO = WireDevJobQuestion;

/** Timeline event; declared once in `shared/wire.ts`. */
export type DevJobEventDTO = WireDevJobEvent;

/** Wire shape returned by the read-only dev API; declared once in `shared/wire.ts`. */
export type DevJobDTO = WireDevJob;

export interface DevJobListResponse {
  jobs: DevJobDTO[];
  total: number;
}

/** `GET /api/dev/jobs/:id` payload. */
export interface DevJobDetailResponse {
  job: DevJobDTO;
  questions: DevJobQuestionDTO[];
  events: DevJobEventDTO[];
}

export interface DevJobLogsResponse {
  jobId: number;
  files: string[];
  lines: string[];
  text: string;
  empty: boolean;
  truncated: boolean;
  updatedAt: string | null;
}

export interface DevJobCreatePayload {
  title: string;
  requestText: string;
  brief?: DevBriefDTO | null;
  risk?: string | null;
}

export interface DevJobUpdatePayload {
  title?: string;
  requestText?: string;
  brief?: DevBriefDTO | null;
  risk?: string | null;
}

/* ------------------------------------------------------------------ */
/* §12 自动值守（ops watchdog）                                        */
/* ------------------------------------------------------------------ */

/** One incident; declared once in `shared/wire.ts`. */
export type WatchdogIncidentDTO = WireWatchdogIncident;

/** Timeline entry of one incident; declared once in `shared/wire.ts`. */
export type WatchdogIncidentEventDTO = WireWatchdogIncidentEvent;

/** `GET /api/watchdog/summary` payload; declared once in `shared/wire.ts`. */
export type WatchdogSummaryDTO = WireWatchdogSummary;

/** `GET /api/watchdog/incidents` payload. */
export interface WatchdogIncidentListResponse {
  items: WatchdogIncidentDTO[];
  total: number;
}

/** `GET /api/watchdog/incidents/:id` payload. */
export interface WatchdogIncidentDetailResponse {
  incident: WatchdogIncidentDTO;
  events: WatchdogIncidentEventDTO[];
}

/* ------------------------------------------------------------------ */
/* generic helpers                                                    */
/* ------------------------------------------------------------------ */

export interface MutationResult {
  ok?: boolean;
  [key: string]: unknown;
}
