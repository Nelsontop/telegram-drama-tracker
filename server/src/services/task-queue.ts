import path from 'node:path';
import { rmSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { all, get, getDb, run, transaction } from '../db/index.ts';
import { publishEvent, recordEvent } from '../events.ts';
import { nowIso, pathExists, safeUnlink } from '../lib/util.ts';
import { findCandidate, isAutoCandidate, retireAutoCandidate, type CandidateRow } from './candidates.ts';
import { getSettings } from './settings.ts';
import { failArchiveOperation, listArchiveOperations } from './publication.ts';
import { isMaintenanceActive } from './maintenance.ts';
import type { WireTask, WireTaskAttempt } from '../../../shared/wire.ts';

export { isMaintenanceActive };
import {
  TASK_ACTIVE_STATES as TAXONOMY_ACTIVE_STATES,
  TASK_ATTENTION_STATES as TAXONOMY_ATTENTION_STATES,
  TASK_CANCELLABLE_STATES as TAXONOMY_CANCELLABLE_STATES,
  TASK_DELETABLE_STATES as TAXONOMY_DELETABLE_STATES,
  TASK_IN_FLIGHT_STATES as TAXONOMY_IN_FLIGHT_STATES,
  TASK_RETRYABLE_STATES as TAXONOMY_RETRYABLE_STATES,
  TASK_STATE_SORT_ORDER as TAXONOMY_TASK_STATE_SORT_ORDER,
  TASK_STATES as TAXONOMY_TASK_STATES,
  TASK_TERMINAL_STATES as TAXONOMY_TERMINAL_STATES,
  TASK_UNSTARTED_STATES as TAXONOMY_UNSTARTED_STATES,
  can as canTask,
  isTaskActive as taxonomyIsTaskActive,
  isTaskInFlight as taxonomyIsTaskInFlight,
  isTaskState as taxonomyIsTaskState,
  isTaskTerminal as taxonomyIsTaskTerminal,
  type TaskState as TaxonomyTaskState,
} from '../../../shared/taxonomy.ts';

/**
 * Persistent download task queue: state machine, idempotency keys, leases and
 * attempt history (contract §5 "任务状态机" / "表约定").
 *
 * All state writes are conditional on `generation`, which is bumped whenever a
 * worker/tick takes ownership. A stale worker that lost its lease can never
 * overwrite the state of the new owner.
 */

/**
 * The 13 download-task states. `shared/taxonomy.ts` owns the list and every
 * group/predicate below; this module re-exports them under the names the routes,
 * the workers and `server/test/91` already use.
 */
export const TASK_STATES = TAXONOMY_TASK_STATES;

export type TaskState = TaxonomyTaskState;

/* ------------------------------------------------- task-14 retry policies */

/**
 * Network/stream failures are expected for large Telegram Web downloads (the
 * page may stop producing bytes for tens of seconds). They no longer share the
 * `max_attempts` budget: they have their own limit (default 50). Restart/lease
 * recovery has its own limit too (default 10). Both are env-overridable so tests
 * (and operators) can tune them without a rebuild.
 */
export const DEFAULT_MAX_NETWORK_RETRIES = 50;
export const DEFAULT_MAX_RECOVERY_RETRIES = 10;

/* ------------------------------------------------------------ staging layout */

/**
 * `<downloadsDir>/task-<id>` or its `attempt-<n>` child — the **only** place the
 * staging layout is spelled out.
 *
 * The worker writes into it (`download.processTaskInner`), the discard/retire
 * verbs remove it, and a route that removed a task used to rebuild the same
 * string by hand. Callers ask for the directory; nobody concatenates it.
 */
export function stagingDirOf(taskId: number, attempt?: number): string {
  const base = path.join(getSettings().downloadsDir, `task-${Math.trunc(taskId)}`);
  return attempt === undefined ? base : path.join(base, `attempt-${Math.trunc(attempt)}`);
}

/**
 * Best-effort: an operator may have mounted the volume read-only.
 *
 * This runs *inside* the caller's transaction (see `discardTask`), so a ROLLBACK
 * brings the `download_tasks` row back but not these bytes: the directory is gone
 * by the time the transaction unwinds. Deliberate, not an oversight — filesystem
 * work cannot join a SQLite transaction, so the footprint is removed either before
 * COMMIT (this) or after it (the old order, which left orphan directories behind
 * when the process died in between). The retry cost of this side: the task finds
 * no reusable staged attempt and downloads once more.
 */
function removeStagingDir(taskId: number): void {
  try {
    rmSync(stagingDirOf(taskId), { recursive: true, force: true });
  } catch {
    /* best effort: a read-only volume must never fail the caller */
  }
}

/** Reuse the caller's transaction when there is one (node:sqlite has no nesting). */
function atomically<T>(fn: () => T): T {
  return getDb().isTransaction ? fn() : transaction(fn);
}

function envLimit(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(max, Math.trunc(value));
}

export function maxNetworkRetries(): number {
  return envLimit('DOWNLOAD_MAX_NETWORK_RETRIES', DEFAULT_MAX_NETWORK_RETRIES, 100_000);
}

export function maxRecoveryRetries(): number {
  return envLimit('DOWNLOAD_MAX_RECOVERY_RETRIES', DEFAULT_MAX_RECOVERY_RETRIES, 10_000);
}

/* ------------------------------------------------- task status vocabulary */

/**
 * Capability classes of `TASK_STATES`, re-exported from `shared/taxonomy.ts`.
 *
 * The capability lists overlap, and `can(state, 'cancel'|'retry'|'delete')` is
 * the single entry for "may this happen to the row?" — the `isTaskXxx` wrappers
 * below are that one gate under the names routes, workers and the web task center
 * already import, so no caller has to restate a state list in place. The groups
 * that are not capabilities (active / terminal / attention) stay plain lists.
 */

/** States in which a task holds a lease and may be writing files. */
export const ACTIVE_TASK_STATES: readonly TaskState[] = TAXONOMY_ACTIVE_STATES;

/** Contract: users may only cancel queued/downloading/verifying tasks. */
export const CANCELLABLE_TASK_STATES: readonly TaskState[] = TAXONOMY_CANCELLABLE_STATES;

/** States a user may retry from (`needs_review` included: the UI resolves conflicts). */
export const RETRYABLE_TASK_STATES: readonly TaskState[] = TAXONOMY_RETRYABLE_STATES;

/**
 * States no worker moves again without an explicit user action: the row is
 * finished (`completed`), abandoned (`failed`/`cancelled`) or parked for a human
 * (`needs_review`/`awaiting_manual`).
 */
export const TERMINAL_TASK_STATES: readonly TaskState[] = TAXONOMY_TERMINAL_STATES;

/**
 * States whose row may be deleted (`DELETE /api/tasks/:id`). A live row is owned
 * by a worker (or waiting for one), so deleting it would orphan the run and its
 * staging bytes; deletion therefore requires exactly the terminal set — this is
 * the same list, not a second one.
 */
export const DELETABLE_TASK_STATES: readonly TaskState[] = TAXONOMY_DELETABLE_STATES;

/**
 * States the queue/worker side still considers "going on": the complement of
 * `TERMINAL_TASK_STATES`. This is the one vocabulary for "is something already
 * under way?" — the QQ live counts, the progress notifier, the resume guard and
 * every other read used to restate the same eight states.
 */
export const IN_FLIGHT_TASK_STATES: readonly TaskState[] = TAXONOMY_IN_FLIGHT_STATES;

/**
 * In-flight states that have not started yet (no worker holds a lease), i.e.
 * `IN_FLIGHT_TASK_STATES` minus `ACTIVE_TASK_STATES`. Cancelling an aired-boundary
 * violation is only legal here: a running download must never be yanked.
 */
export const UNSTARTED_TASK_STATES: readonly TaskState[] = TAXONOMY_UNSTARTED_STATES;

/**
 * States the dashboard lists under "needs attention" (`GET
 * /api/home/summary.needsAttention`). Declared once in the taxonomy, so the web
 * task center cannot grow a second opinion about which states need attention.
 */
export const ATTENTION_TASK_STATES: readonly TaskState[] = TAXONOMY_ATTENTION_STATES;

/** A worker currently holds the lease (or is writing files) for this state. */
export function isTaskActive(state: string): boolean {
  return taxonomyIsTaskActive(state);
}

/** No worker will touch this row again without an explicit user action. */
export function isTaskTerminal(state: string): boolean {
  return taxonomyIsTaskTerminal(state);
}

/** The queue/worker side still has work for this state (`!isTaskTerminal`). */
export function isTaskInFlight(state: string): boolean {
  return taxonomyIsTaskInFlight(state);
}

/** `cancelTask` accepts exactly these states. */
export function isTaskCancellable(state: string): boolean {
  return canTask(state, 'cancel');
}

/** `retryTask` accepts exactly these states. */
export function isTaskRetryable(state: string): boolean {
  return canTask(state, 'retry');
}

/** `DELETE /api/tasks/:id` accepts exactly these states. */
export function isTaskDeletable(state: string): boolean {
  return canTask(state, 'delete');
}

/**
 * `needs_review` reason codes that only mean "this download/archive attempt
 * failed": the staging bytes are gone or useless, so a fresh attempt is safe.
 * Every other review code (archive_conflict, publish_unsupported,
 * episode_missing, web_changed) needs a human or an adapter fix first.
 */
const SCAN_RETRYABLE_REVIEW_CODES: readonly string[] = ['media_invalid'];

/**
 * Terminal tasks the automatic scan may re-queue on its own (with the existing
 * backoff/retirement policy). Deliberately excludes `cancelled` (an explicit
 * user decision) and the non-media review codes.
 */
export function isScanRetryableTask(task: Pick<TaskRow, 'state' | 'error_code'>): boolean {
  if (task.state === 'failed') return true;
  if (task.state !== 'needs_review') return false;
  return task.error_code !== null && SCAN_RETRYABLE_REVIEW_CODES.includes(task.error_code);
}

/**
 * Terminal tasks an explicit user action (manual download / manual scan) may
 * revive in place: `failed`, `cancelled` and `needs_review(media_invalid)`.
 */
export function isRevivableTask(task: Pick<TaskRow, 'state' | 'error_code'>): boolean {
  return task.state === 'cancelled' || isScanRetryableTask(task);
}

export interface TaskRow {
  id: number;
  idempotency_key: string;
  kind: string;
  candidate_id: number | null;
  episode_id: number | null;
  drama_id: number | null;
  target_path: string;
  target_quality: string | null;
  /** Split-期 segment (migration 027); NULL/1 = single or legacy task. */
  segment_index: number | null;
  state: TaskState;
  priority: number;
  attempts: number;
  max_attempts: number;
  /** task-14: independent retry budgets (see migration 008). */
  network_retries: number;
  recovery_retries: number;
  hard_failures: number;
  /** Package 1: scheduler-driven rebuilds of a failed task (migration 010). */
  scheduler_rebuilds: number;
  /** task-23: archive-stage progress (see migration 009). */
  archive_phase: string | null;
  archive_progress_bytes: number;
  archive_total_bytes: number | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  generation: number;
  next_retry_at: string | null;
  progress_bytes: number;
  total_bytes: number | null;
  error_code: string | null;
  error_message: string | null;
  result_unknown: number;
  automated: number;
  created_at: string;
  updated_at: string;
}

/**
 * Wire shape of a download task. Declared once in `shared/wire.ts` so the web
 * client and the server builders cannot drift; kept under the historical name
 * for existing importers (`scheduler.ts`, `queueing.ts`).
 */
export type TaskDTO = WireTask;

export interface TaskAttemptRow {
  id: number;
  task_id: number;
  attempt_no: number;
  state: string;
  staged_path: string | null;
  bytes: number;
  total_bytes: number | null;
  sha256: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string;
  ended_at: string | null;
}

/** Wire shape of one download attempt; see `shared/wire.ts`. */
export type TaskAttemptDTO = WireTaskAttempt;

/** Type guard over `TASK_STATES` (forwarded to the taxonomy's single check). */
export function isTaskState(value: string): value is TaskState {
  return taxonomyIsTaskState(value);
}

export function taskToDto(row: TaskRow): WireTask {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    candidateId: row.candidate_id,
    episodeId: row.episode_id,
    dramaId: row.drama_id,
    targetPath: row.target_path,
    targetQuality: row.target_quality,
    segmentIndex: row.segment_index ?? null,
    state: row.state,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    networkRetries: row.network_retries ?? 0,
    recoveryRetries: row.recovery_retries ?? 0,
    hardFailures: row.hard_failures ?? 0,
    schedulerRebuilds: row.scheduler_rebuilds ?? 0,
    archivePhase: row.archive_phase ?? null,
    archiveProgressBytes: row.archive_progress_bytes ?? 0,
    archiveTotalBytes: row.archive_total_bytes ?? null,
    progressBytes: row.progress_bytes,
    totalBytes: row.total_bytes,
    speedBytesPerSec: taskSpeed(row.id, row.state),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    resultUnknown: row.result_unknown === 1,
    automated: row.automated === 1,
    nextRetryAt: row.next_retry_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function attemptToDto(row: TaskAttemptRow): WireTaskAttempt {
  return {
    id: row.id,
    attemptNo: row.attempt_no,
    state: row.state,
    stagedPath: row.staged_path,
    bytes: row.bytes,
    totalBytes: row.total_bytes,
    sha256: row.sha256,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export function getTaskRow(id: number): TaskRow | null {
  return get<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', id) ?? null;
}

export function getTaskByIdempotencyKey(key: string): TaskRow | null {
  return get<TaskRow>('SELECT * FROM download_tasks WHERE idempotency_key = ?', key) ?? null;
}

function taskFilter(filter: { state?: TaskState | null; kind?: string | null }): {
  where: string;
  params: (string | number)[];
} {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.state) {
    clauses.push('state = ?');
    params.push(filter.state);
  }
  if (filter.kind) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * 状态档位 SQL：由共享的 `TASK_STATE_SORT_ORDER` 生成，与前端剧内排序读同一份
 * 清单。未知 state 落进 ELSE，排在所有已知状态之后（与 `taskStateSortRank`
 * 返回 length 一致）。片段只含 taxonomy 的固定状态字面量，不含请求输入。
 */
const TASK_STATE_SORT_RANK_SQL = `CASE state ${TAXONOMY_TASK_STATE_SORT_ORDER.map(
  (state, rank) => `WHEN '${state}' THEN ${rank}`,
).join(' ')} ELSE ${TAXONOMY_TASK_STATE_SORT_ORDER.length} END`;

export function listTaskRows(filter: {
  state?: TaskState | null;
  kind?: string | null;
  limit?: number;
  offset?: number;
}): TaskRow[] {
  const { where, params } = taskFilter(filter);
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 1000);
  const offset = Math.min(Math.max(Math.trunc(filter.offset ?? 0), 0), 100000);
  // 状态优先（共享 TASK_STATE_SORT_ORDER 的 rank），同状态内 priority DESC，
  // 最后 id DESC 作为稳定 tie-break，set 不变时 offset 分页不重复不跳过。
  return all<TaskRow>(
    `SELECT * FROM download_tasks ${where} ORDER BY
       ${TASK_STATE_SORT_RANK_SQL},
       priority DESC, id DESC
     LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );
}

/** Total rows matching the list filter (ignores limit/offset). */
export function countTaskRows(filter: { state?: TaskState | null; kind?: string | null }): number {
  const { where, params } = taskFilter(filter);
  const row = get<{ n: number }>(`SELECT COUNT(*) AS n FROM download_tasks ${where}`, ...params);
  return Number(row?.n ?? 0);
}

/** Per-state row counts. `kind` narrows the set; the state filter is not applied. */
export function taskStateCounts(kind?: string | null): Record<string, number> {
  const rows = all<{ state: string; n: number }>(
    `SELECT state, COUNT(*) AS n FROM download_tasks ${kind ? 'WHERE kind = ?' : ''} GROUP BY state`,
    ...(kind ? [kind] : []),
  );
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.state] = Number(row.n);
  return counts;
}

export interface CreateTaskInput {
  idempotencyKey: string;
  kind?: string;
  candidateId?: number | null;
  episodeId?: number | null;
  dramaId?: number | null;
  targetPath: string;
  targetQuality?: string | null;
  /** Split-期 segment to persist (variety only; NULL/1 = single). */
  segmentIndex?: number | null;
  priority?: number;
  automated?: boolean;
  state?: TaskState;
  maxAttempts?: number;
  /**
   * Explicit user action (manual download): revive an existing terminal row
   * (`failed` / `cancelled` / `needs_review(media_invalid)`) in place instead of
   * answering `duplicate`. Default `false` keeps the historical idempotency
   * semantics so automatic callers never reset a live or terminal task.
   */
  reviveTerminal?: boolean;
}

export interface CreateTaskResult {
  task: TaskDTO;
  duplicate: boolean;
}

/**
 * Re-queue one terminal row for a fresh download (contract
 * failed-task-redownload §2.3). Mirrors `retryTask()`'s reset set and adds the
 * target/archive/lease resets a new resource needs; `automated` is preserved.
 * Conditional on state+generation so a race loses instead of overwriting.
 */
function reviveTerminalTask(task: TaskRow, input: CreateTaskInput): TaskRow | null {
  const candidateId = input.candidateId === undefined ? task.candidate_id : input.candidateId;
  const episodeId = input.episodeId === undefined ? task.episode_id : input.episodeId;
  const dramaId = input.dramaId === undefined ? task.drama_id : input.dramaId;
  const targetQuality = input.targetQuality === undefined ? task.target_quality : input.targetQuality;
  const segmentIndex = input.segmentIndex === undefined ? task.segment_index : input.segmentIndex;
  // A different candidate or target must not reuse bytes verified for the old
  // resource (`findReusableStagedAttempt`). Same target keeps the staging so an
  // archive-only retry does not re-download GBs.
  if (candidateId !== task.candidate_id || input.targetPath !== task.target_path) {
    removeStagingDir(task.id);
  }
  const result = run(
    `UPDATE download_tasks
        SET state = 'queued', attempts = attempts + 1, next_retry_at = NULL,
            progress_bytes = 0, total_bytes = NULL, result_unknown = 0,
            error_code = NULL, error_message = NULL,
            network_retries = 0, recovery_retries = 0, hard_failures = 0,
            scheduler_rebuilds = 0,
            archive_phase = NULL, archive_progress_bytes = 0, archive_total_bytes = NULL,
            lease_owner = NULL, lease_expires_at = NULL,
            candidate_id = ?, episode_id = ?, drama_id = ?, target_path = ?,
            target_quality = ?, segment_index = ?,
            generation = generation + 1, updated_at = ?
      WHERE id = ? AND state = ? AND generation = ?`,
    candidateId,
    episodeId,
    dramaId,
    input.targetPath,
    targetQuality,
    segmentIndex,
    nowIso(),
    task.id,
    task.state,
    task.generation,
  );
  if (result.changes !== 1) return null;
  const row = getTaskRow(task.id);
  recordEvent({
    category: 'task',
    refType: 'task',
    refId: task.id,
    message:
      `任务 #${task.id} 已重新排队（重新下载，原状态 ${task.state}` +
      `${task.error_code ? `/${task.error_code}` : ''}）`,
    data: {
      from: task.state,
      errorCode: task.error_code,
      candidateId,
      automated: task.automated === 1,
    },
  });
  return row;
}

export function createTask(input: CreateTaskInput): CreateTaskResult {
  const reviveTerminal = input.reviveTerminal === true;
  const existing = getTaskByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    if (reviveTerminal && isRevivableTask(existing)) {
      const revived = reviveTerminalTask(existing, input);
      if (revived) return { task: taskToDto(revived), duplicate: false };
      return { task: taskToDto(getTaskRow(existing.id) ?? existing), duplicate: true };
    }
    return { task: taskToDto(existing), duplicate: true };
  }
  // Cross-key guard: a manual and an automated task may use different
  // idempotency keys for the same target file. Never download a target twice
  // while an earlier live task still exists (VS05 scenario 2).
  if (reviveTerminal) {
    // A revival must be able to reach a terminal row for the same target; a live
    // row still wins, so a target is never downloaded twice.
    const sameTargetRows = all<TaskRow>(
      `SELECT * FROM download_tasks WHERE target_path = ? ORDER BY id ASC LIMIT 20`,
      input.targetPath,
    );
    const live = sameTargetRows.find((row) => !isRevivableTask(row));
    if (live) return { task: taskToDto(live), duplicate: true };
    const revivable = sameTargetRows[sameTargetRows.length - 1];
    if (revivable) {
      const revived = reviveTerminalTask(revivable, input);
      if (revived) return { task: taskToDto(revived), duplicate: false };
      return { task: taskToDto(getTaskRow(revivable.id) ?? revivable), duplicate: true };
    }
  } else {
    const sameTarget = get<TaskRow>(
      `SELECT * FROM download_tasks
       WHERE target_path = ? AND state NOT IN ('failed', 'cancelled')
       ORDER BY id ASC LIMIT 1`,
      input.targetPath,
    );
    if (sameTarget) return { task: taskToDto(sameTarget), duplicate: true };
  }
  const created = nowIso();
  const maxAttempts = input.maxAttempts ?? getSettings().maxTaskAttempts;
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, candidate_id, episode_id, drama_id, target_path, target_quality,
        segment_index, state, priority, attempts, max_attempts, generation, progress_bytes,
        result_unknown, automated, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, 0, ?, ?, ?)
     ON CONFLICT(idempotency_key) DO NOTHING`,
    input.idempotencyKey,
    input.kind ?? 'download',
    input.candidateId ?? null,
    input.episodeId ?? null,
    input.dramaId ?? null,
    input.targetPath,
    input.targetQuality ?? null,
    input.segmentIndex ?? null,
    input.state ?? 'queued',
    input.priority ?? 0,
    maxAttempts,
    input.automated ? 1 : 0,
    created,
    created,
  );
  const row = getTaskByIdempotencyKey(input.idempotencyKey);
  if (!row) throw new Error(`failed to persist task ${input.idempotencyKey}`);
  if (result.changes > 0) {
    recordEvent({
      category: 'task',
      refType: 'task',
      refId: row.id,
      message: `任务 #${row.id} 已创建（${input.automated ? '自动' : '手动'}，${input.targetPath}）`,
      data: { state: row.state, automated: row.automated === 1 },
    });
  }
  return { task: taskToDto(row), duplicate: result.changes === 0 };
}

