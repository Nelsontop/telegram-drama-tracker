import path from 'node:path';
import { rm, stat } from 'node:fs/promises';
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { pathExists, safeUnlink, sha256File } from '../lib/util.ts';
import { getAdapter, getRuntime } from '../runtime.ts';
import type { WebAdapter, WebMessage } from '../adapters/types.ts';
import { getDb } from '../db/index.ts';
import { getSettings, probeStorage } from './settings.ts';
import {
  ensureMediaFileRecord,
  listArchiveOperations,
  requiredStorageBytes,
  resolveMediaAbsolutePath,
  volumeFreeBytes,
  type ArchiveOperationRow,
} from './archive.ts';
import * as queue from './task-queue.ts';
import type { TaskRow } from './task-queue.ts';
import {
  findDrama,
  findSource,
  resumeStagedTask,
  DEFAULT_LEASE_MS,
  type CandidateRow,
} from './download.ts';
import { ingestCandidateMessages } from './scheduler.ts';
import type { SubscriptionRow } from './subscriptions.ts';
import { matchContextFor } from './match-context.ts';
import { requestMovie, requestUnits } from './queueing.ts';
import { identify, multiSegmentUnits, unitKey, usableMediaSql } from './units.ts';
import { matchMessage } from './matcher.ts';

/**
 * Startup / tick reconciliation between SQLite and the media volume
 * (contract §5 "启动对账", plan §7.7). There is no cross-system transaction:
 * we persist the publication intent first, then verify the file system on the
 * next tick/startup and finish or roll back the intent.
 */

export interface ReconcileSummary {
  reclaimedLeases: number;
  archivePublished: number;
  archiveDropped: number;
  archiveConflicts: number;
  completedFromArchive: number;
  tempCleaned: number;
  missingMediaFiles: number;
}

/** Execute startup reconciliation once per opens database handle. */
const reconciledDbs = new WeakSet<object>();

/**
 * This process's lease owner (`worker-<pid>-<ts>`), or null when the runtime is
 * not initialized yet. Lease recovery uses it to leave our own in-flight leases
 * alone: on 2026-12-05 a stalled event loop let the same process reclaim the
 * download it was still running. Reading it must never break reconciliation, so
 * an uninitialized runtime simply yields null (the historical "reclaim all"
 * behavior, which is what unit tests without a runtime expect).
 */
function currentLeaseOwner(): string | null {
  try {
    return getRuntime().workerLeaseOwner ?? null;
  } catch {
    return null;
  }
}

export async function ensureStartupReconcile(): Promise<void> {
  const db = getDb();
  if (reconciledDbs.has(db)) return;
  reconciledDbs.add(db);
  try {
    const summary = await reconcileOnStartup();
    recordEvent({
      category: 'recovery',
      message: '启动对账完成',
      data: summary,
    });
  } catch (error) {
    recordEvent({
      category: 'recovery',
      severity: 'error',
      message: `启动对账失败: ${(error as Error).message}`,
    });
  }
}

export async function reconcileOnStartup(now: Date = new Date()): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = {
    reclaimedLeases: 0,
    archivePublished: 0,
    archiveDropped: 0,
    archiveConflicts: 0,
    completedFromArchive: 0,
    tempCleaned: 0,
    missingMediaFiles: 0,
  };

  // task-21: ADOPT already-published targets BEFORE requeueing expired leases.
  // The real incident: a full archive copy finished (UNC target written) and the
  // process restarted while still in `archiving`; the old order requeued the task
  // as a download (and marked the intent failed), losing a 2.8GB publication.
  // Checking the target first makes a finished publication win over a retry.
  for (const task of queue.expiredLeaseTasks(now, { excludeOwner: currentLeaseOwner() })) {
    const adopted = await adoptPublishedTarget(task);
    if (adopted === 'completed') summary.completedFromArchive += 1;
    else if (adopted === 'conflict') summary.archiveConflicts += 1;
  }

  // 1. Resolve durable publication intents left behind by a crash.
  for (const op of listArchiveOperations({ state: 'intent' })) {
    const task = queue.getTaskRow(op.task_id);
    const result = await resolveArchiveIntent(op, task);
    if (result === 'published') summary.archivePublished += 1;
    else if (result === 'dropped') summary.archiveDropped += 1;
    else if (result === 'conflict') summary.archiveConflicts += 1;
  }

  // 2. Crash window after publish but before media_files/task completion.
  for (const op of listArchiveOperations({ state: 'published' })) {
    const task = queue.getTaskRow(op.task_id);
    if (!task) continue;
    if (task.state === 'completed') continue;
    if (await finalizePublishedOperation(op, task)) summary.completedFromArchive += 1;
  }

  // 3. Only now requeue the remaining expired leases (verified staging is kept by
  // `requeueExpiredLeases`, so those retries skip the download too).
  summary.reclaimedLeases = await reclaimExpiredLeases(now);

  // 4. Leftover hidden temp files from terminal archive operations.
  for (const op of listArchiveOperations()) {
    if (op.state === 'intent' || op.state === 'published') continue;
    if (await pathExists(op.temp_path)) {
      await safeUnlink(op.temp_path);
      summary.tempCleaned += 1;
    }
  }

  // 5. Media records whose file vanished are flagged, never deleted silently.
  summary.missingMediaFiles = await syncMediaFileStates();

  return summary;
}

