/**
 * Publication outcomes — the one owner of "what happened to this published
 * file": the target × expected size/sha comparison, the `archive_operations`
 * row/state vocabulary, the `media_files` write, task-state settlement and the
 * staging/temp cleanup.
 *
 * Four callers share it:
 *  - the normal archive pipeline (`archiveTask`) after the verified temp file is
 *    published;
 *  - startup reconciliation of an expired lease whose target may already exist
 *    (`adoptPublishedTarget`);
 *  - startup reconciliation of a durable `intent` (`resolveArchiveIntent`);
 *  - startup reconciliation of a `published` op whose task never completed
 *    (`finalizePublishedOperation`).
 *
 * Availability is not decided here: `media_files.verify_state` stays owned by
 * `media-files.ts` (ADR-0007 conflict/missing are unavailable). Task state is
 * written through task-queue's named transitions (D1), never a raw TaskPatch.
 */

import { constants } from 'node:fs';
import { copyFile, link, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { TASK_ARCHIVE_OUTCOMES } from '../../../shared/taxonomy.ts';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso, pathExists, safeUnlink, sha256File } from '../lib/util.ts';
import { STAGED_MEDIA_PREFIX, isStagedMediaPath, stagedMediaRoot } from '../lib/media.ts';
import { getSettings } from './settings.ts';
import { VERIFY_STATES, markMediaFileMissingByPath, type MediaFileRow } from './media-files.ts';
import {
  closeCancelledAttempt,
  completeTask,
  failTaskAfterHardExhausted,
  getTaskRow,
  latestStagedAttempt,
  markTaskNeedsReview,
  releaseCancelledArchiveTask,
  retryTaskAfterHardFailure,
  settleMissingArchiveTarget,
  waitTaskForStorage,
  type AttemptResult,
  type TaskRow,
} from './task-queue.ts';

/* ------------------------------------------------- archive_operations facts */

export const ARCHIVE_OPERATION_STATES = {
  intent: 'intent',
  published: 'published',
  conflict: 'conflict',
  failed: 'failed',
  cancelled: 'cancelled',
} as const;

export type ArchiveOperationState = (typeof ARCHIVE_OPERATION_STATES)[keyof typeof ARCHIVE_OPERATION_STATES];

export interface ArchiveOperationRow {
  id: string;
  task_id: number;
  episode_id: number;
  target_path: string;
  temp_path: string;
  staged_path: string | null;
  expected_size: number;
  expected_sha256: string;
  state: ArchiveOperationState;
  created_at: string;
  updated_at: string;
}

export function getArchiveOperation(opId: string): ArchiveOperationRow | null {
  return get<ArchiveOperationRow>('SELECT * FROM archive_operations WHERE id = ?', opId) ?? null;
}

