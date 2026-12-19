/**
 * Wire contract shared by the server DTO builders and the web API client.
 *
 * This file carries no runtime helpers: it is loaded by Node 24 strip-only TS
 * from `server/**` tests and bundled/typechecked with the web tree, so both sides
 * read the *same* declarations instead of restating them. Types and frozen key
 * lists only — behaviour stays in `server/src/services/task-queue.ts`
 * (`taskToDto` / `attemptToDto`).
 *
 * State vocabularies are **not** restated here: `shared/taxonomy.ts` owns the
 * value lists and this file derives the wire unions from them (`WireTaskState`,
 * `WireDevJobStatus`, `WireQqCommandState`), so a state added in one place can no
 * longer be missing from the contract.
 *
 * `WIRE_TASK_KEYS` / `WIRE_TASK_ATTEMPT_KEYS` mirror the JSON emitted by those
 * builders; `server/test/93-wire-contract.test.ts` fails when they drift.
 *
 * The catalog and coverage shapes follow the same rule: the server builder
 * (`catalog.ts` `toDramaDto`, `coverage.ts` `computeCoverage`) names them as its
 * return type, and the web tree re-uses them instead of restating the fields.
 *
 * The dev-job and QQ-audit shapes do the same: `dev/jobs.ts` `mapRow` and
 * `routes/qq.ts` `commandDto` name these interfaces as their return types, so a
 * field added to either producer without the key list stops `tsc`.
 */

import type { CandidateVerdict, DevJobState, QqCommandState, TaskState } from './taxonomy.ts';

/** Task states as they appear on the wire (derived from `TASK_STATES`). */
export type WireTaskState = TaskState;

/** One download task (`download_tasks` row) as `taskToDto` exposes it. */
export interface WireTask {
  id: number;
  idempotencyKey: string;
  kind: string;
  candidateId: number | null;
  episodeId: number | null;
  dramaId: number | null;
  targetPath: string;
  targetQuality: string | null;
  /** Split-期 segment (NULL/1 = single or legacy task). */
  segmentIndex: number | null;
  state: WireTaskState;
  /**
   * 队列优先级（`-10..10`，默认 0）：认领与列表都用 `priority DESC` 排序，
   * 所以越大越先被认领。写入点是 `PATCH /api/tasks/:id`，只有非终态任务可改。
   */
  priority: number;
  attempts: number;
  maxAttempts: number;
  networkRetries: number;
  recoveryRetries: number;
  hardFailures: number;
  schedulerRebuilds: number;
  archivePhase: string | null;
  archiveProgressBytes: number;
  archiveTotalBytes: number | null;
  progressBytes: number;
  totalBytes: number | null;
  /** Bytes/second, measured from consecutive progress writes; null when idle. */
  speedBytesPerSec: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  resultUnknown: boolean;
  automated: boolean;
  nextRetryAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  generation: number;
  createdAt: string;
  updatedAt: string;
}

/** One download attempt (`task_attempts` row) as `attemptToDto` exposes it. */
export interface WireTaskAttempt {
  id: number;
  attemptNo: number;
  state: string;
  stagedPath: string | null;
  bytes: number;
  totalBytes: number | null;
  sha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  endedAt: string | null;
}

/** JSON keys of `taskToDto`, in declaration order. */
export const WIRE_TASK_KEYS = [
  'id',
  'idempotencyKey',
  'kind',
  'candidateId',
  'episodeId',
  'dramaId',
  'targetPath',
  'targetQuality',
  'segmentIndex',
  'state',
  'priority',
  'attempts',
  'maxAttempts',
  'networkRetries',
  'recoveryRetries',
  'hardFailures',
  'schedulerRebuilds',
  'archivePhase',
  'archiveProgressBytes',
  'archiveTotalBytes',
  'progressBytes',
  'totalBytes',
  'speedBytesPerSec',
  'errorCode',
  'errorMessage',
  'resultUnknown',
  'automated',
  'nextRetryAt',
  'leaseOwner',
  'leaseExpiresAt',
  'generation',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof WireTask)[];

/** JSON keys of `attemptToDto`, in declaration order. */
export const WIRE_TASK_ATTEMPT_KEYS = [
  'id',
  'attemptNo',
  'state',
  'stagedPath',
  'bytes',
  'totalBytes',
  'sha256',
  'errorCode',
  'errorMessage',
  'startedAt',
  'endedAt',
] as const satisfies readonly (keyof WireTaskAttempt)[];

/** Library-card ingestion progress on list responses (`DramaProgressDTO`). */
export interface WireDramaProgress {
  have: number;
  /** `total_episodes`; movies without a total count as a single resource (1). */
  total: number | null;
  /** `MAX(media_files.archived_at)` — null when nothing is archived yet. */
  latestArchivedAt: string | null;
  /** Missing-episode count of enabled subscriptions; 0 without a subscription. */
  missing: number;
}

/** One drama (`dramas` row) as `toDramaDto` exposes it. */
export interface WireDrama {
  id: number;
  title: string;
  year: number | null;
  aliases: string[];
  totalEpisodes: number | null;
  /** Manually known aired episodes; NULL = server derives it. */
  airedEpisodes: number | null;
  status: string;
  posterUrl: string | null;
  notes: string | null;
  /** Present on list responses; null when the path does not aggregate media. */
  progress: WireDramaProgress | null;
  /** Variety naming mode: `date` means the UI counts 期. */
  varietyFormat: 'episode' | 'date' | null;
  createdAt: string;
  updatedAt: string;
}

/** One episode reference inside a coverage payload. */
export interface WireCoverageEpisodeRef {
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for a date-named variety unit; null/absent otherwise. */
  airDate?: string | null;
  /** 上/下 part of a date unit (`1`/`2`); null = whole 期. */
  part?: number | null;
}

/** How the aired boundary was derived (`AiredBoundarySource`). */
export type WireCoverageAiredBoundarySource =
  | 'manual'
  | 'completed'
  | 'auto_completed'
  | 'observed'
  | 'cross_observed';

