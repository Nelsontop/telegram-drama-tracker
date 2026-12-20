import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { recordEvent } from '../src/events.ts';
import {
  ALERT_MAX_PER_HOUR,
  enqueueAlert,
  enqueueAlertOnly,
  flushAlerts,
  installAlertEventBridge,
  runAlertMaintenance,
  sanitizeAlertText,
  uninstallAlertEventBridge,
} from '../src/services/alerts.ts';
import {
  createProcessGuardHandlers,
  describeError,
  reportIncident,
} from '../src/services/incident.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
} from '../src/services/qq/transport.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';

const FAST = { delaysMs: [0, 0, 0] as const };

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
      return { ok: false, passive: true, error: 'not used in incident tests' };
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

let seedSequence = 0;

function seedRecentGroups(groups: string[], createdAt = new Date().toISOString()): void {
  const db = getDb();
  for (const group of groups) {
    seedSequence += 1;
    db.prepare(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, raw_text, state, created_at, updated_at)
       VALUES ('official', ?, ?, 'seed', 'done', ?, ?)`,
    ).run(group, `incident-seed-${seedSequence}`, createdAt, createdAt);
  }
}

async function setupIncident(
  groups: string[] = ['group-a'],
  groupCreatedAt?: string,
): Promise<{ t: TestApp; fake: FakeQq }> {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeQq();
  setQqTransportForTests(fake.transport);
  seedRecentGroups(groups, groupCreatedAt);
  return { t, fake };
}

async function teardown(t: TestApp): Promise<void> {
  resetQqTransportForTests();
  await t.close();
}

function alertRow(id: number | undefined): Record<string, unknown> {
  if (id === undefined) throw new Error('alert id missing');
  const row = getDb()
    .prepare('SELECT * FROM alert_messages WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`alert ${id} not found`);
  return row;
}

function countRows(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* describeError                                                      */
/* ------------------------------------------------------------------ */

test('describeError：归一化 #id/时间戳/0x/UUID 后签名稳定，不同错误签名不同', () => {
  const first = describeError(new Error('boom #123 2026-11-06T10:00:00Z'));
  const second = describeError(new Error('boom #456 2026-11-07T11:00:00Z'));
  assert.equal(first.message, 'boom');
  assert.equal(first.message, second.message);
  assert.equal(first.signature, second.signature);
  assert.equal(first.signature.length, 16);

  const different = describeError(new Error('bang #789 2026-11-06T10:00:00Z'));
  assert.notEqual(first.signature, different.signature);

  const uuidA = describeError(
    new Error('save failed 550e8400-e29b-41d4-a716-446655440000 at 0xdeadbeef'),
  );
  const uuidB = describeError(
    new Error('save failed 123e4567-e89b-12d3-a456-426614174000 at 0x1234abcd'),
  );
  assert.equal(uuidA.message, 'save failed at');
  assert.equal(uuidA.signature, uuidB.signature);

  // Non-Error values must not throw and still get a name/signature.
  const fromString = describeError('plain failure #1');
  assert.equal(fromString.name, 'Error');
  assert.equal(fromString.message, 'plain failure');
  assert.equal(fromString.stack, null);
  assert.equal(describeError(undefined).message, 'undefined');
});

/* ------------------------------------------------------------------ */
/* 脱敏                                                               */
/* ------------------------------------------------------------------ */

test('reportIncident 正文脱敏：不含密钥、绝对路径、token 与堆栈', async () => {
  const { t, fake } = await setupIncident();
  try {
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error(
        'request failed at /srv/drama-tracker/app.db with sk-abc123456 token=supersecret',
      ),
    });
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'incident alert',
    });
    const text = fake.sent.map((message) => message.text).join('\n');
    for (const marker of ['sk-abc123456', '/srv/drama-tracker', 'supersecret']) {
      assert.equal(text.includes(marker), false, `push text leaks ${marker}`);
    }
    assert.match(text, /\[密钥已省略\]/);
    assert.match(text, /\[路径已省略\]/);
    assert.match(text, /⚠️ 接口请求异常/);
    assert.match(text, /类型：Error:/);
    assert.match(text, /处理：已记录，堆栈见网页事件详情。/);
    assert.equal(text.includes('\n    at '), false, 'push text must not contain a stack');
    // The exported helper keeps its existing redaction behaviour.
    assert.match(sanitizeAlertText('sk-abcdef123456', 100), /\[密钥已省略\]/);
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 签名去重                                                           */
/* ------------------------------------------------------------------ */

test('同一签名 1 小时内只入队一次', async () => {
  const { t, fake } = await setupIncident();
  try {
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error('same failure #1 2026-11-06T10:00:00Z'),
    });
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error('same failure #2 2026-11-06T11:00:00Z'),
    });
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      1,
    );
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM events WHERE category = 'incident.http_5xx'"),
      2,
      'every occurrence is still recorded as an event',
    );
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'deduped incident alert',
    });
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 小时限额 + 合并计数                                                */
/* ------------------------------------------------------------------ */

test('小时限额：第 7 条被抑制并写事件，窗口清空后下一条正文带合并计数', async () => {
  const now = new Date('2026-11-06T10:00:00.000Z');
  const { t, fake } = await setupIncident(
    ['group-a'],
    new Date(now.getTime() - 60 * 1000).toISOString(),
  );
  try {
    const db = getDb();
    for (let index = 0; index < ALERT_MAX_PER_HOUR; index += 1) {
      db.prepare(
        `INSERT INTO alert_messages
           (level, event_type, dedupe_key, title, content, state, attempts,
            last_error, next_attempt_at, created_at, updated_at, sent_at)
         VALUES ('P0', ?, ?, 'seed', 'seed', 'sent', 1, NULL, NULL, ?, ?, ?)`,
      ).run(
        `seed.event.${index}`,
        `seed-${index}`,
        now.toISOString(),
        now.toISOString(),
        now.toISOString(),
      );
    }

    const suppressed = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'incident.http_5xx',
        title: '接口请求异常',
        content: 'should be suppressed',
        dedupeKey: 'quota-alert-7',
      },
      { now: () => now },
    );
    assert.equal(suppressed.queued, false);
    assert.equal(suppressed.deduped, false);
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      0,
    );
    const suppressedEvent = db
      .prepare(
        "SELECT message, data_json FROM events WHERE category = 'alert.suppressed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { message: string; data_json: string } | undefined;
    assert.ok(suppressedEvent, 'alert.suppressed event must be recorded');
    assert.match(suppressedEvent.message, /抑制/);
    const eventData = JSON.parse(suppressedEvent.data_json) as Record<string, unknown>;
    assert.equal(eventData.eventType, 'incident.http_5xx');
    assert.equal(eventData.level, 'P0');

    // Empty the 1-hour window so the next alert is accepted.
    db.prepare(`UPDATE alert_messages SET created_at = ? WHERE event_type LIKE 'seed.event.%'`).run(
      new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
    );

    const next = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'incident.worker_tick_failed',
        title: '后台任务异常',
        content: 'worker crashed',
      },
      { now: () => now },
    );
    assert.equal(next.queued, true);
    const row = alertRow(next.id);
    assert.match(
      String(row.content),
      /最近 1 小时另有 1 条异常被合并。/,
      JSON.stringify(row.content),
    );
    assert.equal(fake.sent.length, 1);
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* enqueueAlertOnly / flushAlerts                                     */
/* ------------------------------------------------------------------ */

test('enqueueAlertOnly 只写 pending 行，不调用 transport；flushAlerts 再发送', async () => {
  const { t, fake } = await setupIncident();
  try {
    const result = await enqueueAlertOnly({
      level: 'P0',
      eventType: 'incident.http_5xx',
      title: '接口请求异常',
      content: 'crash pending',
    });
    assert.equal(result.queued, true);
    assert.equal(fake.sent.length, 0, 'enqueueAlertOnly must not deliver');
    const row = alertRow(result.id);
    assert.equal(row.state, 'pending');
    assert.equal(row.next_attempt_at, row.created_at, 'P0 pending rows are immediately retryable');

    const flushed = await flushAlerts(1_000, FAST);
    assert.equal(flushed.sent, 1);
    assert.equal(flushed.pending, 0);
    assert.equal(fake.sent.length, 1);
    assert.equal(alertRow(result.id).state, 'sent');
  } finally {
    await teardown(t);
  }
});

test('flushAlerts 在发送永不返回时按超时返回，行仍为 pending', async () => {
  const { t, fake } = await setupIncident();
  try {
    const result = await enqueueAlertOnly({
      level: 'P0',
      eventType: 'incident.uncaught_exception',
      title: '服务异常退出',
      content: 'never resolves',
    });
    fake.setHandler(() => new Promise<QqSendResult>(() => undefined));
    const started = Date.now();
    const flushed = await flushAlerts(20, FAST);
    const elapsed = Date.now() - started;
    assert.equal(flushed.sent, 0);
    assert.equal(flushed.pending, 1);
    assert.ok(elapsed < 2_000, `flushAlerts blocked for ${elapsed}ms`);
    assert.equal(alertRow(result.id).state, 'pending');
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 积压合并                                                           */
/* ------------------------------------------------------------------ */

test('积压合并：5 条 pending P0 只发最近 3 条，其余 skipped/coalesced', async () => {
  const now = new Date('2026-11-06T10:00:00.000Z');
  const { t, fake } = await setupIncident(
    ['group-a'],
    new Date(now.getTime() - 60 * 1000).toISOString(),
  );
  try {
    const db = getDb();
    for (let index = 1; index <= 5; index += 1) {
      db.prepare(
        `INSERT INTO alert_messages
           (level, event_type, dedupe_key, title, content, state, attempts,
            last_error, next_attempt_at, created_at, updated_at, sent_at)
         VALUES ('P0', ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?, NULL)`,
      ).run(
        `incident.seed${index}`,
        `seed-key-${index}`,
        `seed title ${index}`,
        `seed content ${index}`,
        now.toISOString(),
        now.toISOString(),
        now.toISOString(),
      );
    }

    const result = await runAlertMaintenance({ ...FAST, now: () => now });
    assert.equal(result.attempted, 5);
    assert.equal(result.sent, 3);
    assert.equal(result.skipped, 2);
    assert.equal(fake.sent.length, 3);
    assert.deepEqual(
      fake.sent.map((message) => message.text.split('\n\n')[0]),
      ['seed title 3', 'seed title 4', 'seed title 5'],
    );

    const skippedRows = db
      .prepare("SELECT id, last_error FROM alert_messages WHERE state = 'skipped' ORDER BY id ASC")
      .all() as Array<{ id: number; last_error: string }>;
    assert.equal(skippedRows.length, 2);
    for (const row of skippedRows) assert.equal(row.last_error, 'coalesced');

    const coalescedEvent = db
      .prepare(
        "SELECT message, data_json FROM events WHERE category = 'alert.coalesced' ORDER BY id DESC LIMIT 1",
      )
      .get() as { message: string; data_json: string } | undefined;
    assert.ok(coalescedEvent, 'alert.coalesced event must be recorded');
    const data = JSON.parse(coalescedEvent.data_json) as Record<string, unknown>;
    assert.equal(data.count, 2);
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* reportIncident 通用落库                                            */
/* ------------------------------------------------------------------ */

test('reportIncident 从任意 category 写入 events 与 P0 alert_messages', async () => {
  const { t, fake } = await setupIncident();
  try {
    reportIncident({
      kind: 'incident.worker_tick_failed',
      title: '后台任务异常',
      error: new TypeError('worker exploded'),
      context: { location: 'worker: scheduler', worker: 'scheduler' },
    });

    const db = getDb();
    const event = db
      .prepare(
        "SELECT severity, message, data_json FROM events WHERE category = 'incident.worker_tick_failed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { severity: string; message: string; data_json: string } | undefined;
    assert.ok(event, 'event must be persisted');
    assert.equal(event.severity, 'error');
    assert.equal(event.message, 'TypeError: worker exploded');
    const data = JSON.parse(event.data_json) as Record<string, unknown>;
    assert.ok(typeof data.stack === 'string' && data.stack.includes('TypeError'));
    assert.deepEqual(data.context, { location: 'worker: scheduler', worker: 'scheduler' });

    const row = db
      .prepare(
        "SELECT level, title, content FROM alert_messages WHERE event_type = 'incident.worker_tick_failed' ORDER BY id DESC LIMIT 1",
      )
      .get() as { level: string; title: string; content: string } | undefined;
    assert.ok(row, 'P0 alert row must be queued');
    assert.equal(row.level, 'P0');
    assert.equal(row.title, '后台任务异常');
    assert.match(row.content, /位置：worker: scheduler/);
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'worker incident push',
    });
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 事件桥接去重（reportIncident vs installAlertEventBridge）           */
/* ------------------------------------------------------------------ */

test('事件桥接：reportIncident 已入队时不再重复告警，同一次异常只有 1 条 P0', async () => {
  const { t, fake } = await setupIncident();
  try {
    installAlertEventBridge();
    reportIncident({
      kind: 'incident.http_5xx',
      title: '接口请求异常',
      error: new Error('bridge duplicate check'),
    });
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'incident alert',
    });
    // Give the bridge callback a chance to (incorrectly) enqueue a second row.
    await sleep(120);
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.http_5xx'"),
      1,
      'reportIncident + event bridge must not produce two P0 rows',
    );
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM events WHERE category = 'incident.http_5xx'"),
      1,
    );
    assert.equal(fake.sent.length, 1);
  } finally {
    uninstallAlertEventBridge();
    await teardown(t);
  }
});

test('事件桥接：直接 recordEvent 的业务失败仍转成 P0，并按 data.signature 去重', async () => {
  const { t, fake } = await setupIncident();
  try {
    installAlertEventBridge();
    const emitFailure = (signature: string): void => {
      recordEvent({
        severity: 'error',
        category: 'task.failed_permanently',
        message: '下载任务 #12 硬失败次数用尽',
        data: { signature },
      });
    };
    emitFailure('sig-aaaa');
    emitFailure('sig-aaaa');

    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'bridged task failure',
    });
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'task.failed_permanently'",
      ),
      1,
      'same signature inside the 1-hour window must be deduped',
    );
    const row = getDb()
      .prepare(
        "SELECT level, dedupe_key FROM alert_messages WHERE event_type = 'task.failed_permanently' ORDER BY id DESC LIMIT 1",
      )
      .get() as { level: string; dedupe_key: string } | undefined;
    assert.ok(row);
    assert.equal(row.level, 'P0');
    assert.equal(row.dedupe_key, 'P0:task.failed_permanently:sig-aaaa');
    assert.equal(fake.sent.length, 1);
  } finally {
    uninstallAlertEventBridge();
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 进程守卫（直接调用 handler，不碰 process）                         */
/* ------------------------------------------------------------------ */

test('process guards：uncaughtException 写事件 + pending P0，onFatal(1) 恰好一次', async () => {
  const { t, fake } = await setupIncident();
  try {
    fake.setHandler(() => new Promise<QqSendResult>(() => undefined));
    const fatalCalls: number[] = [];
    const handlers = createProcessGuardHandlers({
      isShuttingDown: () => false,
      onFatal: (code) => fatalCalls.push(code),
      timeoutMs: 30,
    });
    handlers.onUncaughtException(new Error('fatal boom'));
    await waitFor(async () => fatalCalls.length > 0, { timeoutMs: 5_000, label: 'onFatal' });
    await sleep(120);
    assert.deepEqual(fatalCalls, [1], 'onFatal must fire exactly once with exit code 1');

    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'incident.uncaught_exception'",
      ),
      1,
    );
    const row = getDb()
      .prepare(
        "SELECT state FROM alert_messages WHERE event_type = 'incident.uncaught_exception' ORDER BY id DESC LIMIT 1",
      )
      .get() as { state: string } | undefined;
    assert.ok(row, 'P0 alert row must be persisted before exit');
    assert.equal(row.state, 'pending', 'timed-out crash alert must stay pending for maintenance');
  } finally {
    await teardown(t);
  }
});

test('process guards：unhandledRejection 写事件与告警，但不退出', async () => {
  const { t } = await setupIncident();
  try {
    const fatalCalls: number[] = [];
    const handlers = createProcessGuardHandlers({
      isShuttingDown: () => false,
      onFatal: (code) => fatalCalls.push(code),
    });
    handlers.onUnhandledRejection(new Error('rejected boom'));
    await sleep(120);
    assert.equal(fatalCalls.length, 0, 'unhandledRejection must not trigger exit');
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category = 'incident.unhandled_rejection'",
      ),
      1,
    );
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.unhandled_rejection'",
      ),
      1,
    );
  } finally {
    await teardown(t);
  }
});

test('process guards：关机中不写事件、不告警、不退出', async () => {
  const { t } = await setupIncident();
  try {
    const fatalCalls: number[] = [];
    const handlers = createProcessGuardHandlers({
      isShuttingDown: () => true,
      onFatal: (code) => fatalCalls.push(code),
    });
    handlers.onUncaughtException(new Error('during shutdown'));
    handlers.onUnhandledRejection(new Error('during shutdown'));
    await sleep(80);
    assert.equal(fatalCalls.length, 0);
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM events WHERE category IN ('incident.uncaught_exception', 'incident.unhandled_rejection')",
      ),
      0,
    );
    assert.equal(countRows('SELECT COUNT(*) AS n FROM alert_messages'), 0);
  } finally {
    await teardown(t);
  }
});