export function listArchiveOperations(
  options: { state?: ArchiveOperationState; taskId?: number } = {},
): ArchiveOperationRow[] {
  const clauses: string[] = [];
  const params: (string | number | null)[] = [];
  if (options.state) {
    clauses.push('state = ?');
    params.push(options.state);
  }
  if (options.taskId !== undefined) {
    clauses.push('task_id = ?');
    params.push(options.taskId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return all<ArchiveOperationRow>(
    `SELECT * FROM archive_operations ${where} ORDER BY created_at ASC`,
    ...params,
  );
}

export function pendingArchiveIntentCount(): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM archive_operations WHERE state = ?`,
    ARCHIVE_OPERATION_STATES.intent,
  );
  return Number(row?.n ?? 0);
}

function setArchiveOperationState(
  opId: string,
  state: ArchiveOperationState,
  at: string = new Date().toISOString(),
): void {
  run('UPDATE archive_operations SET state = ?, updated_at = ? WHERE id = ?', state, at, opId);
}

export function publishArchiveOperation(opId: string): void {
  setArchiveOperationState(opId, ARCHIVE_OPERATION_STATES.published);
}

export function conflictArchiveOperation(opId: string): void {
  setArchiveOperationState(opId, ARCHIVE_OPERATION_STATES.conflict);
}

export function failArchiveOperation(opId: string, at?: string): void {
  setArchiveOperationState(opId, ARCHIVE_OPERATION_STATES.failed, at);
}

export function cancelArchiveOperation(opId: string): void {
  setArchiveOperationState(opId, ARCHIVE_OPERATION_STATES.cancelled);
}

export interface CreateArchiveIntentInput {
  id: string;
  taskId: number;
  episodeId: number;
  targetPath: string;
  tempPath: string;
  stagedPath: string;
  expectedSize: number;
  expectedSha256: string;
}

/** Persist the publication intent before the media volume is touched. */
export function createArchiveIntent(input: CreateArchiveIntentInput): void {
  const createdAt = nowIso();
  run(
    `INSERT INTO archive_operations
       (id, task_id, episode_id, target_path, temp_path, staged_path, expected_size,
        expected_sha256, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.taskId,
    input.episodeId,
    input.targetPath,
    input.tempPath,
    input.stagedPath,
    input.expectedSize,
    input.expectedSha256,
    ARCHIVE_OPERATION_STATES.intent,
    createdAt,
    createdAt,
  );
}

export function archiveOperationDto(row: ArchiveOperationRow): Record<string, unknown> {
  return {
    id: row.id,
    taskId: row.task_id,
    episodeId: row.episode_id,
    targetPath: row.target_path,
    tempPath: row.temp_path,
    stagedPath: row.staged_path,
    expectedSize: row.expected_size,
    expectedSha256: row.expected_sha256,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* --------------------------------------------------------- media_files */

/**
 * Idempotently write the media_files row for a published target.
 * Returns `conflict` when the path is already recorded with other content.
 */
export function ensureMediaFileRecord(input: {
  dramaId: number;
  episodeId: number;
  taskId: number | null;
  quality: string | null;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  segmentIndex?: number | null;
  mergedAt?: string | null;
  mergedSegmentCount?: number | null;
  durationSeconds?: number | null;
}): { mediaFile: MediaFileRow; conflict: boolean } {
  const existing = get<MediaFileRow>('SELECT * FROM media_files WHERE path = ?', input.relativePath);
  if (existing) {
    return { mediaFile: existing, conflict: existing.sha256 !== input.sha256 };
  }
  const createdAt = nowIso();
  run(
    `INSERT INTO media_files
       (drama_id, episode_id, task_id, quality, path, size_bytes, sha256, verify_state,
        segment_index, merged_at, merged_segment_count, duration_seconds, archived_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO NOTHING`,
    input.dramaId,
    input.episodeId,
    input.taskId,
    input.quality,
    input.relativePath,
    input.sizeBytes,
    input.sha256,
    VERIFY_STATES.verified,
    input.segmentIndex ?? null,
    input.mergedAt ?? null,
    input.mergedSegmentCount ?? null,
    input.durationSeconds ?? null,
    createdAt,
    createdAt,
  );
  const row = get<MediaFileRow>('SELECT * FROM media_files WHERE path = ?', input.relativePath);
  if (!row) throw new Error(`failed to persist media file ${input.relativePath}`);
  return { mediaFile: row, conflict: row.sha256 !== input.sha256 };
}

/* --------------------------------------------------------- exclusive publish */

export type PublishOutcome = 'new' | 'copied' | 'claimed' | 'conflict' | 'unsupported';

export interface PublishResult {
  outcome: PublishOutcome;
  reason?: string;
  targetSha256?: string;
  bytes?: number;
}

const LINK_FALLBACK_ERRORS = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES']);

function errnoCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException).code ?? 'unknown');
}

/**
 * Exclusive publish primitive:
 *  1. `link(temp, target)` — same volume, atomic, never overwrites.
 *  2. EEXIST → compare target hash: same = claim, different = conflict.
 *  3. EXDEV/EPERM/ENOTSUP → `copyFile(temp, target, COPYFILE_EXCL)`.
 *  4. Any other failure = storage does not support no-overwrite publishing →
 *     the caller must stop with needs_review, never silently downgrade.
 */
export async function publishExclusive(
  tempPath: string,
  targetPath: string,
  expectedSha256: string,
): Promise<PublishResult> {
  try {
    await link(tempPath, targetPath);
    return { outcome: 'new' };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') return compareExistingTarget(tempPath, targetPath, expectedSha256);
    if (!LINK_FALLBACK_ERRORS.has(code)) {
      return {
        outcome: 'unsupported',
        reason: `无法建立防覆盖发布（link 失败: ${code}），已保留暂存文件`,
      };
    }
  }
  try {
    await copyFile(tempPath, targetPath, constants.COPYFILE_EXCL);
    const info = await stat(targetPath);
    return { outcome: 'copied', bytes: info.size };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') return compareExistingTarget(tempPath, targetPath, expectedSha256);
    return {
      outcome: 'unsupported',
      reason: `存储不支持防覆盖发布（独占复制失败: ${code}），已保留暂存文件`,
    };
  }
}