/**
 * task-21: if the target file already exists and matches the verified
 * expectation (archive intent first, else the verified staged attempt), finish
 * the task directly: write media_files, close the attempt, drop staging/temp and
 * mark completed. Never requeue over an already-published publication.
 */
async function adoptPublishedTarget(task: TaskRow): Promise<'completed' | 'conflict' | 'none'> {
  const targetAbs = resolveMediaAbsolutePath(task.target_path);
  if (!(await pathExists(targetAbs))) return 'none';
  const ops = listArchiveOperations({ taskId: task.id });
  const intent = [...ops].reverse().find((op) => op.state === 'intent') ?? null;
  const attempt = queue.latestStagedAttempt(task.id);
  const expectedSize = intent?.expected_size ?? attempt?.bytes ?? null;
  const expectedSha = intent?.expected_sha256 ?? attempt?.sha256 ?? null;
  if (expectedSize === null || expectedSha === null || !task.episode_id) return 'none';

  const size = (await stat(targetAbs)).size;
  const sha = await sha256File(targetAbs);
  if (size !== expectedSize || sha !== expectedSha) {
    if (intent) updateArchiveState(intent.id, 'conflict');
    queue.transitionTask(task, {
      state: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: '启动对账发现同名目标内容不一致，保留暂存待核对',
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    recordEvent({
      category: 'recovery',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 启动对账发现同名目标内容不一致，保留暂存并转人工核对`,
      data: { targetPathPresent: true, expectedSize, actualSize: size },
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
    relativePath: toMediaRelativePath(targetAbs),
    sizeBytes: expectedSize,
    sha256: expectedSha,
    segmentIndex: task.segment_index,
  });
  if (record.conflict) {
    if (intent) updateArchiveState(intent.id, 'conflict');
    queue.transitionTask(task, {
      state: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: '启动对账发现媒体记录与已发布目标哈希不一致',
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    return 'conflict';
  }
  if (intent) updateArchiveState(intent.id, 'published');
  if (attempt) {
    queue.finishAttempt(attempt.id, {
      state: 'completed',
      bytes: expectedSize,
      totalBytes: expectedSize,
      sha256: expectedSha,
    });
  }
  if (attempt?.staged_path) {
    // Remove the whole task staging tree (attempt dir + empty task dir).
    await rm(path.dirname(path.dirname(attempt.staged_path)), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
  for (const op of ops) await safeUnlink(op.temp_path);
  queue.transitionTask(task, {
    state: 'completed',
    errorCode: null,
    errorMessage: null,
    resultUnknown: false,
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    progressBytes: expectedSize,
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

/**
 * Handle expired leases. task-14: implementation moved into
 * `task-queue.requeueExpiredLeases()` so the download worker and startup
 * reconciliation share one policy: interruptions are requeued (counted against
 * the independent recovery budget) instead of being failed via `attempts`.
 *
 * The current process owner is resolved here and passed down, so this process
 * never reclaims a lease it still holds itself (2026-12-05 incident: an event
 * loop stall punched through keep-alive and the same process requeued its own
 * in-flight download, deleting the staging tree it was still writing).
 */
export async function reclaimExpiredLeases(now: Date = new Date()): Promise<number> {
  return queue.requeueExpiredLeases(now, { owner: currentLeaseOwner() });
}

/**
 * Resolve one publication intent against the file system.
 * - target exists with expected size+hash → write media_files, mark published;
 * - target exists with other content → conflict (keep both copies, needs_review);
 * - target missing → drop the intent and retry the task.
 */
async function resolveArchiveIntent(
  op: ArchiveOperationRow,
  task: TaskRow | null,
): Promise<'published' | 'dropped' | 'conflict' | 'unresolved'> {
  try {
    if (await pathExists(op.target_path)) {
      const actualSha = await sha256File(op.target_path);
      const size = (await stat(op.target_path)).size;
      if (actualSha !== op.expected_sha256 || size !== op.expected_size) {
        updateArchiveState(op.id, 'conflict');
        if (task) {
          queue.transitionTask(task, {
            state: 'needs_review',
            errorCode: 'archive_conflict',
            errorMessage: '目标文件已存在且与预期内容不同，保留双方副本待核对',
            resultUnknown: false,
            leaseOwner: null,
            leaseExpiresAt: null,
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
        updateArchiveState(op.id, 'failed');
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
        updateArchiveState(op.id, 'conflict');
        return 'conflict';
      }
      updateArchiveState(op.id, 'published');
      if (op.staged_path) {
        await rm(path.dirname(op.staged_path), { recursive: true, force: true }).catch(() => undefined);
      }
      await safeUnlink(op.temp_path);
      if (task) {
        queue.transitionTask(task, {
          state: 'completed',
          errorCode: null,
          errorMessage: null,
          resultUnknown: false,
          nextRetryAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          progressBytes: op.expected_size,
        });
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
      queue.transitionTask(task, {
        state: exhausted ? 'failed' : 'retry_scheduled',
        errorCode: 'archive_target_missing',
        errorMessage: exhausted
          ? '归档目标缺失且重试次数用尽'
          : '归档目标文件不存在，已删除意图并重新排队',
        nextRetryAt: exhausted ? null : new Date().toISOString(),
        resultUnknown: false,
        leaseOwner: null,
        leaseExpiresAt: null,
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

/** The op says published; make sure the DB rows and task state agree. */
async function finalizePublishedOperation(
  op: ArchiveOperationRow,
  task: TaskRow,
): Promise<boolean> {
  const episode = get<{ id: number; drama_id: number }>(
    'SELECT id, drama_id FROM episodes WHERE id = ?',
    op.episode_id,
  );
  if (!episode) return false;
  if (!(await pathExists(op.target_path))) {
    updateArchiveState(op.id, 'failed');
    run("UPDATE media_files SET verify_state = 'missing' WHERE path = ?", toMediaRelativePath(op.target_path));
    queue.transitionTask(task, {
      state: 'needs_review',
      errorCode: 'published_file_missing',
      errorMessage: '发布记录存在但目标文件缺失，需人工核对',
      resultUnknown: true,
      leaseOwner: null,
      leaseExpiresAt: null,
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
    updateArchiveState(op.id, 'conflict');
    queue.transitionTask(task, {
      state: 'needs_review',
      errorCode: 'archive_conflict',
      errorMessage: '媒体记录与目标文件哈希不一致',
      resultUnknown: false,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    return false;
  }
  if (op.staged_path) {
    await rm(path.dirname(op.staged_path), { recursive: true, force: true }).catch(() => undefined);
  }
  await safeUnlink(op.temp_path);
  const completed = queue.transitionTask(task, {
    state: 'completed',
    errorCode: null,
    errorMessage: null,
    resultUnknown: false,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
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

function updateArchiveState(opId: string, state: string): void {
  run('UPDATE archive_operations SET state = ?, updated_at = ? WHERE id = ?', state, new Date().toISOString(), opId);
}

function toMediaRelativePath(absolutePath: string): string {
  const mediaDir = path.resolve(getSettings().mediaDir);
  const absolute = path.resolve(absolutePath);
  const relative = path.relative(mediaDir, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return absolute;
  return relative.split(path.sep).join('/');
}

/** Flag media rows whose file is no longer visible; never delete the row. */
export async function syncMediaFileStates(): Promise<number> {
  const rows = all<{ id: number; path: string; size_bytes: number }>(
    `SELECT id, path, size_bytes FROM media_files WHERE ${usableMediaSql('media_files')}`,
  );
  let missing = 0;
  for (const row of rows) {
    let absolute: string;
    try {
      absolute = resolveMediaAbsolutePath(row.path);
    } catch {
      absolute = row.path;
    }
    if (!(await pathExists(absolute))) {
      run("UPDATE media_files SET verify_state = 'missing' WHERE id = ?", row.id);
      missing += 1;
      recordEvent({
        category: 'storage',
        severity: 'warning',
        refType: 'media_file',
        refId: row.id,
        message: `媒体文件缺失：${row.path}（记录保留，等待人工修复）`,
      });
    }
  }
  return missing;
}

/* ---------------------------------------------- package 1: daily reconcile */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Package 1: bounded lookback for the daily source-vs-media reconciliation. */
export const DEFAULT_RECONCILE_LOOKBACK_DAYS = 7;
export const DEFAULT_RECONCILE_MAX_PAGES = 20;
/**
 * Telegram 离线 / 未授权时对账的退避窗口：写 `deferred` 后 30 分钟内不再尝试，
 * 避免把当天唯一一次对账机会消耗在基础设施故障上（adapter 恢复后正常完成）。
 */
export const RECONCILE_DEFERRED_RETRY_MS = 30 * 60_000;
/** Package 1: waiting_network / waiting_auth tasks older than this go manual. */
export const WAITING_TASK_MANUAL_AFTER_MS = 3 * DAY_MS;

function envPositiveInt(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.trunc(value));
}

export interface DailyReconcileOptions {
  now?: Date;
  lookbackDays?: number;
  maxPages?: number;
  /** Used by tests / operators; bypasses the once-per-day, deferred and age guards. */
  force?: boolean;
  /** 覆盖 runtime adapter（测试注入离线/未授权状态用）；缺省取 `getAdapter()`。 */
  adapter?: WebAdapter;
}

export interface DailyReconcileSummary {
  skipped: boolean;
  reason?: string;
  sources: number;
  messages: number;
  gaps: number;
  tasksCreated: number;
  errors: number;
}

let reconcileInFlight = false;

/**
 * Daily full reconciliation (robustness review 包一 item 3): the source is the
 * authority for "which episodes really exist". Scan a bounded window (default
 * 7 days back from the newest message), match each subscription, and create
 * idempotent tasks for episodes that have no `media_files` row and no live task.
 *
 * The once-per-day guard is stored in `reconcile_runs`. A fresh installation is
 * left alone for the first day (there is no history to reconcile yet); an
 * existing installation reconciles on the next worker tick after deploy.
 */
export async function maybeRunDailyReconcile(
  options: DailyReconcileOptions = {},
): Promise<DailyReconcileSummary> {
  const now = options.now ?? new Date();
  const empty: DailyReconcileSummary = {
    skipped: true,
    sources: 0,
    messages: 0,
    gaps: 0,
    tasksCreated: 0,
    errors: 0,
  };
  const force = options.force === true;
  if (!force) {
    const earliest = get<{ created_at: string | null }>(
      'SELECT MIN(created_at) AS created_at FROM subscriptions WHERE enabled = 1',
    );
    if (!earliest?.created_at) return { ...empty, reason: 'no_enabled_subscription' };
    const age = now.getTime() - Date.parse(earliest.created_at);
    if (!Number.isFinite(age) || age < DAY_MS) return { ...empty, reason: 'subscription_too_new' };
    // Only a finished *scan* counts as today's run: a `deferred` row means the
    // adapter was offline / unauthorized, which must not burn the single daily
    // slot — it retries after RECONCILE_DEFERRED_RETRY_MS instead.
    const last = get<{ finished_at: string }>(
      `SELECT finished_at FROM reconcile_runs
        WHERE finished_at IS NOT NULL AND status IN ('completed', 'failed')
        ORDER BY finished_at DESC LIMIT 1`,
    );
    if (last?.finished_at) {
      const sinceLast = now.getTime() - Date.parse(last.finished_at);
      if (Number.isFinite(sinceLast) && sinceLast < DAY_MS) {
        return { ...empty, reason: 'already_ran_today' };
      }
    }
    // Deferred backoff: a turn that only observed "adapter not ready" retries
    // after 30 minutes instead of burning the day.
    const lastDeferred = get<{ finished_at: string }>(
      `SELECT finished_at FROM reconcile_runs
        WHERE status = 'deferred' AND finished_at IS NOT NULL
        ORDER BY finished_at DESC LIMIT 1`,
    );
    if (lastDeferred?.finished_at) {
      const since = now.getTime() - Date.parse(lastDeferred.finished_at);
      if (Number.isFinite(since) && since < RECONCILE_DEFERRED_RETRY_MS) {
        return { ...empty, reason: 'adapter_offline' };
      }
    }
  }
  if (reconcileInFlight) return { ...empty, reason: 'in_flight' };

  reconcileInFlight = true;
  const lookbackDays = Math.min(
    90,
    Math.max(1, Math.trunc(options.lookbackDays ?? envPositiveInt('RECONCILE_LOOKBACK_DAYS', DEFAULT_RECONCILE_LOOKBACK_DAYS, 90))),
  );
  const maxPages = Math.min(
    200,
    Math.max(1, Math.trunc(options.maxPages ?? envPositiveInt('RECONCILE_MAX_PAGES', DEFAULT_RECONCILE_MAX_PAGES, 200))),
  );
  const startedAt = now.toISOString();
  const runResult = run(
    `INSERT INTO reconcile_runs (started_at, lookback_days, status) VALUES (?, ?, 'running')`,
    startedAt,
    lookbackDays,
  );
  const runId = runResult.lastInsertRowid;
  const summary: DailyReconcileSummary = {
    skipped: false,
    sources: 0,
    messages: 0,
    gaps: 0,
    tasksCreated: 0,
    errors: 0,
  };

  try {
    const adapter = options.adapter ?? getAdapter();
    // Infrastructure failures (adapter offline / unauthorized) are not code
    // bugs and must not consume the daily slot: they write `deferred` and retry
    // in 30 minutes, which also keeps the watchdog from filing a dev job.
    let status: Awaited<ReturnType<WebAdapter['status']>>;
    try {
      status = await adapter.status();
    } catch (error) {
      const message = `Telegram 状态读取失败：${(error as Error).message}`;
      run(
        `UPDATE reconcile_runs
            SET finished_at = ?, status = 'deferred', errors = 0, error_message = ?
          WHERE id = ?`,
        now.toISOString(),
        message,
        runId,
      );
      recordEvent({
        severity: 'warning',
        category: 'reconcile',
        message: `每日对账延后：${message}；${RECONCILE_DEFERRED_RETRY_MS / 60_000} 分钟后重试`,
      });
      return { ...summary, skipped: true, reason: 'adapter_offline' };
    }
    if (status.state !== 'ready') {
      const message = `Telegram 尚未授权（${status.state}），对账延后`;
      run(
        `UPDATE reconcile_runs
            SET finished_at = ?, status = 'deferred', errors = 0, error_message = ?
          WHERE id = ?`,
        now.toISOString(),
        message,
        runId,
      );
      recordEvent({
        severity: 'warning',
        category: 'reconcile',
        message: `每日对账延后：${message}；${RECONCILE_DEFERRED_RETRY_MS / 60_000} 分钟后重试`,
      });
      return { ...summary, skipped: true, reason: 'adapter_offline' };
    }
    const sources = all<{ id: number; channel_key: string }>(
      `SELECT DISTINCT s.id, s.channel_key
         FROM sources s
         JOIN subscriptions sub ON sub.source_id = s.id
        WHERE sub.enabled = 1
        ORDER BY s.id ASC`,
    );
    for (const source of sources) {
      const subscriptions = all<SubscriptionRow>(
        'SELECT * FROM subscriptions WHERE source_id = ? AND enabled = 1 ORDER BY id ASC',
        source.id,
      );
      let messages: WebMessage[] = [];
      try {
        messages = await scanRecentMessages(adapter, source.channel_key, lookbackDays, maxPages, now);
        summary.sources += 1;
        summary.messages += messages.length;
      } catch (error) {
        summary.errors += 1;
        recordEvent({
          severity: 'warning',
          category: 'reconcile',
          refType: 'source',
          refId: source.id,
          message: `每日对账扫描来源 #${source.id} 失败：${(error as Error).message}`,
        });
        continue;
      }
      for (const subscription of subscriptions) {
        try {
          reconcileSubscriptionWindow(subscription, source.id, messages, now, summary);
        } catch (error) {
          summary.errors += 1;
          recordEvent({
            severity: 'warning',
            category: 'reconcile',
            refType: 'subscription',
            refId: subscription.id,
            message: `每日对账处理订阅 #${subscription.id} 失败：${(error as Error).message}`,
          });
        }
      }
    }
    run(
      `UPDATE reconcile_runs
          SET finished_at = ?, sources_scanned = ?, messages_scanned = ?,
              gaps_found = ?, tasks_created = ?, errors = ?, status = 'completed'
        WHERE id = ?`,
      new Date(now.getTime()).toISOString(),
      summary.sources,
      summary.messages,
      summary.gaps,
      summary.tasksCreated,
      summary.errors,
      runId,
    );
    return summary;
  } catch (error) {
    run(
      `UPDATE reconcile_runs
          SET finished_at = ?, sources_scanned = ?, messages_scanned = ?,
              gaps_found = ?, tasks_created = ?, errors = ?, status = 'failed',
              error_message = ?
        WHERE id = ?`,
      new Date(now.getTime()).toISOString(),
      summary.sources,
      summary.messages,
      summary.gaps,
      summary.tasksCreated,
      summary.errors + 1,
      (error as Error).message,
      runId,
    );
    recordEvent({
      severity: 'warning',
      category: 'reconcile',
      message: `每日对账失败：${(error as Error).message}`,
    });
    return { ...summary, errors: summary.errors + 1 };
  } finally {
    reconcileInFlight = false;
  }
}