export interface TaskPatch {
  state?: TaskState;
  errorCode?: string | null;
  errorMessage?: string | null;
  nextRetryAt?: string | null;
  progressBytes?: number;
  totalBytes?: number | null;
  resultUnknown?: boolean;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  /** task-14: independent retry budgets. */
  networkRetries?: number;
  recoveryRetries?: number;
  hardFailures?: number;
  /** Package 1: count of scheduler-driven rebuilds (migration 010). */
  schedulerRebuilds?: number;
  /** task-23: archive-stage progress. */
  archivePhase?: string | null;
  archiveProgressBytes?: number;
  archiveTotalBytes?: number | null;
  /**
   * Fencing for a takeover: bump `generation` inside the same conditional
   * UPDATE, so every write the previous owner still has queued fails the
   * `WHERE generation = ?` guard instead of resurrecting a state the new owner
   * already replaced (2026-12-05 incident: a stale attempt wrote `verifying`
   * back over a reclaim because the reclaim did not advance the generation).
   */
  bumpGeneration?: boolean;
}

/**
 * Conditional update: only the holder of the current generation may write.
 * Returns the new row, or null when the task moved on (cancel/new owner/...).
 */
export function transitionTask(
  task: TaskRow,
  patch: TaskPatch,
  options: { eventMessage?: string } = {},
): TaskRow | null {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.state !== undefined) {
    sets.push('state = ?');
    params.push(patch.state);
  }
  if (patch.errorCode !== undefined) {
    sets.push('error_code = ?');
    params.push(patch.errorCode);
  }
  if (patch.errorMessage !== undefined) {
    sets.push('error_message = ?');
    params.push(patch.errorMessage);
  }
  if (patch.nextRetryAt !== undefined) {
    sets.push('next_retry_at = ?');
    params.push(patch.nextRetryAt);
  }
  if (patch.progressBytes !== undefined) {
    sets.push('progress_bytes = ?');
    params.push(patch.progressBytes);
  }
  if (patch.totalBytes !== undefined) {
    sets.push('total_bytes = ?');
    params.push(patch.totalBytes);
  }
  if (patch.resultUnknown !== undefined) {
    sets.push('result_unknown = ?');
    params.push(patch.resultUnknown ? 1 : 0);
  }
  if (patch.leaseOwner !== undefined) {
    sets.push('lease_owner = ?');
    params.push(patch.leaseOwner);
  }
  if (patch.leaseExpiresAt !== undefined) {
    sets.push('lease_expires_at = ?');
    params.push(patch.leaseExpiresAt);
  }
  if (patch.networkRetries !== undefined) {
    sets.push('network_retries = ?');
    params.push(Math.max(0, Math.trunc(patch.networkRetries)));
  }
  if (patch.recoveryRetries !== undefined) {
    sets.push('recovery_retries = ?');
    params.push(Math.max(0, Math.trunc(patch.recoveryRetries)));
  }
  if (patch.hardFailures !== undefined) {
    sets.push('hard_failures = ?');
    params.push(Math.max(0, Math.trunc(patch.hardFailures)));
  }
  if (patch.schedulerRebuilds !== undefined) {
    sets.push('scheduler_rebuilds = ?');
    params.push(Math.max(0, Math.trunc(patch.schedulerRebuilds)));
  }
  if (patch.archivePhase !== undefined) {
    sets.push('archive_phase = ?');
    params.push(patch.archivePhase);
  }
  if (patch.archiveProgressBytes !== undefined) {
    sets.push('archive_progress_bytes = ?');
    params.push(Math.max(0, Math.trunc(patch.archiveProgressBytes)));
  }
  if (patch.archiveTotalBytes !== undefined) {
    sets.push('archive_total_bytes = ?');
    params.push(patch.archiveTotalBytes === null ? null : Math.max(0, Math.trunc(patch.archiveTotalBytes)));
  }
  // Fencing: a takeover advances the generation in this very UPDATE, so the
  // previous owner's queued writes (which still carry the old value) all miss.
  if (patch.bumpGeneration === true) sets.push('generation = generation + 1');
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(task.id, task.generation);
  const result = run(
    `UPDATE download_tasks SET ${sets.join(', ')} WHERE id = ? AND generation = ?`,
    ...params,
  );
  if (result.changes === 0) return null;
  const row = getTaskRow(task.id);
  if (row && patch.state !== undefined && patch.state !== task.state) {
    recordEvent({
      category: 'task',
      refType: 'task',
      refId: task.id,
      message: options.eventMessage ?? `任务 #${task.id} 状态 ${task.state} → ${patch.state}`,
      data: {
        from: task.state,
        to: patch.state,
        errorCode: patch.errorCode ?? row.error_code,
      },
    });
  }
  return row;
}