async function compareExistingTarget(
  tempPath: string,
  targetPath: string,
  expectedSha256: string,
): Promise<PublishResult> {
  const targetSha256 = await sha256File(targetPath);
  if (targetSha256 === expectedSha256) {
    await safeUnlink(tempPath);
    return { outcome: 'claimed', targetSha256 };
  }
  return {
    outcome: 'conflict',
    targetSha256,
    reason: `目标文件已存在且内容不同（目标 sha256 ${targetSha256.slice(0, 12)}…，期望 ${expectedSha256.slice(0, 12)}…）`,
  };
}

/* ------------------------------------------------------------- paths */

/**
 * 把绝对目标路径转回 `media_files.path` 的相对形式：
 *  - 落在 downloadsDir 暂存根（`.merge-staging`）下 → `@staging/<rest>`；
 *  - 落在 mediaDir 下 → media 相对路径（旧行为）；
 *  - 两处都不在 → 原样返回绝对路径（保持旧行为）。
 */
export function toMediaRelativePath(absolutePath: string): string {
  const settings = getSettings();
  const mediaDir = path.resolve(settings.mediaDir);
  const absolute = path.resolve(absolutePath);
  const stagedRoot = path.resolve(stagedMediaRoot(settings.downloadsDir));
  const stagedRelative = path.relative(stagedRoot, absolute);
  if (stagedRelative !== '' && !stagedRelative.startsWith('..') && !path.isAbsolute(stagedRelative)) {
    return `${STAGED_MEDIA_PREFIX}${stagedRelative.split(path.sep).join('/')}`;
  }
  const relative = path.relative(mediaDir, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return absolute;
  return relative.split(path.sep).join('/');
}

async function targetFacts(targetPath: string): Promise<{ size: number; sha256: string }> {
  const size = (await stat(targetPath)).size;
  const sha256 = await sha256File(targetPath);
  return { size, sha256 };
}

/* ------------------------------------------------- normal archive outcome */

export interface ArchivePublicationOutcome {
  kind: 'completed' | 'needs_review';
  mediaFileId?: number;
  errorCode?: string;
  errorMessage?: string;
  archiveOpId?: string;
}

export interface PublishArchivedTargetInput {
  task: TaskRow;
  archiveOpId: string;
  episodeId: number;
  dramaId: number;
  relativeTargetPath: string;
  targetPath: string;
  tempPath: string;
  stagedPath: string;
  expectedSize: number;
  expectedSha256: string;
  quality: string | null;
  segmentIndex: number | null;
  /** Archive progress reporter transitions, called at HEAD's exact points. */
  hooks?: { failProgress?: () => void; finishProgress?: () => void };
}

async function cleanupPublishedStaging(stagedPath: string): Promise<void> {
  const attemptDir = path.dirname(stagedPath);
  await rm(attemptDir, { recursive: true, force: true });
  await rmdir(path.dirname(attemptDir)).catch(() => undefined);
}

/**
 * Settle the publication of an archive temp file that was already verified:
 * exclusive publish → media_files → archive_operations → staging cleanup →
 * archive event. Returns the outcome `download.applyArchiveOutcome` maps to a
 * task state.
 */
export async function publishArchivedTarget(
  input: PublishArchivedTargetInput,
): Promise<ArchivePublicationOutcome> {
  const { task, archiveOpId: opId } = input;
  const published = await publishExclusive(input.tempPath, input.targetPath, input.expectedSha256);
  if (published.outcome === 'conflict') {
    input.hooks?.failProgress?.();
    conflictArchiveOperation(opId);
    await safeUnlink(input.tempPath);
    recordEvent({
      category: 'archive',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `同名文件内容冲突，保留原件与暂存：${input.relativeTargetPath}`,
      data: { archiveOpId: opId, targetSha256: published.targetSha256 },
    });
    return {
      kind: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: published.reason ?? '目标文件已存在且内容不同',
      archiveOpId: opId,
    };
  }
  if (published.outcome === 'unsupported') {
    input.hooks?.failProgress?.();
    failArchiveOperation(opId);
    await safeUnlink(input.tempPath);
    recordEvent({
      category: 'archive',
      severity: 'error',
      refType: 'task',
      refId: task.id,
      message: published.reason ?? '存储不支持防覆盖发布',
      data: { archiveOpId: opId },
    });
    return {
      kind: 'needs_review',
      errorCode: 'publish_unsupported',
      errorMessage: published.reason ?? '存储不支持防覆盖发布，已保留暂存文件，禁止静默覆盖',
      archiveOpId: opId,
    };
  }

  if (published.outcome !== 'claimed') {
    await safeUnlink(input.tempPath);
  }
  const record = ensureMediaFileRecord({
    dramaId: input.dramaId,
    episodeId: input.episodeId,
    taskId: task.id,
    quality: input.quality,
    relativePath: input.relativeTargetPath,
    sizeBytes: input.expectedSize,
    sha256: input.expectedSha256,
    segmentIndex: input.segmentIndex,
  });
  if (record.conflict) {
    input.hooks?.failProgress?.();
    conflictArchiveOperation(opId);
    return {
      kind: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: `媒体记录已存在且哈希不同（${record.mediaFile.sha256.slice(0, 12)}…）`,
      archiveOpId: opId,
    };
  }
  publishArchiveOperation(opId);
  input.hooks?.finishProgress?.();
  await cleanupPublishedStaging(input.stagedPath);
  recordEvent({
    category: 'archive',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 已入库：${input.relativeTargetPath}`,
    data: {
      archiveOpId: opId,
      mediaFileId: record.mediaFile.id,
      outcome: published.outcome,
      sha256: input.expectedSha256,
    },
  });
  return { kind: 'completed', mediaFileId: record.mediaFile.id, archiveOpId: opId };
}

/* ------------------------------------------------- startup: expired lease */

/**
 * task-21: if the target file already exists and matches the verified
 * expectation (archive intent first, else the verified staged attempt), finish
 * the task directly: write media_files, close the attempt, drop staging/temp and
 * mark completed. Never requeue over an already-published publication.
 */
export async function adoptPublishedTarget(
  task: TaskRow,
  targetAbs: string,
): Promise<'completed' | 'conflict' | 'none'> {
  const ops = listArchiveOperations({ taskId: task.id });
  const intent = [...ops].reverse().find((op) => op.state === 'intent') ?? null;
  // 暂存分段的归档目标在 downloadsDir 暂存根，不在 mediaDir；这里以 intent 的
  // target_path 为准认领已发布文件，避免拿 task.target_path（mediaDir 里的规范名）
  // 误判同名冲突。旧流程（intent 指向 mediaDir）行为不变。
  const intentStaged = intent !== null && isStagedMediaPath(toMediaRelativePath(intent.target_path));
  const effectiveTarget = intentStaged && intent ? intent.target_path : targetAbs;
  if (!(await pathExists(effectiveTarget))) return 'none';
  const attempt = latestStagedAttempt(task.id);
  const expectedSize = intent?.expected_size ?? attempt?.bytes ?? null;
  const expectedSha = intent?.expected_sha256 ?? attempt?.sha256 ?? null;
  if (expectedSize === null || expectedSha === null || !task.episode_id) return 'none';

  const facts = await targetFacts(effectiveTarget);
  if (facts.size !== expectedSize || facts.sha256 !== expectedSha) {
    if (intent) conflictArchiveOperation(intent.id);
    markTaskNeedsReview(task, {
      errorCode: 'archive_conflict',
      errorMessage: '启动对账发现同名目标内容不一致，保留暂存待核对',
    });
    recordEvent({
      category: 'recovery',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 启动对账发现同名目标内容不一致，保留暂存并转人工核对`,
      data: { targetPathPresent: true, expectedSize, actualSize: facts.size },
    });
    return 'conflict';
  }

  const episode = get<{ id: number; drama_id: number }>(
    'SELECT id, drama_id FROM episodes WHERE id = ?',
    task.episode_id,
  );
  if (!episode) return 'none';
  const record = ensureMediaFileRecord({
    dramaId: episode.drama_id,
    episodeId: task.episode_id,
    taskId: task.id,
    quality: task.target_quality,
    relativePath: toMediaRelativePath(effectiveTarget),
    sizeBytes: expectedSize,
    sha256: expectedSha,
    segmentIndex: task.segment_index,
  });
  if (record.conflict) {
    if (intent) conflictArchiveOperation(intent.id);
    markTaskNeedsReview(task, {
      errorCode: 'archive_conflict',
      errorMessage: '启动对账发现媒体记录与已发布目标哈希不一致',
    });
    return 'conflict';
  }
  if (intent) publishArchiveOperation(intent.id);
  if (attempt?.staged_path) {
    // Remove the whole task staging tree (attempt dir + empty task dir).
    await rm(path.dirname(path.dirname(attempt.staged_path)), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
  for (const op of ops) await safeUnlink(op.temp_path);
  completeTask(task, {
    progressBytes: expectedSize,
    attempt: attempt
      ? {
          id: attempt.id,
          state: 'completed',
          bytes: expectedSize,
          totalBytes: expectedSize,
          sha256: expectedSha,
        }
      : undefined,
  });
  recordEvent({
    category: 'recovery',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 启动对账发现已发布目标，直接完成（不重新下载）`,
    data: { mediaFileId: record.mediaFile.id, sizeBytes: expectedSize },
  });
  return 'completed';
}

/* ----------------------------------------------------- startup: intent op */

/**
 * Resolve one publication intent against the file system.
 * - target exists with expected size+hash → write media_files, mark published;
 * - target exists with other content → conflict (keep both copies, needs_review);
 * - target missing → drop the intent and retry the task.
 */
export async function resolveArchiveIntent(
  op: ArchiveOperationRow,
  task: TaskRow | null,
): Promise<'published' | 'dropped' | 'conflict' | 'unresolved'> {
  try {
    if (await pathExists(op.target_path)) {
      const actualSha = await sha256File(op.target_path);
      const size = (await stat(op.target_path)).size;
      if (actualSha !== op.expected_sha256 || size !== op.expected_size) {
        conflictArchiveOperation(op.id);
        if (task) {
          markTaskNeedsReview(task, {
            errorCode: 'archive_conflict',
            errorMessage: '目标文件已存在且与预期内容不同，保留双方副本待核对',
          });
        }
        recordEvent({
          category: 'recovery',
          severity: 'warning',
          refType: 'task',
          refId: op.task_id,
          message: `归档对账发现同名冲突：${op.target_path}`,
          data: { archiveOpId: op.id },
        });
        return 'conflict';
      }
      const episode = get<{ id: number; drama_id: number }>(
        'SELECT id, drama_id FROM episodes WHERE id = ?',
        op.episode_id,
      );
      if (!episode) {
        failArchiveOperation(op.id);
        return 'unresolved';
      }
      const relativePath = toMediaRelativePath(op.target_path);
      const record = ensureMediaFileRecord({
        dramaId: episode.drama_id,
        episodeId: op.episode_id,
        taskId: op.task_id,
        quality: task?.target_quality ?? null,
        relativePath,
        sizeBytes: op.expected_size,
        sha256: op.expected_sha256,
        segmentIndex: task?.segment_index ?? null,
      });
      if (record.conflict) {
        conflictArchiveOperation(op.id);
        return 'conflict';
      }
      publishArchiveOperation(op.id);
      if (op.staged_path) {
        await rm(path.dirname(op.staged_path), { recursive: true, force: true }).catch(() => undefined);
      }
      await safeUnlink(op.temp_path);
      if (task) {
        completeTask(task, { progressBytes: op.expected_size });
      }
      recordEvent({
        category: 'recovery',
        refType: 'task',
        refId: op.task_id,
        message: `归档对账完成：目标文件存在且哈希匹配，已补写媒体记录（${relativePath}）`,
        data: { archiveOpId: op.id, mediaFileId: record.mediaFile.id },
      });
      return 'published';
    }

    // Target does not exist: drop the intent and retry from staging.
    run('DELETE FROM archive_operations WHERE id = ?', op.id);
    await safeUnlink(op.temp_path);
    if (task) {
      const exhausted = task.attempts >= task.max_attempts;
      settleMissingArchiveTarget(task, {
        exhausted,
        retryAt: new Date().toISOString(),
      });
    }
    recordEvent({
      category: 'recovery',
      severity: 'warning',
      refType: 'task',
      refId: op.task_id,
      message: '归档对账：目标文件不存在，删除发布意图并重新排队',
      data: { archiveOpId: op.id },
    });
    return 'dropped';
  } catch (error) {
    recordEvent({
      category: 'recovery',
      severity: 'error',
      refType: 'task',
      refId: op.task_id,
      message: `归档对账失败: ${(error as Error).message}`,
      data: { archiveOpId: op.id },
    });
    return 'unresolved';
  }
}

/* ------------------------------------------------- startup: published op */

/** The op says published; make sure the DB rows and task state agree. */
export async function finalizePublishedOperation(op: ArchiveOperationRow, task: TaskRow): Promise<boolean> {
  const episode = get<{ id: number; drama_id: number }>(
    'SELECT id, drama_id FROM episodes WHERE id = ?',
    op.episode_id,
  );
  if (!episode) return false;
  if (!(await pathExists(op.target_path))) {
    failArchiveOperation(op.id);
    markMediaFileMissingByPath(toMediaRelativePath(op.target_path));
    markTaskNeedsReview(task, {
      errorCode: 'published_file_missing',
      errorMessage: '发布记录存在但目标文件缺失，需人工核对',
      resultUnknown: true,
    });
    return false;
  }
  const record = ensureMediaFileRecord({
    dramaId: episode.drama_id,
    episodeId: op.episode_id,
    taskId: op.task_id,
    quality: task.target_quality,
    relativePath: toMediaRelativePath(op.target_path),
    sizeBytes: op.expected_size,
    sha256: op.expected_sha256,
    segmentIndex: task.segment_index,
  });
  if (record.conflict) {
    conflictArchiveOperation(op.id);
    markTaskNeedsReview(task, {
      errorCode: 'archive_conflict',
      errorMessage: '媒体记录与目标文件哈希不一致',
    });
    return false;
  }
  if (op.staged_path) {
    await rm(path.dirname(op.staged_path), { recursive: true, force: true }).catch(() => undefined);
  }
  await safeUnlink(op.temp_path);
  const completed = completeTask(task);
  if (completed) {
    recordEvent({
      category: 'recovery',
      refType: 'task',
      refId: task.id,
      message: `归档崩溃窗口对账：任务 #${task.id} 已补记媒体并完成`,
      data: { archiveOpId: op.id, mediaFileId: record.mediaFile.id },
    });
  }
  return completed !== null;
}

/* ------------------------------------------- normal archive task outcome */

export const DEFAULT_RETRY_BACKOFF_MS = 10_000;

export function nextRetryIso(delayMs: number): string {
  return new Date(Date.now() + Math.max(0, delayMs)).toISOString();
}

export interface PublicationArchiveOutcome {
  kind: (typeof TASK_ARCHIVE_OUTCOMES)[number];
  mediaFileId?: number;
  errorCode?: string;
  errorMessage?: string;
  nextRetryAt?: string;
  archiveOpId?: string;
}

interface RetryDisposition {
  code: string;
  message: string;
  retryAfterMs?: number;
}

async function cleanupOutcomeStaging(stagedPath: string): Promise<void> {
  const attemptDir = path.dirname(stagedPath);
  await rm(attemptDir, { recursive: true, force: true }).catch(() => undefined);
  await rmdir(path.dirname(attemptDir)).catch(() => undefined);
}

/**
 * Map one archive outcome onto the task row (and close the attempt first, as
 * D1's named transitions require). A stale outcome — the task was requeued or
 * taken over while archiving — is discarded without touching anything.
 */
export async function applyArchiveOutcome(
  task: TaskRow,
  outcome: PublicationArchiveOutcome,
  input: { attemptId: number | null; stagedPath: string; leaseMs: number },
): Promise<void> {
  const current = getTaskRow(task.id);
  if (!current) return;
  // A lease reclaim may have requeued/handed the task to a new owner while the
  // archive was still running. The stale outcome must not overwrite that state,
  // bump the attempt or delete the staged file the retry depends on.
  if (current.generation !== task.generation || current.state !== 'archiving') {
    recordEvent({
      category: 'recovery',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 归档结果已丢弃：任务已被重新排队/接管`,
      data: {
        outcome: outcome.kind,
        staleGeneration: task.generation,
        currentGeneration: current.generation,
        currentState: current.state,
      },
    });
    return;
  }
  switch (outcome.kind) {
    case 'completed': {
      const completed = completeTask(current, {
        progressBytes: current.total_bytes ?? current.progress_bytes,
        attempt: input.attemptId
          ? {
              id: input.attemptId,
              state: 'completed',
              bytes: current.total_bytes ?? current.progress_bytes,
              totalBytes: current.total_bytes,
            }
          : undefined,
      });
      if (completed) {
        recordEvent({
          category: 'task',
          refType: 'task',
          refId: task.id,
          message: `任务 #${task.id} 已完成入库`,
          data: { mediaFileId: outcome.mediaFileId },
        });
      }
      return;
    }
    case 'waiting_storage': {
      const errorCode = outcome.errorCode ?? 'storage_unavailable';
      const errorMessage = outcome.errorMessage ?? '媒体目录不可用';
      waitTaskForStorage(current, {
        errorCode,
        errorMessage,
        clearArchiveProgress: true,
        attempt: input.attemptId
          ? { id: input.attemptId, state: 'waiting_storage', errorCode, errorMessage }
          : undefined,
      });
      return;
    }
    case 'needs_review': {
      const errorCode = outcome.errorCode ?? 'needs_review';
      const errorMessage = outcome.errorMessage ?? '需要人工核对';
      markTaskNeedsReview(current, {
        errorCode,
        errorMessage,
        clearArchiveProgress: true,
        attempt: input.attemptId
          ? { id: input.attemptId, state: 'needs_review', errorCode, errorMessage }
          : undefined,
      });
      return;
    }
    case 'retry_scheduled': {
      const errorCode = outcome.errorCode ?? 'archive_failed';
      const errorMessage = outcome.errorMessage ?? '归档失败';
      // task-21: keep the verified staged file so the retry re-archives it
      // instead of downloading it again (archive copy failures are transient).
      await scheduleRetryOrFail(
        current,
        {
          code: errorCode,
          message: errorMessage,
          retryAfterMs: outcome.nextRetryAt ? 0 : DEFAULT_RETRY_BACKOFF_MS,
        },
        {
          attempt: input.attemptId
            ? { id: input.attemptId, state: 'failed', errorCode, errorMessage }
            : undefined,
          clearArchiveProgress: true,
        },
      );
      return;
    }
    case 'cancelled': {
      if (input.attemptId) closeCancelledAttempt(input.attemptId);
      await cleanupOutcomeStaging(input.stagedPath);
      releaseCancelledArchiveTask(current);
      return;
    }
    default:
      return;
  }
}