/**
 * Scan newest→older until the bounded window is covered. The window is measured
 * from the newest message's `postedAt` (not wall-clock now), so a channel that
 * has been quiet for a while still reconciles its recent history.
 */
async function scanRecentMessages(
  adapter: WebAdapter,
  channelKey: string,
  lookbackDays: number,
  maxPages: number,
  now: Date,
): Promise<WebMessage[]> {
  const collected: WebMessage[] = [];
  let cursor: string | null = null;
  let cutoff = now.getTime() - lookbackDays * DAY_MS;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await adapter.scan({ channelKey, cursor, limit: 100 });
    if (page === 0) {
      let latest = 0;
      for (const message of result.messages) {
        const at = Date.parse(message.postedAt);
        if (Number.isFinite(at) && at > latest) latest = at;
      }
      if (latest > 0) cutoff = latest - lookbackDays * DAY_MS;
    }
    let reachedOlder = false;
    for (const message of result.messages) {
      const at = Date.parse(message.postedAt);
      if (Number.isFinite(at) && at < cutoff) {
        reachedOlder = true;
        continue;
      }
      collected.push(message);
    }
    if (reachedOlder || result.end || result.nextCursor === null || result.messages.length === 0) break;
    cursor = result.nextCursor;
  }
  return collected;
}