/* --------------------------------------------------- named task transitions */

/**
 * Named transitions over the raw conditional update above.
 *
 * Callers name the outcome they observed; the implementation owns every field
 * that outcome implies (error / lease / retry / result_unknown / archive
 * progress cleanup / fencing) and the state event. `transitionTask` stays the
 * low-level primitive for these wrappers and for interface tests.
 */

/**
 * The terminal facts of one worker attempt. A named transition closes the
 * attempt row first (HEAD's order) and then applies the conditional task
 * UPDATE, so callers no longer assemble attempt/transition patches themselves.
 */
export interface AttemptResult {
  id: number;
  state: string;
  bytes?: number;
  totalBytes?: number | null;
  sha256?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

function settleAttempt(attempt: AttemptResult | undefined): void {
  if (!attempt) return;
  finishAttempt(attempt.id, {
    state: attempt.state,
    bytes: attempt.bytes,
    totalBytes: attempt.totalBytes,
    sha256: attempt.sha256,
    errorCode: attempt.errorCode,
    errorMessage: attempt.errorMessage,
  });
}

function settleArchiveProgress(
  task: TaskRow,
  row: TaskRow | null,
  clear: boolean | undefined,
): TaskRow | null {
  if (clear !== true) return row;
  clearTaskArchiveProgress(task.id, task.generation);
  return row === null ? null : getTaskRow(task.id);
}

export interface CompleteTaskInput {
  /** Bytes recorded as final progress; omitted keeps the row's current progress. */
  progressBytes?: number;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
}

/** Terminal success: clear error/retry/lease bookkeeping and settle progress. */
export function completeTask(task: TaskRow, input: CompleteTaskInput = {}): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(task, {
    state: 'completed',
    errorCode: null,
    errorMessage: null,
    resultUnknown: false,
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    progressBytes: input.progressBytes,
  });
}