/** Coverage of one drama/season as `computeCoverage` exposes it. */
export interface WireCoverage {
  /** Episodes with an archived file within the aired range. */
  have: number;
  /** Missing *aired* episodes (empty when the total is unknown). */
  missing: WireCoverageEpisodeRef[];
  /** Convenience count of `missing` for list/summary UIs. */
  missingTotal: number;
  /** Missing episodes that already have a matched/confirmed candidate. */
  downloadableMissing: WireCoverageEpisodeRef[];
  /** Count of `downloadableMissing`. */
  downloadableMissingCount: number;
  /** Missing episodes without any candidate. */
  unlocatedMissingCount: number;
  /** Total episodes of the tracked season; equals `have` when unknown. */
  total: number;
  /** False when `dramas.total_episodes` is NULL: callers must not invent gaps. */
  totalKnown: boolean;
  /** Season this coverage refers to. */
  season: number;
  /** Alias of `missing`, kept explicit for API consumers. */
  missingEpisodes: WireCoverageEpisodeRef[];
  /** Aired boundary used for this calculation (`0` = nothing aired yet). */
  knownAiredEpisode: number;
  /** How the boundary was derived. */
  airedBoundarySource: WireCoverageAiredBoundarySource;
  /** Global max episode number observed (candidates/episodes/media); movie = 0. */
  observedMaxEpisode: number;
  /** Max episode number observed on sources other than the primary one; movie = 0. */
  crossObservedMaxEpisode: number;
  /** Boundary came from the *automatic* completion rule. */
  completedAutoDetected: boolean;
  /** Episodes beyond the aired boundary but within the total (未播出). */
  upcoming: WireCoverageEpisodeRef[];
  upcomingCount: number;
  /** Aired-but-not-archived episodes (also populated when the total is unknown). */
  airedMissing: WireCoverageEpisodeRef[];
  airedMissingCount: number;
  /** tv/variety/movie/unknown (movie coverage has no episode semantics). */
  mediaType: 'tv' | 'variety' | 'movie' | 'unknown';
  /** `'movie'` marks the single-resource mode. */
  special: 'movie' | null;
  /** Date-named variety counts 期 instead of 集; the `*Dates` arrays are authoritative. */
  mode: 'episode' | 'date';
  /** Observed-but-unarchived date units (`2026-11-05 上`); empty in episode mode. */
  missingDates: string[];
  /** Subset of `missingDates` that already has a matched/confirmed candidate. */
  downloadableMissingDates: string[];
  /** Every date unit ever observed (candidate/episode), by date+part. */
  observedDates: string[];
  /** Date units with a usable archived media row (`verify_state <> 'missing'`). */
  archivedDates: string[];
}

/** JSON keys of `toDramaDto`, in declaration order. */
export const WIRE_DRAMA_KEYS = [
  'id',
  'title',
  'year',
  'aliases',
  'totalEpisodes',
  'airedEpisodes',
  'status',
  'posterUrl',
  'notes',
  'progress',
  'varietyFormat',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof WireDrama)[];

/** JSON keys of `computeCoverage`, in declaration order. */
export const WIRE_COVERAGE_KEYS = [
  'have',
  'missing',
  'missingTotal',
  'downloadableMissing',
  'downloadableMissingCount',
  'unlocatedMissingCount',
  'total',
  'totalKnown',
  'season',
  'missingEpisodes',
  'knownAiredEpisode',
  'airedBoundarySource',
  'observedMaxEpisode',
  'crossObservedMaxEpisode',
  'completedAutoDetected',
  'upcoming',
  'upcomingCount',
  'airedMissing',
  'airedMissingCount',
  'mediaType',
  'special',
  'mode',
  'missingDates',
  'downloadableMissingDates',
  'observedDates',
  'archivedDates',
] as const satisfies readonly (keyof WireCoverage)[];

/* ------------------------------------------------------------------ */
/* catalog / library / tasks (§4–§5)                                  */
/* ------------------------------------------------------------------ */

/**
 * `candidates[].parsed`: the public snapshot rebuilt from the typed `parsed_*`
 * columns (migration 018). The old `parsed_json` produced exactly these keys.
 */
export interface WireCandidateParsed {
  season: number | null;
  episode: number | null;
  /** `from`/`to` of a `第N-M集` range; null when the message names one episode. */
  episodeRange: { from: number; to: number } | null;
  quality: string | null;
  /** The message is a collection pack (合集), not a single episode. */
  collection: boolean;
}

/**
 * One candidate (`candidates` row) as `catalog.ts` `candidateDto` exposes it.
 *
 * There is exactly one serialisation for every endpoint that returns a
 * candidate (drama detail, candidate list/preview, task detail), so the task
 * routes cannot send a narrower row than the drama routes.
 */
export interface WireCandidate {
  id: number;
  dramaId: number;
  subscriptionId: number;
  sourceId: number;
  messageKey: string;
  messageLink: string | null;
  rawText: string;
  attachmentKey: string;
  attachmentName: string | null;
  quality: string | null;
  sizeBytes: number | null;
  /** Matcher outcome; the value list is `CANDIDATE_VERDICTS` in `taxonomy.ts`. */
  verdict: CandidateVerdict;
  reason: string;
  reviewState: string;
  season: number | null;
  episode: number | null;
  /** Same values as `season`/`episode`, for consumers using the long names. */
  seasonNumber: number | null;
  episodeNumber: number | null;
  /** `YYYY-MM-DD` for date-named variety units. */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); null = whole 期. */
  part: number | null;
  parsed: WireCandidateParsed | null;
  firstSeenAt: string;
  updatedAt: string;
}

/**
 * One subscription rule draft as `catalog.ts` `toSubscriptionDto` exposes it.
 * `backfill*` / `initialCatchupRemaining` are cursor facts (`scan-plan.ts`), the
 * rest is the row itself (`services/subscriptions.ts`).
 */
export interface WireSubscription {
  id: number;
  dramaId: number;
  sourceId: number;
  include: string[];
  exclude: string[];
  qualityPref: string | null;
  startEpisode: number | null;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  ruleVersion: number;
  lastScanAt: string | null;
  nextRunAt: string | null;
  missing: { season: number; episode: number }[];
  /** Older-history sweep already reached the start of the channel. */
  backfillDone: boolean;
  /** Pages the hourly backfill has already read. */
  backfillPages: number;
  /** Pages the first-creation catch-up still has to read (`0` = none pending). */
  initialCatchupRemaining: number;
  /** Temporary per-subscription bypass of the global minimum download size floor. */
  allowSmallFiles: boolean;
  createdAt: string;
  updatedAt: string;
}

