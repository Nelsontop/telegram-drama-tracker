/**
 * 2026-12-05 事故回归：同一进程回收「自己在飞」的任务 + 旧 owner 用同一个
 * generation 写回（缺 fencing）。
 *
 * 真实现场（UTC 2026-12-05，data/app.db + events + task_attempts + logs/app.log）：
 *  - 07:57:08 任务 #170 被 worker 认领：state=downloading、generation=1、
 *    lease_owner=worker-139107-…、attempts=1。
 *  - 08:04–08:09 该进程请求日志出现 33s/53s/63s/70s 的事件循环停顿，10s 一次的
 *    租约 keep-alive 被打穿，60s 的租约过期。
 *  - 08:08:21 「同一个进程」的下一次 tick 执行 reclaimExpiredLeases，把自己正在
 *    下载的 #170 改回 retry_scheduled（recovery_retries=1），
 *    prepareInterruptedTask 顺手删掉暂存目录、关闭 attempt 行。
 *  - 08:09:31 仍在跑的旧 attempt 用「同一个 generation」写回 verifying（回收没有
 *    推进 generation，transitionTask 的 WHERE generation=? 仍然命中），随后 stat
 *    暂存文件失败 → staging_missing，凭空消耗一次 hard_failures。
 *
 * 本文件钉住的不变量（R1 自回收 + R2 缺 fencing）：
 *  1. 自回收被禁止：进程不得回收自己仍持有的租约，哪怕租约时间已过——行保持
 *     downloading，attempts / recovery_retries / generation 不变，暂存目录不被删，
 *     attempt 行不被关闭，不产生 recovery 事件。
 *  2. 他人租约照常回收：dead owner 的过期租约回到 retry_scheduled，
 *     recovery_retries + 1，恢复事件带上新 generation。
 *  3. fencing 生效：回收那一跳必须推进 generation（1 → 2），所以回收前拿到的旧
 *     TaskRow（generation=1）之后所有 transitionTask 返回 null，DB 状态不回退、
 *     不产生状态事件；用回收后的新行写入仍然成功（证明拦住它的是 generation，
 *     不是别的偶然原因）。
 *  4. reconcile 层自己解析当前进程 owner：只回收别人的过期租约。
 *  5. 默认行为不回归：不传 owner 的 expiredLeaseTasks(now) 仍返回全部过期行。
 *  6. 终态接管也推进 generation：恢复次数超限的 failed(lease_expired) 同样要被
 *     fencing 保护——被 SIGSTOP 后恢复的旧 owner 不得把 failed 写回 verifying。
 *  7. owner 字符串带随机熵：R1 的「本进程 owner 的过期租约一律跳过」依赖它跨进程
 *     唯一；PID 复用 + 同一毫秒会让新进程永久跳过前一个死进程的任务。
 *  8. 用户取消也是接管：`cancelTask` 推进 generation，被冻结的旧 owner 不得把
 *     `cancelled` 写回 `verifying`。
 *  9. 手动重试也是接管：`retryTask` 推进 generation，旧 owner 不得把 `queued`
 *     写回它自己的旧状态。
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { nowIso, pathExists } from '../src/lib/util.ts';
import { getRuntime, initRuntime } from '../src/runtime.ts';
import { reclaimExpiredLeases } from '../src/services/reconcile.ts';
import {
  cancelTask,
  claimNextTask,
  createTask,
  expiredLeaseTasks,
  getTaskRow,
  requeueExpiredLeases,
  retryTask,
  startAttempt,
  transitionTask,
  type TaskRow,
} from '../src/services/task-queue.ts';
import { createTestApp, makeMp4, type TestApp } from '../src/testing/harness.ts';

interface Scene {
  t: TestApp;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  return { t, close: () => t.close() };
}

/** Seed one queued task and return its row. */
function seedTask(key: string): TaskRow {
  const created = createTask({
    idempotencyKey: key,
    kind: 'download',
    targetPath: `media/${key}.mp4`,
  });
  const row = getTaskRow(created.task.id);
  assert.ok(row, `seeded task ${key} must exist`);
  return row;
}

/**
 * Put the row into the exact takeover shape of the incident: a worker claimed it
 * (state=downloading, generation=1, attempts=1) and the lease has already
 * expired 60s ago.
 */
function makeExpiredDownloading(taskId: number, owner: string): void {
  run(
    `UPDATE download_tasks
        SET state = 'downloading', lease_owner = ?, lease_expires_at = ?,
            generation = 1, attempts = 1, updated_at = ?
      WHERE id = ?`,
    owner,
    new Date(Date.now() - 60_000).toISOString(),
    nowIso(),
    taskId,
  );
}

