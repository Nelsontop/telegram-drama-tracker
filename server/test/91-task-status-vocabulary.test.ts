/**
 * Slice arch3-02 / S8 — one task-status vocabulary, one owner.
 *
 * The 13 download-task states were restated in five places and had drifted
 * (`queued` counted as active in the task center; the UI showed no 重试 button
 * for `needs_review`/`awaiting_manual` even though `retryTask` accepts them).
 * `shared/taxonomy.ts` now owns the values, the groups and the capability gate;
 * `server/src/services/task-queue.ts` and `web/src/taskStatus.ts` derive from it.
 *
 * S8 added the *group* assertions this suite was missing: it used to compare the
 * value sets only, so `ATTENTION_TASK_STATES` (server/dashboard) and
 * `TASK_STATUS_BUCKET` (web task center) could disagree about `needs_review` and
 * `awaiting_manual` without a single failure. The two questions are now named
 * apart in the taxonomy (`TASK_ATTENTION_STATES` vs `TASK_TAB` /
 * `TASK_TAB_OFF_ATTENTION`) and pinned below.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  ACTIVE_TASK_STATES as SERVER_ACTIVE_STATES,
  ATTENTION_TASK_STATES as SERVER_ATTENTION_STATES,
  CANCELLABLE_TASK_STATES as SERVER_CANCELLABLE_STATES,
  DELETABLE_TASK_STATES as SERVER_DELETABLE_STATES,
  IN_FLIGHT_TASK_STATES as SERVER_IN_FLIGHT_STATES,
  RETRYABLE_TASK_STATES as SERVER_RETRYABLE_STATES,
  TASK_STATES,
  TERMINAL_TASK_STATES as SERVER_TERMINAL_STATES,
  UNSTARTED_TASK_STATES as SERVER_UNSTARTED_STATES,
  isTaskActive as serverIsTaskActive,
  isTaskCancellable as serverIsTaskCancellable,
  isTaskDeletable as serverIsTaskDeletable,
  isTaskInFlight as serverIsTaskInFlight,
  isTaskRetryable as serverIsTaskRetryable,
  isTaskTerminal as serverIsTaskTerminal,
} from '../src/services/task-queue.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  TASK_ACTIVE_STATES,
  TASK_ATTENTION_STATES,
  TASK_CANCELLABLE_STATES,
  TASK_DELETABLE_STATES,
  TASK_RETRYABLE_STATES,
  TASK_STATUSES,
  TASK_STATUS_BUCKET,
  TASK_STATUS_META,
  TASK_TERMINAL_STATES,
  isTaskActive,
  isTaskAttention,
  isTaskCancellable,
  isTaskDeletable,
  isTaskRetryable,
  isTaskTerminal,
  taskStateSortRank as webTaskStateSortRank,
  taskStatusBucket,
} from '../../web/src/taskStatus.ts';
import { taskStateMeta } from '../../web/src/labels.ts';
import {
  TASK_STATE_SORT_ORDER,
  TASK_ATTENTION_STATES as TAXONOMY_ATTENTION_STATES,
  TASK_GROUPS,
  TASK_STATES as TAXONOMY_TASK_STATES,
  TASK_TAB,
  TASK_TAB_OFF_ATTENTION,
  can,
  taskStateSortRank as taxonomyTaskStateSortRank,
} from '../../shared/taxonomy.ts';

/**
 * The value list as it stood before S8 — verbatim from the old hand-written
 * `TASK_STATES` in the server: `git show HEAD:server/src/services/task-queue.ts`.
 * V2 of the slice contract: the set (and order) may not change.
 */
const HEAD_TASK_STATES = [
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
  'failed',
  'cancelled',
  'needs_review',
  'awaiting_manual',
  'completed',
] as const;

/**
 * The dashboard attention set as it shipped: `git show
 * HEAD:server/src/services/task-queue.ts` `ATTENTION_TASK_STATES`. Unifying the
 * *owner* is behaviour-preserving, so the members may not change either.
 */
const HEAD_ATTENTION_STATES = [
  'failed',
  'needs_review',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
] as const;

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

test('V2 基线：13 个状态与 HEAD 的值集合（含顺序）相同', () => {
  assert.deepEqual([...TAXONOMY_TASK_STATES], [...HEAD_TASK_STATES]);
  assert.deepEqual([...STATES], [...HEAD_TASK_STATES]);
  assert.deepEqual(
    [...TASK_STATUSES].sort(),
    [...HEAD_TASK_STATES].sort(),
    '集合层面也不得多一个少一个',
  );
});

test('单一 owner：server 与 web 直接引用 taxonomy 的清单，不再各自拷贝', () => {
  // Identity, not just equality: a copy would drift again.
  assert.equal(TASK_STATES, TAXONOMY_TASK_STATES);
  assert.equal(TASK_STATUSES, TAXONOMY_TASK_STATES);
});

test('排序清单：TASK_STATE_SORT_ORDER 恰好覆盖 13 个状态，completed 永远最后', () => {
  assert.equal(TASK_STATE_SORT_ORDER.length, TASK_STATES.length);
  assert.equal(
    new Set(TASK_STATE_SORT_ORDER).size,
    TASK_STATE_SORT_ORDER.length,
    '排序清单内不得重复',
  );
  assert.deepEqual(
    [...TASK_STATE_SORT_ORDER].sort(),
    [...TASK_STATES].sort(),
    '排序清单必须是 TASK_STATES 的排列（不多不少）',
  );
  assert.equal(
    TASK_STATE_SORT_ORDER[TASK_STATE_SORT_ORDER.length - 1],
    'completed',
    'completed 必须排在最后',
  );

  for (const [rank, state] of TASK_STATE_SORT_ORDER.entries()) {
    assert.equal(taxonomyTaskStateSortRank(state), rank, `${state} 的共享 rank`);
    assert.equal(webTaskStateSortRank(state), rank, `${state} 的 web rank`);
  }
  const knownRanks = TASK_STATES.map((state) => taxonomyTaskStateSortRank(state));
  assert.equal(
    taxonomyTaskStateSortRank('completed'),
    Math.max(...knownRanks),
    'completed 的 rank 是所有已知状态里最大的',
  );
  assert.equal(taxonomyTaskStateSortRank('not_a_state'), TASK_STATE_SORT_ORDER.length);
  assert.equal(webTaskStateSortRank('not_a_state'), TASK_STATE_SORT_ORDER.length);
});

