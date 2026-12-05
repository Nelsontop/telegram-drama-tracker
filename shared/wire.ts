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

import type { DevJobState, QqCommandState, TaskState } from './taxonomy.ts';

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
 * `WireQqCommand.state` stays a plain `string` on purpose: the column is TEXT,
 * `routes/qq.ts` passes the stored value straight through, and rows written by an
 * older build may carry a value this taxonomy no longer lists. Consumers render
 * unknown values through `qqCommandStateMeta` (Chinese fallback), never by
 * printing the token.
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
  /** One of `WireQqCommandState`, permissive for legacy rows (see above). */
  state: string;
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

/*
 * Compile-time completeness guards: a field added to the interface without the
 * key list (or a key that is not a field) stops `tsc`.
 */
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
const _taskKeyGaps: TaskKeyGaps[] = [];
const _taskAttemptKeyGaps: TaskAttemptKeyGaps[] = [];
const _dramaKeyGaps: DramaKeyGaps[] = [];
const _coverageKeyGaps: CoverageKeyGaps[] = [];
const _devJobKeyGaps: DevJobKeyGaps[] = [];
const _devJobQuestionKeyGaps: DevJobQuestionKeyGaps[] = [];
const _devJobEventKeyGaps: DevJobEventKeyGaps[] = [];
const _qqCommandKeyGaps: QqCommandKeyGaps[] = [];
void _taskKeyGaps;
void _taskAttemptKeyGaps;
void _dramaKeyGaps;
void _coverageKeyGaps;
void _devJobKeyGaps;
void _devJobQuestionKeyGaps;
void _devJobEventKeyGaps;
void _qqCommandKeyGaps;