/** Write a partial staging file + an open attempt row, like a live attempt. */
async function seedStaging(t: TestApp, taskId: number): Promise<{ dir: string; file: string }> {
  const dir = path.join(t.downloadsDir, `task-${taskId}`, 'attempt-1');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'ep01.mp4');
  await writeFile(file, makeMp4({ episode: 1, paddingBytes: 1024 }));
  startAttempt(taskId, 1, file);
  return { dir, file };
}

function countEvents(sql: string, ...params: (string | number)[]): number {
  const row = get<{ n: number }>(sql, ...params);
  return Number(row?.n ?? 0);
}

function recoveryEvents(taskId: number): number {
  return countEvents(
    "SELECT COUNT(*) AS n FROM events WHERE category = 'recovery' AND ref_id = ?",
    String(taskId),
  );
}

function openAttempts(taskId: number): number {
  return countEvents(
    'SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ? AND ended_at IS NULL',
    taskId,
  );
}

test('不变量 1：同一进程不得回收自己在飞的过期租约（自回收被禁止）', async () => {
  const scene = await createScene();
  try {
    const owner = getRuntime().workerLeaseOwner;
    const task = seedTask('lease-self-reclaim');
    makeExpiredDownloading(task.id, owner);
    const staging = await seedStaging(scene.t, task.id);
    const before = getTaskRow(task.id);
    assert.ok(before);
    assert.equal(before.lease_owner, owner);
    assert.equal(before.generation, 1);

    const now = new Date();
    const direct = await requeueExpiredLeases(now, { owner });
    assert.equal(direct, 0, 'queue 层不得回收自己的过期租约');
    const viaReconcile = await reclaimExpiredLeases(now);
    assert.equal(viaReconcile, 0, 'reconcile 层不得回收自己的过期租约');

    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'downloading', '在飞任务必须保持 downloading');
    assert.equal(after.lease_owner, owner);
    assert.equal(after.attempts, before.attempts, '自回收不得改写 attempts');
    assert.equal(
      after.recovery_retries,
      before.recovery_retries,
      '自回收不得消耗恢复预算',
    );
    assert.equal(after.generation, before.generation, '自回收不得推进 generation');
    assert.equal(await pathExists(staging.dir), true, '暂存目录不得被删');
    assert.equal(await pathExists(staging.file), true, '暂存文件不得被删');
    assert.equal(openAttempts(task.id), 1, 'attempt 行不得被关闭');
    assert.equal(recoveryEvents(task.id), 0, '自回收不得产生 recovery 事件');
  } finally {
    await scene.close();
  }
});

test('不变量 2：他人的过期租约照常回收，并推进 generation 完成 fencing', async () => {
  const scene = await createScene();
  try {
    const task = seedTask('lease-dead-worker');
    makeExpiredDownloading(task.id, 'dead-worker');
    const staleRow = getTaskRow(task.id);
    assert.ok(staleRow);
    assert.equal(staleRow.generation, 1);

    const reclaimed = await reclaimExpiredLeases(new Date());
    assert.equal(reclaimed, 1, '他人的过期租约必须照常回收');

    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'retry_scheduled');
    assert.equal(after.recovery_retries, 1);
    assert.equal(after.error_code, 'lease_expired');
    assert.equal(after.lease_owner, null);
    assert.equal(staleRow.generation, 1);
    assert.equal(after.generation, 2, '回收那一跳必须 generation 1 → 2');

    const event = get<{ data_json: string | null }>(
      "SELECT data_json FROM events WHERE category = 'recovery' AND ref_id = ? AND message LIKE '%第 1 次恢复%'",
      String(task.id),
    );
    assert.ok(event?.data_json, '恢复事件必须落库');
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.equal(data.generation, 2, '恢复事件 data 带新 generation');
    assert.equal(data.recoveryRetries, 1);
    assert.equal(data.previousState, 'downloading');
  } finally {
    await scene.close();
  }
});

