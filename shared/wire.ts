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

/*
 * Compile-time completeness guards: a field added to the interface without the
 * key list (or a key that is not a field) stops `tsc`.
 */
type TaskKeyGaps = Exclude<keyof WireTask, (typeof WIRE_TASK_KEYS)[number]>;
type TaskAttemptKeyGaps = Exclude<keyof WireTaskAttempt, (typeof WIRE_TASK_ATTEMPT_KEYS)[number]>;
const _taskKeyGaps: TaskKeyGaps[] = [];
const _taskAttemptKeyGaps: TaskAttemptKeyGaps[] = [];
void _taskKeyGaps;
void _taskAttemptKeyGaps;
