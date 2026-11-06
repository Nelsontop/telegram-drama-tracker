import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { getDb } from '../src/db/index.ts';
import {
  createProcessGuardHandlers,
  type ProcessGuardHandlers,
} from '../src/services/incident.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
} from '../src/services/qq/transport.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';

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
      return { ok: false, passive: true, error: 'not used in process guard tests' };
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

/** A recent group is required or `deliverAlert` marks rows `skipped`. */
function seedRecentGroup(group = 'guard-group'): void {
  seedSequence += 1;
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, raw_text, state, created_at, updated_at)
       VALUES ('official', ?, ?, 'seed', 'done', ?, ?)`,
    )
    .run(group, `guard-seed-${seedSequence}`, now, now);
}

async function setup(): Promise<{ t: TestApp; fake: FakeQq }> {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeQq();
  setQqTransportForTests(fake.transport);
  seedRecentGroup();
  return { t, fake };
}

async function teardown(t: TestApp): Promise<void> {
  resetQqTransportForTests();
  await t.close();
}

function countRows(sql: string): number {
  const row = getDb().prepare(sql).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function guards(
  overrides: {
    isShuttingDown?: () => boolean;
    onFatal?: (code: number) => void;
    timeoutMs?: number;
  } = {},
): { handlers: ProcessGuardHandlers; fatalCalls: number[] } {
  const fatalCalls: number[] = [];
  const handlers = createProcessGuardHandlers({
    isShuttingDown: overrides.isShuttingDown ?? (() => false),
    onFatal: overrides.onFatal ?? ((code) => fatalCalls.push(code)),
    timeoutMs: overrides.timeoutMs,
  });
  return { handlers, fatalCalls };
}

/* ------------------------------------------------------------------ */
/* 单元层：直接调用 handler，不真退出                                  */
/* ------------------------------------------------------------------ */

test('process guards：uncaughtException 写事件 + P0 告警，onFatal(1) 恰好一次', async () => {
  const { t, fake } = await setup();
  try {
    // A hung transport forces the crash flush to time out, proving the row is
    // persisted before exit instead of depending on delivery.
    fake.setHandler(() => new Promise<QqSendResult>(() => undefined));
    const { handlers, fatalCalls } = guards({ timeoutMs: 30 });

    handlers.onUncaughtException(new Error('fatal boom #123'));
    await waitFor(async () => fatalCalls.length > 0, { timeoutMs: 5_000, label: 'onFatal' });
    await sleep(100);

    assert.deepEqual(fatalCalls, [1], 'onFatal must fire exactly once with exit code 1');
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM events WHERE category = 'incident.uncaught_exception'"),
      1,
    );
    const row = getDb()
      .prepare(
        `SELECT level, state, event_type FROM alert_messages
          WHERE event_type = 'incident.uncaught_exception' ORDER BY id DESC LIMIT 1`,
      )
      .get() as { level: string; state: string; event_type: string } | undefined;
    assert.ok(row, 'P0 alert row must be persisted before exit');
    assert.equal(row.level, 'P0');
    assert.ok(
      row.state === 'pending' || row.state === 'sent',
      `crash alert must be pending or sent, got ${row.state}`,
    );
  } finally {
    await teardown(t);
  }
});

test('process guards：unhandledRejection 写事件与告警，但不调用 onFatal', async () => {
  const { t, fake } = await setup();
  try {
    const { handlers, fatalCalls } = guards();

    handlers.onUnhandledRejection(new Error('rejected boom #456'));
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 5_000,
      label: 'unhandled rejection alert',
    });
    await sleep(80);

    assert.deepEqual(fatalCalls, [], 'unhandledRejection must not exit the process');
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM events WHERE category = 'incident.unhandled_rejection'"),
      1,
    );
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.unhandled_rejection' AND level = 'P0'",
      ),
      1,
    );
  } finally {
    await teardown(t);
  }
});

test('process guards：关机中不写事件、不告警、不退出', async () => {
  const { t } = await setup();
  try {
    const { handlers, fatalCalls } = guards({ isShuttingDown: () => true });

    handlers.onUncaughtException(new Error('during shutdown'));
    handlers.onUnhandledRejection(new Error('during shutdown'));
    await sleep(150);

    assert.deepEqual(fatalCalls, []);
    assert.equal(
      countRows(
        `SELECT COUNT(*) AS n FROM events
          WHERE category IN ('incident.uncaught_exception', 'incident.unhandled_rejection')`,
      ),
      0,
    );
    assert.equal(countRows('SELECT COUNT(*) AS n FROM alert_messages'), 0);
  } finally {
    await teardown(t);
  }
});

test('process guards：同一 fatal 重复调用只上报一次、只退出一次', async () => {
  const { t, fake } = await setup();
  try {
    const { handlers, fatalCalls } = guards({ timeoutMs: 30 });

    handlers.onUncaughtException(new Error('fatal once #1'));
    handlers.onUncaughtException(new Error('fatal once #2'));
    await waitFor(async () => fatalCalls.length > 0, { timeoutMs: 5_000, label: 'onFatal' });
    await sleep(120);

    assert.deepEqual(fatalCalls, [1]);
    assert.equal(
      countRows("SELECT COUNT(*) AS n FROM events WHERE category = 'incident.uncaught_exception'"),
      1,
      'the second fatal must be ignored',
    );
    assert.equal(
      countRows(
        "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'incident.uncaught_exception'",
      ),
      1,
    );
    assert.ok(fake.sent.length <= 1);
  } finally {
    await teardown(t);
  }
});

/* ------------------------------------------------------------------ */
/* 真实子进程崩溃：exceptions 落库后才以 1 退出                        */
/* ------------------------------------------------------------------ */

test(
  'process guards：真实子进程未捕获异常后以 1 退出，事件与 P0 告警落库',
  { timeout: 20_000 },
  async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'guard-crash-'));
    try {
      const incidentUrl = pathToFileURL(
        path.resolve(import.meta.dirname, '../src/services/incident.ts'),
      ).href;
      const dbUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/db/index.ts')).href;
      const script = `
