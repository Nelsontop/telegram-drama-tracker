/**
 * Task #4 — admin web controls for dev jobs.
 *
 * Covers the dedicated 开发任务 page contract: create/edit/delete, pause/retry
 * atomicity, status/log reads, validation and unauthorised access.
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createTestApp, TestClient, type TestApp } from '../src/testing/harness.ts';
import { run } from '../src/db/index.ts';
import { getJob, listEvents, updateExecutionFields } from '../src/services/dev/jobs.ts';
import type { DevJobStatus } from '../src/services/dev/types.ts';

interface JobBody {
  job: { id: number; status: string; title: string; requestText: string; attempt: number };
}

async function makeJobRow(
  t: TestApp,
  _source: string,
  status: DevJobStatus = 'queued',
  title = '测试任务',
  requestText = '测试需求',
): Promise<number> {
  const created = await t.client.post('/api/dev/jobs', { title, requestText });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = (created.body as JobBody).job.id;
  if (status !== 'queued') {
    // Update the fixture directly; the public API deliberately has no status setter.
    run('UPDATE dev_jobs SET status = ? WHERE id = ?', status, id);
  }
  return id;
}

async function login(t: TestApp): Promise<void> {
  const result = await t.client.login('admin', 'test-password-123');
  assert.equal(result.status, 200);
}

test('开发任务 Web API：未登录一律 401', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const anonymous = new TestClient(t.app);
    for (const [method, url] of [
      ['GET', '/api/dev/jobs'],
      ['GET', '/api/dev/jobs/1'],
      ['GET', '/api/dev/jobs/1/status'],
      ['GET', '/api/dev/jobs/1/logs'],
      ['POST', '/api/dev/jobs'],
      ['PATCH', '/api/dev/jobs/1'],
      ['DELETE', '/api/dev/jobs/1'],
      ['POST', '/api/dev/jobs/1/pause'],
      ['POST', '/api/dev/jobs/1/retry'],
    ] as const) {
      const response = await anonymous.request(method, url, method === 'GET' ? undefined : {});
      assert.equal(response.status, 401, `${method} ${url}`);
    }
  } finally {
    await t.close();
  }
});

test('开发任务 Web API：创建、参数校验、搜索与分页', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);

    const missing = await t.client.post('/api/dev/jobs', { title: '' });
    assert.equal(missing.status, 400);

    const badBrief = await t.client.post('/api/dev/jobs', {
      title: '合法标题',
      requestText: '合法需求',
      brief: 'not-an-object',
    });
    assert.equal(badBrief.status, 400);

    const created = await t.client.post('/api/dev/jobs', {
      title: '导出 CSV',
      requestText: '在列表页增加导出按钮',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const body = created.body as JobBody;
    assert.equal(body.job.status, 'queued');
    assert.equal(body.job.title, '导出 CSV');
    assert.equal(body.job.requestText, '在列表页增加导出按钮');

    await t.client.post('/api/dev/jobs', { title: '筛选器', requestText: '按状态筛选列表' });
    await t.client.post('/api/dev/jobs', { title: '分页', requestText: '列表支持翻页' });

    const firstPage = await t.client.get('/api/dev/jobs?limit=1&offset=0');
    assert.equal(firstPage.status, 200);
    assert.equal((firstPage.body as { total: number }).total, 3);
    assert.equal((firstPage.body as { jobs: unknown[] }).jobs.length, 1);

    const secondPage = await t.client.get('/api/dev/jobs?limit=2&offset=1');
    assert.equal(secondPage.status, 200);
    assert.equal((secondPage.body as { jobs: unknown[] }).jobs.length, 2);

    const search = await t.client.get('/api/dev/jobs?q=CSV');
    assert.equal(search.status, 200);
    assert.equal((search.body as { total: number }).total, 1);
    assert.equal((search.body as { jobs: JobBody['job'][] }).jobs[0]?.title, '导出 CSV');

    const filtered = await t.client.get('/api/dev/jobs?status=queued');
    assert.equal((filtered.body as { total: number }).total, 3);
    const invalidStatus = await t.client.get('/api/dev/jobs?status=nope');
    assert.equal(invalidStatus.status, 400);
    const invalidLimit = await t.client.get('/api/dev/jobs?limit=abc');
    assert.equal(invalidLimit.status, 400);
  } finally {
    await t.close();
  }
});

test('开发任务 Web API：编辑后读取仍生效', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    const id = await makeJobRow(t, 'edit', 'queued', '原标题', '原需求');

    const patched = await t.client.patch(`/api/dev/jobs/${id}`, {
      title: '新标题',
      requestText: '新需求',
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.equal((patched.body as JobBody).job.title, '新标题');

    const detail = await t.client.get(`/api/dev/jobs/${id}`);
    assert.equal(detail.status, 200);
    const job = (detail.body as JobBody).job;
    assert.equal(job.title, '新标题');
    assert.equal(job.requestText, '新需求');
    assert.equal(getJob(id)?.title, '新标题');

    const emptyPatch = await t.client.patch(`/api/dev/jobs/${id}`, {});
    assert.equal(emptyPatch.status, 400);
  } finally {
    await t.close();
  }
});

test('暂停：仅运行中可用，重复点击不重复记录', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    const queued = await makeJobRow(t, 'pause-queued', 'queued');
    const queuedPause = await t.client.post(`/api/dev/jobs/${queued}/pause`);
    assert.equal(queuedPause.status, 409, JSON.stringify(queuedPause.body));
    assert.equal(getJob(queued)?.status, 'queued');

    const running = await makeJobRow(t, 'pause-running', 'running');
    const first = await t.client.post(`/api/dev/jobs/${running}/pause`);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal((first.body as JobBody).job.status, 'paused');
    assert.equal(getJob(running)?.status, 'paused');

    const pausedEvents = listEvents(running).filter((event) => event.kind === 'paused');
    assert.equal(pausedEvents.length, 1);

    const second = await t.client.post(`/api/dev/jobs/${running}/pause`);
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(listEvents(running).filter((event) => event.kind === 'paused').length, 1);
  } finally {
    await t.close();
  }
});

test('重试：失败/已暂停可重新排队，重复点击不重复执行', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);

    const failed = await makeJobRow(t, 'retry-failed', 'failed');
    const first = await t.client.post(`/api/dev/jobs/${failed}/retry`);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal((first.body as JobBody).job.status, 'queued');
    assert.equal((first.body as JobBody).job.attempt, 1);

    const second = await t.client.post(`/api/dev/jobs/${failed}/retry`);
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(listEvents(failed).filter((event) => event.kind === 'retry').length, 1);

    const paused = await makeJobRow(t, 'retry-paused', 'paused');
    const requeued = await t.client.post(`/api/dev/jobs/${paused}/retry`);
    assert.equal(requeued.status, 202, JSON.stringify(requeued.body));
    assert.equal((requeued.body as JobBody).job.status, 'queued');

    const running = await makeJobRow(t, 'retry-running', 'running');
    const refused = await t.client.post(`/api/dev/jobs/${running}/retry`);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(getJob(running)?.status, 'running');
  } finally {
    await t.close();
  }
});

test('删除：二次确认背后的接口语义与运行中拦截', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    const queued = await makeJobRow(t, 'delete-queued', 'queued');
    const deleted = await t.client.del(`/api/dev/jobs/${queued}`);
    assert.equal(deleted.status, 204);
    assert.equal(getJob(queued), null);

    const missing = await t.client.del(`/api/dev/jobs/${queued}`);
    assert.equal(missing.status, 404);

    const running = await makeJobRow(t, 'delete-running', 'running');
    const refused = await t.client.del(`/api/dev/jobs/${running}`);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(getJob(running)?.status, 'running');
  } finally {
    await t.close();
  }
});

test('状态与日志：状态查询、空态、内容读取与敏感信息脱敏', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    const id = await makeJobRow(t, 'logs', 'running', '日志任务', '输出日志');

    const status = await t.client.get(`/api/dev/jobs/${id}/status`);
    assert.equal(status.status, 200);
    assert.equal((status.body as JobBody).job.status, 'running');

    const empty = await t.client.get(`/api/dev/jobs/${id}/logs`);
    assert.equal(empty.status, 200);
    assert.equal((empty.body as { empty: boolean }).empty, true);

    const logDir = path.join(t.dataDir, 'dev-logs', String(id));
    await mkdir(logDir, { recursive: true });
    await writeFile(
      path.join(logDir, 'agent.log'),
      [
        'agent start',
        'Authorization: Bearer super-secret-token',
        'apiKey: sk-abcdef1234567890',
        'agent done',
      ].join('\n'),
      'utf8',
    );
    updateExecutionFields(id, { logPath: logDir });

    const logs = await t.client.get(`/api/dev/jobs/${id}/logs`);
    assert.equal(logs.status, 200, JSON.stringify(logs.body));
    const body = logs.body as {
      files: string[];
      lines: string[];
      empty: boolean;
      truncated: boolean;
    };
    assert.equal(body.empty, false);
    assert.deepEqual(body.files, ['agent.log']);
    const text = body.lines.join('\n');
    assert.match(text, /agent start/);
    assert.match(text, /agent done/);
    assert.doesNotMatch(text, /super-secret-token/);
    assert.doesNotMatch(text, /abcdef1234567890/);
    assert.match(text, /Bearer \*\*\*/);
    assert.match(text, /apiKey: \*\*\*/);

    // A path outside the per-job workspace is treated as "no log".
    updateExecutionFields(id, { logPath: path.join(t.dataDir, 'secret.log') });
    const outside = await t.client.get(`/api/dev/jobs/${id}/logs`);
    assert.equal(outside.status, 200);
    assert.equal((outside.body as { empty: boolean }).empty, true);
  } finally {
    await t.close();
  }
});