export interface StartTaskVerifyingInput {
  bytes: number;
  leaseOwner: string;
  leaseExpiresAt: string;
}

/** Download finished: record verified bytes and take the verifying lease. */
export function startTaskVerifying(task: TaskRow, input: StartTaskVerifyingInput): TaskRow | null {
  return transitionTask(task, {
    state: 'verifying',
    progressBytes: input.bytes,
    totalBytes: input.bytes,
    leaseOwner: input.leaseOwner,
    leaseExpiresAt: input.leaseExpiresAt,
  });
}

export interface StartTaskArchivingInput {
  totalBytes: number;
  /** Attempt row closed just before the task UPDATE (download verified it). */
  attempt?: AttemptResult;
}

/**
 * Enter (or re-arm) the archiving stage: result is unknown from here on, a
 * stale archive error is cleared, and progress restarts at zero.
 */
export function startTaskArchiving(task: TaskRow, input: StartTaskArchivingInput): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(task, {
    state: 'archiving',
    resultUnknown: true,
    errorCode: null,
    errorMessage: null,
    archivePhase: 'copying',
    archiveProgressBytes: 0,
    archiveTotalBytes: input.totalBytes,
  });
}

export interface NeedsReviewInput {
  errorCode: string;
  errorMessage: string;
  /** The publication outcome is unknown (a published record lost its target). */
  resultUnknown?: boolean;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
  /** Archive outcome settled the attempt: clear archive progress after the UPDATE. */
  clearArchiveProgress?: boolean;
}

