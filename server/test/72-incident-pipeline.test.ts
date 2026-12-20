/**
 * C 切片：异常管线端到端（事件 → 告警）接线测试。
 *
 * 覆盖：
 *  1. HTTP 5xx → incident.http_5xx 事件 + P0 告警，同路由 1h 去重；
 *  2. 不同路由不互相去重（dedupeExtra 只加宽 key）；
 *  3. worker tick 抛错 → incident.worker_tick_failed + 1 条 P0（不重复告警）；
 *  4. 业务永久失败走事件桥 → task.failed_permanently P0；
 *  5. 推送正文不含堆栈/绝对路径/源码行。
 *
 * 路由必须在 Fastify ready 之前注册，所以这里手工搭 app 而不用
 * `createTestApp({ initialized: true })`（后者会先注入一次 /api/setup）。
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config.ts';
import { getDb } from '../src/db/index.ts';
import { recordEvent } from '../src/events.ts';
import {
  installAlertEventBridge,
  uninstallAlertEventBridge,
} from '../src/services/alerts.ts';
import { reportIncident } from '../src/services/incident.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
} from '../src/services/qq/transport.ts';
import { registerTickHandler, runTickOnce } from '../src/workers/registry.ts';
import { TestClient, waitFor } from '../src/testing/harness.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';

interface SentMessage {
  groupOpenId: string;
  text: string;
}

type SendHandler = (groupOpenId: string, text: string) => Promise<QqSendResult>;

interface FakeQq {
  transport: QqTransport;
  sent: SentMessage[];
  setHandler(next: SendHandler): void;
}

function createFakeQq(): FakeQq {
  let handler: SendHandler = async () => ({ ok: true, messageId: 'fake-message' });
  const sent: SentMessage[] = [];
  const transport: QqTransport = {
    async start() {
      /* no network */
    },
    async stop() {
      /* no network */
    },
    status() {
      return {
        enabled: true,
        provider: 'official',
        state: 'connected',
        connectedAt: null,
        lastEventAt: null,
        lastError: null,
        appIdMasked: null,
      };
    },
    onMessage() {
      return () => undefined;
    },
    async reply() {
      return { ok: false, passive: true, error: 'not used in pipeline tests' };
    },
    async sendActive(groupOpenId, text) {
      sent.push({ groupOpenId, text });
      return handler(groupOpenId, text);
    },
  };
  return {
    transport,
    sent,
    setHandler(next) {
      handler = next;
    },
  };
}

interface Pipeline {
  app: FastifyInstance;
  config: AppConfig;
  dataDir: string;
  client: TestClient;
  fake: FakeQq;
  close(): Promise<void>;
}

let seedSequence = 0;