test('不变量 3：fencing 生效——回收前的旧 TaskRow 无法写回状态', async () => {
  const scene = await createScene();
  try {
    const task = seedTask('lease-fencing');
    makeExpiredDownloading(task.id, 'dead-worker');
    const staleRow = getTaskRow(task.id);
    assert.ok(staleRow);

    assert.equal(await reclaimExpiredLeases(new Date()), 1);

    // 旧 attempt（同一进程、旧 generation）继续跑：写回 verifying 必须失败。
    const rejected = transitionTask(staleRow, { state: 'verifying' });
    assert.equal(rejected, null, '旧 generation 的写入必须返回 null');
    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'retry_scheduled', 'DB 不得被旧 owner 改回 verifying');
    assert.equal(after.generation, 2);
    assert.equal(
      countEvents(
        "SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message LIKE '%downloading → verifying%'",
        String(task.id),
      ),
      0,
      '被拦下的写入不得产生状态事件',
    );

    // 对照：拿回收后的新行写入仍然成功，说明拦住旧行的是 generation 而不是旁路。
    const fresh = transitionTask(after, { state: 'verifying' });
    assert.ok(fresh, '新 generation 的写入必须成功');
    assert.equal(fresh.state, 'verifying');
  } finally {
    await scene.close();
  }
});

test('不变量 4：reclaimExpiredLeases 自己解析当前进程 owner，只回收别人的租约', async () => {
  const scene = await createScene();
  const runtime = getRuntime();
  const previousOwner = runtime.workerLeaseOwner;
  try {
    runtime.workerLeaseOwner = 'self-worker-fixed';
    const mine = seedTask('lease-owner-self');
    const other = seedTask('lease-owner-other');
    makeExpiredDownloading(mine.id, 'self-worker-fixed');
    makeExpiredDownloading(other.id, 'dead-worker');

    const reclaimed = await reclaimExpiredLeases(new Date());
    assert.equal(reclaimed, 1, '只回收别人的那条');

    const mineAfter = getTaskRow(mine.id);
    const otherAfter = getTaskRow(other.id);
    assert.ok(mineAfter && otherAfter);
    assert.equal(mineAfter.state, 'downloading', '自己的租约保持不动');
    assert.equal(mineAfter.generation, 1);
    assert.equal(otherAfter.state, 'retry_scheduled');
    assert.equal(otherAfter.recovery_retries, 1);
    assert.equal(otherAfter.generation, 2);
  } finally {
    runtime.workerLeaseOwner = previousOwner;
    await scene.close();
  }
});

test('不变量 5：不传 owner 的 expiredLeaseTasks 仍返回全部过期行（默认行为不回归）', async () => {
  const scene = await createScene();
  try {
    const mine = seedTask('lease-list-self');
    const other = seedTask('lease-list-other');
    makeExpiredDownloading(mine.id, 'self-worker-fixed');
    makeExpiredDownloading(other.id, 'dead-worker');
    const now = new Date();

    const ids = (rows: TaskRow[]): number[] => rows.map((row) => row.id).sort((a, b) => a - b);
    assert.deepEqual(ids(expiredLeaseTasks(now)), ids([mine, other]), '默认返回全部过期行');
    assert.deepEqual(
      ids(expiredLeaseTasks(now, { excludeOwner: null })),
      ids([mine, other]),
      'null owner 等同于不传',
    );
    assert.deepEqual(
      ids(expiredLeaseTasks(now, { excludeOwner: '' })),
      ids([mine, other]),
      '空 owner 等同于不传',
    );
    assert.deepEqual(
      ids(expiredLeaseTasks(now, { excludeOwner: 'self-worker-fixed' })),
      [other.id],
      '给了 owner 时排除自己的行',
    );
    assert.equal(
      all<TaskRow>('SELECT * FROM download_tasks WHERE state = ?', 'downloading').length,
      2,
      '列表查询不得改动任何行',
    );
  } finally {
    await scene.close();
  }
});

test('不变量 6：终态接管同样推进 generation——超限 failed 不得被旧 owner 写回', async () => {
  const scene = await createScene();
  const previousLimit = process.env.DOWNLOAD_MAX_RECOVERY_RETRIES;
  try {
    // 恢复预算设 0：第 1 次中断就直接进 failed(lease_expired) 终态分支。
    process.env.DOWNLOAD_MAX_RECOVERY_RETRIES = '0';
    const task = seedTask('lease-fencing-failed');
    makeExpiredDownloading(task.id, 'dead-worker');
    const staleRow = getTaskRow(task.id);
    assert.ok(staleRow);
    assert.equal(staleRow.generation, 1);

    assert.equal(await reclaimExpiredLeases(new Date()), 1, '超限分支仍计入回收数');
    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'failed', '超过恢复上限仍是 failed');
    assert.equal(after.error_code, 'lease_expired');
    assert.equal(after.recovery_retries, 1);
    assert.equal(after.generation, 2, '终态接管同样要推进 generation');

    // 被 SIGSTOP 后恢复的旧 owner 仍携带旧 generation：写回必须被拦下。
    const rejected = transitionTask(staleRow, { state: 'verifying' });
    assert.equal(rejected, null, '旧 generation 不得把 failed 写回 verifying');
    assert.equal(getTaskRow(task.id)?.state, 'failed', '终态不得被旧 owner 复活');
  } finally {
    if (previousLimit === undefined) delete process.env.DOWNLOAD_MAX_RECOVERY_RETRIES;
    else process.env.DOWNLOAD_MAX_RECOVERY_RETRIES = previousLimit;
    await scene.close();
  }
});