/** One archived media file as `routes/library.ts` `mediaFileDto` exposes it. */
export interface WireMediaFile {
  id: number;
  dramaId: number;
  episodeId: number;
  taskId: number | null;
  quality: string | null;
  /** Media-root-relative path (the only path the API publishes). */
  path: string;
  /** Absolute path for copy/paste; null when it resolves outside the media root. */
  absolutePath: string | null;
  sizeBytes: number;
  sha256: string;
  verifyState: string;
  /** Merge product marker (migration 028); null for a plain archive row. */
  mergedAt: string | null;
  /** Highest merged segment of a merge product; null for a plain archive row. */
  mergedSegmentCount: number | null;
  archivedAt: string;
}

/** One episode bucket of `GET /api/library`. */
export interface WireLibraryEpisode {
  episodeNumber: number;
  title: string | null;
  /** `YYYY-MM-DD` for date-named variety episodes; null for numbered episodes. */
  airDate: string | null;
  /** 1=上 / 2=下 / null=整期（或非日期型） */
  part: number | null;
  mediaFiles: WireMediaFile[];
}

/** One season bucket of `GET /api/library`. */
export interface WireLibrarySeason {
  season: number;
  episodes: WireLibraryEpisode[];
}

/** One drama bucket of `GET /api/library` (also the `GET /api/library/dramas/:id` body). */
export interface WireLibraryGroup {
  dramaId: number;
  title: string;
  seasons: WireLibrarySeason[];
}

/** `GET /api/library/dramas/:id` returns exactly one group. */
export type WireLibraryDrama = WireLibraryGroup;

/** `GET /api/library`. */
export interface WireLibraryResponse {
  groups: WireLibraryGroup[];
}

/* ------------------------------------------------------------------ */
/* media inventory (媒体库盘点)                                        */
/* ------------------------------------------------------------------ */

/**
 * The three ways a `media_files` row can disagree with the bytes on disk.
 *
 * `missing` is what the scan writes into `verify_state`; the two mismatch kinds
 * are stored as `conflict` (the archive vocabulary already means "record and
 * file disagree") and are told apart when read back, because a size difference
 * is visible from `stat` while a hash difference is not.
 */
export const WIRE_MEDIA_PROBLEM_TYPES = ['missing', 'size_mismatch', 'hash_mismatch'] as const;

/** Union derived from {@link WIRE_MEDIA_PROBLEM_TYPES}. */
export type WireMediaProblemType = (typeof WIRE_MEDIA_PROBLEM_TYPES)[number];

/**
 * One problem row: a media file whose bytes no longer match its record.
 *
 * Served by `GET /api/library/problems` and as a scan's `samples`; never
 * carries an absolute path (the relative one is the only path the API publishes,
 * same rule as {@link WireMediaFile}).
 */
export interface WireMediaProblem {
  mediaFileId: number;
  dramaId: number;
  dramaTitle: string;
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for date-named variety units; null for numbered episodes. */
  airDate: string | null;
  /** 1=上 / 2=下 / null=整期（或非日期型） */
  part: number | null;
  quality: string | null;
  /** What the record claims the file weighs. */
  sizeBytes: number;
  /** Media-root-relative path. */
  relativePath: string;
  /** The `verify_state` the DB holds right now (`missing` / `conflict`). */
  verifyState: string;
  /** Why this row is a problem; `ok` never appears here. */
  outcome: WireMediaProblemType;
  archivedAt: string;
}

/**
 * `POST /api/library/verify` — one bounded pass over a window of
 * `media_files`, with the first problem rows of that window.
 */
export interface WireInventoryScanResult {
  /** Rows inspected in this pass (a page of the table). */
  checked: number;
  ok: number;
  missing: number;
  sizeMismatch: number;
  hashMismatch: number;
  /** Rows that stopped being a problem in this pass (`missing`/`conflict` → `verified`). */
  restored: number;
  scannedAt: string;
  /** The window actually read: `hash` passes are clamped much lower than `limit`. */
  limit: number;
  offset: number;
  /** Whether file contents were hashed in this pass. */
  hash: boolean;
  /** Problem rows of this window, capped (healthy files are never listed). */
  samples: WireMediaProblem[];
}

/**
 * One configured source as `sources.ts` `toDto` exposes it.
 *
 * `cursor` stays in the payload for old clients and is always `null`: the scan
 * position lives in `subscription_cursors` (ADR-0001).
 */
export interface WireSource {
  id: number;
  channelKey: string;
  title: string;
  username: string | null;
  health: string;
  lastScanAt: string | null;
  lastError: string | null;
  cursor: string | null;
  createdAt: string;
}

/** `GET /api/sources`. */
export interface WireSourcesResponse {
  sources: WireSource[];
}

/** The `source` join of a task row (null when the candidate has no source). */
export interface WireTaskSource {
  kind: string;
  title: string | null;
  username: string | null;
}

/**
 * A task as the list/detail routes expose it: `taskToDto` plus the two joins the
 * UI needs. The queue module still owns the row half (`WireTask`).
 */
export interface WireTaskListItem extends WireTask {
  dramaTitle: string | null;
  source: WireTaskSource | null;
}

/** `GET /api/tasks` — one filtered page plus the unfiltered-by-state counts. */
export interface WireTaskPage {
  tasks: WireTaskListItem[];
  total: number;
  counts: Record<string, number>;
}

/**
 * One episode as the read endpoints name it: `GET /api/dramas/:id/episodes`,
 * the task detail's `episode` and the download bodies (`{season, episode}`) all
 * use these two keys. The old task-detail spelling (`seasonNumber` /
 * `episodeNumber`) was the last place that disagreed (S6.5).
 */
export interface WireEpisode {
  id: number;
  season: number;
  episode: number;
  title: string | null;
}

/**
 * Episode projection of `GET /api/tasks/:id`: the same identity as `WireEpisode`
 * plus the drama it belongs to (a task can be listed without the drama object).
 */
export type WireTaskDetailEpisode = WireEpisode & { dramaId: number };

/** `GET /api/tasks/:id`. */
export interface WireTaskDetail {
  task: WireTaskListItem;
  attempts: WireTaskAttempt[];
  candidate: WireCandidate | null;
  episode: WireTaskDetailEpisode | null;
  mediaFile: WireMediaFile | null;
}

/** `GET /api/home/summary`. */
export interface WireHomeSummary {
  tracking: number;
  completedToday: number;
  downloading: number;
  needsAttention: number;
  storage: { mediaOk: boolean; reason: string | null };
  telegram: { state: string };
  sources: { count: number; healthy: number };
  missingTotal: number;
}

/**
 * A resource rejected only by the minimum-size floor.
 * `services/size-blocked.ts` produces it; this is its one wire declaration.
 */
