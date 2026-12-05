/**
 * Slice arch2-07 / S8 — one dev-status vocabulary, one owner.
 *
 * The 25 dev job statuses used to be restated in six places and had already
 * drifted (Settings vs labels copy, and a web delete gate that disagreed with
 * `dev/jobs.ts`). `shared/taxonomy.ts` now owns the values and the groups;
 * `server/src/services/dev/types.ts` and `web/src/devStatus.ts` derive from it.
 * This suite fails as soon as either side, the deployed finalizer, or the
 * taxonomy's HEAD baseline disagree about the vocabulary.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import {
  DEV_ACTIVE_STATUSES as SERVER_ACTIVE_STATUSES,
  DEV_JOB_STATUSES as SERVER_JOB_STATUSES,
  DEV_TERMINAL_STATUSES as SERVER_TERMINAL_STATUSES,
} from '../src/services/dev/types.ts';
import { createTestApp } from '../src/testing/harness.ts';
import {
  DELETE_BLOCKED_STATUSES,
  DEV_ACTIVE_STATUSES,
  DEV_JOB_STATUSES,
  DEV_JOB_STATUS_META,
  DEV_TERMINAL_STATUSES,
  canCancelDevJob,
  canDeleteDevJob,
  isDevTerminal,
} from '../../web/src/devStatus.ts';
import { devJobStatusMeta, taskStateMeta } from '../../web/src/labels.ts';
import {
  DEV_JOB_STATES as TAXONOMY_DEV_JOB_STATES,
  DEV_JOB_TERMINAL_STATES as TAXONOMY_DEV_TERMINAL_STATES,
} from '../../shared/taxonomy.ts';

/**
 * The value list as it stood before S8 — verbatim from the old hand-written
 * `DEV_JOB_STATUSES`: `git show HEAD:server/src/services/dev/types.ts`.
 * V2 of the slice contract: the set (and order) may not change.
 */
const HEAD_DEV_JOB_STATUSES = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'interrupted',
  'deploy_interrupted',
] as const;

/** The finalizer guards its own CLI entry, so importing it has no side effects. */
const finalizer = (await import(
  new URL('../../scripts/dev-finalizer.mjs', import.meta.url).href
)) as { TERMINAL_STATUSES: Set<string> };

interface JobBody {
  job: { id: number; status: string };
}

test('状态清单：web 与 server 的 25 个 dev 状态逐项一致', () => {
  assert.equal(DEV_JOB_STATUSES.length, 25);
  assert.deepEqual([...DEV_JOB_STATUSES], [...SERVER_JOB_STATUSES]);
  assert.equal(new Set(DEV_JOB_STATUSES).size, DEV_JOB_STATUSES.length, '清单内不得重复');
});

test('V2 基线：25 个 dev 状态与 HEAD 的值集合（含顺序）相同', () => {
  assert.deepEqual([...TAXONOMY_DEV_JOB_STATES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...SERVER_JOB_STATUSES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...DEV_JOB_STATUSES], [...HEAD_DEV_JOB_STATUSES]);
  assert.deepEqual([...TAXONOMY_DEV_TERMINAL_STATES], [...SERVER_TERMINAL_STATUSES]);
});

test('单一 owner：server 与 web 直接引用 taxonomy 的清单，不再各自拷贝', () => {
  assert.equal(SERVER_JOB_STATUSES, TAXONOMY_DEV_JOB_STATES);
  assert.equal(DEV_JOB_STATUSES, TAXONOMY_DEV_JOB_STATES);
});

test('能力入口：canDevJob 的 cancel / delete 与两张清单一致', () => {
  const terminal = new Set<string>(DEV_TERMINAL_STATUSES);
  const blocked = new Set<string>(DELETE_BLOCKED_STATUSES);
  for (const status of DEV_JOB_STATUSES) {
    assert.equal(canCancelDevJob(status), !terminal.has(status), `${status} cancel`);
    assert.equal(canDeleteDevJob(status), !blocked.has(status), `${status} delete`);
  }
});

test('终态清单：web、server 与 dev-finalizer 三方一致', () => {
  assert.deepEqual([...DEV_TERMINAL_STATUSES], [...SERVER_TERMINAL_STATUSES]);
  assert.deepEqual([...finalizer.TERMINAL_STATUSES], [...SERVER_TERMINAL_STATUSES]);
});

test('活跃清单与终态互斥，且都是合法状态', () => {
  assert.deepEqual([...DEV_ACTIVE_STATUSES], [...SERVER_ACTIVE_STATUSES]);
  const all = new Set<string>(DEV_JOB_STATUSES);
  const terminal = new Set<string>(DEV_TERMINAL_STATUSES);
  for (const status of DEV_ACTIVE_STATUSES) {
    assert.ok(all.has(status), `活跃状态必须是合法状态：${status}`);
    assert.ok(!terminal.has(status), `活跃状态不能同时是终态：${status}`);
  }
  for (const status of DEV_TERMINAL_STATUSES) {
    assert.ok(all.has(status), `终态必须是合法状态：${status}`);
    assert.equal(isDevTerminal(status), true, status);
  }
  for (const status of DEV_JOB_STATUSES) {
    assert.equal(isDevTerminal(status), terminal.has(status), `${status} 的终态判定不一致`);
  }
});

test('标签表：每个状态恰好一条中文文案，labels 不再维护第二张表', () => {
  assert.deepEqual(Object.keys(DEV_JOB_STATUS_META).sort(), [...DEV_JOB_STATUSES].sort());
  for (const status of DEV_JOB_STATUSES) {
    const meta = DEV_JOB_STATUS_META[status];
    assert.ok(meta, `缺少文案：${status}`);
    assert.ok(meta.label.length > 0 && meta.label !== status, `${status} 必须有中文文案`);
    const resolved = devJobStatusMeta(status);
    assert.equal(resolved.label, meta.label, status);
    assert.equal(resolved.tone, meta.tone ?? 'gray', status);
  }
  // Unknown values stay visible instead of being swallowed.
  assert.deepEqual(devJobStatusMeta('not_a_status'), { label: 'not_a_status', tone: 'gray' });
});

test('awaiting_manual 是 task 状态：有中文文案，且不与 needs_review 混淆', () => {
  assert.equal(taskStateMeta('awaiting_manual').label, '待人工处理');
  assert.notEqual(taskStateMeta('awaiting_manual').label, taskStateMeta('needs_review').label);
  assert.ok(
    !(DEV_JOB_STATUSES as readonly string[]).includes('awaiting_manual'),
    'awaiting_manual 不是 dev 状态',
  );
});

test('删除闸门：web DELETE_BLOCKED_STATUSES 与 dev/jobs.ts 的实际拦截一致', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    for (const status of DEV_JOB_STATUSES) {
      const created = await t.client.post('/api/dev/jobs', {
        title: `删除闸门 ${status}`,
        requestText: '校验删除闸门与状态清单一致',
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = (created.body as JobBody).job.id;
      // The public API has no status setter; write the fixture row directly.
      run('UPDATE dev_jobs SET status = ? WHERE id = ?', status, id);

      const blocked = DELETE_BLOCKED_STATUSES.includes(status);
      const response = await t.client.del(`/api/dev/jobs/${id}`);
      assert.equal(
        response.status,
        blocked ? 409 : 204,
        `${status} 期望 ${blocked ? '409 拒绝' : '204 允许'} 删除，实际 ${response.status}`,
      );
    }
  } finally {
    await t.close();
  }
});