function candidateKey(
  subscriptionId: number,
  messageKey: string,
  attachmentKey: string,
): CandidateRow | undefined {
  return get<CandidateRow>(
    `SELECT * FROM candidates
      WHERE subscription_id = ? AND message_key = ? AND attachment_key = ?`,
    subscriptionId,
    messageKey,
    attachmentKey,
  );
}

function recordGap(data: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  season: number | null;
  episode: number | null;
  taskId?: number | null;
}): void {
  recordEvent({
    severity: 'warning',
    category: 'reconcile.gap_found',
    refType: 'subscription',
    refId: data.subscriptionId,
    message: `对账发现漏集：订阅 #${data.subscriptionId} 来源 #${data.sourceId} 剧 #${data.dramaId}${
      data.episode === null ? '（整片）' : ` 第 ${data.season ?? 1} 季第 ${data.episode} 集`
    }无媒体记录`,
    data: {
      subscriptionId: data.subscriptionId,
      sourceId: data.sourceId,
      dramaId: data.dramaId,
      season: data.season,
      episode: data.episode,
      taskId: data.taskId ?? null,
    },
  });
}

/** Diff one subscription's in-window messages against media_files. */
function reconcileSubscriptionWindow(
  subscription: SubscriptionRow,
  sourceId: number,
  messages: WebMessage[],
  now: Date,
  summary: DailyReconcileSummary,
): void {
  const drama = findDrama(subscription.drama_id);
  if (!drama) return;
  // Persist candidates too, so the normal task-building path and the UI see the
  // same evidence the reconciliation used.
  const source = findSource(sourceId);
  if (!source) return;
  ingestCandidateMessages(subscription, source, drama, messages, now);
  const context = matchContextFor({ drama, subscription });
  const isMovie = drama.media_type === 'movie';
  // Split-期 variety units are completed by the scheduler tick, which knows how
  // to fan out one task per segment. The reconcile loop must not create a
  // legacy segment-free task for such a unit (plan §5.4).
  const splitUnits =
    drama.media_type === 'variety' ? multiSegmentUnits(drama.id) : new Set<string>();
  const seen = new Set<string>();
  let movieHandled = false;
  // Gap accounting: a unit is a gap unless a task (or the archive) already owns
  // it. `requestUnits`/`requestMovie` own the liveness rule; these reasons are
  // the only ones that mean "already handled, do not alert".
  const notAGap = (reason: string | undefined): boolean =>
    reason === 'live_task' || reason === 'already_archived' || reason === 'rejected_candidate';

  for (const message of messages) {
    for (const attachment of message.attachments) {
      const decision = matchMessage(context, message, {
        attachmentKey: attachment.attachmentKey,
        fileName: attachment.fileName,
        sizeBytes: attachment.sizeBytes ?? null,
      });
      let season = decision.seasonNumber ?? 1;
      let episode = decision.episodeNumber;
      let eligible = decision.verdict === 'matched';
      if (decision.verdict === 'needs_review') {
        const existing = candidateKey(subscription.id, message.messageKey, attachment.attachmentKey);
        if (existing?.review_state === 'confirmed') {
          eligible = true;
          season = existing.season_number ?? season;
          episode = existing.episode_number ?? episode;
        }
      }
      if (!eligible) continue;

      // Retired-candidate tombstone (scheduler task retirement): after the
      // rebuild budget is exhausted the scheduler deletes the task and marks the
      // candidate `review_state='rejected'` / `verdict='excluded'`. Reconciliation
      // must not resurrect a task from that same attachment; a new attachment or
      // source (different attachment_key) builds a fresh candidate and is not
      // affected. Checked before the movie/episode dedupe so a rejected
      // attachment cannot shadow a newer one for the same episode. Rejected
      // attachments also do not count as gaps, so the daily reconcile stops
      // re-alerting an episode the operator already retired.
      const candidate = candidateKey(subscription.id, message.messageKey, attachment.attachmentKey);
      if (candidate?.review_state === 'rejected' || candidate?.verdict === 'excluded') continue;

      if (isMovie) {
        if (movieHandled) continue;
        movieHandled = true;
        const outcome = requestMovie(subscription, drama, {
          mode: 'scheduled',
          automated: true,
          now,
          candidateId: candidate?.id ?? null,
        });
        const entry = outcome.units[0];
        if (notAGap(entry?.reason)) continue;
        recordGap({
          subscriptionId: subscription.id,
          sourceId,
          dramaId: drama.id,
          season: null,
          episode: null,
          taskId: entry?.existingTaskId ?? null,
        });
        summary.gaps += 1;
        summary.tasksCreated += outcome.created;
        continue;
      }

      // Unit identity comes from `units.identify` (the single owner of the
      // rule). A date-named variety 期 carries no 期号 in the decision, so
      // `identify` supplies the synthetic key (`YYYYMMDD*10+part`); it must not
      // be skipped, otherwise ADR-0001's bounded daily backfill never records a
      // gap for date-named units. A stored candidate (ingest / human
      // confirmation) wins over the decision when it carries the identity.
      const identity = identify(decision, { variety: drama.media_type === 'variety' });
      const dateUnit = identity.airDate !== null && decision.episodeNumber === null;
      if (episode === null) {
        if (!dateUnit) continue;
        season = candidate?.season_number ?? identity.season;
        episode = candidate?.episode_number ?? identity.episode;
      }
      const key = unitKey(season, episode);
      if (splitUnits.has(key)) continue;
      const segment = candidate?.segment_index ?? decision.segment ?? 1;
      const seenKey = `${key}:seg${segment}`;
      if (seen.has(seenKey)) continue;
      seen.add(seenKey);
      if (subscription.start_episode !== null && episode < subscription.start_episode) continue;
      // Deliberately no `drama.total_episodes` gate and no aired boundary:
      // reconciliation treats the source as the authority (review §0).
      const outcome = requestUnits(
        subscription,
        drama,
        [
          {
            season,
            episode,
            segment,
            candidateId: candidate?.id ?? null,
            // A date unit keeps its date identity downstream (task naming,
            // idempotency key, `episodes.air_date`), exactly like the scan path.
            ...(dateUnit
              ? {
                  airDate: candidate?.air_date ?? identity.airDate,
                  part: candidate?.part ?? identity.part,
                }
              : {}),
          },
        ],
        {
          mode: 'scheduled',
          automated: true,
          now,
          // Reconciliation records gaps; it must not rebuild or retire tasks
          // (that is the scan's policy and keeps its own backoff clock).
          retry: 'none',
        },
      );
      const entry = outcome.units[0];
      if (notAGap(entry?.reason)) continue;
      recordGap({
        subscriptionId: subscription.id,
        sourceId,
        dramaId: drama.id,
        season,
        episode,
        taskId: entry?.existingTaskId ?? null,
      });
      summary.gaps += 1;
      summary.tasksCreated += outcome.created;
    }
  }
}

