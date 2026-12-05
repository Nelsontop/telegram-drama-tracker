import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp } from '../src/testing/harness.ts';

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
