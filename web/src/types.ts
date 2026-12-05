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
  WireCoverage,
  WireDevBrief,
  WireDevJob,
  WireDevJobEvent,
  WireDevJobQuestion,
  WireDevJobStatus,
  WireDrama,
  WireDramaProgress,
  WireQqCommand,
  WireQqReply,
  WireTask,
  WireTaskAttempt,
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
  workerConcurrency: number;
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
  workerConcurrency?: number;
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

export interface TelegramCapabilities {
  qrLogin?: boolean;
  scan?: boolean;
  download?: boolean;
  linkProbe?: boolean;
}

export interface TelegramStatus {
  state: TelegramConnectionState | string;
  mode?: string;
  accountLabel?: string | null;
  accountId?: string | null;
  lastError?: string | null;
  lastStateAt?: string;
  buildFingerprint?: string | null;
  capabilities?: TelegramCapabilities;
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

export interface SourceDTO {
  id: number;
  channelKey: string;
  title: string;
  username?: string | null;
  health?: string | null;
  lastScanAt?: string | null;
  lastError?: string | null;
  cursor?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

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

export interface MediaFileDTO {
  id?: number;
  dramaId?: number;
  episodeId?: number;
  taskId?: number | null;
  quality?: string | null;
  path: string;
  sizeBytes?: number;
  sha256?: string;
  verifyState?: string | null;
  archivedAt?: string | null;
  createdAt?: string;
}

export interface EpisodeDTO {
  id?: number;
  season?: number;
  seasonNumber?: number;
  episode?: number;
  episodeNumber?: number;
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

export interface SubscriptionDTO {
  id?: number;
  dramaId?: number;
  sourceId?: number | null;
  include?: string[];
  exclude?: string[];
  qualityPref?: string | null;
  startEpisode?: number | null;
  scheduleIntervalSeconds?: number;
  timezone?: string;
  enabled?: boolean;
  ruleVersion?: number;
  lastScanAt?: string | null;
  nextRunAt?: string | null;
  missing?: Array<number | CoverageMissing>;
  missingJson?: Array<number | CoverageMissing>;
  /** Older-history sweep already reached the start of the channel. */
  backfillDone?: boolean;
  /** Pages the hourly backfill has already read. */
  backfillPages?: number;
  /** Pages the first-creation catch-up still has to read (`0` = none pending). */
  initialCatchupRemaining?: number;
}

export interface CandidateParsed {
  season?: number | null;
  episode?: number | null;
  episodeRange?: [number, number] | null;
  quality?: string | null;
  [key: string]: unknown;
}

export interface CandidateDTO {
  id: number;
  dramaId?: number;
  sourceId?: number;
  subscriptionId?: number;
  messageKey?: string;
  messageLink?: string | null;
  rawText?: string;
  parsed?: CandidateParsed | null;
  quality?: string | null;
  sizeBytes?: number | null;
  attachmentKey?: string;
  attachmentName?: string | null;
  verdict?: 'matched' | 'needs_review' | 'excluded' | string;
  reason?: string | null;
  reviewState?: 'auto' | 'confirmed' | 'rejected' | string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  /** `YYYY-MM-DD` when the resource is named by air date (additive). */
  airDate?: string | null;
  /** 1 = 上, 2 = 下, null = whole episode. */
  part?: number | null;
  firstSeenAt?: string;
  updatedAt?: string;
}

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
  episode: number;
  reviewState?: string;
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

export interface TaskSourceDTO {
  kind: string;
  title: string | null;
  username: string | null;
}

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
export interface TaskPageDTO {
  tasks: TaskDTO[];
  total: number;
  counts: Record<string, number>;
}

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
export interface SizeBlockedResource {
  candidateId: number;
  mediaType: 'tv' | 'variety' | 'movie';
  season: number | null;
  episode: number | null;
  /** `YYYY-MM-DD` for date-named variety resources (additive). */
  airDate?: string | null;
  /** 1 = 上, 2 = 下, null = whole episode. */
  part?: number | null;
  sizeBytes: number;
  minSizeBytes: number;
  quality?: string | null;
  fileName?: string | null;
  messageLink?: string | null;
}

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

export interface TaskDetailDTO {
  task: TaskDTO;
  attempts?: TaskAttemptDTO[];
  candidate?: CandidateDTO | null;
  episode?: EpisodeDTO | null;
  mediaFile?: MediaFileDTO | null;
}

/** Result of DELETE /api/tasks/:id — the task row is gone, downloaded files are kept. */
export interface TaskDeleteResult {
  ok: boolean;
  id: number;
}

export interface LibraryEpisodeDTO {
  episodeNumber: number;
  mediaFiles?: MediaFileDTO[];
}

export interface LibrarySeasonDTO {
  season: number;
  episodes?: LibraryEpisodeDTO[];
}

export interface LibraryGroupDTO {
  dramaId: number;
  title: string;
  seasons?: LibrarySeasonDTO[];
}

export interface LibraryResponse {
  groups: LibraryGroupDTO[];
}

export interface HomeSummary {
  tracking?: number;
  completedToday?: number;
  downloading?: number;
  needsAttention?: number;
  storage?: { mediaOk?: boolean; reason?: string | null } | null;
  telegram?: { state?: string } | null;
  sources?: { count?: number; healthy?: number } | null;
  missingTotal?: number;
}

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

export type QqBotState = 'disabled' | 'connecting' | 'connected' | 'error';

export interface QqStatusDTO {
  enabled: boolean;
  provider: string;
  state: QqBotState | string;
  connectedAt?: string | null;
  lastEventAt?: string | null;
  lastError?: string | null;
  appIdMasked?: string | null;
}

export interface QqConfigDTO {
  appIdMasked?: string | null;
  allowlist: string[];
  defaultSourceId?: number | null;
  defaultQuality?: string;
  notifyEnabled: boolean;
  rateLimitPerUserPerMinute: number;
  rateLimitPerGroupPerMinute: number;
  /** Natural-language intent analysis (LLM). The API key itself never round-trips. */
  llmEnabled: boolean;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: number;
  llmApiKeyConfigured: boolean;
  llmApiKeyMasked: string | null;
}

export interface QqGroupDTO {
  groupOpenId: string;
  title?: string | null;
  allowed?: boolean;
  lastSeenAt?: string | null;
}

export interface QqModulesDTO {
  workflow?: boolean;
  progress?: boolean;
}

export interface QqStatusResponse {
  status: QqStatusDTO;
  config: QqConfigDTO;
  groups: QqGroupDTO[];
  modules?: QqModulesDTO;
}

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
