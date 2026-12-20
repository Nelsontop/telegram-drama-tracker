import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { claimNextTask } from '../src/services/task-queue.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { TASK_STATE_SORT_ORDER } from '../../shared/taxonomy.ts';

/**
 * E3 — GET /api/tasks offset pagination plus server-side `total`/`counts`.
 * 130 rows are seeded so the first page (100) is smaller than the result set.
 */

const STATES = [
  'queued',
  'downloading',
  'waiting_network',
  'failed',
  'completed',
  'awaiting_manual',
  'needs_review',
  'cancelled',
] as const;

const seeded: { id: number; state: string; kind: string }[] = [];

function insertTask(index: number, state: string, kind: string): void {
  const now = nowIso();
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, target_path, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    `pagination-${index}`,
    kind,
    `media/pagination/${kind}/S01E${index}.mp4`,
    state,
    now,
    now,
  );
  seeded.push({ id: Number(result.lastInsertRowid), state, kind });
}

interface TaskListBody {
  tasks: { id: number; state: string; kind?: string; source?: unknown }[];
  total: number;
  counts: Record<string, number>;
}

function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

function expectedCounts(kind?: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of seeded) {
    if (kind && row.kind !== kind) continue;
    counts[row.state] = (counts[row.state] ?? 0) + 1;
  }
  return counts;
}

test('task pagination: limit/offset/total/counts', async (t) => {
  const app = await createTestApp({ initialized: true });
  try {
    for (let index = 0; index < 130; index += 1) {
      insertTask(index, STATES[index % STATES.length]!, index < 100 ? 'download' : 'archive');
    }
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);

    await t.test('first page returns 100 rows with global total and counts', async () => {
      const response = await app.client.get('/api/tasks?limit=100&offset=0');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const body = response.body as TaskListBody;
      assert.equal(body.tasks.length, 100);
      assert.equal(body.total, 130);
      assert.equal(sumCounts(body.counts), 130);
      assert.deepEqual(body.counts, expectedCounts());
      assert.ok(body.tasks.every((task) => task.source === null), 'unlinked tasks have no source');
      const detail = await app.client.get(`/api/tasks/${body.tasks[0]!.id}`);
      assert.equal(detail.status, 200);
      assert.equal((detail.body as { task: { source: unknown } }).task.source, null);
    });

    await t.test('successive pages are stable and do not repeat rows', async () => {
      const pages: number[][] = [];
      for (const offset of [0, 50, 100]) {
        const response = await app.client.get(`/api/tasks?limit=50&offset=${offset}`);
        const body = response.body as TaskListBody;
        pages.push(body.tasks.map((task) => task.id));
        assert.equal(body.total, 130);
      }
      assert.equal(pages[0]!.length, 50);
      assert.equal(pages[1]!.length, 50);
      assert.equal(pages[2]!.length, 30);
      const all = pages.flat();
      assert.equal(new Set(all).size, 130, 'pages must not overlap');
      assert.deepEqual(new Set(all), new Set(seeded.map((row) => row.id)));
    });

    await t.test('out-of-range offset returns an empty page', async () => {
      const response = await app.client.get('/api/tasks?limit=100&offset=130');
      assert.equal(response.status, 200);
      const body = response.body as TaskListBody;
      assert.equal(body.tasks.length, 0);
      assert.equal(body.total, 130);
      assert.equal(sumCounts(body.counts), 130);

      const clamped = await app.client.get('/api/tasks?limit=100&offset=999999');
      assert.equal(clamped.status, 200);
      assert.equal((clamped.body as TaskListBody).tasks.length, 0);
    });

    await t.test('limit is capped at 1000 and floored at 1', async () => {
      const large = await app.client.get('/api/tasks?limit=5000');
      assert.equal(large.status, 200);
      assert.equal((large.body as TaskListBody).tasks.length, 130);

      const zero = await app.client.get('/api/tasks?limit=0');
      assert.equal(zero.status, 200);
      assert.equal((zero.body as TaskListBody).tasks.length, 1);
    });

    await t.test('kind narrows total and counts, and stacks with state', async () => {
      const archive = await app.client.get('/api/tasks?kind=archive&limit=100');
      assert.equal(archive.status, 200);
      const archiveBody = archive.body as TaskListBody;
      assert.equal(archiveBody.tasks.length, 30);
      assert.equal(archiveBody.total, 30);
      assert.deepEqual(archiveBody.counts, expectedCounts('archive'));

      const completed = await app.client.get('/api/tasks?kind=download&state=completed&limit=100');
      assert.equal(completed.status, 200);
      const completedBody = completed.body as TaskListBody;
      assert.ok(completedBody.tasks.length > 0);
      assert.ok(completedBody.tasks.every((task) => task.kind === 'download'));
      assert.ok(completedBody.tasks.every((task) => task.state === 'completed'));
      assert.equal(completedBody.total, expectedCounts('download').completed);
      // counts are for the kind filter only, not for the state filter.
      assert.deepEqual(completedBody.counts, expectedCounts('download'));
    });

    await t.test('invalid state still answers 400', async () => {
      const response = await app.client.get('/api/tasks?state=nope');
      assert.equal(response.status, 400);
    });
  } finally {
    await app.close();
  }
});