export interface WireSizeBlockedResource {
  candidateId: number;
  mediaType: 'tv' | 'variety' | 'movie';
  season: number | null;
  episode: number | null;
  /** `YYYY-MM-DD` for date-named variety resources. */
  airDate: string | null;
  /** 上/下 part of a date unit (`1`/`2`); null = whole 期. */
  part: number | null;
  sizeBytes: number;
  minSizeBytes: number;
  quality: string | null;
  fileName: string | null;
  messageLink: string | null;
}

/* ---------------- settings (GET/PUT /api/settings) ---------------- */

/**
 * `/api/settings` 的公开设置字段：`server/src/services/settings.ts` 的
 * `AppSettings` 去掉已停用的 `workerConcurrency` 与只写的 `webhookSecret`。
 * 字段集合与顺序对应 `publicSettings()`。
 */
export interface WirePublicSettings {
  timezone: string;
  downloadsDir: string;
  mediaDir: string;
  mediaIdentityLabel: string | null;
  schedulerIntervalSeconds: number;
  maxTaskAttempts: number;
  autoArchive: boolean;
  minDownloadSizeMb: number;
  preferSmallerSameResolution: boolean;
  allowLanAccess: boolean;
  networkProxyEnabled: boolean;
  networkProxyHost: string;
  networkProxyPort: number | null;
  networkProxyProtocol: 'socks5' | 'http';
  qqBotEnabled: boolean;
  qqBotProvider: 'official';
  /** Non-secret mirror of `qq_credentials.app_id` for display/diagnostics. */
  qqBotAppId: string;
  qqBotGroupAllowlist: string[];
  qqDefaultSourceId: number | null;
  qqDefaultQuality: '2160p' | '1080p' | '720p' | '480p';
  qqNotifyEnabled: boolean;
  qqRateLimitPerUserPerMinute: number;
  qqRateLimitPerGroupPerMinute: number;
  qqLlmEnabled: boolean;
  qqLlmBaseUrl: string;
  qqLlmModel: string;
  qqLlmTimeoutMs: number;
  qqDevEnabled: boolean;
  qqDevGroupAllowlist: string[];
  qqDevOwnerOpenIds: string[];
  qqDevAutoMergeEnabled: boolean;
  qqDevPhaseCEnabled: boolean;
  qqDevMaxRuntimeMinutes: number;
  qqDevDailyLimit: number;
  qqDevHourlyPerGroup: number;
  qqDevClarifyTimeoutMinutes: number;
  qqDevMaxClarifyRounds: number;
  botQueryEnabled: boolean;
  /** Bot username without the leading `@`. */
  botQueryUsername: string;
  botQueryTimeoutMs: number;
  botQueryCacheTtlSeconds: number;
  botQueryMaxPages: number;
  qqWatchBotFallbackEnabled: boolean;
  qqBotFallbackQueueEnabled: boolean;
  opsWatchdogEnabled: boolean;
  opsWatchdogAutoFixEnabled: boolean;
  opsWatchdogIntervalSeconds: number;
  opsWatchdogSettleMinutes: number;
  opsWatchdogDailyJobLimit: number;
  opsWatchdogProbeUrl: string;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookEvents: string;
}

/** JSON keys of `publicSettings()` / the public settings shape, in declaration order. */
export const WIRE_PUBLIC_SETTINGS_KEYS = [
  'timezone',
  'downloadsDir',
  'mediaDir',
  'mediaIdentityLabel',
  'schedulerIntervalSeconds',
  'maxTaskAttempts',
  'autoArchive',
  'minDownloadSizeMb',
  'preferSmallerSameResolution',
  'allowLanAccess',
  'networkProxyEnabled',
  'networkProxyHost',
  'networkProxyPort',
  'networkProxyProtocol',
  'qqBotEnabled',
  'qqBotProvider',
  'qqBotAppId',
  'qqBotGroupAllowlist',
  'qqDefaultSourceId',
  'qqDefaultQuality',
  'qqNotifyEnabled',
  'qqRateLimitPerUserPerMinute',
  'qqRateLimitPerGroupPerMinute',
  'qqLlmEnabled',
  'qqLlmBaseUrl',
  'qqLlmModel',
  'qqLlmTimeoutMs',
  'qqDevEnabled',
  'qqDevGroupAllowlist',
  'qqDevOwnerOpenIds',
  'qqDevAutoMergeEnabled',
  'qqDevPhaseCEnabled',
  'qqDevMaxRuntimeMinutes',
  'qqDevDailyLimit',
  'qqDevHourlyPerGroup',
  'qqDevClarifyTimeoutMinutes',
  'qqDevMaxClarifyRounds',
  'botQueryEnabled',
  'botQueryUsername',
  'botQueryTimeoutMs',
  'botQueryCacheTtlSeconds',
  'botQueryMaxPages',
  'qqWatchBotFallbackEnabled',
  'qqBotFallbackQueueEnabled',
  'opsWatchdogEnabled',
  'opsWatchdogAutoFixEnabled',
  'opsWatchdogIntervalSeconds',
  'opsWatchdogSettleMinutes',
  'opsWatchdogDailyJobLimit',
  'opsWatchdogProbeUrl',
  'webhookEnabled',
  'webhookUrl',
  'webhookEvents',
] as const satisfies readonly (keyof WirePublicSettings)[];

/** One storage root's diagnosis (`probeStorage` / `StorageDiagnosis`). */
export interface WireStorageDiagnosis {
  path: string;
  kind: 'downloads' | 'media';
  ok: boolean;
  writable: boolean;
  readable: boolean;
  identityLabel: string | null;
  identityMatches: boolean;
  freeBytes: number | null;
  reason: string | null;
  checkedAt: string;
}

/** JSON keys of one storage diagnosis, in declaration order. */
export const WIRE_STORAGE_DIAGNOSIS_KEYS = [
  'path',
  'kind',
  'ok',
  'writable',
  'readable',
  'identityLabel',
  'identityMatches',
  'freeBytes',
  'reason',
  'checkedAt',
] as const satisfies readonly (keyof WireStorageDiagnosis)[];

/** `storage` of `/api/settings`: both configured storage roots. */
export interface WireSettingsStorage {
  downloads: WireStorageDiagnosis;
  media: WireStorageDiagnosis;
}

/** JSON keys of the settings `storage` object. */
export const WIRE_SETTINGS_STORAGE_KEYS = [
  'downloads',
  'media',
] as const satisfies readonly (keyof WireSettingsStorage)[];

