/**
 * 任务列表「剩余约 X 分钟」文案（`web/src/task-progress.ts`）。
 *
 * 模块 DOM-free：进度 / 速率 / 状态都来自 TaskDTO，直接 import 即可测试。
 * 覆盖：
 *  - downloading 且数据齐全时按服务端速率算 ETA，分钟向上取整；
 *  - 只有 downloading 显示 ETA，其余状态即使带 speed 也不出现「剩余约」；
 *  - speed / totalBytes / progressBytes 无效或已传完时不出现 ETA，基础文案不变；
 *  - 速率后缀既有格式（1024 进制，>=10 取整，否则 1 位小数）。
 *
 * Run: node --test --test-concurrency=1 server/test/157-task-remaining-eta.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatTaskSpeed, taskProgressEta, taskProgressText } from '../../web/src/task-progress.ts';
import { TASK_STATES } from '../../shared/taxonomy.ts';
import type { TaskDTO } from '../../web/src/types.ts';

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

function task(id: number, patch: Partial<TaskDTO> = {}): TaskDTO {
  return {
    id,
    idempotencyKey: `key-${id}`,
    kind: 'download',
    candidateId: null,
    episodeId: null,
    dramaId: null,
    targetPath: `media/S01E${id}.mp4`,
    targetQuality: null,
    segmentIndex: null,
    state: 'downloading',
    priority: 0,
    attempts: 0,
    maxAttempts: 3,
    networkRetries: 0,
    recoveryRetries: 0,
    hardFailures: 0,
    schedulerRebuilds: 0,
    archivePhase: null,
    archiveProgressBytes: 0,
    archiveTotalBytes: null,
    progressBytes: 0,
    totalBytes: null,
    speedBytesPerSec: null,
    errorCode: null,
    errorMessage: null,
    resultUnknown: false,
    automated: false,
    nextRetryAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    generation: 0,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    dramaTitle: null,
    source: null,
    ...patch,
  };
}

test('157: downloading 按服务端速率算 ETA，分钟向上取整', () => {
  // 剩余 2000s，1 MB/s → 2000/60 = 33.33 → 34 分钟。
  const long = task(1, {
    progressBytes: 100 * MB,
    totalBytes: 2100 * MB,
    speedBytesPerSec: 1 * MB,
  });
  assert.equal(taskProgressEta(long), '剩余约 34 分钟');
  assert.equal(taskProgressText(long), '100 MB / 2.05 GB · 1.0 MB/s · 剩余约 34 分钟');

  // 剩余不足 60s（30 MiB @ 1 MiB/s）→ 1 分钟。
  const short = task(2, { progressBytes: 0, totalBytes: 30 * MB, speedBytesPerSec: 1 * MB });
  assert.equal(taskProgressEta(short), '剩余约 1 分钟');

  // 恰好整数分钟（300 MiB @ 1 MiB/s → 5 分钟）。
  const exact = task(3, { progressBytes: 0, totalBytes: 300 * MB, speedBytesPerSec: 1 * MB });
  assert.equal(taskProgressEta(exact), '剩余约 5 分钟');

  // 非整数 MB/s 也按同一公式取整：剩余 2000s @ 1.5 MiB/s → 34 分钟。
  const fractional = task(4, {
    progressBytes: 0,
    totalBytes: 2000 * 1.5 * MB,
    speedBytesPerSec: 1.5 * MB,
  });
  assert.equal(taskProgressEta(fractional), '剩余约 34 分钟');
});

test('157: 只有 downloading 出 ETA，其余状态即使带 speed 也没有「剩余约」', () => {
  for (const state of TASK_STATES) {
    const row = task(10, {
      state,
      progressBytes: 300 * MB,
      totalBytes: 600 * MB,
      speedBytesPerSec: 1 * MB,
    });
    const eta = taskProgressEta(row);
    const text = taskProgressText(row);
    if (state === 'downloading') {
      assert.equal(eta, '剩余约 5 分钟', `${state} 应显示 ETA`);
      assert.equal(text, '300 MB / 600 MB · 1.0 MB/s · 剩余约 5 分钟');
    } else {
      assert.equal(eta, null, `${state} 不应显示 ETA`);
      assert.equal(text, '300 MB / 600 MB · 1.0 MB/s', `${state} 的基础文案保持不变`);
    }
  }
});

test('157: speed 无效时不出现 ETA，速率后缀与旧行为一致', () => {
  for (const speed of [
    null,
    undefined,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const row = task(20, {
      progressBytes: 300 * MB,
      totalBytes: 600 * MB,
      speedBytesPerSec: speed as number | null,
    });
    assert.equal(taskProgressEta(row), null, `speed=${String(speed)} 无 ETA`);
    assert.equal(taskProgressText(row), '300 MB / 600 MB', `speed=${String(speed)} 无速率后缀`);
  }
});

test('157: totalBytes 缺失或为 0 时保持旧的 null 语义；已传完或超出时不出现 ETA', () => {
  for (const totalBytes of [null, 0, -1]) {
    const row = task(30, { totalBytes, progressBytes: 0, speedBytesPerSec: 1 * MB });
    assert.equal(taskProgressEta(row), null, `totalBytes=${String(totalBytes)} 无 ETA`);
    assert.equal(taskProgressText(row), null, `totalBytes=${String(totalBytes)} 无进度文案`);
  }

  const done = task(31, { progressBytes: 600 * MB, totalBytes: 600 * MB, speedBytesPerSec: 1 * MB });
  assert.equal(taskProgressEta(done), null);
  assert.equal(taskProgressText(done), '600 MB / 600 MB · 1.0 MB/s');

  const over = task(32, { progressBytes: 700 * MB, totalBytes: 600 * MB, speedBytesPerSec: 1 * MB });
  assert.equal(taskProgressEta(over), null);
  assert.equal(taskProgressText(over), '700 MB / 600 MB · 1.0 MB/s');

  // 进度无效：基础文案沿用 formatBytes 的「—」，但不算 ETA。
  const nanProgress = task(33, {
    progressBytes: Number.NaN,
    totalBytes: 2 * GB,
    speedBytesPerSec: 1 * MB,
  });
  assert.equal(taskProgressEta(nanProgress), null);
  assert.equal(taskProgressText(nanProgress), '— / 2.00 GB · 1.0 MB/s');
});

test('157: taskProgressText 拼接示例与无 ETA 时与旧输出逐字一致', () => {
  const sample = task(40, {
    progressBytes: 1.23 * GB,
    totalBytes: 2.77 * GB,
    speedBytesPerSec: 1.4 * MB,
  });
  // 剩余 1.54 GiB @ 1.4 MiB/s ≈ 1126s → 19 分钟。
  assert.equal(taskProgressText(sample), '1.23 GB / 2.77 GB · 1.4 MB/s · 剩余约 19 分钟');

  // 无速率、有总量：只有进度。
  const silent = task(41, { progressBytes: 1 * MB, totalBytes: 5 * MB, speedBytesPerSec: null });
  assert.equal(taskProgressEta(silent), null);
  assert.equal(taskProgressText(silent), '1.00 MB / 5.00 MB');

  // 非 downloading 带速率：旧输出（进度 + 速率后缀）不变。
  const queued = task(42, {
    state: 'queued',
    progressBytes: 1 * MB,
    totalBytes: 5 * MB,
    speedBytesPerSec: 2 * MB,
  });
  assert.equal(taskProgressText(queued), '1.00 MB / 5.00 MB · 2.0 MB/s');
});

test('157: formatTaskSpeed 既有格式（1024 进制，>=10 取整，否则 1 位小数）', () => {
  assert.equal(formatTaskSpeed(5.6 * MB), ' · 5.6 MB/s');
  assert.equal(formatTaskSpeed(1.4 * MB), ' · 1.4 MB/s');
  assert.equal(formatTaskSpeed(12 * MB), ' · 12 MB/s');
  assert.equal(formatTaskSpeed(10 * MB), ' · 10 MB/s');
  assert.equal(formatTaskSpeed(1.5 * GB), ' · 1.5 GB/s');
  assert.equal(formatTaskSpeed(2.5 * 1024 * GB), ' · 2.5 TB/s');
  assert.equal(formatTaskSpeed(512 * KB), ' · 512 KB/s');
  assert.equal(formatTaskSpeed(10 * KB), ' · 10 KB/s');
  assert.equal(formatTaskSpeed(1024), ' · 1.0 KB/s');
  assert.equal(formatTaskSpeed(512), ' · 512 B/s');
  for (const speed of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
    assert.equal(formatTaskSpeed(speed), '', `speed=${String(speed)} 无后缀`);
  }
});