/**
 * G2：优先级不再是空转机制。列表（`listTaskRows`）与认领（`claimNextTask`）共用
 * `ORDER BY priority DESC`（列表前面多了共享状态 rank，以下全是同状态 queued），
 * 所以一次 `PATCH /api/tasks/:id` 必须同时改变两处的先后顺序 —— 只看列表排序
 * 无法证明 worker 真的会先拿置顶任务。
 */
test('task priority: PATCH 后列表与认领都按 priority DESC 重排', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);
    const stamp = nowIso();
    const ids: number[] = [];
    for (const key of ['a', 'b', 'c']) {
      ids.push(
        Number(
          run(
            `INSERT INTO download_tasks
               (idempotency_key, kind, target_path, state, priority, created_at, updated_at)
             VALUES (?, 'download', ?, 'queued', 0, ?, ?)`,
            `priority-order-${key}`,
            `media/priority-order/${key}.mp4`,
            stamp,
            stamp,
          ).lastInsertRowid,
        ),
      );
    }
    const [a, b, c] = ids as [number, number, number];

    const order = async (): Promise<number[]> => {
      const response = await app.client.get('/api/tasks?limit=10');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return (response.body as TaskListBody).tasks.map((task) => task.id);
    };

    // 默认全 0 → 同优先级按 id DESC（新→旧）。
    assert.deepEqual(await order(), [c, b, a]);

    assert.equal((await app.client.patch(`/api/tasks/${a}`, { priority: 10 })).status, 200);
    assert.deepEqual(await order(), [a, c, b], '置顶的任务升到列表首位');

    assert.equal((await app.client.patch(`/api/tasks/${c}`, { priority: -10 })).status, 200);
    assert.deepEqual(await order(), [a, b, c], '降级的任务沉到同状态末尾');

    // 复位到 0（再点一次「置顶」的语义）也要生效。
    assert.equal((await app.client.patch(`/api/tasks/${a}`, { priority: 0 })).status, 200);
    assert.deepEqual(await order(), [b, a, c]);

    // 认领顺序与列表同源：同一优先级按 id ASC（列表是 id DESC），先拿 a。
    const firstClaim = claimNextTask('priority-order-owner', 30_000);
    assert.equal(firstClaim?.id, a);
    assert.equal(firstClaim?.state, 'downloading');

    // 置顶 b：下一次认领必须越过 -10 的 c 先拿 b —— 这才是"机制有消费方"的证明。
    assert.equal((await app.client.patch(`/api/tasks/${b}`, { priority: 10 })).status, 200);
    const secondClaim = claimNextTask('priority-order-owner', 30_000);
    assert.equal(secondClaim?.id, b, '置顶任务先被 worker 认领');

    // 只剩降级行 c，最后一次认领拿到它（优先级的相对次序不影响可运行性）。
    const thirdClaim = claimNextTask('priority-order-owner', 30_000);
    assert.equal(thirdClaim?.id, c);
  } finally {
    await app.close();
  }
});