/** `GET/PUT /api/settings` response: public fields plus the secret-derived flag and storage. */
export interface WireSettingsResponse extends WirePublicSettings {
  webhookSecretSet: boolean;
  storage: WireSettingsStorage;
}

/** JSON keys of the `/api/settings` response, in declaration order. */
export const WIRE_SETTINGS_RESPONSE_KEYS = [
  ...WIRE_PUBLIC_SETTINGS_KEYS,
  'webhookSecretSet',
  'storage',
] as const satisfies readonly (keyof WireSettingsResponse)[];

/* ---------------- QQ status payloads ---------------- */

/** Arming state of the QQ modules (`services/qq/runtime.ts` `QqRuntimeModules`). */
export interface WireQqModules {
  workflow: boolean;
  progress: boolean;
}

/** Final-reply delivery backlog (counts only, never message text). */
export interface WireQqDelivery {
  pending: number;
  sending: number;
  failed: number;
  sent: number;
  skipped: number;
  oldestPendingAt: string | null;
}

/**
 * `status` half of `GET /api/qq/status`: the runtime flags plus the transport's
 * connection facts. `realNetworkVerified` is a literal `false` — real platform
 * access is verified on the NAS, never claimed by the API.
 */
export interface WireQqStatus {
  enabled: boolean;
  provider: string;
  state: string;
  running: boolean;
  startedAt: string | null;
  connectedAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
  appIdMasked: string | null;
  realNetworkVerified: false;
  note: string;
}

/** `config` half of `GET /api/qq/status` (no plaintext secret, ever). */
export interface WireQqConfig {
  appIdMasked: string | null;
  appSecretMasked: string | null;
  appSecretConfigured: boolean;
  allowlist: string[];
  defaultSourceId: number | null;
  defaultQuality: string;
  notifyEnabled: boolean;
  rateLimitPerUserPerMinute: number;
  rateLimitPerGroupPerMinute: number;
  provider: string;
  credentialsUpdatedAt: string | null;
  llmEnabled: boolean;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: number;
  llmApiKeyConfigured: boolean;
  llmApiKeyMasked: string | null;
}

