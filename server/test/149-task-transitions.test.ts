/**
 * 149 — Task transitions 具名迁移。
 *
 * The task-queue interface exposes named transitions (complete / needs-review /
 * waiting-* / retry / failure / rebuild / manual escalation ...). Each owns the
 * whole row consequence of its target state (error fields, retry time, lease,
 * result_unknown, budgets, archive progress, generation fencing) and the state
 * event, so callers no longer build an 18-field TaskPatch.
 *
 * Pinned here:
 *  1. every named transition writes the exact field matrix HEAD's patch wrote
 *     (and leaves every field it did not name untouched);
 *  2. lease-expiry transitions bump generation (fencing), and every named
 *     transition is conditional on the caller's generation;
 *  3. the custom transition event text is preserved where callers supplied one;
 *  4. production callers (archive/reconcile/download/download-gate) never call
 *     `transitionTask` directly.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import {
  closeCancelledAttempt,
  closeLostLeaseAttempt,
  completeTask,
  createTask,
  escalateTaskToManual,
  failTaskAfterHardExhausted,
  failTaskAfterNetworkExhausted,
  failTaskAfterRecoveryExhausted,
  getTaskRow,
  markTaskNeedsReview,
  releaseCancelledArchiveTask,
  requeueTask,
  requeueTaskAfterLeaseExpiry,
  resumeWaitingTask,
  retryTaskAfterHardFailure,
  scheduleTaskRebuild,
  settleMissingArchiveTarget,
  startAttempt,
  startTaskArchiving,
  startTaskVerifying,
  waitTaskForAuth,
  waitTaskForNetwork,
  waitTaskForStorage,
  type TaskRow,
} from '../src/services/task-queue.ts';

const FUTURE = '2030-01-01T00:00:00.000Z';
const RETRY_AT = '2030-01-01T00:05:00.000Z';

interface Scene {
  t: TestApp;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  return { t, close: () => t.close() };
}

function seedTask(key: string, fields: Record<string, string | number | null> = {}): TaskRow {
  const created = createTask({
    idempotencyKey: key,
    kind: 'download',
    targetPath: `media/${key}.mp4`,
  });
  const row = getTaskRow(created.task.id);
  assert.ok(row, `seeded task ${key} must exist`);
  const columns = Object.keys(fields);
  if (columns.length > 0) {
    run(
      `UPDATE download_tasks SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
      ...columns.map((column) => fields[column] ?? null),
      row.id,
    );
  }
  const fresh = getTaskRow(row.id);
  assert.ok(fresh);
  return fresh;
}

function stateEvents(taskId: number, messageLike: string): number {
  return Number(
    get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM events WHERE category = ? AND ref_id = ? AND message LIKE ?',
      'task',
      String(taskId),
      messageLike,
    )?.n ?? 0,
  );
}

interface AttemptDbRow {
  id: number;
  state: string;
  bytes: number;
  total_bytes: number | null;
  sha256: string | null;
  error_code: string | null;
  error_message: string | null;
  ended_at: string | null;
}

function attemptRow(attemptId: number): AttemptDbRow {
  const row = get<AttemptDbRow>(
    `SELECT id, state, bytes, total_bytes, sha256, error_code, error_message, ended_at
       FROM task_attempts WHERE id = ?`,
    attemptId,
  );
  assert.ok(row, `attempt ${attemptId} must exist`);
  return row;
}

function rowOfId(taskId: number): TaskRow {
  const row = getTaskRow(taskId);
  assert.ok(row, `task ${taskId} must exist`);
  return row;
}

test('完成 / 验证 / 归档 / 需人工核对：字段矩阵与原 patch 等价', async () => {
  const scene = await createScene();
  try {
    // completeTask: clears error/retry/result_unknown/lease and settles progress.
    const archiving = seedTask('t-complete', {
      state: 'archiving',
      error_code: 'archive_failed',
      error_message: '旧错误',
      next_retry_at: FUTURE,
      result_unknown: 1,
      lease_owner: 'worker-a',
      lease_expires_at: FUTURE,
      progress_bytes: 5,
      total_bytes: 99,
      archive_phase: 'copying',
      archive_progress_bytes: 12,
      archive_total_bytes: 99,
    });
    const completed = completeTask(archiving, { progressBytes: 99 });
    assert.ok(completed);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.error_code, null);
    assert.equal(completed.error_message, null);
    assert.equal(completed.next_retry_at, null);
    assert.equal(completed.result_unknown, 0);
    assert.equal(completed.lease_owner, null);
    assert.equal(completed.lease_expires_at, null);
    assert.equal(completed.progress_bytes, 99);
    assert.equal(completed.total_bytes, 99, 'completion 不改 total_bytes');
    assert.equal(completed.archive_phase, 'copying', 'completion 不碰归档进度');
    assert.equal(completed.archive_progress_bytes, 12);

    const keptProgress = seedTask('t-complete-keep', { progress_bytes: 33 });
    const completedWithoutProgress = completeTask(keptProgress);
    assert.ok(completedWithoutProgress);
    assert.equal(completedWithoutProgress.progress_bytes, 33, '未给 progressBytes 时保持原进度');

    // startTaskVerifying: records bytes + lease, does not clear an old error.
    const downloading = seedTask('t-verifying', {
      state: 'downloading',
      error_code: 'old_code',
      error_message: 'old_message',
      progress_bytes: 1,
      total_bytes: null,
    });
    const verifying = startTaskVerifying(downloading, {
      bytes: 42,
      leaseOwner: 'worker-b',
      leaseExpiresAt: FUTURE,
    });
    assert.ok(verifying);
    assert.equal(verifying.state, 'verifying');
    assert.equal(verifying.progress_bytes, 42);
    assert.equal(verifying.total_bytes, 42);
    assert.equal(verifying.lease_owner, 'worker-b');
    assert.equal(verifying.lease_expires_at, FUTURE);
    assert.equal(verifying.error_code, 'old_code');
    assert.equal(verifying.error_message, 'old_message');

    // startTaskArchiving: result_unknown=1, clears the stale error, resets progress.
    const verifying2 = seedTask('t-archiving', {
      state: 'verifying',
      error_code: 'stale',
      error_message: 'stale message',
      result_unknown: 0,
      archive_phase: 'verifying',
      archive_progress_bytes: 7,
      archive_total_bytes: 8,
    });
    const archiving2 = startTaskArchiving(verifying2, { totalBytes: 100 });
    assert.ok(archiving2);
    assert.equal(archiving2.state, 'archiving');
    assert.equal(archiving2.result_unknown, 1);
    assert.equal(archiving2.error_code, null);
    assert.equal(archiving2.error_message, null);
    assert.equal(archiving2.archive_phase, 'copying');
    assert.equal(archiving2.archive_progress_bytes, 0);
    assert.equal(archiving2.archive_total_bytes, 100);

    // Re-arming an already-archiving row (resume path) writes no state event.
    const alreadyArchiving = seedTask('t-archiving-again', {
      state: 'archiving',
      result_unknown: 0,
      archive_phase: 'publishing',
      archive_progress_bytes: 50,
      archive_total_bytes: 60,
    });
    const rearmed = startTaskArchiving(alreadyArchiving, { totalBytes: 60 });
    assert.ok(rearmed);
    assert.equal(rearmed.state, 'archiving');
    assert.equal(rearmed.result_unknown, 1);
    assert.equal(rearmed.archive_phase, 'copying');
    assert.equal(rearmed.archive_progress_bytes, 0);
    assert.equal(rearmed.archive_total_bytes, 60);
    assert.equal(stateEvents(alreadyArchiving.id, '%archiving → archiving%'), 0, '同状态归档不产生状态事件');

    // markTaskNeedsReview: resultUnknown defaults false, lease released.
    const reviewing = seedTask('t-review', {
      state: 'verifying',
      lease_owner: 'worker-c',
      lease_expires_at: FUTURE,
      next_retry_at: FUTURE,
      progress_bytes: 11,
    });
    const reviewed = markTaskNeedsReview(reviewing, {
      errorCode: 'media_invalid',
      errorMessage: '媒体校验失败',
    });
    assert.ok(reviewed);
    assert.equal(reviewed.state, 'needs_review');
    assert.equal(reviewed.error_code, 'media_invalid');
    assert.equal(reviewed.error_message, '媒体校验失败');
    assert.equal(reviewed.result_unknown, 0);
    assert.equal(reviewed.lease_owner, null);
    assert.equal(reviewed.lease_expires_at, null);
    assert.equal(reviewed.next_retry_at, FUTURE, '需人工核对不重置 next_retry_at');
    assert.equal(reviewed.progress_bytes, 11);

    const unknownReview = seedTask('t-review-unknown', { state: 'archiving' });
    const reviewedUnknown = markTaskNeedsReview(unknownReview, {
      errorCode: 'published_file_missing',
      errorMessage: '发布记录存在但目标文件缺失，需人工核对',
      resultUnknown: true,
    });
    assert.ok(reviewedUnknown);
    assert.equal(reviewedUnknown.result_unknown, 1);
  } finally {
    await scene.close();
  }
});

test('等待 / 重新排队 / 重试迁移：字段矩阵与原 patch 等价', async () => {
  const scene = await createScene();
  try {
    const waitingStorage = seedTask('t-wait-storage', {
      state: 'retry_scheduled',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      next_retry_at: FUTURE,
      result_unknown: 1,
      error_code: 'old',
      error_message: 'old',
    });
    const parkedStorage = waitTaskForStorage(waitingStorage, {
      errorCode: 'storage_full',
      errorMessage: '暂存卷剩余空间不足',
    });
    assert.ok(parkedStorage);
    assert.equal(parkedStorage.state, 'waiting_storage');
    assert.equal(parkedStorage.error_code, 'storage_full');
    assert.equal(parkedStorage.error_message, '暂存卷剩余空间不足');
    assert.equal(parkedStorage.next_retry_at, null);
    assert.equal(parkedStorage.result_unknown, 0);
    assert.equal(parkedStorage.lease_owner, null);
    assert.equal(parkedStorage.lease_expires_at, null);

    const waitingNetwork = seedTask('t-wait-network', {
      state: 'downloading',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      network_retries: 2,
      hard_failures: 3,
    });
    const parkedNetwork = waitTaskForNetwork(waitingNetwork, {
      errorCode: 'network',
      errorMessage: '等待网络',
      retryAt: RETRY_AT,
      retries: 3,
    });
    assert.ok(parkedNetwork);
    assert.equal(parkedNetwork.state, 'waiting_network');
    assert.equal(parkedNetwork.error_code, 'network');
    assert.equal(parkedNetwork.error_message, '等待网络');
    assert.equal(parkedNetwork.next_retry_at, RETRY_AT);
    assert.equal(parkedNetwork.result_unknown, 0);
    assert.equal(parkedNetwork.network_retries, 3);
    assert.equal(parkedNetwork.hard_failures, 3, '网络等待不动硬失败预算');
    assert.equal(parkedNetwork.lease_owner, null);
    assert.equal(parkedNetwork.lease_expires_at, null);

    const waitingAuth = seedTask('t-wait-auth', {
      state: 'queued',
      next_retry_at: FUTURE,
      result_unknown: 1,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const parkedAuth = waitTaskForAuth(waitingAuth, {
      errorCode: 'not_connected',
      errorMessage: 'Telegram 尚未授权',
      eventMessage: '任务等待 Telegram 授权后自动重试',
    });
    assert.ok(parkedAuth);
    assert.equal(parkedAuth.state, 'waiting_auth');
    assert.equal(parkedAuth.error_code, 'not_connected');
    assert.equal(parkedAuth.error_message, 'Telegram 尚未授权');
    assert.equal(parkedAuth.next_retry_at, null);
    assert.equal(parkedAuth.result_unknown, 0);
    assert.equal(parkedAuth.lease_owner, null);
    assert.equal(parkedAuth.lease_expires_at, null);
    assert.equal(
      stateEvents(waitingAuth.id, '任务等待 Telegram 授权后自动重试'),
      1,
      '自定义状态事件文案保持不变',
    );

    const queuedRow = seedTask('t-requeue', {
      state: 'archiving',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      result_unknown: 1,
      next_retry_at: FUTURE,
    });
    const requeued = requeueTask(queuedRow, {
      errorCode: 'staging_missing',
      errorMessage: '暂存文件已不存在，重新下载',
    });
    assert.ok(requeued);
    assert.equal(requeued.state, 'queued');
    assert.equal(requeued.lease_owner, null);
    assert.equal(requeued.lease_expires_at, null);
    assert.equal(requeued.result_unknown, 0);
    assert.equal(requeued.error_code, 'staging_missing');
    assert.equal(requeued.error_message, '暂存文件已不存在，重新下载');
    assert.equal(requeued.next_retry_at, FUTURE, '重新排队不重置 next_retry_at');

    const retrying = seedTask('t-hard-retry', {
      state: 'downloading',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const hardRetry = retryTaskAfterHardFailure(retrying, {
      errorCode: 'attachment_gone',
      errorMessage: '附件不可用（硬失败第 1/3 次）',
      retryAt: RETRY_AT,
      hardFailures: 1,
    });
    assert.ok(hardRetry);
    assert.equal(hardRetry.state, 'retry_scheduled');
    assert.equal(hardRetry.error_code, 'attachment_gone');
    assert.equal(hardRetry.error_message, '附件不可用（硬失败第 1/3 次）');
    assert.equal(hardRetry.next_retry_at, RETRY_AT);
    assert.equal(hardRetry.result_unknown, 0);
    assert.equal(hardRetry.hard_failures, 1);
    assert.equal(hardRetry.lease_owner, null);
    assert.equal(hardRetry.lease_expires_at, null);
  } finally {
    await scene.close();
  }
});

test('失败 / 恢复 / 重建 / 人工 / 升级恢复：字段矩阵与 fencing', async () => {
  const scene = await createScene();
  try {
    const networkFail = seedTask('t-net-fail', { state: 'downloading', network_retries: 49 });
    const networkFailed = failTaskAfterNetworkExhausted(networkFail, {
      errorMessage: '网络坏了（网络重试 50 次超过上限 50）',
      networkRetries: 50,
    });
    assert.ok(networkFailed);
    assert.equal(networkFailed.state, 'failed');
    assert.equal(networkFailed.error_code, 'attempts_exhausted');
    assert.equal(networkFailed.error_message, '网络坏了（网络重试 50 次超过上限 50）');
    assert.equal(networkFailed.next_retry_at, null);
    assert.equal(networkFailed.result_unknown, 0);
    assert.equal(networkFailed.network_retries, 50);
    assert.equal(networkFailed.lease_owner, null);
    assert.equal(networkFailed.lease_expires_at, null);

    const hardFail = seedTask('t-hard-fail', { state: 'downloading', hard_failures: 2 });
    const hardFailed = failTaskAfterHardExhausted(hardFail, {
      errorMessage: '附件不可用（硬失败 3/3 次）',
      hardFailures: 3,
    });
    assert.ok(hardFailed);
    assert.equal(hardFailed.state, 'failed');
    assert.equal(hardFailed.error_code, 'attempts_exhausted');
    assert.equal(hardFailed.error_message, '附件不可用（硬失败 3/3 次）');
    assert.equal(hardFailed.next_retry_at, null);
    assert.equal(hardFailed.result_unknown, 0);
    assert.equal(hardFailed.hard_failures, 3);
    assert.equal(hardFailed.lease_owner, null);
    assert.equal(hardFailed.lease_expires_at, null);

    const recoveryFail = seedTask('t-recovery-fail', {
      state: 'archiving',
      generation: 4,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      archive_phase: 'copying',
      archive_progress_bytes: 9,
      archive_total_bytes: 10,
    });
    const staleRecoveryRow = recoveryFail;
    const recoveryFailed = failTaskAfterRecoveryExhausted(recoveryFail, {
      errorMessage: '任务在中断后已恢复 10 次仍失败（第 11 次超过恢复上限）',
      recoveryRetries: 11,
    });
    assert.ok(recoveryFailed);
    assert.equal(recoveryFailed.state, 'failed');
    assert.equal(recoveryFailed.error_code, 'lease_expired');
    assert.equal(recoveryFailed.error_message, '任务在中断后已恢复 10 次仍失败（第 11 次超过恢复上限）');
    assert.equal(recoveryFailed.next_retry_at, null);
    assert.equal(recoveryFailed.result_unknown, 0);
    assert.equal(recoveryFailed.recovery_retries, 11);
    assert.equal(recoveryFailed.archive_phase, null);
    assert.equal(recoveryFailed.archive_progress_bytes, 0);
    assert.equal(recoveryFailed.archive_total_bytes, null);
    assert.equal(recoveryFailed.lease_owner, null);
    assert.equal(recoveryFailed.lease_expires_at, null);
    assert.equal(recoveryFailed.generation, 5, '恢复超限的终态接管推进 generation');
    assert.equal(
      markTaskNeedsReview(staleRecoveryRow, { errorCode: 'x', errorMessage: 'x' }),
      null,
      '旧 generation 的写入被条件更新拦下',
    );

    const leaseRow = seedTask('t-lease-requeue', {
      state: 'downloading',
      generation: 7,
      lease_owner: 'dead-worker',
      lease_expires_at: FUTURE,
      archive_phase: 'publishing',
      archive_progress_bytes: 4,
      archive_total_bytes: 5,
    });
    const staleLeaseRow = leaseRow;
    const leaseRequeued = requeueTaskAfterLeaseExpiry(leaseRow, {
      errorMessage: '执行者中断（租约过期），第 1 次恢复重新排队',
      retryAt: RETRY_AT,
      recoveryRetries: 1,
      eventMessage: `任务 #${leaseRow.id} 在中断后重新排队（第 1 次恢复）`,
    });
    assert.ok(leaseRequeued);
    assert.equal(leaseRequeued.state, 'retry_scheduled');
    assert.equal(leaseRequeued.error_code, 'lease_expired');
    assert.equal(leaseRequeued.error_message, '执行者中断（租约过期），第 1 次恢复重新排队');
    assert.equal(leaseRequeued.next_retry_at, RETRY_AT);
    assert.equal(leaseRequeued.result_unknown, 0);
    assert.equal(leaseRequeued.recovery_retries, 1);
    assert.equal(leaseRequeued.archive_phase, null);
    assert.equal(leaseRequeued.archive_progress_bytes, 0);
    assert.equal(leaseRequeued.archive_total_bytes, null);
    assert.equal(leaseRequeued.lease_owner, null);
    assert.equal(leaseRequeued.lease_expires_at, null);
    assert.equal(leaseRequeued.generation, 8, '租约回收推进 generation');
    assert.equal(
      stateEvents(leaseRow.id, `任务 #${leaseRow.id} 在中断后重新排队（第 1 次恢复）`),
      1,
      '租约回收的自定义状态事件文案保持不变',
    );
    assert.equal(
      waitTaskForAuth(staleLeaseRow, { errorCode: 'x', errorMessage: 'x' }),
      null,
      '旧 generation 的等待写入被条件更新拦下',
    );

    const rebuild = seedTask('t-rebuild', {
      state: 'failed',
      error_code: 'media_invalid',
      error_message: '旧错误',
      hard_failures: 2,
      network_retries: 9,
      recovery_retries: 3,
      scheduler_rebuilds: 1,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const rebuilt = scheduleTaskRebuild(rebuild, { nextRetryAt: RETRY_AT, schedulerRebuilds: 2 });
    assert.ok(rebuilt);
    assert.equal(rebuilt.state, 'retry_scheduled');
    assert.equal(rebuilt.next_retry_at, RETRY_AT);
    assert.equal(rebuilt.error_code, null);
    assert.equal(rebuilt.error_message, null);
    assert.equal(rebuilt.hard_failures, 0);
    assert.equal(rebuilt.network_retries, 0);
    assert.equal(rebuilt.recovery_retries, 0);
    assert.equal(rebuilt.scheduler_rebuilds, 2);
    assert.equal(rebuilt.lease_owner, null);
    assert.equal(rebuilt.lease_expires_at, null);

    const manual = seedTask('t-manual', {
      state: 'failed',
      error_code: 'media_invalid',
      error_message: '保留旧错误',
      next_retry_at: FUTURE,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const escalated = escalateTaskToManual(manual);
    assert.ok(escalated);
    assert.equal(escalated.state, 'awaiting_manual');
    assert.equal(escalated.next_retry_at, null);
    assert.equal(escalated.lease_owner, null);
    assert.equal(escalated.lease_expires_at, null);
    assert.equal(escalated.error_code, 'media_invalid', '无原因的升级保留原错误');
    assert.equal(escalated.error_message, '保留旧错误');

    const staleWaiting = seedTask('t-stale-waiting', { state: 'waiting_network', error_code: 'network' });
    const escalatedWithCause = escalateTaskToManual(staleWaiting, {
      errorCode: 'network',
      errorMessage: '任务等待超过 3 天（原状态 waiting_network），转人工处理',
    });
    assert.ok(escalatedWithCause);
    assert.equal(escalatedWithCause.state, 'awaiting_manual');
    assert.equal(escalatedWithCause.error_code, 'network');
    assert.equal(escalatedWithCause.error_message, '任务等待超过 3 天（原状态 waiting_network），转人工处理');

    const networkWaiter = seedTask('t-resume-network', {
      state: 'waiting_network',
      error_code: 'network',
      error_message: '等待网络',
      next_retry_at: FUTURE,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const resumedNetwork = resumeWaitingTask(networkWaiter, { reason: 'network' });
    assert.ok(resumedNetwork);
    assert.equal(resumedNetwork.state, 'retry_scheduled');
    assert.equal(resumedNetwork.next_retry_at, null);
    assert.equal(resumedNetwork.lease_owner, null);
    assert.equal(resumedNetwork.lease_expires_at, null);
    assert.equal(resumedNetwork.error_code, 'network', '网络恢复保留原错误');
    assert.equal(resumedNetwork.error_message, '等待网络');

    const authWaiter = seedTask('t-resume-auth', {
      state: 'waiting_auth',
      error_code: 'not_connected',
      error_message: '等待授权',
      next_retry_at: FUTURE,
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const resumedAuth = resumeWaitingTask(authWaiter, { reason: 'auth' });
    assert.ok(resumedAuth);
    assert.equal(resumedAuth.state, 'retry_scheduled');
    assert.equal(resumedAuth.next_retry_at, null);
    assert.equal(resumedAuth.lease_owner, null);
    assert.equal(resumedAuth.lease_expires_at, null);
    assert.equal(resumedAuth.error_code, null, '授权恢复清掉旧错误');
    assert.equal(resumedAuth.error_message, null);

    const missingTarget = seedTask('t-missing-target', {
      state: 'archiving',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const retriedTarget = settleMissingArchiveTarget(missingTarget, {
      exhausted: false,
      retryAt: RETRY_AT,
    });
    assert.ok(retriedTarget);
    assert.equal(retriedTarget.state, 'retry_scheduled');
    assert.equal(retriedTarget.error_code, 'archive_target_missing');
    assert.equal(retriedTarget.error_message, '归档目标文件不存在，已删除意图并重新排队');
    assert.equal(retriedTarget.next_retry_at, RETRY_AT);
    assert.equal(retriedTarget.result_unknown, 0);
    assert.equal(retriedTarget.lease_owner, null);
    assert.equal(retriedTarget.lease_expires_at, null);

    const missingTargetExhausted = seedTask('t-missing-target-fail', {
      state: 'archiving',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
    });
    const failedTarget = settleMissingArchiveTarget(missingTargetExhausted, {
      exhausted: true,
      retryAt: RETRY_AT,
    });
    assert.ok(failedTarget);
    assert.equal(failedTarget.state, 'failed');
    assert.equal(failedTarget.error_code, 'archive_target_missing');
    assert.equal(failedTarget.error_message, '归档目标缺失且重试次数用尽');
    assert.equal(failedTarget.next_retry_at, null);
    assert.equal(failedTarget.result_unknown, 0);
    assert.equal(failedTarget.lease_owner, null);
    assert.equal(failedTarget.lease_expires_at, null);
  } finally {
    await scene.close();
  }
});

test('attempt 收尾与 archive 进度清理折叠进具名迁移；顺序与条件性等价', async () => {
  const scene = await createScene();
  try {
    // finishAttempt 先于任务条件 UPDATE，archive 进度清在 UPDATE 之后。
    const storageTask = seedTask('t-attempt-storage', {
      state: 'archiving',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      archive_phase: 'copying',
      archive_progress_bytes: 10,
      archive_total_bytes: 20,
    });
    const storageAttempt = startAttempt(storageTask.id, 1, '/tmp/storage.mp4');
    const parked = waitTaskForStorage(storageTask, {
      errorCode: 'storage_unavailable',
      errorMessage: '媒体目录不可用',
      clearArchiveProgress: true,
      attempt: {
        id: storageAttempt.id,
        state: 'waiting_storage',
        errorCode: 'storage_unavailable',
        errorMessage: '媒体目录不可用',
      },
    });
    assert.ok(parked);
    assert.equal(parked.state, 'waiting_storage');
    assert.equal(parked.archive_phase, null);
    assert.equal(parked.archive_progress_bytes, 0);
    assert.equal(parked.archive_total_bytes, null);
    const attemptAfter = attemptRow(storageAttempt.id);
    assert.equal(attemptAfter.state, 'waiting_storage');
    assert.equal(attemptAfter.error_code, 'storage_unavailable');
    assert.equal(attemptAfter.error_message, '媒体目录不可用');
    assert.ok(attemptAfter.ended_at, 'attempt 必须收尾（ended_at）');
    assert.equal(attemptAfter.bytes, 0, '未传 bytes 时 COALESCE 保留原值');

    // 不传 clearArchiveProgress 时保持 archive 进度；不传 attempt 时 attempt 不动。
    const keepTask = seedTask('t-attempt-keep', {
      state: 'archiving',
      archive_phase: 'publishing',
      archive_progress_bytes: 7,
      archive_total_bytes: 9,
    });
    const keepAttempt = startAttempt(keepTask.id, 1, '/tmp/keep.mp4');
    const kept = waitTaskForStorage(keepTask, {
      errorCode: 'storage_unavailable',
      errorMessage: '媒体目录不可用',
    });
    assert.ok(kept);
    assert.equal(kept.archive_phase, 'publishing');
    assert.equal(kept.archive_progress_bytes, 7);
    assert.equal(kept.archive_total_bytes, 9);
    assert.equal(attemptRow(keepAttempt.id).ended_at, null, '不涉及迁移的 attempt 保持打开');

    // attempt 字段与任务字段可不同（media_invalid 的 attempt 文案 vs 任务文案）。
    const reviewTask = seedTask('t-attempt-review', {
      state: 'verifying',
      archive_phase: 'copying',
      archive_progress_bytes: 3,
      archive_total_bytes: 4,
    });
    const reviewAttempt = startAttempt(reviewTask.id, 1, '/tmp/review.mp4');
    const reviewed = markTaskNeedsReview(reviewTask, {
      errorCode: 'media_invalid',
      errorMessage: '媒体校验失败：未知原因',
      clearArchiveProgress: true,
      attempt: {
        id: reviewAttempt.id,
        state: 'needs_review',
        bytes: 12,
        totalBytes: 34,
        sha256: 'abc',
        errorCode: 'media_invalid',
        errorMessage: '媒体头校验失败',
      },
    });
    assert.ok(reviewed);
    assert.equal(reviewed.state, 'needs_review');
    assert.equal(reviewed.archive_phase, null);
    const reviewAttemptAfter = attemptRow(reviewAttempt.id);
    assert.equal(reviewAttemptAfter.state, 'needs_review');
    assert.equal(reviewAttemptAfter.bytes, 12);
    assert.equal(reviewAttemptAfter.total_bytes, 34);
    assert.equal(reviewAttemptAfter.sha256, 'abc');
    assert.equal(reviewAttemptAfter.error_code, 'media_invalid');
    assert.equal(reviewAttemptAfter.error_message, '媒体头校验失败');
    assert.ok(reviewAttemptAfter.ended_at);

    // 旧 generation：attempt 仍先收尾（无条件），任务 UPDATE 被拦住，archive 清理也因
    // generation 不匹配成为 no-op —— 与 HEAD "finishAttempt 无条件 + 条件 UPDATE/清理" 等价。
    const staleTask = seedTask('t-attempt-stale', {
      state: 'queued',
      generation: 3,
      archive_phase: 'copying',
      archive_progress_bytes: 6,
      archive_total_bytes: 8,
    });
    const staleAttempt = startAttempt(staleTask.id, 1, '/tmp/stale.mp4');
    run('UPDATE download_tasks SET generation = generation + 1 WHERE id = ?', staleTask.id);
    const staleResult = waitTaskForStorage(staleTask, {
      errorCode: 'storage_unavailable',
      errorMessage: '媒体目录不可用',
      clearArchiveProgress: true,
      attempt: {
        id: staleAttempt.id,
        state: 'failed',
        errorCode: 'stale',
        errorMessage: '旧 owner',
      },
    });
    assert.equal(staleResult, null, '旧 generation 的任务 UPDATE 必须被拦下');
    const staleAfter = rowOfId(staleTask.id);
    assert.equal(staleAfter.state, 'queued');
    assert.equal(staleAfter.generation, 4);
    assert.equal(staleAfter.archive_phase, 'copying', 'generation 不匹配时清理为 no-op');
    assert.equal(staleAfter.archive_progress_bytes, 6);
    const staleAttemptAfter = attemptRow(staleAttempt.id);
    assert.equal(staleAttemptAfter.state, 'failed', 'attempt 收尾不受任务 generation 条件影响');
    assert.equal(staleAttemptAfter.error_code, 'stale');
    assert.equal(staleAttemptAfter.error_message, '旧 owner');
    assert.ok(staleAttemptAfter.ended_at);

    // startTaskArchiving / completeTask 带 attempt 的路径。
    const archivingTask = seedTask('t-attempt-archiving', { state: 'verifying' });
    const verifiedAttempt = startAttempt(archivingTask.id, 1, '/tmp/verified.mp4');
    const archiving = startTaskArchiving(archivingTask, {
      totalBytes: 55,
      attempt: {
        id: verifiedAttempt.id,
        state: 'verified',
        bytes: 55,
        totalBytes: 66,
        sha256: 'sha',
      },
    });
    assert.ok(archiving);
    assert.equal(archiving.state, 'archiving');
    assert.equal(archiving.archive_total_bytes, 55);
    const verifiedAfter = attemptRow(verifiedAttempt.id);
    assert.equal(verifiedAfter.state, 'verified');
    assert.equal(verifiedAfter.bytes, 55);
    assert.equal(verifiedAfter.total_bytes, 66);
    assert.equal(verifiedAfter.sha256, 'sha');
    assert.ok(verifiedAfter.ended_at);

    const completeTaskRow = seedTask('t-attempt-complete', {
      state: 'archiving',
      error_code: 'old',
      error_message: 'old',
    });
    const completeAttempt = startAttempt(completeTaskRow.id, 1, '/tmp/complete.mp4');
    const completed = completeTask(completeTaskRow, {
      progressBytes: 88,
      attempt: { id: completeAttempt.id, state: 'completed', bytes: 88, totalBytes: 88 },
    });
    assert.ok(completed);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.progress_bytes, 88);
    const completedAttempt = attemptRow(completeAttempt.id);
    assert.equal(completedAttempt.state, 'completed');
    assert.equal(completedAttempt.bytes, 88);
    assert.equal(completedAttempt.total_bytes, 88);
    assert.equal(completedAttempt.error_code, null);
    assert.ok(completedAttempt.ended_at);

    // 非迁移场景的具名收尾入口（取消 / 失去所有权 / 归档取消）。
    const cancelTaskRow = seedTask('t-attempt-cancel', { state: 'downloading' });
    const cancelledAttempt = startAttempt(cancelTaskRow.id, 1, '/tmp/cancel.mp4');
    closeCancelledAttempt(cancelledAttempt.id);
    const cancelledAfter = attemptRow(cancelledAttempt.id);
    assert.equal(cancelledAfter.state, 'cancelled');
    assert.equal(cancelledAfter.error_code, 'cancelled');
    assert.equal(cancelledAfter.error_message, '用户取消');
    assert.ok(cancelledAfter.ended_at);

    const lostAttempt = startAttempt(cancelTaskRow.id, 2, '/tmp/lost.mp4');
    closeLostLeaseAttempt(lostAttempt.id);
    const lostAfter = attemptRow(lostAttempt.id);
    assert.equal(lostAfter.state, 'lost_lease');
    assert.equal(lostAfter.error_code, 'stale_generation');
    assert.equal(lostAfter.error_message, '任务状态已被取消或由新执行者接管');
    assert.ok(lostAfter.ended_at);

    const cancelledArchiveTask = seedTask('t-attempt-cancel-archive', {
      state: 'cancelled',
      lease_owner: 'w',
      lease_expires_at: FUTURE,
      archive_phase: 'copying',
      archive_progress_bytes: 5,
      archive_total_bytes: 6,
    });
    releaseCancelledArchiveTask(cancelledArchiveTask);
    const releasedAfter = rowOfId(cancelledArchiveTask.id);
    assert.equal(releasedAfter.lease_owner, null);
    assert.equal(releasedAfter.lease_expires_at, null);
    assert.equal(releasedAfter.archive_phase, null);
    assert.equal(releasedAfter.archive_progress_bytes, 0);
    assert.equal(releasedAfter.archive_total_bytes, null);
  } finally {
    await scene.close();
  }
});

test('结构守卫：生产调用方不再拼 TaskPatch / 不直接调用 transitionTask、finishAttempt、clearTaskArchiveProgress', () => {
  const source = (name: string): string =>
    readFileSync(new URL(`../src/services/${name}`, import.meta.url), 'utf8');
  for (const caller of ['archive.ts', 'reconcile.ts', 'download.ts', 'download-gate.ts']) {
    assert.ok(!source(caller).includes('transitionTask('), `${caller} 必须走具名迁移`);
  }
  for (const caller of ['reconcile.ts', 'download.ts', 'download-gate.ts']) {
    assert.ok(!source(caller).includes('finishAttempt('), `${caller} 的 attempt 收尾必须走具名入口`);
    assert.ok(
      !source(caller).includes('clearTaskArchiveProgress('),
      `${caller} 的 archive 进度清理由具名入口负责`,
    );
  }
  const queueSource = source('task-queue.ts');
  const outsideNamedSection = queueSource.slice(
    queueSource.indexOf(
      '/* --------------------------------------------- retry / retire lifecycle policy */',
    ),
  );
  assert.ok(
    !outsideNamedSection.includes('transitionTask('),
    'task-queue 的既有生命周期代码不再直接拼 patch 调 transitionTask',
  );
});