/**
 * 「任务记录按状态排序」：列表的状态档位由 shared/taxonomy.ts 的顺序唯一拥有
 * （`TASK_STATE_SORT_ORDER`），同状态内才看 priority DESC，最后 id DESC 保证
 * offset 分页稳定。completed 即便 id 最大、更新时间最新、优先级最高也排在最后。
 */
test('task list ordering: 状态优先且 completed 永远最后，同状态 priority DESC，分页稳定', async () => {
  const app = await createTestApp({ initialized: true });
  try {
    assert.equal((await app.client.login('admin', 'test-password-123')).status, 200);
    const base = Date.parse('2026-12-19T00:00:00.000Z');
    let seq = 0;
    const add = (state: string, priority: number, minuteOffset: number): number => {
      seq += 1;
      const at = new Date(base + minuteOffset * 60_000).toISOString();
      return Number(
        run(
          `INSERT INTO download_tasks
             (idempotency_key, kind, target_path, state, priority, created_at, updated_at)
           VALUES (?, 'download', ?, ?, ?, ?, ?)`,
          `state-order-${seq}-${state}`,
          `media/state-order/${seq}-${state}.mp4`,
          state,
          priority,
          at,
          at,
        ).lastInsertRowid,
      );
    };

    // 先插一条高优先级 failed：id 最小、更新时间最早，但同状态 priority DESC
    // 必须让它排到后面的低优先级 failed（id 更大、更新时间更新）之前。
    const failedTop = add('failed', 10, 0);

    // 每个状态各一行，插入顺序 = TASK_STATE_SORT_ORDER：completed 的基线行拿到
    // 最大 id 与最新 updated_at，且它之后的 completedTop 优先级也最高。
    const ids = new Map<string, number>();
    for (const [index, state] of TASK_STATE_SORT_ORDER.entries()) {
      ids.set(state, add(state, 0, index + 1));
    }
    const completedTop = add('completed', 10, 999);

    const expected: number[] = [];
    for (const state of TASK_STATE_SORT_ORDER) {
      if (state === 'failed') expected.push(failedTop);
      if (state === 'completed') expected.push(completedTop);
      expected.push(ids.get(state)!);
    }

    const all = await app.client.get('/api/tasks?limit=100');
    assert.equal(all.status, 200, JSON.stringify(all.body));
    const body = all.body as TaskListBody;
    assert.deepEqual(
      body.tasks.map((task) => task.id),
      expected,
      '状态按共享 rank 升序；failed/completed 内 priority 10 先于 priority 0',
    );
    assert.equal(body.tasks[0]?.state, 'downloading', '进行中排最前');
    assert.equal(body.tasks.at(-1)?.state, 'completed', 'completed 永远最后');

    // 状态过滤不变，且同状态内 priority DESC 仍生效。
    const completed = await app.client.get('/api/tasks?state=completed&limit=10');
    assert.equal(completed.status, 200);
    assert.deepEqual(
      (completed.body as TaskListBody).tasks.map((task) => task.id),
      [completedTop, ids.get('completed')!],
    );
    const failed = await app.client.get('/api/tasks?state=failed&limit=10');
    assert.equal(failed.status, 200);
    assert.deepEqual(
      (failed.body as TaskListBody).tasks.map((task) => task.id),
      [failedTop, ids.get('failed')!],
      '高优先级先于 id 更大/更新时间更新的同状态行',
    );

    // offset 分页沿用同一排序：连续切片无重复无遗漏。
    const paged: number[] = [];
    for (let offset = 0; offset < expected.length; offset += 5) {
      const response = await app.client.get(`/api/tasks?limit=5&offset=${offset}`);
      assert.equal(response.status, 200);
      paged.push(...(response.body as TaskListBody).tasks.map((task) => task.id));
    }
    assert.deepEqual(paged, expected);
    assert.equal(new Set(paged).size, expected.length, '分页不得重复行');
  } finally {
    await app.close();
  }
});
