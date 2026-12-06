/**
 * c10 — 下载任务的回收入口 `task-queue.discardTask` / `stagingDirOf`.
 *
 * Pinned here:
 *
 *  1. the staging layout is spelled once: `stagingDirOf(id)` and
 *     `stagingDirOf(id, attempt)` are the only addresses a caller uses;
 *  2. a user deletion gates on terminal states and reports why it refused
 *     (`not_deletable` carries the state the route renders as 409);
 *  3. the row, its `task_attempts` cascade and the staging directory go together,
 *     and the `已删除` event keeps its message/data;
 *  4. a drama deletion and a retirement own their rows: no user gate, and no
 *     plain "deleted" event from the verb (each reports its own way);
 *  5. `discardTask` reuses the caller's transaction, so `deleteDrama` discards a
 *     whole drama's tasks in one commit (a rollback keeps every row).
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { all, get, run, transaction } from '../src/db/index.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  createTask,
  discardTask,
  getTaskRow,
  retireExhausted,
  stagingDirOf,
} from '../src/services/task-queue.ts';
import { createTestApp, seedSubscription } from '../src/testing/harness.ts';

const T = '2026-01-01T00:00:00.000Z';

let sourceSeq = 0;

function insertSource(): number {
  sourceSeq += 1;
  const key = `c10-chan-${sourceSeq}`;
  run(
    `INSERT INTO sources (channel_key, title, health, created_at, updated_at)
     VALUES (?, ?, 'healthy', ?, ?)`,
    key,
    key,
    T,
    T,
  );
  return Number(get<{ id: number }>('SELECT id FROM sources WHERE channel_key = ?', key)?.id);
}

function addDrama(title: string): number {
  run(
    `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
     VALUES (?, NULL, 8, 'watching', ?, ?)`,
    title,
    T,
    T,
  );
  return Number(get<{ id: number }>('SELECT id FROM dramas WHERE title = ?', title)?.id);
}

interface TaskFixture {
  taskId: number;
  dramaId: number;
  episodeId: number;
  staging: string;
}

function addTask(options: {
  key: string;
  dramaId: number;
  episodeId: number;
  state?: string;
  candidateId?: number | null;
}): TaskFixture {
  const created = createTask({
    idempotencyKey: options.key,
    dramaId: options.dramaId,
    episodeId: options.episodeId,
    candidateId: options.candidateId ?? null,
    targetPath: `剧/${options.key}.mp4`,
    targetQuality: '1080p',
    automated: true,
    ...(options.state === undefined ? {} : { state: options.state as never }),
  });
  const taskId = created.task.id;
  const staging = stagingDirOf(taskId, 1);
  mkdirSync(staging, { recursive: true });
  writeFileSync(`${staging}/payload.tmp`, 'x');
  run(
    `INSERT INTO task_attempts (task_id, attempt_no, state, staged_path, bytes, started_at)
     VALUES (?, 1, 'failed', ?, 1, ?)`,
    taskId,
    `${staging}/payload.tmp`,
    T,
  );
  return { taskId, dramaId: options.dramaId, episodeId: options.episodeId, staging };
}

function addCandidate(options: {
  dramaId: number;
  messageKey: string;
  attachmentKey: string;
  reviewState: 'auto' | 'confirmed';
}): number {
  const subscriptionId = seedSubscription({ dramaId: options.dramaId, sourceId: insertSource(), at: T });
  run(
    `INSERT INTO candidates
       (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
        quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
        season_number, episode_number, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, '1080p', 8192, ?, ?, 'matched', 'test', ?, 1, 1, ?, ?)`,
    subscriptionId,
    get<{ source_id: number }>('SELECT source_id FROM subscriptions WHERE id = ?', subscriptionId)?.source_id ?? 0,
    options.dramaId,
    options.messageKey,
    `${options.messageKey} raw`,
    options.attachmentKey,
    `${options.attachmentKey}.mp4`,
    options.reviewState,
    T,
    T,
  );
  return Number(get<{ id: number }>('SELECT id FROM candidates ORDER BY id DESC LIMIT 1')?.id);
}

function attemptsOf(taskId: number): number {
  return Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId)?.n);
}

function taskEvents(taskId: number, category?: string): { message: string; data_json: string }[] {
  return category === undefined
    ? all<{ message: string; data_json: string }>(
        'SELECT message, data_json FROM events WHERE ref_type = ? AND ref_id = ? ORDER BY id',
        'task',
        String(taskId),
      )
    : all<{ message: string; data_json: string }>(
        'SELECT message, data_json FROM events WHERE ref_type = ? AND ref_id = ? AND category = ? ORDER BY id',
        'task',
        String(taskId),
        category,
      );
}

/** The plain "row deleted" event (`user_delete`); a create event also lives here. */
function deletionEvents(taskId: number): { message: string; data_json: string }[] {
  return taskEvents(taskId).filter((event) => event.message.includes('已删除（原状态'));
}