function seedRecentGroup(group: string): void {
  seedSequence += 1;
  const at = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, raw_text, state, created_at, updated_at)
       VALUES ('official', ?, ?, 'seed', 'done', ?, ?)`,
    )
    .run(group, `pipeline-seed-${seedSequence}`, at, at);
}

/**
 * Build the app, register the boom routes *before* any inject/ready, then set
 * up the admin and a QQ group that counts as "recently interacted" so the
 * alert can actually be delivered to the fake transport.
 */
async function setupPipeline(): Promise<Pipeline> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'drama-pipeline-'));
  const config = loadConfig({
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    staticDir: path.join(dataDir, 'no-public'),
    adapterMode: 'mock',
    allowTestRoutes: true,
    workerEnabled: false,
    workerIntervalMs: 20,
    logLevel: 'silent',
    sessionSecret: `pipeline-secret-${dataDir}`,
  });
  await mkdir(config.mediaDir, { recursive: true });
  await mkdir(path.join(dataDir, 'mock', 'telegram', 'media'), { recursive: true });

  const { app } = await buildApp({ config });
  app.get('/api/_boom-test', async () => {
    throw new Error('boom route');
  });
  app.get('/api/_boom-other', async () => {
    throw new Error('boom route');
  });

  const fake = createFakeQq();
  setQqTransportForTests(fake.transport);
  seedRecentGroup('group-pipeline');

  const client = new TestClient(app);
  const setup = await client.setupAdmin(ADMIN, PASSWORD);
  assert.ok(
    setup.status === 201 || setup.status === 200,
    `setup failed: ${setup.status} ${JSON.stringify(setup.body)}`,
  );
  const login = await client.login(ADMIN, PASSWORD);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  return {
    app,
    config,
    dataDir,
    client,
    fake,
    async close() {
      uninstallAlertEventBridge();
      resetQqTransportForTests();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function countRows(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function eventCount(category: string): number {
  return countRows('SELECT COUNT(*) AS n FROM events WHERE category = ?', category);
}

/* ------------------------------------------------------------------ */
/* 1+2. HTTP 5xx：同路由去重，不同路由互相独立                        */
/* ------------------------------------------------------------------ */

test('HTTP 5xx：两次同路由只告警一次，不同路由不互相去重', async () => {
  const p = await setupPipeline();
  try {
    const first = await p.client.get('/api/_boom-test');
    const second = await p.client.get('/api/_boom-test');
    assert.equal(first.status, 500, JSON.stringify(first.body));
    assert.equal(second.status, 500, JSON.stringify(second.body));

    // 每次请求都落一条事件（事件是审计记录，不去重）；告警才去重。
    assert.equal(
      eventCount('incident.http_5xx'),
      2,
      '每次 5xx 都必须留下事件记录',
    );
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      1,
      '同一 method+route+status 在 1 小时窗口内只入队一次',
    );
    await waitFor(async () => p.fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'http 5xx alert',
    });
    assert.equal(p.fake.sent.length, 1);

    // 不同路由：dedupeExtra 不同 → 新的告警行。
    const other = await p.client.get('/api/_boom-other');
    assert.equal(other.status, 500, JSON.stringify(other.body));
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      2,
      '不同路由不能互相去重',
    );
    await waitFor(async () => p.fake.sent.length >= 2, {
      timeoutMs: 5_000,
      label: 'second route alert',
    });
    assert.equal(p.fake.sent.length, 2);

    const keys = getDb()
      .prepare(
        "SELECT dedupe_key FROM alert_messages WHERE event_type = 'incident.http_5xx' ORDER BY id",
      )
      .all() as Array<{ dedupe_key: string }>;
    assert.equal(new Set(keys.map((row) => row.dedupe_key)).size, 2);
    for (const row of keys) {
      assert.match(row.dedupe_key, /^incident:incident\.http_5xx:/);
      assert.match(row.dedupe_key, /GET \/api\/_boom-(test|other) 500$/);
    }
  } finally {
    await p.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. worker tick 抛错                                                */
/* ------------------------------------------------------------------ */

test('worker tick 抛错：写 incident.worker_tick_failed 事件 + 1 条 P0（不重复告警）', async () => {
  const p = await setupPipeline();
  try {
    installAlertEventBridge();
    registerTickHandler('incident-test-boom', async () => {
      throw new Error('tick boom');
    });
    await runTickOnce();

    assert.equal(eventCount('incident.worker_tick_failed'), 1);
    const event = getDb()
      .prepare(
        "SELECT message, data_json FROM events WHERE category = 'incident.worker_tick_failed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { message: string; data_json: string };
    assert.match(event.message, /tick boom/);
    const data = JSON.parse(event.data_json) as { context?: { worker?: string } };
    assert.equal(data.context?.worker, 'incident-test-boom');

    // reportIncident 自己入了 P0；事件桥必须因 alerted=true 跳过，不能重复。
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.worker_tick_failed'",
      ),
      1,
    );
    const alert = getDb()
      .prepare(
        "SELECT level, title, content FROM alert_messages WHERE event_type = 'incident.worker_tick_failed'",
      )
      .get() as { level: string; title: string; content: string };
    assert.equal(alert.level, 'P0');
    assert.equal(alert.title, '后台任务异常');
    assert.match(alert.content, /incident-test-boom/, '告警正文必须带 worker 名');

    await waitFor(async () => p.fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'worker tick alert',
    });
    assert.match(p.fake.sent[0]?.text ?? '', /incident-test-boom/);
  } finally {
    await p.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 业务永久失败走事件桥                                            */
/* ------------------------------------------------------------------ */

test('业务永久失败：task.failed_permanently 经事件桥产生 1 条 P0', async () => {
  const p = await setupPipeline();
  try {
    installAlertEventBridge();
    recordEvent({
      severity: 'error',
      category: 'task.failed_permanently',
      refType: 'task',
      refId: 1,
      message: '任务 #1 硬失败次数用尽',
    });

    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'task.failed_permanently'",
      ),
      1,
    );
    const alert = getDb()
      .prepare(
        "SELECT level, title, content FROM alert_messages WHERE event_type = 'task.failed_permanently'",
      )
      .get() as { level: string; title: string; content: string };
    assert.equal(alert.level, 'P0');
    assert.equal(alert.title, '任务永久失败');
    assert.match(alert.content, /任务 #1 硬失败次数用尽/);

    await waitFor(async () => p.fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'task permanent failure alert',
    });
  } finally {
    await p.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. 正文脱敏                                                        */
/* ------------------------------------------------------------------ */

test('告警正文不含堆栈、绝对路径或源码行号', async () => {
  const p = await setupPipeline();
  try {
    installAlertEventBridge();
    await p.client.get('/api/_boom-test');
    recordEvent({
      severity: 'error',
      category: 'task.failed_permanently',
      refType: 'task',
      refId: 2,
      message: '任务 #2 硬失败次数用尽（3/3）',
    });
    await waitFor(async () => p.fake.sent.length >= 2, {
      timeoutMs: 5_000,
      label: 'redaction probes',
    });

    const text = p.fake.sent.map((message) => message.text).join('\n');
    for (const marker of ['    at ', '/srv', '.ts:', 'node:internal']) {
      assert.equal(text.includes(marker), false, `push text leaks ${marker}`);
    }
    assert.equal(/^\s*at\s/m.test(text), false, 'push text must not contain a stack frame');

    // 堆栈只留在本地事件里（网页详情可见）。
    const stackRow = getDb()
      .prepare(
        "SELECT data_json FROM events WHERE category = 'incident.http_5xx' ORDER BY id DESC LIMIT 1",
      )
      .get() as { data_json: string };
    const data = JSON.parse(stackRow.data_json) as { stack?: string | null };
    assert.equal(typeof data.stack, 'string');
  } finally {
    await p.close();
  }
});

/* ------------------------------------------------------------------ */
/* 6. 位置可读性：路由保留、消息仍严格脱敏                             */
/* ------------------------------------------------------------------ */

test('位置显示端点（仅凭据脱敏），错误消息里的绝对路径仍被脱敏', async () => {
  const p = await setupPipeline();
  try {
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error('failed to read /srv/drama-tracker/app.db'),
      context: { location: 'POST /api/_test/boom', method: 'POST', route: '/api/_test/boom' },
      dedupeExtra: 'POST /api/_test/boom 500',
    });
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error('second failure'),
      context: { location: 'POST /api/_test/boom?token=supersecret' },
      dedupeExtra: 'POST /api/_test/boom/token 500',
    });
    await waitFor(async () => p.fake.sent.length >= 2, {
      timeoutMs: 5_000,
      label: 'location redaction probes',
    });

    const first = p.fake.sent[0]?.text ?? '';
    // 端点必须可读（运营能定位）；修复前这里是 `POST [路径已省略]`。
    assert.match(first, /位置：POST api\/_test\/boom/);
    // 错误消息里的绝对路径仍然严格脱敏。
    assert.equal(first.includes('/srv/drama-tracker'), false);
    assert.equal(first.includes('/srv'), false);
    assert.match(first, /\[路径已省略\]/);

    const second = p.fake.sent[1]?.text ?? '';
    assert.equal(second.includes('supersecret'), false, 'location 里的凭据必须脱敏');
    assert.match(second, /位置：POST api\/_test\/boom/);
    assert.match(second, /token \[已省略\]/);

    // 事件详情保留原始 route，供网页排查。
    const eventRow = getDb()
      .prepare(
        "SELECT data_json FROM events WHERE category = 'incident.http_5xx' ORDER BY id ASC LIMIT 1",
      )
      .get() as { data_json: string };
    const data = JSON.parse(eventRow.data_json) as { context?: { route?: string } };
    assert.equal(data.context?.route, '/api/_test/boom');
  } finally {
    await p.close();
  }
});

/* ------------------------------------------------------------------ */
/* 7. 事件桥不会二次入队同一 5xx                                       */
/* ------------------------------------------------------------------ */

test('http 5xx 告警是 P0 且事件桥不会二次入队同一事件', async () => {
  const p = await setupPipeline();
  try {
    installAlertEventBridge();
    await p.client.get('/api/_boom-test');
    // 等一次事件桥的异步投递窗口，确认没有第二条同 eventType 的告警。
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      1,
    );
    const row = getDb()
      .prepare("SELECT level, dedupe_key FROM alert_messages WHERE event_type = 'incident.http_5xx'")
      .get() as { level: string; dedupe_key: string };
    assert.equal(row.level, 'P0');
    assert.match(row.dedupe_key, /^incident:incident\.http_5xx:/);
  } finally {
    await p.close();
  }
});