/** Park the task for a human decision; releases the lease. */
export function markTaskNeedsReview(task: TaskRow, input: NeedsReviewInput): TaskRow | null {
  settleAttempt(input.attempt);
  const row = transitionTask(task, {
    state: 'needs_review',
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    resultUnknown: input.resultUnknown === true,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  return settleArchiveProgress(task, row, input.clearArchiveProgress);
}

export interface RequeueTaskInput {
  errorCode: string;
  errorMessage: string;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
}

/** Send the task back to the head of the queue (staging unusable/missing). */
export function requeueTask(task: TaskRow, input: RequeueTaskInput): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(task, {
    state: 'queued',
    leaseOwner: null,
    leaseExpiresAt: null,
    resultUnknown: false,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
  });
}

export interface WaitForStorageInput {
  errorCode: string;
  errorMessage: string;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
  /** Archive outcome settled the attempt: clear archive progress after the UPDATE. */
  clearArchiveProgress?: boolean;
}

/** Park until storage is available again; keeps retry budgets untouched. */
export function waitTaskForStorage(task: TaskRow, input: WaitForStorageInput): TaskRow | null {
  settleAttempt(input.attempt);
  const row = transitionTask(task, {
    state: 'waiting_storage',
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    nextRetryAt: null,
    resultUnknown: false,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  return settleArchiveProgress(task, row, input.clearArchiveProgress);
}

export interface WaitForNetworkInput {
  errorCode: string;
  errorMessage: string;
  retryAt: string;
  retries: number;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
}

/** Park until the retry time; the network budget has its own counter. */
export function waitTaskForNetwork(task: TaskRow, input: WaitForNetworkInput): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(task, {
    state: 'waiting_network',
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    nextRetryAt: input.retryAt,
    resultUnknown: false,
    networkRetries: input.retries,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

export interface WaitForAuthInput {
  errorCode: string;
  errorMessage: string;
  /** Overrides the default state-transition event text. */
  eventMessage?: string;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
}

/** Park until Telegram authorization is restored; keeps retry budgets untouched. */
export function waitTaskForAuth(task: TaskRow, input: WaitForAuthInput): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(
    task,
    {
      state: 'waiting_auth',
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      nextRetryAt: null,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    },
    input.eventMessage === undefined ? {} : { eventMessage: input.eventMessage },
  );
}

export interface HardFailureRetryInput {
  errorCode: string;
  errorMessage: string;
  retryAt: string;
  hardFailures: number;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
  /** Archive outcome settled the attempt: clear archive progress after the UPDATE. */
  clearArchiveProgress?: boolean;
}

/** Hard failure below budget: schedule the next attempt. */
export function retryTaskAfterHardFailure(task: TaskRow, input: HardFailureRetryInput): TaskRow | null {
  settleAttempt(input.attempt);
  const row = transitionTask(task, {
    state: 'retry_scheduled',
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    nextRetryAt: input.retryAt,
    resultUnknown: false,
    hardFailures: input.hardFailures,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  return settleArchiveProgress(task, row, input.clearArchiveProgress);
}

export interface NetworkExhaustedInput {
  errorMessage: string;
  networkRetries: number;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
}

/** Network retry budget exhausted: terminal `failed(attempts_exhausted)`. */
export function failTaskAfterNetworkExhausted(task: TaskRow, input: NetworkExhaustedInput): TaskRow | null {
  settleAttempt(input.attempt);
  return transitionTask(task, {
    state: 'failed',
    errorCode: 'attempts_exhausted',
    errorMessage: input.errorMessage,
    nextRetryAt: null,
    resultUnknown: false,
    networkRetries: input.networkRetries,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

export interface HardExhaustedInput {
  errorMessage: string;
  hardFailures: number;
  /** Attempt row closed just before the task UPDATE. */
  attempt?: AttemptResult;
  /** Archive outcome settled the attempt: clear archive progress after the UPDATE. */
  clearArchiveProgress?: boolean;
}

/** Hard failure budget exhausted: terminal `failed(attempts_exhausted)`. */
export function failTaskAfterHardExhausted(task: TaskRow, input: HardExhaustedInput): TaskRow | null {
  settleAttempt(input.attempt);
  const row = transitionTask(task, {
    state: 'failed',
    errorCode: 'attempts_exhausted',
    errorMessage: input.errorMessage,
    nextRetryAt: null,
    resultUnknown: false,
    hardFailures: input.hardFailures,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  return settleArchiveProgress(task, row, input.clearArchiveProgress);
}

export interface RecoveryExhaustedInput {
  errorMessage: string;
  recoveryRetries: number;
}

/** Recovery budget exhausted: terminal `failed(lease_expired)` (fenced takeover). */
export function failTaskAfterRecoveryExhausted(task: TaskRow, input: RecoveryExhaustedInput): TaskRow | null {
  return transitionTask(task, {
    state: 'failed',
    errorCode: 'lease_expired',
    errorMessage: input.errorMessage,
    nextRetryAt: null,
    resultUnknown: false,
    recoveryRetries: input.recoveryRetries,
    archivePhase: null,
    archiveProgressBytes: 0,
    archiveTotalBytes: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    // Fencing covers the terminal takeover too: an owner that was frozen
    // (SIGSTOP / long stall) and wakes up still carries the old generation,
    // and must not be able to write `failed(lease_expired)` back to a live
    // state such as `verifying`.
    bumpGeneration: true,
  });
}

export interface LeaseExpiryRequeueInput {
  errorMessage: string;
  retryAt: string;
  recoveryRetries: number;
  eventMessage: string;
}

/** Interrupted attempt requeued: recovery counter + fencing generation bump. */
export function requeueTaskAfterLeaseExpiry(task: TaskRow, input: LeaseExpiryRequeueInput): TaskRow | null {
  return transitionTask(
    task,
    {
      state: 'retry_scheduled',
      errorCode: 'lease_expired',
      errorMessage: input.errorMessage,
      nextRetryAt: input.retryAt,
      resultUnknown: false,
      recoveryRetries: input.recoveryRetries,
      archivePhase: null,
      archiveProgressBytes: 0,
      archiveTotalBytes: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      // Fencing: the old owner's in-flight attempt keeps using the old
      // generation, so its later writes are rejected instead of overwriting
      // this requeue (2026-12-05: it wrote `verifying` back and lost staging).
      bumpGeneration: true,
    },
    { eventMessage: input.eventMessage },
  );
}

export interface TaskRebuildInput {
  nextRetryAt: string;
  schedulerRebuilds: number;
}

/** Scheduler-driven rebuild: fresh per-attempt failure budgets + backoff. */
export function scheduleTaskRebuild(task: TaskRow, input: TaskRebuildInput): TaskRow | null {
  return transitionTask(task, {
    state: 'retry_scheduled',
    nextRetryAt: input.nextRetryAt,
    // A rebuild gets a fresh per-attempt failure budget; the rebuild counter is
    // the outer hard cap. The previous attempt's error no longer applies.
    errorCode: null,
    errorMessage: null,
    hardFailures: 0,
    networkRetries: 0,
    recoveryRetries: 0,
    schedulerRebuilds: input.schedulerRebuilds,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

export interface EscalateManualInput {
  errorCode: string;
  errorMessage: string;
}

/** Park the task for human handling; with a cause, records the error it timed out on. */
export function escalateTaskToManual(task: TaskRow, input?: EscalateManualInput): TaskRow | null {
  return transitionTask(task, {
    state: 'awaiting_manual',
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    ...(input === undefined ? {} : { errorCode: input.errorCode, errorMessage: input.errorMessage }),
  });
}

export interface ResumeWaitingInput {
  /** `auth` means the auth blocker cleared, so its stale error is cleared too. */
  reason: 'network' | 'auth';
}

/** A waiting task becomes runnable again (network due / authorization restored). */
export function resumeWaitingTask(task: TaskRow, input: ResumeWaitingInput): TaskRow | null {
  return transitionTask(task, {
    state: 'retry_scheduled',
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    ...(input.reason === 'auth' ? { errorCode: null, errorMessage: null } : {}),
  });
}

export interface MissingArchiveTargetInput {
  /** Attempts are used up: terminal failure instead of another retry. */
  exhausted: boolean;
  /** Retry timestamp for the non-exhausted branch. */
  retryAt: string;
}

/** The publication target vanished: drop the intent and requeue, or fail once exhausted. */
export function settleMissingArchiveTarget(task: TaskRow, input: MissingArchiveTargetInput): TaskRow | null {
  if (input.exhausted) {
    return transitionTask(task, {
      state: 'failed',
      errorCode: 'archive_target_missing',
      errorMessage: '归档目标缺失且重试次数用尽',
      nextRetryAt: null,
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  }
  return transitionTask(task, {
    state: 'retry_scheduled',
    errorCode: 'archive_target_missing',
    errorMessage: '归档目标文件不存在，已删除意图并重新排队',
    nextRetryAt: input.retryAt,
    resultUnknown: false,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

/**
 * Close the single attempt a user cancellation interrupted. The task row is
 * already `cancelled` (cancelTask), so this is not a state transition; it only
 * owns the attempt row's terminal fields.
 */
export function closeCancelledAttempt(attemptId: number): void {
  finishAttempt(attemptId, { state: 'cancelled', errorCode: 'cancelled', errorMessage: '用户取消' });
}

/**
 * Close an attempt whose worker lost ownership (stale generation): the task
 * row has already been cancelled or taken over, only the attempt is settled.
 */
export function closeLostLeaseAttempt(attemptId: number): void {
  finishAttempt(attemptId, {
    state: 'lost_lease',
    errorCode: 'stale_generation',
    errorMessage: '任务状态已被取消或由新执行者接管',
  });
}

/**
 * An archive outcome found the task already cancelled: release its lease and
 * clear the archived progress in HEAD's order (lease first, progress second).
 */
export function releaseCancelledArchiveTask(task: TaskRow): void {
  releaseLease(task);
  clearTaskArchiveProgress(task.id, task.generation);
}

/* --------------------------------------------- retry / retire lifecycle policy */

/**
 * A failed task must not permanently block automatic rebuilding. Each rebuild is
 * scheduled with exponential backoff; once the budget is exhausted the task
 * leaves the automatic loop and becomes `awaiting_manual` (distinct from
 * `needs_review`, which stays archive-conflict) or is retired outright.
 */
export const REBUILD_BACKOFF_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const;

/** Number of backoff steps = hard cap of automatic scheduler rebuilds. */
export const REBUILD_HARD_CAP: number = REBUILD_BACKOFF_MS.length;

/** Candidate reason written when an exhausted task's auto candidate is retired. */
export const RETIRED_CANDIDATE_REASON = '自动重试 3 次仍失败，已停用该候选（等待新的候选/来源）';

/** Everything a retirement side effect needs (episode identity is resolved here). */
export interface RetirementInfo {
  task: TaskRow;
  candidate: CandidateRow | undefined;
  season: number | null;
  episode: number | null;
  now: Date;
}

function taskEpisodeRef(task: TaskRow): { season: number | null; episode: number | null } {
  if (task.episode_id === null) return { season: null, episode: null };
  const row = get<{ season_number: number; episode_number: number }>(
    'SELECT season_number, episode_number FROM episodes WHERE id = ?',
    task.episode_id,
  );
  return row
    ? { season: Number(row.season_number), episode: Number(row.episode_number) }
    : { season: null, episode: null };
}

/* ------------------------------------------------------------- discard */

/** Why a task row is being discarded. The reason decides the gate and events. */
export type DiscardReason = 'user_delete' | 'drama_delete' | 'exhausted';

export interface DiscardTaskInput {
  taskId: number;
  reason: DiscardReason;
}

/**
 * Why `discardTask` refused. The caller renders its own message/status from it
 * (`DELETE /api/tasks/:id` answers 404 vs 409 with `{state}`); the rule itself
 * (which states a user may delete) stays here.
 */
export type DiscardRefusal = 'not_found' | 'not_deletable' | 'lost_race';

export interface DiscardResult {
  /** The row is gone — or, for `drama_delete`, may never have existed. */
  ok: boolean;
  /** This call physically deleted a row. */
  removed: boolean;
  refusal?: DiscardRefusal;
  /** State the gate/CAS saw; the caller's 409 detail. */
  state?: string;
}

/**
 * Delete one task row and everything that hangs off it: `task_attempts` and
 * `archive_operations` cascade (FK), `media_files.task_id` becomes NULL so the
 * published file keeps its library entry, and the staging directory
 * (`stagingDirOf`) is removed best-effort.
 *
 * The gate is the reason's: a user may only delete a **terminal** row
 * (`isTaskDeletable`), while a drama deletion and a retirement act on rows they
 * already own and never ask. That is also why events are the reason's: only
 * `user_delete` reports a plain deletion here — a retirement carries its own
 * candidate/rebuild payload and a drama deletion is reported once for the drama.
 *
 * Safe inside the caller's transaction (`atomically`), which is how `deleteDrama`
 * discards a whole drama's tasks in one commit. The staging removal is the one
 * part that does not join that transaction: a ROLLBACK restores the row but not
 * the directory, so a retried task re-downloads instead of reusing staged bytes
 * (`removeStagingDir` records the same trade-off from the other side).
 */
export function discardTask(input: DiscardTaskInput): DiscardResult {
  const taskId = Math.trunc(Number(input.taskId));
  const current = getTaskRow(taskId);
  if (!current) {
    return input.reason === 'drama_delete'
      ? { ok: true, removed: false }
      : { ok: false, removed: false, refusal: 'not_found' };
  }
  if (input.reason === 'user_delete' && !isTaskDeletable(current.state)) {
    return { ok: false, removed: false, refusal: 'not_deletable', state: current.state };
  }
  // Conditional on the state we decided on: a worker transition that landed in
  // between loses the delete instead of removing a row it just took over.
  const deleted = atomically(() =>
    run('DELETE FROM download_tasks WHERE id = ? AND state = ?', taskId, current.state),
  );
  if (deleted.changes !== 1) {
    return input.reason === 'drama_delete'
      ? { ok: true, removed: false }
      : { ok: false, removed: false, refusal: 'lost_race', state: current.state };
  }
  removeStagingDir(taskId);
  if (input.reason === 'user_delete') {
    recordEvent({
      severity: 'info',
      category: 'task',
      refType: 'task',
      refId: taskId,
      message: `任务 #${taskId} 已删除（原状态 ${current.state}）`,
      data: { state: current.state, kind: current.kind, targetPath: current.target_path },
    });
  }
  return { ok: true, removed: true };
}

/**
 * Retire a task whose scheduler rebuild budget is exhausted: delete the row,
 * tombstone the auto candidate that fed it and drop its staging directory.
 *
 * User policy (2026-10-29): an automatically-managed task that failed more than
 * `REBUILD_HARD_CAP` times is deleted so it can never block the episode forever,
 * and the candidate that fed it is disabled so the next scan does not immediately
 * rebuild the same bad attachment.
 *
 * Human decisions win: a candidate the operator confirmed (`review_state` other
 * than `auto`) is never disabled and the task keeps the `awaiting_manual` path.
 * Returns `true` when the task was retired.
 */
export function retireExhausted(
  task: TaskRow,
  now: Date,
  onRetired?: (info: RetirementInfo) => void,
): boolean {
  const candidate = task.candidate_id === null ? undefined : (findCandidate(task.candidate_id) ?? undefined);
  if (candidate && !isAutoCandidate(candidate)) return false;
  const ref = taskEpisodeRef(task);
  const rebuilds = task.scheduler_rebuilds ?? 0;
  // The tombstone and the row deletion stay in one transaction: a retirement
  // either disables the candidate *and* drops the task, or does neither.
  const discarded = transaction(() => {
    if (candidate) retireAutoCandidate(candidate.id, RETIRED_CANDIDATE_REASON, now.toISOString());
    // The row, its cascades and its staging directory are the discard verb's
    // (`discardTask`); the retirement policy above/below is this function's.
    return discardTask({ taskId: task.id, reason: 'exhausted' });
  });
  if (!discarded.ok || !discarded.removed) return false;
  recordEvent({
    category: 'task.retired',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: candidate
      ? `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除并停用候选（等待新的候选/来源）`
      : `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除（无候选，等待新的候选/来源）`,
    data: {
      taskId: task.id,
      dramaId: task.drama_id,
      season: ref.season,
      episode: ref.episode,
      rebuilds,
      candidateId: candidate?.id ?? null,
      candidateRetired: candidate !== undefined,
    },
  });
  // Per-episode fallback (migration 015): a retired TV episode is retried from
  // other configured sources; the primary subscription stays untouched.
  onRetired?.({ task, candidate, season: ref.season, episode: ref.episode, now });
  return true;
}

/** How `rebuildOrEscalate` left the task. */
export type RebuildOutcome = 'rebuild' | 'escalate' | 'retired' | 'skipped';

/**
 * Re-queue one `failed` task with backoff, or escalate it to `awaiting_manual`
 * once the rebuild budget is exhausted. An exhausted task with an auto candidate
 * is retired instead (see `retireExhausted`); one with a human-confirmed
 * candidate is intentionally left in manual handling.
 */
export function rebuildOrEscalate(
  task: TaskRow,
  now: Date,
  onRetired?: (info: RetirementInfo) => void,
): RebuildOutcome {
  // `failed` and `needs_review(media_invalid)` are safe to rebuild: the staged
  // bytes are gone/useless. Other review codes stay out of the automatic loop.
  if (!isScanRetryableTask(task)) return 'skipped';
  const rebuilds = task.scheduler_rebuilds ?? 0;
  if (rebuilds >= REBUILD_HARD_CAP) {
    if (retireExhausted(task, now, onRetired)) return 'retired';
    const ref = taskEpisodeRef(task);
    const row = escalateTaskToManual(task);
    if (!row) return 'skipped';
    recordEvent({
      category: 'task.awaiting_manual',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 自动重建次数用尽（${rebuilds} 次），转人工处理`,
      data: {
        taskId: task.id,
        dramaId: task.drama_id,
        season: ref.season,
        episode: ref.episode,
        attempts: row.attempts,
        rebuilds,
      },
    });
    return 'escalate';
  }
  const delayMs = REBUILD_BACKOFF_MS[rebuilds] as number;
  const nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
  const row = scheduleTaskRebuild(task, { nextRetryAt, schedulerRebuilds: rebuilds + 1 });
  if (!row) return 'skipped';
  recordEvent({
    category: 'scheduler',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 失败后自动重建（第 ${rebuilds + 1}/${REBUILD_HARD_CAP} 次），计划于 ${nextRetryAt} 重试`,
    data: { taskId: task.id, rebuilds: rebuilds + 1 },
  });
  return 'rebuild';
}

/**
 * In-memory download rate sampling. `updateTaskProgress` is called every ~150ms
 * by the download worker, which is a good signal source for a smoothed rate —
 * no extra queries, no schema change, and nothing to clean up on restart.
 */
interface RateSample {
  bytes: number;
  atMs: number;
  speed: number;
}

const rateSamples = new Map<number, RateSample>();
const lastProgressBroadcast = new Map<number, number>();
/** At most one SSE refresh hint per second per task. */
const PROGRESS_BROADCAST_MS = 1_000;
/** Older samples mean the task stopped writing progress: report no rate. */
const RATE_STALE_MS = 10_000;
/** Ignore windows shorter than this: the delta would be pure noise. */
const RATE_MIN_WINDOW_MS = 250;
/** Exponential smoothing so the displayed rate does not jump around. */
const RATE_SMOOTHING = 0.4;

function noteRate(taskId: number, bytes: number): void {
  const atMs = Date.now();
  const previous = rateSamples.get(taskId);
  if (!previous) {
    rateSamples.set(taskId, { bytes, atMs, speed: 0 });
    return;
  }
  const elapsed = atMs - previous.atMs;
  if (elapsed < RATE_MIN_WINDOW_MS) return;
  const delta = Math.max(0, bytes - previous.bytes);
  const instant = (delta * 1000) / elapsed;
  const speed =
    previous.speed <= 0 ? instant : previous.speed * (1 - RATE_SMOOTHING) + instant * RATE_SMOOTHING;
  rateSamples.set(taskId, { bytes, atMs, speed });
}

/** Current smoothed rate for a task, or null when it is not actively downloading. */
function taskSpeed(taskId: number, state: string): number | null {
  if (state !== 'downloading') return null;
  const sample = rateSamples.get(taskId);
  if (!sample || sample.speed <= 0) return null;
  if (Date.now() - sample.atMs > RATE_STALE_MS) return null;
  return Math.round(sample.speed);
}

/**
 * Progress writes are throttled to ~150ms, which is too chatty for the event
 * stream; one hint per second is enough for the tasks page to repaint. The
 * hint is broadcast-only (never persisted) so the activity log stays readable.
 */
function broadcastProgress(taskId: number, progressBytes: number, totalBytes: number | null): void {
  const nowMs = Date.now();
  if (nowMs - (lastProgressBroadcast.get(taskId) ?? 0) < PROGRESS_BROADCAST_MS) return;
  lastProgressBroadcast.set(taskId, nowMs);
  try {
    publishEvent({
      category: 'task.progress',
      refType: 'task',
      refId: taskId,
      message: 'task.progress',
      data: {
        taskId,
        progressBytes,
        totalBytes,
        speedBytesPerSec: taskSpeed(taskId, 'downloading'),
      },
    });
  } catch {
    /* the refresh hint must never break the download */
  }
}

/** Throttled progress write; ignored when the generation is stale. */
export function updateTaskProgress(
  taskId: number,
  generation: number,
  progressBytes: number,
  totalBytes: number | null,
  state: TaskState = 'downloading',
): void {
  const result = run(
    `UPDATE download_tasks SET progress_bytes = ?, total_bytes = COALESCE(?, total_bytes), updated_at = ?
     WHERE id = ? AND generation = ? AND state = ?`,
    Math.max(0, Math.trunc(progressBytes)),
    totalBytes === null ? null : Math.max(0, Math.trunc(totalBytes)),
    nowIso(),
    taskId,
    generation,
    state,
  );
  // A stale generation (or a task that already left the state) changes nothing.
  if (result.changes === 0) return;
  noteRate(taskId, Math.max(0, Math.trunc(progressBytes)));
  broadcastProgress(taskId, Math.max(0, Math.trunc(progressBytes)), totalBytes);
}

/** task-23: archive sub-phase shown while state='archiving'. */
export type ArchivePhase = 'copying' | 'verifying' | 'publishing' | 'done';

/**
 * task-23: throttled archive-progress write (copying bytes / total / phase).
 * Ignored when the generation is stale so a dead worker cannot overwrite.
 */
export function setTaskArchiveProgress(
  taskId: number,
  generation: number,
  patch: { phase?: ArchivePhase | null; progressBytes?: number; totalBytes?: number | null },
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.phase !== undefined) {
    sets.push('archive_phase = ?');
    params.push(patch.phase);
  }
  if (patch.progressBytes !== undefined) {
    sets.push('archive_progress_bytes = ?');
    params.push(Math.max(0, Math.trunc(patch.progressBytes)));
  }
  if (patch.totalBytes !== undefined) {
    sets.push('archive_total_bytes = ?');
    params.push(patch.totalBytes === null ? null : Math.max(0, Math.trunc(patch.totalBytes)));
  }
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(taskId, generation);
  const result = run(
    `UPDATE download_tasks SET ${sets.join(', ')} WHERE id = ? AND generation = ?`,
    ...params,
  );
  // Archiving also drives the bar; reuse the download refresh hint (1/s).
  if (result.changes === 0 || patch.progressBytes === undefined) return;
  broadcastProgress(taskId, Math.max(0, Math.trunc(patch.progressBytes)), patch.totalBytes ?? null);
}

/** task-23: clear archive progress on failure/retry (no stale phase in the UI). */
export function clearTaskArchiveProgress(taskId: number, generation: number): void {
  run(
    `UPDATE download_tasks
        SET archive_phase = NULL, archive_progress_bytes = 0, archive_total_bytes = NULL, updated_at = ?
      WHERE id = ? AND generation = ?`,
    nowIso(),
    taskId,
    generation,
  );
}

/**
 * Claim the next runnable task. Single worker path: one task per tick.
 * Runnable = `queued`, or `retry_scheduled` whose next_retry_at is due.
 */
const CLAIMABLE_WHERE = `(state = 'queued'
        OR (state = 'retry_scheduled' AND (next_retry_at IS NULL OR next_retry_at <= ?)))`;

/**
 * The queue's one answer to "is there a task a claim could pick up right now?"
 * Same predicate as `claimNextTask`; while maintenance is active nothing is
 * claimable. Priority orders the candidates but never changes this set.
 */
export function hasClaimableTask(now: Date = new Date()): boolean {
  if (isMaintenanceActive()) return false;
  const row = get<{ found: number }>(
    `SELECT 1 AS found FROM download_tasks WHERE ${CLAIMABLE_WHERE} LIMIT 1`,
    now.toISOString(),
  );
  return row !== undefined;
}

const NOT_CONNECTED_CODE = 'not_connected';
const NOT_CONNECTED_MESSAGE = 'Telegram 尚未授权，等待授权恢复后自动重试';
const PARK_LIMIT = 50;

/**
 * Park claimable tasks in `waiting_auth` instead of letting a claim burn an
 * attempt on `not_connected`. Uses the same claimable predicate as
 * `claimNextTask`; no retry budget is touched.
 */
export async function parkTasksBlockedByAuth(now: Date = new Date()): Promise<number> {
  const rows = all<TaskRow>(
    `SELECT * FROM download_tasks WHERE ${CLAIMABLE_WHERE} ORDER BY id ASC LIMIT ?`,
    now.toISOString(),
    PARK_LIMIT,
  );
  let parked = 0;
  for (const task of rows) {
    const row = waitTaskForAuth(task, {
      errorCode: NOT_CONNECTED_CODE,
      errorMessage: NOT_CONNECTED_MESSAGE,
      eventMessage: `任务 #${task.id} 等待 Telegram 授权后自动重试`,
    });
    if (row) parked += 1;
  }
  return parked;
}

export function claimNextTask(owner: string, leaseMs: number, now: Date = new Date()): TaskRow | null {
  if (isMaintenanceActive()) return null;
  const nowIsoStr = now.toISOString();
  const expiry = new Date(now.getTime() + leaseMs).toISOString();
  const candidates = all<TaskRow>(
    `SELECT * FROM download_tasks
     WHERE ${CLAIMABLE_WHERE}
     ORDER BY priority DESC, id ASC
     LIMIT 5`,
    nowIsoStr,
  );
  for (const candidate of candidates) {
    const result = run(
      `UPDATE download_tasks
          SET state = 'downloading', lease_owner = ?, lease_expires_at = ?,
              generation = generation + 1, attempts = attempts + 1,
              progress_bytes = 0, total_bytes = NULL, next_retry_at = NULL,
              error_code = NULL, error_message = NULL, result_unknown = 0, updated_at = ?
        WHERE id = ? AND state = ? AND generation = ?
          AND (next_retry_at IS NULL OR next_retry_at <= ?)`,
      owner,
      expiry,
      nowIsoStr,
      candidate.id,
      candidate.state,
      candidate.generation,
      nowIsoStr,
    );
    if (result.changes === 1) {
      const row = getTaskRow(candidate.id);
      if (row) {
        recordEvent({
          category: 'task',
          refType: 'task',
          refId: row.id,
          message: `任务 #${row.id} 已被 worker 认领（第 ${row.attempts} 次尝试）`,
          data: { generation: row.generation, owner },
        });
        return row;
      }
    }
  }
  return null;
}

/** Take ownership of a waiting task (storage/auth/network recovered). */
export function claimWaitingTask(
  taskId: number,
  expectedState: TaskState,
  nextState: TaskState,
  owner: string,
  leaseMs: number,
  now: Date = new Date(),
): TaskRow | null {
  if (isMaintenanceActive()) return null;
  const expiry = new Date(now.getTime() + leaseMs).toISOString();
  const result = run(
    `UPDATE download_tasks
        SET state = ?, lease_owner = ?, lease_expires_at = ?, generation = generation + 1,
            updated_at = ?
      WHERE id = ? AND state = ?`,
    nextState,
    owner,
    expiry,
    now.toISOString(),
    taskId,
    expectedState,
  );
  if (result.changes !== 1) return null;
  const row = getTaskRow(taskId);
  if (row) {
    recordEvent({
      category: 'task',
      refType: 'task',
      refId: taskId,
      message: `任务 #${taskId} 已恢复：${expectedState} → ${nextState}`,
      data: { generation: row.generation, owner },
    });
  }
  return row;
}

export function renewLease(taskId: number, generation: number, leaseMs: number): void {
  run(
    'UPDATE download_tasks SET lease_expires_at = ? WHERE id = ? AND generation = ?',
    new Date(Date.now() + leaseMs).toISOString(),
    taskId,
    generation,
  );
}

export function releaseLease(task: TaskRow): void {
  run(
    'UPDATE download_tasks SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND generation = ?',
    nowIso(),
    task.id,
    task.generation,
  );
}

export interface ExpiredLeaseOptions {
  /**
   * Lease owner whose rows must be skipped. A live worker can legitimately see
   * its own lease expire (event-loop stalls of 33-70s punch through the 60s
   * lease while its download keeps running), and reclaiming its own in-flight
   * task would delete the staging bytes it is still writing. Passing the current
   * process owner makes the self-reclaim a no-op; `null`/`''` keeps the
   * historical "return every expired lease" behavior.
   */
  excludeOwner?: string | null;
}

export function expiredLeaseTasks(now: Date = new Date(), options: ExpiredLeaseOptions = {}): TaskRow[] {
  const excludeOwner = options.excludeOwner ?? null;
  const exclude = excludeOwner !== null && excludeOwner !== '';
  return all<TaskRow>(
    `SELECT * FROM download_tasks
     WHERE state IN ('downloading', 'verifying', 'archiving')
       AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
       ${exclude ? 'AND (lease_owner IS NULL OR lease_owner <> ?)' : ''}
     ORDER BY id ASC`,
    ...(exclude ? [now.toISOString(), excludeOwner] : [now.toISOString()]),
  );
}

export interface RequeueExpiredLeaseOptions {
  /** This process's worker owner; its own live leases are never reclaimed. */
  owner?: string | null;
}

/**
 * task-14: requeue tasks whose lease expired because the process died/restarted.
 *
 * The old behavior failed a task once `attempts >= max_attempts`, so a big file
 * interrupted after a few network retries was declared dead. Network retries now
 * live in `network_retries`; interruptions are counted in `recovery_retries`
 * (default limit 10) and are *never* failed while that budget remains. Only the
 * (limit+1)th recovery marks the task failed(lease_expired).
 *
 * Before requeueing we close dangling attempt rows, delete the dead attempt's
 * staging tree and drop unfinished archiving intents + their temp files, so the
 * re-download cannot collide with stale bytes ('wx'/EEXIST) or publish twice.
 * Existing published targets are still protected by the link/EEXIST publish path.
 *
 * Two safeguards from the 2026-12-05 incident (`#170`):
 *  - `options.owner` (this process) is never reclaimed: a stalled event loop made
 *    the tick reclaim the download it was still running itself;
 *  - the requeue advances `generation` (`bumpGeneration`), so the stale attempt
 *    that keeps running cannot write its old state back (fencing).
 */
export async function requeueExpiredLeases(
  now: Date = new Date(),
  options: RequeueExpiredLeaseOptions = {},
): Promise<number> {
  const tasks = expiredLeaseTasks(now, { excludeOwner: options.owner ?? null });
  let requeued = 0;
  for (const expired of tasks) {
    const current = getTaskRow(expired.id);
    // Re-read: startup reconciliation may have completed this task from an
    // already-published target before we got here (task-21). Never requeue over it.
    if (!current || !ACTIVE_TASK_STATES.includes(current.state)) continue;
    const preparation = await prepareInterruptedTask(current);
    if (preparation.preservedStaging) {
      recordEvent({
        category: 'recovery',
        refType: 'task',
        refId: current.id,
        message: `任务 #${current.id} 保留已校验暂存，恢复后直接归档（跳过重新下载）`,
        data: {
          stagedFile: preparation.stagedPath ? path.basename(preparation.stagedPath) : null,
        },
      });
    }
    const retries = (current.recovery_retries ?? 0) + 1;
    const limit = maxRecoveryRetries();
    if (retries > limit) {
      const row = failTaskAfterRecoveryExhausted(current, {
        errorMessage: `任务在中断后已恢复 ${limit} 次仍失败（第 ${retries} 次超过恢复上限）`,
        recoveryRetries: retries,
      });
      if (row) {
        requeued += 1;
        recordEvent({
          category: 'recovery.failed_permanently',
          severity: 'error',
          refType: 'task',
          refId: current.id,
          message: `任务 #${current.id} 中断恢复次数超过上限 ${limit}，标记失败（lease_expired）`,
          data: { recoveryRetries: retries, previousState: current.state, generation: row.generation },
        });
      }
      continue;
    }
    const row = requeueTaskAfterLeaseExpiry(current, {
      errorMessage: `执行者中断（租约过期），第 ${retries} 次恢复重新排队`,
      retryAt: now.toISOString(),
      recoveryRetries: retries,
      eventMessage: `任务 #${current.id} 在中断后重新排队（第 ${retries} 次恢复）`,
    });
    if (row) {
      requeued += 1;
      recordEvent({
        category: 'recovery',
        severity: 'warning',
        refType: 'task',
        refId: current.id,
        message: `任务 #${current.id} 在中断后重新排队（第 ${retries} 次恢复）`,
        data: { recoveryRetries: retries, previousState: current.state, generation: row.generation },
      });
    }
  }
  return requeued;
}

/** Close dangling attempts + clean staging/archiving residue before a requeue. */
interface RequeuePreparation {
  /** A complete verified staged file was kept for a download-free retry. */
  preservedStaging: boolean;
  stagedPath: string | null;
}

async function prepareInterruptedTask(task: TaskRow): Promise<RequeuePreparation> {
  const now = nowIso();
  run(
    `UPDATE task_attempts
        SET state = 'lease_expired', ended_at = ?,
            error_code = COALESCE(error_code, 'lease_expired'),
            error_message = COALESCE(error_message, '执行者中断（租约过期）')
      WHERE task_id = ? AND ended_at IS NULL`,
    now,
    task.id,
  );
  // task-21: a verified staged file is expensive (GBs; Telegram Web K has no
  // byte-range resume). Keep it so the retry goes straight to verify/archive;
  // only partial downloads (no sha / size mismatch / missing file) are removed.
  const attempts = listAttempts(task.id);
  const latest = [...attempts].reverse().find((attempt) => attempt.staged_path);
  let preservedStaging = false;
  if (latest?.staged_path) {
    let complete = false;
    if (latest.bytes > 0 && typeof latest.sha256 === 'string' && latest.sha256 !== '') {
      try {
        const info = await stat(latest.staged_path);
        complete = info.size === latest.bytes && (await pathExists(latest.staged_path));
      } catch {
        complete = false;
      }
    }
    if (complete) {
      preservedStaging = true;
    } else {
      const taskStagingDir = path.dirname(path.dirname(latest.staged_path));
      await rm(taskStagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  // Archiving interrupted before publish: drop the pending intent + its temp
  // file. Published targets are untouched (publish is link/EEXIST-guarded).
  const ops = listArchiveOperations({ taskId: task.id });
  for (const op of ops) {
    if (op.state !== 'intent') continue;
    await safeUnlink(op.temp_path);
    failArchiveOperation(op.id, now);
  }
  return { preservedStaging, stagedPath: latest?.staged_path ?? null };
}

export interface CancelResult {
  ok: boolean;
  task: TaskRow | null;
  reason?: 'not_found' | 'not_cancellable';
}

export function cancelTask(taskId: number): CancelResult {
  const current = getTaskRow(taskId);
  if (!current) return { ok: false, task: null, reason: 'not_found' };
  if (!isTaskCancellable(current.state)) {
    return { ok: false, task: current, reason: 'not_cancellable' };
  }
  // A user cancel is a takeover: advance `generation` so a worker that was
  // frozen (SIGSTOP / long stall) and wakes up cannot write `verifying` back over
  // the cancelled row (same fencing rule as lease reclaim, 2026-12-05 incident).
  const result = run(
    `UPDATE download_tasks
        SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
            next_retry_at = NULL, generation = generation + 1, updated_at = ?
      WHERE id = ? AND state IN ('queued', 'downloading', 'verifying')`,
    nowIso(),
    taskId,
  );
  if (result.changes !== 1) {
    return { ok: false, task: current, reason: 'not_cancellable' };
  }
  const row = getTaskRow(taskId);
  recordEvent({
    category: 'task',
    severity: 'warning',
    refType: 'task',
    refId: taskId,
    message: `任务 #${taskId} 已取消`,
    data: { from: current.state },
  });
  return { ok: true, task: row };
}

export function retryTask(taskId: number): CancelResult {
  const current = getTaskRow(taskId);
  if (!current) return { ok: false, task: null, reason: 'not_found' };
  if (!isTaskRetryable(current.state)) {
    return { ok: false, task: current, reason: 'not_cancellable' };
  }
  // A manual retry is a takeover too: without the generation bump the old owner,
  // frozen with the previous generation, could resurrect the pre-retry state.
  const result = run(
    `UPDATE download_tasks
        SET state = 'queued', attempts = attempts + 1, next_retry_at = NULL,
            progress_bytes = 0, result_unknown = 0, error_code = NULL, error_message = NULL,
            network_retries = 0, recovery_retries = 0, hard_failures = 0,
            scheduler_rebuilds = 0,
            lease_owner = NULL, lease_expires_at = NULL,
            generation = generation + 1, updated_at = ?
      WHERE id = ? AND state = ?`,
    nowIso(),
    taskId,
    current.state,
  );
  if (result.changes !== 1) {
    return { ok: false, task: getTaskRow(taskId), reason: 'not_cancellable' };
  }
  const row = getTaskRow(taskId);
  recordEvent({
    category: 'task',
    refType: 'task',
    refId: taskId,
    message: `任务 #${taskId} 已重新排队（手动重试）`,
    data: { from: current.state, attempts: row?.attempts },
  });
  return { ok: true, task: row };
}

/* ------------------------------------------------------- task priority (G2) */

/**
 * 优先级的写入边界（gap-review 2026-12-12 G2）。
 *
 * `download_tasks.priority` 列与两处 `ORDER BY priority DESC`（认领
 * `claimNextTask`、列表 `listTaskRows`）从建库起就在，但全仓没有写入点 ——
 * 排序机制一直空转。0 是历史默认值；正数先认领，负数排到队尾。范围取
 * -10..10：够表达「置顶 / 普通 / 降级」，又不至于让一个手滑的整数把队列
 * 顺序钉死到不可恢复的相对次序之外。
 */
export const TASK_PRIORITY_MIN = -10;
export const TASK_PRIORITY_MAX = 10;

export interface SetTaskPriorityResult {
  ok: boolean;
  task: TaskRow | null;
  reason?: 'not_found' | 'terminal' | 'invalid';
}

/**
 * 改一个**非终态**任务的优先级。
 *
 * 终态行不会再被认领（`claimNextTask` 只看 `queued` / 到期的
 * `retry_scheduled`），改它只会让列表顺序看起来生效却没有行为，所以直接拒绝，
 * 由路由映射成 409。
 *
 * 两个刻意不做的事：
 *  - **不 bump `generation`**：优先级不是 worker 状态，`transitionTask`、
 *    进度写库、租约续期都不碰这一列；递增 generation 会让在飞的下载失去写库权。
 *  - **不动 `updated_at`**：值守的 `download.stalled` 用 `updated_at` +
 *    进度判断任务是否卡死，一次改优先级不该重置那个时钟。事件行自带时间戳，
 *    审计不受影响。
 */
export function setTaskPriority(taskId: number, priority: number): SetTaskPriorityResult {
  if (!Number.isInteger(priority) || priority < TASK_PRIORITY_MIN || priority > TASK_PRIORITY_MAX) {
    return { ok: false, task: null, reason: 'invalid' };
  }
  const current = getTaskRow(taskId);
  if (!current) return { ok: false, task: null, reason: 'not_found' };
  if (isTaskTerminal(current.state)) return { ok: false, task: current, reason: 'terminal' };
  // 幂等：同一个值不写库、不产生事件（重复点击不该刷满事件流）。
  if (current.priority === priority) return { ok: true, task: current };

  // 终态判断在 SQL 里再做一次：读与写之间任务可能刚好完成/被取消。
  const terminalSlots = TAXONOMY_TERMINAL_STATES.map(() => '?').join(', ');
  const result = run(
    `UPDATE download_tasks SET priority = ?
      WHERE id = ? AND state NOT IN (${terminalSlots})`,
    priority,
    taskId,
    ...TAXONOMY_TERMINAL_STATES,
  );
  if (result.changes !== 1) {
    const latest = getTaskRow(taskId);
    if (!latest) return { ok: false, task: null, reason: 'not_found' };
    return { ok: false, task: latest, reason: 'terminal' };
  }
  recordEvent({
    category: 'task',
    refType: 'task',
    refId: taskId,
    message: `任务 #${taskId} 优先级 ${current.priority} → ${priority}`,
    data: { from: current.priority, to: priority, state: current.state },
  });
  return { ok: true, task: getTaskRow(taskId) ?? current };
}

export function startAttempt(taskId: number, attemptNo: number, stagedPath: string): TaskAttemptRow {
  const startedAt = nowIso();
  const result = run(
    `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
     VALUES (?, ?, 'started', ?, 0, ?)`,
    taskId,
    attemptNo,
    stagedPath,
    startedAt,
  );
  return {
    id: result.lastInsertRowid,
    task_id: taskId,
    attempt_no: attemptNo,
    state: 'started',
    staged_path: stagedPath,
    bytes: 0,
    total_bytes: null,
    sha256: null,
    error_code: null,
    error_message: null,
    started_at: startedAt,
    ended_at: null,
  };
}

export interface AttemptPatch {
  state: string;
  bytes?: number;
  totalBytes?: number | null;
  sha256?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export function finishAttempt(attemptId: number, patch: AttemptPatch): void {
  run(
    `UPDATE task_attempts
        SET state = ?, bytes = COALESCE(?, bytes), total_bytes = COALESCE(?, total_bytes),
            sha256 = COALESCE(?, sha256), error_code = ?, error_message = ?, ended_at = ?
      WHERE id = ?`,
    patch.state,
    patch.bytes ?? null,
    patch.totalBytes ?? null,
    patch.sha256 ?? null,
    patch.errorCode ?? null,
    patch.errorMessage ?? null,
    nowIso(),
    attemptId,
  );
}

export function listAttempts(taskId: number): TaskAttemptRow[] {
  return all<TaskAttemptRow>(
    'SELECT * FROM task_attempts WHERE task_id = ? ORDER BY attempt_no ASC, id ASC',
    taskId,
  );
}

/** Most recent attempt that still owns a complete staged file (for storage recovery). */
export function latestStagedAttempt(taskId: number): TaskAttemptRow | null {
  return (
    get<TaskAttemptRow>(
      `SELECT * FROM task_attempts
       WHERE task_id = ? AND staged_path IS NOT NULL AND sha256 IS NOT NULL
       ORDER BY attempt_no DESC, id DESC LIMIT 1`,
      taskId,
    ) ?? null
  );
}