test('能力清单：活跃/终态/可取消/可重试/可删除逐项一致', () => {
  assert.deepEqual([...TASK_ACTIVE_STATES], [...SERVER_ACTIVE_STATES]);
  assert.deepEqual([...TASK_TERMINAL_STATES], [...SERVER_TERMINAL_STATES]);
  assert.deepEqual([...TASK_CANCELLABLE_STATES], [...SERVER_CANCELLABLE_STATES]);
  assert.deepEqual([...TASK_RETRYABLE_STATES], [...SERVER_RETRYABLE_STATES]);
  assert.deepEqual([...TASK_DELETABLE_STATES], [...SERVER_DELETABLE_STATES]);
});

test('派生清单：in-flight = 非终态，unstarted = in-flight − active', () => {
  const terminal = new Set<string>(TASK_TERMINAL_STATES);
  const active = new Set<string>(TASK_ACTIVE_STATES);
  assert.deepEqual(
    [...SERVER_IN_FLIGHT_STATES],
    STATES.filter((state) => !terminal.has(state)),
  );
  assert.deepEqual(
    [...SERVER_UNSTARTED_STATES],
    [...SERVER_IN_FLIGHT_STATES].filter((state) => !active.has(state)),
  );
});

test('谓词逐项一致，且每个清单成员都是合法状态', () => {
  const all = new Set<string>(TASK_STATUSES);
  // The groups come from the taxonomy's single table, not from a test-local list.
  for (const [name, list] of Object.entries(TASK_GROUPS)) {
    for (const state of list) assert.ok(all.has(state), `${name} 清单含非法状态：${state}`);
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
    assert.equal(
      serverIsTaskInFlight(state),
      !serverIsTaskTerminal(state),
      `${state} in-flight 与终态互补`,
    );
  }
});

test('单一入口：can(state, capability) 与 server/web 谓词三方等价', () => {
  for (const state of STATES) {
    assert.equal(can(state, 'cancel'), serverIsTaskCancellable(state), `${state} cancel`);
    assert.equal(can(state, 'retry'), serverIsTaskRetryable(state), `${state} retry`);
    assert.equal(can(state, 'delete'), serverIsTaskDeletable(state), `${state} delete`);
    // Unknown values are never granted a capability.
    assert.equal(can('not_a_state', 'cancel'), false);
    assert.equal(can('not_a_state', 'retry'), false);
    assert.equal(can('not_a_state', 'delete'), false);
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
    // One table: the map callers read is the taxonomy's, value for value.
    assert.equal(bucket, TASK_TAB[state as keyof typeof TASK_TAB], `${state} 的 tab 不是 taxonomy 的`);
    assert.equal(taskStatusBucket(state), bucket, `${state} 的查表结果不一致`);
  }
  assert.equal(taskStatusBucket('not_a_state'), null, '未知值不猜 tab');
});

test('漂移修复：attention 分组只有一份，且与任务中心的「失败/待人工」标签显式对齐', () => {
  // One owner, three readers: taxonomy → server route → web.
  assert.deepEqual([...TAXONOMY_ATTENTION_STATES], [...HEAD_ATTENTION_STATES]);
  assert.deepEqual([...SERVER_ATTENTION_STATES], [...HEAD_ATTENTION_STATES]);
  assert.deepEqual([...TASK_ATTENTION_STATES], [...HEAD_ATTENTION_STATES]);
  assert.equal(SERVER_ATTENTION_STATES, TAXONOMY_ATTENTION_STATES);
  assert.equal(TASK_ATTENTION_STATES, TAXONOMY_ATTENTION_STATES);
  for (const state of STATES) {
    assert.equal(
      isTaskAttention(state),
      (TASK_ATTENTION_STATES as readonly string[]).includes(state),
      state,
    );
  }

  // The old drift: `needs_review` was attention-worthy on the dashboard yet just
  // another 失败 row in the task center, while `awaiting_manual` had its own tab
  // and was absent from the count. Both facts are now declared in the taxonomy.
  assert.equal(isTaskAttention('needs_review'), true);
  assert.equal(TASK_STATUS_BUCKET.needs_review, 'error');
  assert.equal(isTaskAttention('awaiting_manual'), false);
  assert.equal(TASK_STATUS_BUCKET.awaiting_manual, 'manual');

  // Structural guard: no attention state may hide in 进行中/已完成, and every
  // state the 失败/待人工 tabs show without being counted as attention must be
  // one of the two names the taxonomy publishes.
  for (const state of TASK_ATTENTION_STATES) {
    assert.ok(
      ['waiting', 'error', 'manual'].includes(TASK_STATUS_BUCKET[state]),
      `${state} 需要关注，却不在「等待/失败/待人工」标签里`,
    );
  }
  const tabWithoutAttention = STATES.filter(
    (state) =>
      ['error', 'manual'].includes(TASK_STATUS_BUCKET[state]) && !isTaskAttention(state),
  );
  assert.deepEqual([...tabWithoutAttention].sort(), [...TASK_TAB_OFF_ATTENTION].sort());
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