/**
 * "Other" failures (unknown errors, flood waits, truncation retries) count
 * against the hard-failure budget and schedule the next attempt or fail.
 */
export async function scheduleRetryOrFail(
  task: TaskRow,
  disposition: RetryDisposition,
  options: { attempt?: AttemptResult; clearArchiveProgress?: boolean } = {},
): Promise<void> {
  const current = getTaskRow(task.id) ?? task;
  const hard = (current.hard_failures ?? 0) + 1;
  const limit = Math.max(1, current.max_attempts);
  if (hard >= limit) {
    const row = failTaskAfterHardExhausted(current, {
      errorMessage: `${disposition.message}（硬失败 ${hard}/${limit} 次）`,
      hardFailures: hard,
      attempt: options.attempt,
      clearArchiveProgress: options.clearArchiveProgress,
    });
    if (row) {
      recordEvent({
        category: 'task.failed_permanently',
        severity: 'error',
        refType: 'task',
        refId: task.id,
        message: `任务 #${task.id} 硬失败次数用尽（${hard}/${limit}），失败：${disposition.message}`,
        data: { hardFailures: hard },
      });
    }
    return;
  }
  const nextRetryAt = nextRetryIso(disposition.retryAfterMs ?? DEFAULT_RETRY_BACKOFF_MS);
  const row = retryTaskAfterHardFailure(current, {
    errorCode: disposition.code,
    errorMessage: disposition.message,
    retryAt: nextRetryAt,
    hardFailures: hard,
    attempt: options.attempt,
    clearArchiveProgress: options.clearArchiveProgress,
  });
  if (row) {
    recordEvent({
      category: 'task',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 计划于 ${nextRetryAt} 重试（${disposition.code}，硬失败第 ${hard}/${limit} 次）`,
      data: { hardFailures: hard },
    });
  }
}
