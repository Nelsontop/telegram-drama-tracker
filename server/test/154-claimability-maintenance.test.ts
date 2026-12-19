/**
 * 154 — claimability + maintenance owner (D5).
 *
 * One maintenance marker owner (`services/maintenance.ts`) and one claimable
 * predicate owner (`task-queue.hasClaimableTask`). The download gate forwards to
 * the same answer instead of carrying a second SQL copy.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import {
  claimNextTask,
  claimWaitingTask,
  createTask,
  getTaskRow,
  hasClaimableTask,
  isMaintenanceActive,
  parkTasksBlockedByAuth,
  type TaskState,
  type TaskRow,
} from '../src/services/task-queue.ts';
import {
  getMaintenanceState,
  isMaintenanceActive as maintenanceActive,
  setMaintenanceState,
} from '../src/services/maintenance.ts';
import {
  isMaintenanceActive as backupMaintenanceActive,
  getMaintenanceState as backupMaintenanceState,
} from '../src/services/backup.ts';
import {
  hasRunnableDownloadTask,
  parkTasksBlockedByAuth as parkViaGate,
} from '../src/services/download-gate.ts';

interface Scene {
  t: TestApp;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  return { t, close: () => t.close() };
}

function seedTask(
  key: string,
  input: {
    state?: TaskState;
    priority?: number;
    nextRetryAt?: string | null;
    leaseOwner?: string | null;
    leaseExpiresAt?: string | null;
    attempts?: number;
    hardFailures?: number;
  } = {},
): TaskRow {
  const created = createTask({
    idempotencyKey: key,
    kind: 'download',
    targetPath: `claim/${key}.mp4`,
    state: input.state ?? 'queued',
    priority: input.priority ?? 0,
  });
  run(
    `UPDATE download_tasks
        SET state = ?, priority = ?, next_retry_at = ?, lease_owner = ?, lease_expires_at = ?,
            attempts = ?, hard_failures = ?
      WHERE id = ?`,
    input.state ?? 'queued',
    input.priority ?? 0,
    input.nextRetryAt ?? null,
    input.leaseOwner ?? null,
    input.leaseExpiresAt ?? null,
    input.attempts ?? 0,
    input.hardFailures ?? 0,
    created.task.id,
  );
  return created.task as unknown as TaskRow;
}

test('maintenance marker：maintenance / backup / task-queue 同源（单 owner）', async () => {
  const scene = await createScene();
  try {
    assert.deepEqual(getMaintenanceState(), {
      active: false,
      reason: null,
      startedAt: null,
      updatedAt: null,
    });
    assert.equal(isMaintenanceActive(), false);
    assert.equal(maintenanceActive(), false);
    assert.equal(backupMaintenanceActive(), false);

    const entered = setMaintenanceState(true, 'backup');
    assert.equal(entered.active, true);
    assert.equal(entered.reason, 'backup');
    assert.ok(entered.startedAt);
    assert.equal(isMaintenanceActive(), true);
    assert.equal(maintenanceActive(), true);
    assert.equal(backupMaintenanceActive(), true);
    assert.equal(backupMaintenanceState().active, true);
    assert.deepEqual(getMaintenanceState(), entered);

    const exited = setMaintenanceState(false, null);
    assert.equal(exited.active, false);
    assert.equal(exited.reason, null);
    assert.equal(exited.startedAt, entered.startedAt, 'startedAt 保留上一次开始时间');
    assert.equal(isMaintenanceActive(), false);
    assert.equal(maintenanceActive(), false);
    assert.equal(backupMaintenanceActive(), false);
  } finally {
    await scene.close();
  }
});

test('claimable 谓词：queued/到期 retry、priority 顺序、maintenance 下无 claim，gate 同答', async () => {
  const scene = await createScene();
  try {
    const due = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 600_000).toISOString();
    const low = seedTask('claim-low', { state: 'queued', priority: 1 });
    const high = seedTask('claim-high', { state: 'queued', priority: 5 });
    const retryDue = seedTask('claim-due', {
      state: 'retry_scheduled',
      priority: 10,
      nextRetryAt: due,
    });
    const retryFuture = seedTask('claim-future', {
      state: 'retry_scheduled',
      priority: 99,
      nextRetryAt: future,
    });
    const downloading = seedTask('claim-downloading', { state: 'downloading', priority: 100 });

    assert.equal(hasClaimableTask(), true);
    assert.equal(hasRunnableDownloadTask(), true, 'download-gate 与 claimer 同答');
    assert.equal(hasClaimableTask(new Date(Date.now() - 3_600_000)), true);

    const first = claimNextTask('worker-1', 60_000);
    assert.equal(first?.id, retryDue.id, 'priority DESC：到期 retry 最高优先级先被认领');
    const second = claimNextTask('worker-1', 60_000);
    assert.equal(second?.id, high.id);
    const third = claimNextTask('worker-1', 60_000);
    assert.equal(third?.id, low.id);
    assert.equal(claimNextTask('worker-1', 60_000), null, 'future retry / downloading 不可 claim');
    assert.equal(hasClaimableTask(), false);
    assert.equal(hasRunnableDownloadTask(), false, '空队列时 gate 同答 false');
    void retryFuture;
    void downloading;

    // priority 不改变可 claim 集合：只有 queued / 到期 retry 决定。
    const priorityOnly = seedTask('claim-priority', { state: 'queued', priority: 500 });
    assert.equal(hasClaimableTask(), true);
    assert.equal(hasRunnableDownloadTask(), true);
    setMaintenanceState(true, 'backup');
    assert.equal(hasClaimableTask(), false, 'maintenance 下无可 claim');
    assert.equal(hasRunnableDownloadTask(), false, 'maintenance 下 gate 同答 false');
    assert.equal(claimNextTask('worker-1', 60_000), null);
    assert.equal(claimWaitingTask(priorityOnly.id, 'queued', 'downloading', 'worker-1', 60_000), null);
    setMaintenanceState(false, null);
    assert.equal(hasClaimableTask(), true);
    assert.equal(hasRunnableDownloadTask(), true);
    const claimed = claimNextTask('worker-1', 60_000);
    assert.equal(claimed?.id, priorityOnly.id);
    assert.equal(hasClaimableTask(), false);

    // gate 不再自带 lease 过滤：与 claimer 用同一谓词（dirty queued+live lease 也同答 true）。
    const leasedQueued = seedTask('claim-leased', {
      state: 'queued',
      priority: 1,
      leaseOwner: 'live-worker',
      leaseExpiresAt: future,
    });
    assert.equal(hasClaimableTask(), true);
    assert.equal(hasRunnableDownloadTask(), true, 'gate 与 claimer 同答（无第二份 lease 过滤）');
    const claimedLeased = claimNextTask('worker-2', 60_000);
    assert.equal(claimedLeased?.id, leasedQueued.id);
  } finally {
    await scene.close();
  }
});

test('parkTasksBlockedByAuth 使用同一 claimable 谓词（task-queue 实现 + download-gate 转发）', async () => {
  const scene = await createScene();
  try {
    const due = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 600_000).toISOString();
    const queued = seedTask('park-queued', { state: 'queued', attempts: 0 });
    const retryDue = seedTask('park-due', {
      state: 'retry_scheduled',
      nextRetryAt: due,
      attempts: 2,
      hardFailures: 1,
    });
    const retryFuture = seedTask('park-future', { state: 'retry_scheduled', nextRetryAt: future });

    assert.equal(hasClaimableTask(), true);
    assert.equal(await parkTasksBlockedByAuth(), 2);
    const parkedQueued = getTaskLike(queued.id);
    const parkedDue = getTaskLike(retryDue.id);
    assert.equal(parkedQueued.state, 'waiting_auth');
    assert.equal(parkedQueued.error_code, 'not_connected');
    assert.equal(parkedQueued.error_message, 'Telegram 尚未授权，等待授权恢复后自动重试');
    assert.equal(parkedDue.state, 'waiting_auth');
    assert.equal(parkedDue.attempts, 2, 'parking 不消耗 retry 预算');
    assert.equal(parkedDue.hard_failures, 1);
    assert.equal(getTaskLike(retryFuture.id).state, 'retry_scheduled', '未到期 retry 不受影响');
    assert.equal(hasClaimableTask(), false);
    assert.equal(hasRunnableDownloadTask(), false);

    // download-gate 的兼容转发调用同一个实现。
    const gateParked = seedTask('park-gate', { state: 'queued' });
    assert.equal(hasRunnableDownloadTask(), true);
    assert.equal(await parkViaGate(), 1);
    assert.equal(getTaskLike(gateParked.id).state, 'waiting_auth');
  } finally {
    await scene.close();
  }
});

test('结构守卫：maintenance_state SQL 只在 maintenance；download-gate 无队列 SQL', () => {
  const source = (name: string): string =>
    readFileSync(new URL(`../src/services/${name}`, import.meta.url), 'utf8');
  const maintenance = source('maintenance.ts');
  const backup = source('backup.ts');
  const queueSource = source('task-queue.ts');
  const gate = source('download-gate.ts');
  const merge = source('media-merge.ts');
  const scheduler = source('scheduler.ts');
  assert.ok(maintenance.includes('FROM maintenance_state'));
  assert.ok(!backup.includes('maintenance_state'), 'backup 不再自带 marker SQL');
  assert.ok(!queueSource.includes('FROM maintenance_state'), 'task-queue 不再复制 marker SQL');
  assert.ok(!gate.includes('RUNNABLE_WHERE'), '镜像称词已删除');
  assert.ok(!gate.includes('FROM download_tasks'), 'download-gate 不再保有队列 SQL');
  assert.ok(queueSource.includes('CLAIMABLE_WHERE'), 'task-queue 独占可 claim 谓词');
  assert.ok(queueSource.includes('hasClaimableTask'));
  for (const consumer of [merge, scheduler]) {
    assert.ok(consumer.includes("from './maintenance.ts'"), '调用方从 maintenance 取 marker');
  }
  const worker = readFileSync(new URL('../src/workers/download-worker.ts', import.meta.url), 'utf8');
  const watchdog = readFileSync(new URL('../src/services/watchdog/tick.ts', import.meta.url), 'utf8');
  assert.ok(worker.includes("from '../services/maintenance.ts'"));
  assert.ok(watchdog.includes("from '../maintenance.ts'"));
});

function getTaskLike(id: number): {
  state: string;
  error_code: string | null;
  error_message: string | null;
  attempts: number;
  hard_failures: number;
} {
  const row = getTaskRow(id);
  assert.ok(row);
  return row;
}
