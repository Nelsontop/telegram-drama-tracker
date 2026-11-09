/**
 * API DTOs.
 *
 * Every type here mirrors `docs/implementation/api-contract.md`. Fields that the
 * contract does not pin down exactly are optional or `unknown`-tolerant, and the
 * API client normalises the ambiguous payloads. The UI never invents data: a
 * missing field renders as a dash / empty state instead of a fake value.
 */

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

export interface CoverageDTO {
  /** Date-named variety coverage; old backends omit it and behave as `episode`. */
  mode?: 'episode' | 'date' | string;
  /**
   * Date-mode cell labels: `YYYY-MM-DD`, `YYYY-MM-DD 上`, `YYYY-MM-DD 下`.
   * A 上/下 pair is two separate cells. Empty in episode mode.
   */
  missingDates?: string[];
  downloadableMissingDates?: string[];
  observedDates?: string[];
  archivedDates?: string[];
  have?: number;
  missing?: Array<number | CoverageMissing>;
  total?: number | null;
  missingTotal?: number;
  /** Missing episodes that already have a matched/confirmed candidate. */
  downloadableMissing?: CoverageMissing[];
  downloadableMissingCount?: number;
  /** Missing episodes without any candidate (`missingTotal - downloadable`). */
  unlocatedMissingCount?: number;
  /** Episodes beyond the known-aired boundary: not downloadable yet. */
  upcoming?: Array<number | CoverageMissing>;
  upcomingCount?: number;
  knownAiredEpisode?: number | null;
  /** How the backend derived the boundary; old backends omit it. */
  airedBoundarySource?: 'manual' | 'completed' | 'auto_completed' | 'observed' | 'cross_observed' | string;
  /** Global max episode observed by the backend (additive; old backends omit). */
  observedMaxEpisode?: number;
  /** Max episode observed on sources other than the primary subscription. */
  crossObservedMaxEpisode?: number;
  /** Backend inferred completion from total_episodes; optional display hint. */
  completedAutoDetected?: boolean;
  totalKnown?: boolean;
  season?: number;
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
export interface DramaProgressDTO {
  have: number;
  /** Episode total; movies without one count as 1; null = unknown. */
  total: number | null;
  latestArchivedAt: string | null;
  /** Missing episodes across enabled subscriptions; 0 when there is none. */
  missing: number;
}

export interface DramaDTO {
  id: number;
  title: string;
  year?: number | null;
  aliases?: string[];
  totalEpisodes?: number | null;
  /** Manually pinned last aired episode; null/undefined means auto-inferred. */
  airedEpisodes?: number | null;
  status?: DramaStatus;
  /** tv | variety | movie | unknown (missing on old backends → treat as tv UI). */
  mediaType?: MediaType;
  /** Variety naming mode; null/undefined on old backends and non-variety dramas. */
  varietyFormat?: 'episode' | 'date' | null;
  posterUrl?: string | null;
  /** Ingestion progress on list responses; undefined on old backends. */
  progress?: DramaProgressDTO | null;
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
  notes?: string | null;
  createdAt?: string;
  updatedAt?: string;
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

export interface TaskDTO {
  id: number;
  kind?: string;
  candidateId?: number | null;
  episodeId?: number | null;
  dramaId?: number | null;
  targetPath?: string | null;
  targetQuality?: string | null;
  state: string;
  priority?: number;
  attempts?: number;
  maxAttempts?: number;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  generation?: number;
  nextRetryAt?: string | null;
  progressBytes?: number;
  totalBytes?: number | null;
  speedBytesPerSec?: number | null;
  /** Archiving stage progress (schema 009); absent on historical tasks. */
  archivePhase?: 'copying' | 'verifying' | 'publishing' | null;
  archiveProgressBytes?: number;
  archiveTotalBytes?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  resultUnknown?: boolean;
  automated?: boolean;
  createdAt?: string;
  updatedAt?: string;
  dramaTitle?: string | null;
  drama?: { id?: number; title?: string } | null;
  candidate?: CandidateDTO | null;
  episode?: EpisodeDTO | null;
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

export interface TaskAttemptDTO {  id?: number;
  attemptNo?: number;
  state?: string;
  stagedPath?: string | null;
  bytes?: number;
  totalBytes?: number | null;
  sha256?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  startedAt?: string;
  endedAt?: string | null;
}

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

export interface QqReplyDTO {
  id?: number;
  commandId?: number;
  msgSeq?: number;
  kind?: string | null;
  text?: string | null;
  sentAt?: string | null;
  error?: string | null;
}

export interface QqCommandDTO {
  id?: number;
  commandId?: number;
  groupOpenId?: string;
  groupName?: string | null;
  memberOpenId?: string;
  memberName?: string | null;
  rawText?: string;
  state?: string;
  result?: string | null;
  /** 'llm' | 'rules' | 'fallback' — how the intent of this command was resolved. */
  intentSource?: string | null;
  /** Parsed QqIntent audit object; never echoed back into the group. */
  intent?: Record<string, unknown> | null;
  createdAt?: string | null;
  replies?: QqReplyDTO[];
}

export interface QqMessagesResponse {
  commands: QqCommandDTO[];
  replies: QqReplyDTO[];
}

export interface QqGroupsResponse {
  groups: QqGroupDTO[];
}

/* ------------------------------------------------------------------ */
/* §10 dev agent (QQ owner auto-development)                          */
/* ------------------------------------------------------------------ */

/** Mirrors `server/src/services/dev/types.ts` (camelCase wire shape). */
export type DevJobStatus =
  | 'received'
  | 'clarifying'
  | 'queued'
  | 'provisioning'
  | 'running'
  | 'testing'
  | 'merging'
  | 'restarting'
  | 'verifying'
  | 'pushing'
  | 'succeeded'
  | 'push_failed'
  | 'deploy_failed'
  | 'branch_ready'
  | 'blocked'
  | 'superseded'
  | 'cancelled'
  | 'timed_out'
  | 'failed'
  | 'paused'
  | 'rolling_back'
  | 'rolled_back'
  | 'rollback_failed'
  | 'interrupted'
  | 'deploy_interrupted';

export interface DevBriefDTO {
  goal: string;
  current: string;
  expected: string;
  acceptance: string;
  outOfScope: string;
  risk: string;
}

export interface DevJobQuestionDTO {
  sortOrder: number;
  question: string;
  answer: string | null;
  answeredAt: string | null;
}

export interface DevJobEventDTO {
  id: number;
  jobId: number;
  kind: string;
  message: string;
  data: unknown;
  createdAt: string;
}

export interface DevJobDTO {
  id: number;
  groupOpenId: string;
  requesterOpenId: string;
  requesterRole: string;
  sourceMessageId: string;
  commandId: number | null;
  title: string;
  requestText: string;
  brief: DevBriefDTO | null;
  risk: string | null;
  status: DevJobStatus;
  clarifyRound: number;
  clarifyExpiresAt: string | null;
  branch: string | null;
  worktreePath: string | null;
  baseSha: string | null;
  headSha: string | null;
  prevMainSha: string | null;
  mergeSha: string | null;
  opencodeSessionId: string | null;
  opencodePid: number | null;
  attempt: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  deadlineAt: string | null;
  verifyLevel: string | null;
  logPath: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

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
/* generic helpers                                                    */
/* ------------------------------------------------------------------ */

export interface MutationResult {
  ok?: boolean;
  [key: string]: unknown;
}