/* ------------------------------------------------------------------- tests */

test('c10: stagingDirOf 是暂存布局的唯一拼写处', async () => {
  const t = await createTestApp();
  try {
    assert.equal(stagingDirOf(7), `${t.downloadsDir}/task-7`);
    assert.equal(stagingDirOf(7, 1), `${t.downloadsDir}/task-7/attempt-1`);
    assert.equal(stagingDirOf(7, 3), `${t.downloadsDir}/task-7/attempt-3`);
  } finally {
    await t.close();
  }
});

test('c10: user_delete 删行 + 级联 attempts + 删暂存 + 写「已删除」事件', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('删除剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    seedSubscription({ dramaId, sourceId: insertSource(), at: T });
    const task = addTask({ key: 'c10:terminal', dramaId, episodeId, state: 'failed' });

    const result = discardTask({ taskId: task.taskId, reason: 'user_delete' });

    assert.deepEqual(result, { ok: true, removed: true });
    assert.equal(getTaskRow(task.taskId), null, '行被删');
    assert.equal(attemptsOf(task.taskId), 0, 'task_attempts 级联删除');
    assert.equal(existsSync(task.staging), false, '暂存目录删除');
    const deleted = deletionEvents(task.taskId);
    assert.equal(deleted.length, 1, '删一次只写一条事件');
    assert.equal(deleted[0]?.message, `任务 #${task.taskId} 已删除（原状态 failed）`);
    assert.deepEqual(JSON.parse(deleted[0]?.data_json ?? '{}'), {
      state: 'failed',
      kind: 'download',
      targetPath: '剧/c10:terminal.mp4',
    });
  } finally {
    await t.close();
  }
});

test('c10: 进行中的任务被拒——refusal 带状态，行与暂存原样保留', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('在跑剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    const task = addTask({ key: 'c10:live', dramaId, episodeId, state: 'downloading' });

    const result = discardTask({ taskId: task.taskId, reason: 'user_delete' });

    assert.deepEqual(result, { ok: false, removed: false, refusal: 'not_deletable', state: 'downloading' });
    assert.ok(getTaskRow(task.taskId) !== null, '行保留');
    assert.equal(existsSync(task.staging), true, '暂存保留');
    assert.equal(deletionEvents(task.taskId).length, 0, '不写删除事件');
  } finally {
    await t.close();
  }
});

test('c10: 不存在的任务——user_delete 答 not_found，drama_delete 视为已完成', async () => {
  const t = await createTestApp();
  try {
    assert.deepEqual(discardTask({ taskId: 987654, reason: 'user_delete' }), {
      ok: false,
      removed: false,
      refusal: 'not_found',
    });
    // A drama deletion may race with a worker that already removed the row; it
    // must not turn that into a failure of the whole drama delete.
    assert.deepEqual(discardTask({ taskId: 987654, reason: 'drama_delete' }), {
      ok: true,
      removed: false,
    });
  } finally {
    await t.close();
  }
});