/**
 * Package 1 item 4: waiting_network / waiting_auth tasks that have not moved for
 * 3 days leave the automatic loop and require a human. `updated_at` is the entry
 * timestamp of the current waiting state (promotions/retries rewrite it).
 */
export function expireStaleWaitingTasks(now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - WAITING_TASK_MANUAL_AFTER_MS).toISOString();
  const rows = all<TaskRow>(
    `SELECT * FROM download_tasks
      WHERE state IN ('waiting_network', 'waiting_auth')
        AND updated_at <= ?
      ORDER BY id ASC`,
    cutoff,
  );
  let escalated = 0;
  for (const task of rows) {
    const row = queue.transitionTask(task, {
      state: 'awaiting_manual',
      nextRetryAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      errorCode: task.error_code ?? 'waiting_timeout',
      errorMessage: `任务等待超过 3 天（原状态 ${task.state}），转人工处理`,
    });
    if (!row) continue;
    escalated += 1;
    const ref = task.episode_id
      ? get<{ season_number: number; episode_number: number }>(
          'SELECT season_number, episode_number FROM episodes WHERE id = ?',
          task.episode_id,
        )
      : undefined;
    recordEvent({
      category: 'task.awaiting_manual',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 在 ${task.state} 等待超过 3 天，转人工处理`,
      data: {
        taskId: task.id,
        dramaId: task.drama_id,
        season: ref?.season_number ?? null,
        episode: ref?.episode_number ?? null,
        attempts: row.attempts,
        from: task.state,
      },
    });
  }
  return escalated;
}

export interface PromoteSummary {
  network: number;
  auth: number;
  storage: number;
  /** Package 1: waiting tasks older than 3 days escalated to awaiting_manual. */
  awaitingManual: number;
  /**
   * R4：因「对应卷剩余空间仍不足」而**没有**拉回的 `storage_full` 任务数。
   * 只是本拍结论，用于诊断/用例；不写事件（盘满期间每拍一条就是事件抖动）。
   * 可选（0 与省略等价），免得为一行诊断计数去改所有注入 `PromoteSummary` 的测试替身。
   */
  storageHeld?: number;
}

/** `waiting_storage` 行 + 候选体积（判断暂存卷需要多少空间）。 */
interface StorageWaiterRow extends TaskRow {
  candidate_size_bytes: number | null;
}

/**
 * R4 × promote 对齐：`storage_full` 的任务**只有对应卷真的空出来了**才允许拉回。
 *
 * 为什么必须在这里挡：2026-12-12 的磁盘满止血（`download.preflightStagingStorage`
 * 与 `archive.archiveTask`）把任务落在 `waiting_storage(storage_full)`，而
 * `promoteWaitingTasks` 每 tick 会把**一条** `waiting_storage` 拉回队列——盘一直满
 * 就会变成「落盘 → 下一拍被自己人拉回 → 再落盘」的抖动，止血等于没做。
 *
 * 判据（与落盘侧同一组常量，避免两处口径漂移）：
 *  - 有已校验暂存文件的（归档期写满）：看**媒体卷**（`mediaDir`）；
 *  - 没有暂存文件的（下载前预检写满）：看**暂存卷**（`downloadsDir`），
 *    体积取候选的 `size_bytes`（未知时只要求固定缓冲）；
 *  - 两类都要求 `剩余 ≥ 体积 × 1.1 + 1 GiB`（`archive.ts` 的
 *    `requiredStorageBytes`）；`statfs` 取不到（`null`）时按「未知 ≠ 满」放行。
 *
 * 其它 `waiting_storage`（`storage_unavailable` / `staging_missing` / 历史行）
 * 一律不受影响：它们等的是「卷可达」，不是「卷够大」，语义保持原样。
 */
async function storageFullHeadroomCleared(
  task: StorageWaiterRow,
  freeBytes: (dir: string) => Promise<number | null>,
): Promise<boolean> {
  if (task.error_code !== 'storage_full') return true;
  const settings = getSettings();
  const staged = queue.latestStagedAttempt(task.id);
  if (staged && staged.bytes > 0) {
    const free = await freeBytes(settings.mediaDir);
    return free === null ? true : free >= requiredStorageBytes(staged.bytes);
  }
  const free = await freeBytes(settings.downloadsDir);
  return free === null ? true : free >= requiredStorageBytes(task.candidate_size_bytes);
}

/**
 * Promote waiting tasks whose blocker cleared:
 *  - waiting_network past its retry time → retry_scheduled;
 *  - waiting_auth when the adapter is ready again;
 *  - waiting_storage when the media volume is healthy → resume from staging
 *    (no second download; VS07 scenario 3).
 */
export async function promoteWaitingTasks(options: {
  owner: string;
  leaseMs?: number;
  now?: Date;
  /** `statfs` 注入（测试用）；默认 `archive.volumeFreeBytes`。 */
  freeBytes?: (dir: string) => Promise<number | null>;
}): Promise<PromoteSummary> {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const summary: PromoteSummary = {
    network: 0,
    auth: 0,
    storage: 0,
    awaitingManual: 0,
    storageHeld: 0,
  };
  const nowIsoStr = now.toISOString();

  // Package 1 item 4: expire stale waiters *before* promoting, so a 3-day-old
  // blocked task cannot silently re-enter the automatic loop.
  summary.awaitingManual = expireStaleWaitingTasks(now);

  for (const task of all<TaskRow>(
    `SELECT * FROM download_tasks
     WHERE state = 'waiting_network' AND (next_retry_at IS NULL OR next_retry_at <= ?)
     LIMIT 5`,
    nowIsoStr,
  )) {
    const row = queue.transitionTask(task, {
      state: 'retry_scheduled',
      nextRetryAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (row) summary.network += 1;
  }

  const waitingAuth = all<TaskRow>("SELECT * FROM download_tasks WHERE state = 'waiting_auth'");
  if (waitingAuth.length > 0) {
    let ready = false;
    try {
      ready = (await getAdapter().status()).state === 'ready';
    } catch {
      ready = false;
    }
    if (ready) {
      for (const task of waitingAuth) {
        const row = queue.transitionTask(task, {
          state: 'retry_scheduled',
          nextRetryAt: null,
          errorCode: null,
          errorMessage: null,
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        if (row) summary.auth += 1;
      }
    }
  }

  const waitingStorage = all<StorageWaiterRow>(
    `SELECT t.*, c.size_bytes AS candidate_size_bytes
       FROM download_tasks t
       LEFT JOIN candidates c ON c.id = t.candidate_id
      WHERE t.state = 'waiting_storage'
      ORDER BY t.id ASC
      LIMIT 1`,
  );
  if (waitingStorage.length > 0) {
    const task = waitingStorage[0] as StorageWaiterRow;
    const settings = getSettings();
    const diagnosis = await probeStorage('media', settings.mediaDir);
    if (diagnosis.ok) {
      // R4：`storage_full` 只有在对应卷真的空出来时才拉回；不足就原样留着，
      // 不写事件（盘满期间每拍一条就是事件抖动，值守侧另有 storage.unhealthy 报）。
      const headroomOk = await storageFullHeadroomCleared(
        task,
        options.freeBytes ?? volumeFreeBytes,
      );
      if (!headroomOk) {
        summary.storageHeld = (summary.storageHeld ?? 0) + 1;
      } else {
        const resumed = await resumeStagedTask(task, {
          owner: options.owner,
          leaseMs,
          now: () => now,
        });
        if (resumed) summary.storage += 1;
      }
    }
  }

  // Package 1 item 3: daily source-vs-media reconciliation rides the existing
  // worker tick (never an HTTP request). The once-per-day + fresh-install guards
  // live inside `maybeRunDailyReconcile`.
  await maybeRunDailyReconcile({ now });

  return summary;
}

/** Exposed for diagnostics route / tests. */
export function pendingArchiveIntentCount(): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM archive_operations WHERE state = 'intent'",
  );
  return Number(row?.n ?? 0);
}