/** One QQ group row (`GET /api/qq/status`, `GET /api/qq/groups`). */
export interface WireQqGroup {
  groupOpenId: string;
  title: string | null;
  allowed: boolean;
  defaultSourceId: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** `GET /api/qq/status`. */
export interface WireQqStatusPayload {
  status: WireQqStatus;
  config: WireQqConfig;
  groups: WireQqGroup[];
  modules: WireQqModules;
  groupCount: number;
  delivery: WireQqDelivery;
  checkedAt: string;
}

/** Dev job states as they appear on the wire (derived from `DEV_JOB_STATES`). */
export type WireDevJobStatus = DevJobState;

/** Structured brief of a dev job (`dev_jobs.brief_json` after parsing). */
export interface WireDevBrief {
  /** 目标 */
  goal: string;
  /** 现状 */
  current: string;
  /** 期望行为 */
  expected: string;
  /** 验收标准 */
  acceptance: string;
  /** 范围外 */
  outOfScope: string;
  /** 风险 */
  risk: string;
}

/** One clarification question of a dev job (`dev_job_questions` row). */
export interface WireDevJobQuestion {
  sortOrder: number;
  question: string;
  answer: string | null;
  answeredAt: string | null;
}

/** One dev-job timeline entry (`dev_job_events` row). */
export interface WireDevJobEvent {
  id: number;
  jobId: number;
  kind: string;
  message: string;
  data: unknown;
  createdAt: string;
}

/** One dev job (`dev_jobs` row) as `dev/jobs.ts` `mapRow` exposes it. */
export interface WireDevJob {
  id: number;
  groupOpenId: string;
  requesterOpenId: string;
  requesterRole: string;
  sourceMessageId: string;
  commandId: number | null;
  title: string;
  requestText: string;
  brief: WireDevBrief | null;
  risk: string | null;
  status: WireDevJobStatus;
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

/** One QQ audit reply (`qq_replies` row) as `routes/qq.ts` `replyDto` exposes it. */
export interface WireQqReply {
  id: number;
  commandId: number;
  msgSeq: number;
  kind: string;
  text: string;
  ok: boolean;
  error: string | null;
  sentAt: string;
}

/** Parsed intent audit object rebuilt from the `intent_*` columns. */
export type WireQqIntent = {
  kind: string;
  dramaTitle: string | null;
  choiceIndex: number | null;
  reason: string | null;
  source: string | null;
  model: string | null;
  latencyMs: number | null;
  error: string | null;
};

/** Final-reply delivery state of a QQ command (ADR-0002). */
export interface WireQqFinalReply {
  sent: boolean;
  state: string;
  attempts: number;
  error: string | null;
  at: string | null;
}

/**
 * QQ command states as they appear on the wire (derived from
 * `QQ_COMMAND_STATES`).
 *
 * The column is TEXT and rows written by an older build (or by a branch that
 * never landed) may carry a value this taxonomy does not list. `routes/qq.ts`
 * therefore narrows on serialize: `state` is always a legal
 * `WireQqCommandState` (unknown values fall back to `received`), and the stored
 * token is kept verbatim in `rawState` so nothing is lost and the log can still
 * say 未识别状态.
 */
export type WireQqCommandState = QqCommandState;

/** One QQ command audit row as `routes/qq.ts` `commandDto` exposes it. */
export interface WireQqCommand {
  id: number;
  commandId: number;
  provider: string;
  groupOpenId: string;
  groupName: string | null;
  messageId: string;
  memberOpenId: string | null;
  memberName: null;
  memberRole: string | null;
  rawText: string;
  command: string | null;
  args: Record<string, unknown>;
  /** Always a legal state (unknown stored values fall back to `received`). */
  state: WireQqCommandState;
  /** The stored token verbatim; differs from `state` only for unrecognised rows. */
  rawState: string;
  result: string | null;
  dramaId: number | null;
  subscriptionId: number | null;
  taskIds: number[];
  error: string | null;
  replyCount: number;
  intentSource: string | null;
  intent: WireQqIntent | null;
  finalReply: WireQqFinalReply;
  replies: WireQqReply[];
  createdAt: string;
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* ops watchdog (docs/implementation/ops-watchdog-plan.md §7)         */
/* ------------------------------------------------------------------ */

/** Incident states as they appear on the wire (mirrors `WATCHDOG_INCIDENT_STATUSES`). */
export const WIRE_WATCHDOG_INCIDENT_STATUSES = [
  'open',
  'fix_queued',
  'fixing',
  'observing',
  'resolved',
  'escalated',
] as const;

export type WireWatchdogIncidentStatus = (typeof WIRE_WATCHDOG_INCIDENT_STATUSES)[number];

/** One `ops_incidents` row as `routes/watchdog.ts` `wireIncident` exposes it. */
export interface WireWatchdogIncident {
  id: number;
  fingerprint: string;
  dedupeGroup: string;
  kind: string;
  severity: 'P0' | 'P1';
  title: string;
  detail: string;
  /** Store-side evidence; already sanitised before it was persisted. */
  evidence: unknown;
  status: WireWatchdogIncidentStatus;
  autoFixable: boolean;
  occurrences: number;
  consecutiveSeen: number;
  absentScans: number;
  reopenCount: number;
  devJobId: number | null;
  fixAttempts: number;
  lastFixAt: string | null;
  settleUntil: string | null;
  mutedUntil: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One `ops_incident_events` row as the watchdog API exposes it. */
export interface WireWatchdogIncidentEvent {
  id: number;
  incidentId: number;
  kind: string;
  message: string;
  data: unknown;
  createdAt: string;
}

/** `GET /api/watchdog/summary` — page header, counters and auto-fix budget. */
export interface WireWatchdogSummary {
  enabled: boolean;
  autoFixEnabled: boolean;
  /** `qqDevEnabled`: the dev worker's own execution gate. */
  devEnabled: boolean;
  intervalSeconds: number;
  settleMinutes: number;
  dailyJobLimit: number;
  lastScanAt: string | null;
  lastScanOk: boolean;
  lastError: string | null;
  counts: {
    open: number;
    fixQueued: number;
    fixing: number;
    observing: number;
    escalated: number;
    resolvedToday: number;
  };
  autoFix: { usedToday: number; dailyLimit: number; cooldownUntil: string | null };
  probe: { configured: boolean; lastOk: boolean | null };
}

/** JSON keys of `mapRow` (`dev/jobs.ts`), in declaration order. */
export const WIRE_DEV_JOB_KEYS = [
  'id',
  'groupOpenId',
  'requesterOpenId',
  'requesterRole',
  'sourceMessageId',
  'commandId',
  'title',
  'requestText',
  'brief',
  'risk',
  'status',
  'clarifyRound',
  'clarifyExpiresAt',
  'branch',
  'worktreePath',
  'baseSha',
  'headSha',
  'prevMainSha',
  'mergeSha',
  'opencodeSessionId',
  'opencodePid',
  'attempt',
  'leaseOwner',
  'leaseExpiresAt',
  'heartbeatAt',
  'deadlineAt',
  'verifyLevel',
  'logPath',
  'error',
  'createdAt',
  'updatedAt',
  'finishedAt',
] as const satisfies readonly (keyof WireDevJob)[];

/** JSON keys of a dev job question, in declaration order. */
export const WIRE_DEV_JOB_QUESTION_KEYS = [
  'sortOrder',
  'question',
  'answer',
  'answeredAt',
] as const satisfies readonly (keyof WireDevJobQuestion)[];

/** JSON keys of a dev job event, in declaration order. */
export const WIRE_DEV_JOB_EVENT_KEYS = [
  'id',
  'jobId',
  'kind',
  'message',
  'data',
  'createdAt',
] as const satisfies readonly (keyof WireDevJobEvent)[];

/** JSON keys of `commandDto` (`routes/qq.ts`), in declaration order. */
export const WIRE_QQ_COMMAND_KEYS = [
  'id',
  'commandId',
  'provider',
  'groupOpenId',
  'groupName',
  'messageId',
  'memberOpenId',
  'memberName',
  'memberRole',
  'rawText',
  'command',
  'args',
  'state',
  'rawState',
  'result',
  'dramaId',
  'subscriptionId',
  'taskIds',
  'error',
  'replyCount',
  'intentSource',
  'intent',
  'finalReply',
  'replies',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof WireQqCommand)[];

/* ---------------- QQ status payload key lists ---------------- */

/** JSON keys of `routes/qq.ts` `statusPayload().status`. */
export const WIRE_QQ_STATUS_KEYS = [
  'enabled',
  'provider',
  'state',
  'running',
  'startedAt',
  'connectedAt',
  'lastEventAt',
  'lastError',
  'appIdMasked',
  'realNetworkVerified',
  'note',
] as const satisfies readonly (keyof WireQqStatus)[];

/** JSON keys of `routes/qq.ts` `configDto`. */
export const WIRE_QQ_CONFIG_KEYS = [
  'appIdMasked',
  'appSecretMasked',
  'appSecretConfigured',
  'allowlist',
  'defaultSourceId',
  'defaultQuality',
  'notifyEnabled',
  'rateLimitPerUserPerMinute',
  'rateLimitPerGroupPerMinute',
  'provider',
  'credentialsUpdatedAt',
  'llmEnabled',
  'llmBaseUrl',
  'llmModel',
  'llmTimeoutMs',
  'llmApiKeyConfigured',
  'llmApiKeyMasked',
] as const satisfies readonly (keyof WireQqConfig)[];

/** JSON keys of `routes/qq.ts` `groupDto`. */
export const WIRE_QQ_GROUP_KEYS = [
  'groupOpenId',
  'title',
  'allowed',
  'defaultSourceId',
  'firstSeenAt',
  'lastSeenAt',
] as const satisfies readonly (keyof WireQqGroup)[];

/** JSON keys of `GET /api/qq/status`. */
export const WIRE_QQ_STATUS_PAYLOAD_KEYS = [
  'status',
  'config',
  'groups',
  'modules',
  'groupCount',
  'delivery',
  'checkedAt',
] as const satisfies readonly (keyof WireQqStatusPayload)[];

/* ---------------- catalog / library / tasks key lists ---------------- */

/** JSON keys of `catalog.ts` `candidateDto` (every endpoint returning one). */
export const WIRE_CANDIDATE_KEYS = [
  'id',
  'dramaId',
  'subscriptionId',
  'sourceId',
  'messageKey',
  'messageLink',
  'rawText',
  'attachmentKey',
  'attachmentName',
  'quality',
  'sizeBytes',
  'verdict',
  'reason',
  'reviewState',
  'season',
  'episode',
  'seasonNumber',
  'episodeNumber',
  'airDate',
  'part',
  'parsed',
  'firstSeenAt',
  'updatedAt',
] as const satisfies readonly (keyof WireCandidate)[];

/** JSON keys of `catalog.ts` `toSubscriptionDto`, in declaration order. */
export const WIRE_SUBSCRIPTION_KEYS = [
  'id',
  'dramaId',
  'sourceId',
  'include',
  'exclude',
  'qualityPref',
  'startEpisode',
  'scheduleIntervalSeconds',
  'timezone',
  'enabled',
  'ruleVersion',
  'lastScanAt',
  'nextRunAt',
  'missing',
  'backfillDone',
  'backfillPages',
  'initialCatchupRemaining',
  'allowSmallFiles',
  'createdAt',
  'updatedAt',
] as const satisfies readonly (keyof WireSubscription)[];

/** JSON keys of `routes/library.ts` `mediaFileDto`, in declaration order. */
export const WIRE_MEDIA_FILE_KEYS = [
  'id',
  'dramaId',
  'episodeId',
  'taskId',
  'quality',
  'path',
  'absolutePath',
  'sizeBytes',
  'sha256',
  'verifyState',
  'mergedAt',
  'mergedSegmentCount',
  'archivedAt',
] as const satisfies readonly (keyof WireMediaFile)[];

/** JSON keys of a library episode bucket. */
export const WIRE_LIBRARY_EPISODE_KEYS = [
  'episodeNumber',
  'title',
  'airDate',
  'part',
  'mediaFiles',
] as const satisfies readonly (keyof WireLibraryEpisode)[];

/** JSON keys of a library group (`GET /api/library`, `.../dramas/:id`). */
export const WIRE_LIBRARY_GROUP_KEYS = [
  'dramaId',
  'title',
  'seasons',
] as const satisfies readonly (keyof WireLibraryGroup)[];

/** JSON keys of `GET /api/library/problems` rows, in declaration order. */
export const WIRE_MEDIA_PROBLEM_KEYS = [
  'mediaFileId',
  'dramaId',
  'dramaTitle',
  'season',
  'episode',
  'airDate',
  'part',
  'quality',
  'sizeBytes',
  'relativePath',
  'verifyState',
  'outcome',
  'archivedAt',
] as const satisfies readonly (keyof WireMediaProblem)[];

/** JSON keys of `POST /api/library/verify`. */
export const WIRE_INVENTORY_SCAN_RESULT_KEYS = [
  'checked',
  'ok',
  'missing',
  'sizeMismatch',
  'hashMismatch',
  'restored',
  'scannedAt',
  'limit',
  'offset',
  'hash',
  'samples',
] as const satisfies readonly (keyof WireInventoryScanResult)[];

/** JSON keys of `sources.ts` `toDto`. */
export const WIRE_SOURCE_KEYS = [
  'id',
  'channelKey',
  'title',
  'username',
  'health',
  'lastScanAt',
  'lastError',
  'cursor',
  'createdAt',
] as const satisfies readonly (keyof WireSource)[];

/** JSON keys of a task list/detail row (`taskToDto` + joins). */
export const WIRE_TASK_ITEM_KEYS = [
  ...WIRE_TASK_KEYS,
  'dramaTitle',
  'source',
] as const satisfies readonly (keyof WireTaskListItem)[];

/** JSON keys of `GET /api/tasks`. */
export const WIRE_TASK_PAGE_KEYS = [
  'tasks',
  'total',
  'counts',
] as const satisfies readonly (keyof WireTaskPage)[];

/** JSON keys of `GET /api/tasks/:id`. */
export const WIRE_TASK_DETAIL_KEYS = [
  'task',
  'attempts',
  'candidate',
  'episode',
  'mediaFile',
] as const satisfies readonly (keyof WireTaskDetail)[];

/** JSON keys of the task detail's `episode` projection. */
export const WIRE_TASK_DETAIL_EPISODE_KEYS = [
  'id',
  'dramaId',
  'season',
  'episode',
  'title',
] as const satisfies readonly (keyof WireTaskDetailEpisode)[];

/** JSON keys of `GET /api/home/summary`. */
export const WIRE_HOME_SUMMARY_KEYS = [
  'tracking',
  'completedToday',
  'downloading',
  'needsAttention',
  'storage',
  'telegram',
  'sources',
  'missingTotal',
] as const satisfies readonly (keyof WireHomeSummary)[];

/** JSON keys of one size-blocked resource. */
export const WIRE_SIZE_BLOCKED_KEYS = [
  'candidateId',
  'mediaType',
  'season',
  'episode',
  'airDate',
  'part',
  'sizeBytes',
  'minSizeBytes',
  'quality',
  'fileName',
  'messageLink',
] as const satisfies readonly (keyof WireSizeBlockedResource)[];

/*
 * Compile-time completeness guards.
 *
 * Each `*KeyGaps` is the set of interface fields the matching key list does not
 * name, so a registered shape is complete exactly when its gaps are `never`.
 * `AssertNoGaps` *constrains its type argument to `never`*: the moment a gap
 * appears (a field added to the interface, or an entry removed from the key
 * list) the alias below fails to instantiate and `tsc` reports an error right
 * here — in this file, not only in the contract test.
 *
 * The previous form (`const _x: XKeyGaps[] = []`) did not do that: an empty
 * array literal is assignable to any element type, including a non-`never` gap
 * union, so the guard only held because `server/test/93-wire-contract.test.ts`
 * independently compared the key sets.
 *
 * The assertions are `void (0 as unknown as AssertNoGaps<…>)` statements rather
 * than `type _x = AssertNoGaps<…>` aliases: an alias would be an unused local
 * type once `noUnusedLocals` is on (TS6196), while a statement keeps the type
 * check and emits a runtime no-op.
 */
type AssertNoGaps<G extends never> = G;

type TaskKeyGaps = Exclude<keyof WireTask, (typeof WIRE_TASK_KEYS)[number]>;
type TaskAttemptKeyGaps = Exclude<keyof WireTaskAttempt, (typeof WIRE_TASK_ATTEMPT_KEYS)[number]>;
type DramaKeyGaps = Exclude<keyof WireDrama, (typeof WIRE_DRAMA_KEYS)[number]>;
type CoverageKeyGaps = Exclude<keyof WireCoverage, (typeof WIRE_COVERAGE_KEYS)[number]>;
type DevJobKeyGaps = Exclude<keyof WireDevJob, (typeof WIRE_DEV_JOB_KEYS)[number]>;
type DevJobQuestionKeyGaps = Exclude<
  keyof WireDevJobQuestion,
  (typeof WIRE_DEV_JOB_QUESTION_KEYS)[number]
>;
type DevJobEventKeyGaps = Exclude<
  keyof WireDevJobEvent,
  (typeof WIRE_DEV_JOB_EVENT_KEYS)[number]
>;
type QqCommandKeyGaps = Exclude<keyof WireQqCommand, (typeof WIRE_QQ_COMMAND_KEYS)[number]>;
type CandidateKeyGaps = Exclude<keyof WireCandidate, (typeof WIRE_CANDIDATE_KEYS)[number]>;
type QqStatusKeyGaps = Exclude<keyof WireQqStatus, (typeof WIRE_QQ_STATUS_KEYS)[number]>;
type QqConfigKeyGaps = Exclude<keyof WireQqConfig, (typeof WIRE_QQ_CONFIG_KEYS)[number]>;
type QqGroupKeyGaps = Exclude<keyof WireQqGroup, (typeof WIRE_QQ_GROUP_KEYS)[number]>;
type QqStatusPayloadKeyGaps = Exclude<
  keyof WireQqStatusPayload,
  (typeof WIRE_QQ_STATUS_PAYLOAD_KEYS)[number]
>;
type SubscriptionKeyGaps = Exclude<
  keyof WireSubscription,
  (typeof WIRE_SUBSCRIPTION_KEYS)[number]
>;
type MediaFileKeyGaps = Exclude<keyof WireMediaFile, (typeof WIRE_MEDIA_FILE_KEYS)[number]>;
type LibraryEpisodeKeyGaps = Exclude<
  keyof WireLibraryEpisode,
  (typeof WIRE_LIBRARY_EPISODE_KEYS)[number]
>;
type LibraryGroupKeyGaps = Exclude<keyof WireLibraryGroup, (typeof WIRE_LIBRARY_GROUP_KEYS)[number]>;
type MediaProblemKeyGaps = Exclude<keyof WireMediaProblem, (typeof WIRE_MEDIA_PROBLEM_KEYS)[number]>;
type InventoryScanResultKeyGaps = Exclude<
  keyof WireInventoryScanResult,
  (typeof WIRE_INVENTORY_SCAN_RESULT_KEYS)[number]
>;
type SourceKeyGaps = Exclude<keyof WireSource, (typeof WIRE_SOURCE_KEYS)[number]>;
type TaskItemKeyGaps = Exclude<keyof WireTaskListItem, (typeof WIRE_TASK_ITEM_KEYS)[number]>;
type TaskPageKeyGaps = Exclude<keyof WireTaskPage, (typeof WIRE_TASK_PAGE_KEYS)[number]>;
type TaskDetailKeyGaps = Exclude<keyof WireTaskDetail, (typeof WIRE_TASK_DETAIL_KEYS)[number]>;
type TaskDetailEpisodeKeyGaps = Exclude<
  keyof WireTaskDetailEpisode,
  (typeof WIRE_TASK_DETAIL_EPISODE_KEYS)[number]
>;
type HomeSummaryKeyGaps = Exclude<keyof WireHomeSummary, (typeof WIRE_HOME_SUMMARY_KEYS)[number]>;
type SizeBlockedKeyGaps = Exclude<
  keyof WireSizeBlockedResource,
  (typeof WIRE_SIZE_BLOCKED_KEYS)[number]
>;
type PublicSettingsKeyGaps = Exclude<
  keyof WirePublicSettings,
  (typeof WIRE_PUBLIC_SETTINGS_KEYS)[number]
>;
type SettingsResponseKeyGaps = Exclude<
  keyof WireSettingsResponse,
  (typeof WIRE_SETTINGS_RESPONSE_KEYS)[number]
>;
type SettingsStorageKeyGaps = Exclude<
  keyof WireSettingsStorage,
  (typeof WIRE_SETTINGS_STORAGE_KEYS)[number]
>;
type StorageDiagnosisKeyGaps = Exclude<
  keyof WireStorageDiagnosis,
  (typeof WIRE_STORAGE_DIAGNOSIS_KEYS)[number]
>;
void (0 as unknown as AssertNoGaps<TaskKeyGaps>);
void (0 as unknown as AssertNoGaps<TaskAttemptKeyGaps>);
void (0 as unknown as AssertNoGaps<DramaKeyGaps>);
void (0 as unknown as AssertNoGaps<CoverageKeyGaps>);
void (0 as unknown as AssertNoGaps<DevJobKeyGaps>);
void (0 as unknown as AssertNoGaps<DevJobQuestionKeyGaps>);
void (0 as unknown as AssertNoGaps<DevJobEventKeyGaps>);
void (0 as unknown as AssertNoGaps<QqCommandKeyGaps>);
void (0 as unknown as AssertNoGaps<QqStatusKeyGaps>);
void (0 as unknown as AssertNoGaps<QqConfigKeyGaps>);
void (0 as unknown as AssertNoGaps<QqGroupKeyGaps>);
void (0 as unknown as AssertNoGaps<QqStatusPayloadKeyGaps>);
void (0 as unknown as AssertNoGaps<CandidateKeyGaps>);
void (0 as unknown as AssertNoGaps<SubscriptionKeyGaps>);
void (0 as unknown as AssertNoGaps<MediaFileKeyGaps>);
void (0 as unknown as AssertNoGaps<LibraryEpisodeKeyGaps>);
void (0 as unknown as AssertNoGaps<LibraryGroupKeyGaps>);
void (0 as unknown as AssertNoGaps<MediaProblemKeyGaps>);
void (0 as unknown as AssertNoGaps<InventoryScanResultKeyGaps>);
void (0 as unknown as AssertNoGaps<SourceKeyGaps>);
void (0 as unknown as AssertNoGaps<TaskItemKeyGaps>);
void (0 as unknown as AssertNoGaps<TaskPageKeyGaps>);
void (0 as unknown as AssertNoGaps<TaskDetailKeyGaps>);
void (0 as unknown as AssertNoGaps<TaskDetailEpisodeKeyGaps>);
void (0 as unknown as AssertNoGaps<HomeSummaryKeyGaps>);
void (0 as unknown as AssertNoGaps<SizeBlockedKeyGaps>);
void (0 as unknown as AssertNoGaps<PublicSettingsKeyGaps>);
void (0 as unknown as AssertNoGaps<SettingsResponseKeyGaps>);
void (0 as unknown as AssertNoGaps<SettingsStorageKeyGaps>);
void (0 as unknown as AssertNoGaps<StorageDiagnosisKeyGaps>);