test('c10: drama_delete / exhausted 不过用户闸门，也不写「已删除」事件', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('批量剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    const live = addTask({ key: 'c10:bulk-live', dramaId, episodeId, state: 'downloading' });

    const byDrama = discardTask({ taskId: live.taskId, reason: 'drama_delete' });
    assert.deepEqual(byDrama, { ok: true, removed: true });
    assert.equal(getTaskRow(live.taskId), null);
    assert.equal(existsSync(live.staging), false);
    assert.equal(deletionEvents(live.taskId).length, 0, '整剧删除由「已删除剧集」事件统一报告');

    const episodeId2 = ensureEpisode(dramaId, 1, 2).id;
    const retired = addTask({ key: 'c10:retire', dramaId, episodeId: episodeId2, state: 'failed' });
    const byPolicy = discardTask({ taskId: retired.taskId, reason: 'exhausted' });
    assert.deepEqual(byPolicy, { ok: true, removed: true });
    assert.equal(deletionEvents(retired.taskId).length, 0, '退役事件由 retireExhausted 自己写');
  } finally {
    await t.close();
  }
});

test('c10: 回滚窗口——行回滚、暂存已删（已文档化的取舍，钉成契约）', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('事务剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    const task = addTask({ key: 'c10:tx', dramaId, episodeId, state: 'failed' });

    assert.throws(() => {
      transaction(() => {
        const result = discardTask({ taskId: task.taskId, reason: 'drama_delete' });
        assert.equal(result.ok, true);
        throw new Error('rollback');
      });
    }, /rollback/);

    // `discardTask` reuses the caller's transaction, so the row comes back...
    assert.ok(getTaskRow(task.taskId) !== null, '回滚把行带回来');
    // ...but `removeStagingDir` already ran: filesystem work cannot join the
    // transaction. This asymmetry is documented on `discardTask` and
    // `removeStagingDir`; the cost is one re-download on the retry, and the
    // alternative (commit first, then delete) leaves orphan directories instead.
    assert.equal(existsSync(task.staging), false, '暂存不会随回滚复活');
  } finally {
    await t.close();
  }
});

test('c10: retireExhausted 的退役语义不变——墓碑候选 + 行删除 + task.retired 事件', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('退役剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    const candidateId = addCandidate({
      dramaId,
      messageKey: 'msg-1',
      attachmentKey: 'att-1',
      reviewState: 'auto',
    });
    const task = addTask({ key: 'c10:retire-exhausted', dramaId, episodeId, state: 'failed', candidateId });
    const row = getTaskRow(task.taskId);
    assert.ok(row !== null);

    const retired = retireExhausted(row, new Date(T));

    assert.equal(retired, true);
    assert.equal(getTaskRow(task.taskId), null, '行删除');
    assert.equal(existsSync(task.staging), false, '暂存删除');
    const candidate = get<{ verdict: string; review_state: string }>(
      'SELECT verdict, review_state FROM candidates WHERE id = ?',
      candidateId,
    );
    // node:sqlite rows have a null prototype; compare the values, not the object.
    assert.deepEqual({ ...candidate }, { verdict: 'excluded', review_state: 'rejected' }, '墓碑不变');
    const events = taskEvents(task.taskId, 'task.retired');
    assert.equal(events.length, 1);
    assert.match(events[0]?.message ?? '', /自动重试 \d+ 次仍失败，已自动删除并停用候选/);
  } finally {
    await t.close();
  }
});

test('c10: 人工确认过的候选不被退役（human wins）', async () => {
  const t = await createTestApp();
  try {
    const dramaId = addDrama('人工剧');
    const episodeId = ensureEpisode(dramaId, 1, 1).id;
    const candidateId = addCandidate({
      dramaId,
      messageKey: 'msg-2',
      attachmentKey: 'att-2',
      reviewState: 'confirmed',
    });
    const task = addTask({ key: 'c10:human', dramaId, episodeId, state: 'failed', candidateId });
    const row = getTaskRow(task.taskId);
    assert.ok(row !== null);

    assert.equal(retireExhausted(row, new Date(T)), false);
    assert.ok(getTaskRow(task.taskId) !== null, '人工候选的任务留在人工处理路径');
    assert.equal(existsSync(task.staging), true);
  } finally {
    await t.close();
  }
});