import path from 'node:path';
import { initDb } from ${JSON.stringify(dbUrl)};
import { installProcessGuards } from ${JSON.stringify(incidentUrl)};

initDb(path.join(process.env.APP_DATA_DIR, 'app.db'));
installProcessGuards({
  isShuttingDown: () => false,
  onFatal: (code) => process.exit(code),
});
setTimeout(() => {
  throw new Error('guarded crash');
}, 10);
`;

      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          APP_DATA_DIR: dataDir,
          APP_WORKER_ENABLED: '0',
          APP_LOG_LEVEL: 'silent',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        // Watchdog: a hung child must not stall the suite.
        timeout: 15_000,
        killSignal: 'SIGKILL',
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      const { code, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode, exitSignal) =>
          resolve({ code: exitCode, signal: exitSignal }),
        );
      });
      assert.equal(
        code,
        1,
        `child must exit with code 1 (signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );

      const db = new DatabaseSync(path.join(dataDir, 'app.db'), { readOnly: true });
      try {
        const event = db
          .prepare(
            "SELECT COUNT(*) AS n FROM events WHERE category = 'incident.uncaught_exception'",
          )
          .get() as { n: number } | undefined;
        assert.equal(Number(event?.n ?? 0), 1, 'incident event must be persisted');

        const alert = db
          .prepare(
            `SELECT level, state, content FROM alert_messages
              WHERE event_type = 'incident.uncaught_exception'`,
          )
          .all() as Array<{ level: string; state: string; content: string }>;
        assert.equal(alert.length, 1, 'exactly one P0 alert row must be persisted');
        assert.equal(alert[0]?.level, 'P0');
        assert.match(String(alert[0]?.content ?? ''), /guarded crash/);
        assert.equal(
          String(alert[0]?.content ?? '').includes('\n    at '),
          false,
          'push text must not contain a stack',
        );
      } finally {
        db.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
