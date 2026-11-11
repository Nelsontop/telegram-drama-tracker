/**
 * Slice arch3-02 — one task-status vocabulary.
 *
 * The 13 download-task states were restated in five places and had drifted
 * (`queued` counted as active in the task center; the UI showed no 重试 button
 * for `needs_review`/`awaiting_manual` even though `retryTask` accepts them).
 * `server/src/services/task-queue.ts` now owns the list and the capability
 * predicates, `web/src/taskStatus.ts` mirrors them, and this suite fails as soon
 * as the two, or the delete route's gate, disagree again.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  ACTIVE_TASK_STATES as SERVER_ACTIVE_STATES,
  CANCELLABLE_TASK_STATES as SERVER_CANCELLABLE_STATES,
  DELETABLE_TASK_STATES as SERVER_DELETABLE_STATES,
  RETRYABLE_TASK_STATES as SERVER_RETRYABLE_STATES,
  TASK_STATES,
  TERMINAL_TASK_STATES as SERVER_TERMINAL_STATES,
  isTaskActive as serverIsTaskActive,
  isTaskCancellable as serverIsTaskCancellable,
  isTaskDeletable as serverIsTaskDeletable,
  isTaskRetryable as serverIsTaskRetryable,
  isTaskTerminal as serverIsTaskTerminal,
} from '../src/services/task-queue.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  TASK_ACTIVE_STATES,
  TASK_CANCELLABLE_STATES,
  TASK_DELETABLE_STATES,
  TASK_RETRYABLE_STATES,
  TASK_STATUSES,
  TASK_STATUS_BUCKET,
  TASK_STATUS_META,
  TASK_TERMINAL_STATES,
  isTaskActive,
  isTaskCancellable,
  isTaskDeletable,
  isTaskRetryable,
  isTaskTerminal,
} from '../../web/src/taskStatus.ts';
import { taskStateMeta } from '../../web/src/labels.ts';

const STATES: readonly string[] = TASK_STATES;

let sequence = 0;

function insertTask(state: string): number {
  sequence += 1;
  const now = nowIso();
  const key = `task-status-vocabulary-${sequence}`;
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, target_path, state, created_at, updated_at)
     VALUES (?, 'download', ?, ?, ?, ?)`,
    key,
    `media/${key}.mp4`,
    state,
    now,
    now,
  );
  return Number(result.lastInsertRowid);
}

test('状态清单：web 与 server 的 13 个 task 状态逐项一致', () => {
  assert.equal(TASK_STATUSES.length, 13);
  assert.deepEqual([...TASK_STATUSES], [...STATES]);
  assert.equal(new Set(TASK_STATUSES).size, TASK_STATUSES.length, '清单内不得重复');
});

test('能力清单：活跃/终态/可取消/可重试/可删除逐项一致', () => {
  assert.deepEqual([...TASK_ACTIVE_STATES], [...SERVER_ACTIVE_STATES]);
  assert.deepEqual([...TASK_TERMINAL_STATES], [...SERVER_TERMINAL_STATES]);
  assert.deepEqual([...TASK_CANCELLABLE_STATES], [...SERVER_CANCELLABLE_STATES]);
  assert.deepEqual([...TASK_RETRYABLE_STATES], [...SERVER_RETRYABLE_STATES]);
  assert.deepEqual([...TASK_DELETABLE_STATES], [...SERVER_DELETABLE_STATES]);
});

test('谓词逐项一致，且每个清单成员都是合法状态', () => {
  const all = new Set<string>(TASK_STATUSES);
  const lists: readonly [string, readonly string[]][] = [
    ['活跃', TASK_ACTIVE_STATES],
    ['终态', TASK_TERMINAL_STATES],
    ['可取消', TASK_CANCELLABLE_STATES],
    ['可重试', TASK_RETRYABLE_STATES],
    ['可删除', TASK_DELETABLE_STATES],
  ];
  for (const [name, list] of lists) {
    for (const state of list) assert.ok(all.has(state), `${name}清单含非法状态：${state}`);
  }
  for (const state of STATES) {
    assert.equal(isTaskActive(state), serverIsTaskActive(state), `${state} 活跃判定不一致`);
    assert.equal(isTaskTerminal(state), serverIsTaskTerminal(state), `${state} 终态判定不一致`);
    assert.equal(
      isTaskCancellable(state),
      serverIsTaskCancellable(state),
      `${state} 可取消判定不一致`,
    );
    assert.equal(isTaskRetryable(state), serverIsTaskRetryable(state), `${state} 可重试判定不一致`);
    assert.equal(isTaskDeletable(state), serverIsTaskDeletable(state), `${state} 可删除判定不一致`);
  }
});

test('分区：每个状态恰好落入一个 tab，活跃 tab 与 isTaskActive 一致', () => {
  assert.deepEqual(Object.keys(TASK_STATUS_BUCKET).sort(), [...STATES].sort());
  const buckets = ['active', 'waiting', 'error', 'manual', 'completed'] as const;
  for (const state of STATES) {
    const bucket = TASK_STATUS_BUCKET[state];
    assert.ok((buckets as readonly string[]).includes(bucket), `${state} 的 tab 非法：${bucket}`);
    assert.equal(bucket === 'active', isTaskActive(state), `${state} 的 tab 与活跃判定不一致`);
    assert.equal(isTaskTerminal(state) && isTaskActive(state), false, `${state} 不能既终态又活跃`);
  }
});

test('漂移修复：needs_review / awaiting_manual 可重试，queued 不再算进行中', () => {
  // `retryTask` accepts both; the UI used to hide 重试 for them.
  assert.equal(isTaskRetryable('needs_review'), true);
  assert.equal(isTaskRetryable('awaiting_manual'), true);
  assert.equal(serverIsTaskRetryable('needs_review'), true);
  assert.equal(serverIsTaskRetryable('awaiting_manual'), true);
  // `retry_scheduled` waits for the automatic retry and the server refuses it.
  assert.equal(isTaskRetryable('retry_scheduled'), false);
  assert.equal(serverIsTaskRetryable('retry_scheduled'), false);
  // A queued task has no worker yet: it belongs to 等待, never to 进行中.
  assert.equal(isTaskActive('queued'), false);
  assert.equal(TASK_STATUS_BUCKET.queued, 'waiting');
  assert.equal(TASK_STATUS_BUCKET.downloading, 'active');
});

test('标签表：每个状态恰好一条中文文案，labels 不再维护第二张表', () => {
  assert.deepEqual(Object.keys(TASK_STATUS_META).sort(), [...STATES].sort());
  for (const state of STATES) {
    const meta = TASK_STATUS_META[state];
    assert.ok(meta, `缺少文案：${state}`);
    assert.ok(meta.label.length > 0 && meta.label !== state, `${state} 必须有中文文案`);
    const resolved = taskStateMeta(state);
    assert.equal(resolved.label, meta.label, state);
    assert.equal(resolved.tone, meta.tone ?? 'gray', state);
  }
  // Unknown values stay visible instead of being swallowed.
  assert.deepEqual(taskStateMeta('not_a_status'), { label: 'not_a_status', tone: 'gray' });
  assert.deepEqual(taskStateMeta(null), { label: '未知', tone: 'gray' });
});

test('删除闸门：DELETE /api/tasks/:id 只放行 isTaskDeletable 的状态', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    for (const state of STATES) {
      const taskId = insertTask(state);
      const response = await t.client.del(`/api/tasks/${taskId}`);
      const expected = isTaskDeletable(state) ? 200 : 409;
      assert.equal(response.status, expected, `${state} 期望 ${expected}，实际 ${response.status}`);
    }
  } finally {
    await t.close();
  }
});