test('不变量 7：workerLeaseOwner 带随机熵——同一 PID、同一毫秒也不得重复', async () => {
  const scene = await createScene();
  try {
    const owners = new Set<string>();
    for (let index = 0; index < 32; index += 1) {
      const runtime = await initRuntime(scene.t.config);
      assert.equal(
        runtime.workerLeaseOwner.startsWith(`worker-${process.pid}-`),
        true,
        `owner 必须带进程号：${runtime.workerLeaseOwner}`,
      );
      assert.match(
        runtime.workerLeaseOwner,
        /^worker-\d+-[0-9a-f]{8}$/,
        `owner 形如 worker-<pid>-<8 位随机十六进制>：${runtime.workerLeaseOwner}`,
      );
      owners.add(runtime.workerLeaseOwner);
    }
    assert.equal(
      owners.size,
      32,
      'owner 必须跨进程唯一：PID 复用 + 同一毫秒会让新进程永久跳过前一个死进程的任务',
    );
  } finally {
    await scene.close();
  }
});

test('不变量 8：用户取消推进 generation——被冻结的旧 owner 不得把 cancelled 写回', async () => {
  const scene = await createScene();
  try {
    const task = seedTask('lease-cancel-fencing');
    // 真实认领路径：worker 拿到 generation=1 的在飞行，然后在用户取消前被冻结。
    const claimed = claimNextTask('frozen-worker', 60_000, new Date());
    assert.ok(claimed, '任务必须能被认领');
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.state, 'downloading');
    assert.equal(claimed.generation, 1);
    const staleRow = claimed;

    const cancelled = cancelTask(task.id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.task?.state, 'cancelled');
    assert.equal(
      cancelled.task?.generation,
      2,
      '用户取消是接管：generation 1 → 2',
    );

    // 冻结的旧 owner 醒来后继续跑，用自己的旧行写回 verifying：必须失败。
    const rejected = transitionTask(staleRow, { state: 'verifying' });
    assert.equal(rejected, null, '旧 generation 不得把 cancelled 写回 verifying');
    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'cancelled', '取消结果不得被旧 owner 复活');
    assert.equal(after.generation, staleRow.generation + 1);
    // 事件文案不变（取消事件仍是唯一一条，且不产生状态回退事件）。
    assert.equal(
      countEvents(
        "SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message = ?",
        String(task.id),
        `任务 #${task.id} 已取消`,
      ),
      1,
      '取消事件文案与条数不得变化',
    );
    assert.equal(
      countEvents(
        "SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message LIKE '%downloading → verifying%'",
        String(task.id),
      ),
      0,
      '被拦下的写入不得产生状态事件',
    );
  } finally {
    await scene.close();
  }
});

test('不变量 9：手动重试推进 generation——旧 owner 不得把 queued 写回旧状态', async () => {
  const scene = await createScene();
  try {
    const task = seedTask('lease-retry-fencing');
    const claimed = claimNextTask('frozen-worker', 60_000, new Date());
    assert.ok(claimed);
    assert.equal(claimed.generation, 1);
    const failedRow = transitionTask(claimed, { state: 'failed', errorCode: 'media_invalid' });
    assert.ok(failedRow, '失败写入应成功');
    assert.equal(failedRow.generation, 1, '失败写入本身不是接管');
    const staleRow = failedRow;

    const retried = retryTask(task.id);
    assert.equal(retried.ok, true);
    assert.equal(retried.task?.state, 'queued');
    assert.equal(retried.task?.generation, 2, '手动重试是接管：generation 1 → 2');

    const rejected = transitionTask(staleRow, { state: 'verifying' });
    assert.equal(rejected, null, '旧 generation 不得把 queued 写回 verifying');
    const after = getTaskRow(task.id);
    assert.ok(after);
    assert.equal(after.state, 'queued', '重试结果不得被旧 owner 覆盖');
    assert.equal(after.generation, staleRow.generation + 1);
    assert.equal(
      countEvents(
        "SELECT COUNT(*) AS n FROM events WHERE ref_id = ? AND message = ?",
        String(task.id),
        `任务 #${task.id} 已重新排队（手动重试）`,
      ),
      1,
      '手动重试事件文案与条数不得变化',
    );
  } finally {
    await scene.close();
  }
});
