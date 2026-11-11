/**
 * Wire contract shared by the server DTO builders and the web API client.
 *
 * This file is deliberately dependency-free (no imports, no runtime helpers): it
 * is loaded by Node 24 strip-only TS from `server/**` tests and bundled/typechecked
 * with the web tree, so both sides read the *same* declarations instead of
 * restating them. Types and frozen key lists only — behaviour stays in
 * `server/src/services/task-queue.ts` (`taskToDto` / `attemptToDto`).
 *
 * `WIRE_TASK_KEYS` / `WIRE_TASK_ATTEMPT_KEYS` mirror the JSON emitted by those
 * builders; `server/test/93-wire-contract.test.ts` fails when they drift.
 *
 * The catalog and coverage shapes follow the same rule: the server builder
 * (`catalog.ts` `toDramaDto`, `coverage.ts` `computeCoverage`) names them as its
 * return type, and the web tree re-uses them instead of restating the fields.
 */

/** Task states as they appear on the wire (mirrors `TASK_STATES`). */
export type WireTaskState =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'archiving'
  | 'waiting_network'
  | 'waiting_storage'
  | 'waiting_auth'
  | 'retry_scheduled'
  | 'failed'
  | 'cancelled'
  | 'needs_review'
  | 'awaiting_manual'
  | 'completed';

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

/*
 * Compile-time completeness guards: a field added to the interface without the
 * key list (or a key that is not a field) stops `tsc`.
 */
type TaskKeyGaps = Exclude<keyof WireTask, (typeof WIRE_TASK_KEYS)[number]>;
type TaskAttemptKeyGaps = Exclude<keyof WireTaskAttempt, (typeof WIRE_TASK_ATTEMPT_KEYS)[number]>;
type DramaKeyGaps = Exclude<keyof WireDrama, (typeof WIRE_DRAMA_KEYS)[number]>;
type CoverageKeyGaps = Exclude<keyof WireCoverage, (typeof WIRE_COVERAGE_KEYS)[number]>;
const _taskKeyGaps: TaskKeyGaps[] = [];
const _taskAttemptKeyGaps: TaskAttemptKeyGaps[] = [];
const _dramaKeyGaps: DramaKeyGaps[] = [];
const _coverageKeyGaps: CoverageKeyGaps[] = [];
void _taskKeyGaps;
void _taskAttemptKeyGaps;
void _dramaKeyGaps;
void _coverageKeyGaps;
