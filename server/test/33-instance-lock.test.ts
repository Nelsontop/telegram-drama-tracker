import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import {
  acquireInstanceLock,
  getInstanceLock,
  heartbeatInstanceLock,
  releaseInstanceLock,
} from '../src/services/process-lock.ts';
import { createTestApp } from '../src/testing/harness.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

test('实例锁：心跳未过期时拒绝第二个持有者，过期后允许接管', async () => {
  const t = await createTestApp();
  try {
    const first = acquireInstanceLock({
      ownerId: 'owner-a',
      now: () => new Date('2026-10-27T12:00:00.000Z'),
    });
    assert.equal(first.acquired, true);
    assert.equal(first.tookOver, false);

    const conflict = acquireInstanceLock({
      ownerId: 'owner-b',
      now: () => new Date('2026-10-27T12:00:30.000Z'),
    });
    assert.equal(conflict.acquired, false);
    assert.equal(conflict.current?.ownerId, 'owner-a');
    assert.equal(conflict.current?.pid, process.pid);

    assert.equal(
      heartbeatInstanceLock('owner-a', new Date('2026-10-27T12:00:40.000Z')),
      true,
    );
    assert.equal(
      heartbeatInstanceLock('owner-b', new Date('2026-10-27T12:00:40.000Z')),
      false,
    );

    // 100s since the last heartbeat > the 90s TTL.
    const takeover = acquireInstanceLock({
      ownerId: 'owner-c',
      now: () => new Date('2026-10-27T12:02:20.000Z'),
    });
    assert.equal(takeover.acquired, true);
    assert.equal(takeover.tookOver, true);
    assert.equal(takeover.reason, 'heartbeat_expired');
    assert.equal(getInstanceLock()?.ownerId, 'owner-c');

    releaseInstanceLock('owner-c');
    assert.equal(getInstanceLock(), null);
  } finally {
    await t.close();
  }
});

test('实例锁：同主机持锁 PID 已死立即接管；跨主机与非法 PID 仍等待 TTL', async () => {
  const t = await createTestApp();
  try {
    // A child PID that is guaranteed to be gone after this await.
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = child.pid as number;
    await once(child, 'exit');

    const now = new Date();
    const insertLock = (owner: string, pid: number, host: string) => {
      getDb()
        .prepare(
          `INSERT INTO instance_lock (id, owner_id, pid, hostname, started_at, heartbeat_at)
           VALUES (1, ?, ?, ?, ?, ?)`,
        )
        .run(owner, pid, host, now.toISOString(), now.toISOString());
    };

    // Same host + dead PID + fresh heartbeat → immediate takeover.
    insertLock('dead-holder', deadPid, os.hostname());
    const takeover = acquireInstanceLock({ ownerId: 'owner-new', now: () => now });
    assert.equal(takeover.acquired, true);
    assert.equal(takeover.tookOver, true);
    assert.equal(takeover.reason, 'holder_pid_dead');
    assert.equal(getInstanceLock()?.ownerId, 'owner-new');
    const takeoverEvent = getDb()
      .prepare(
        "SELECT data_json FROM events WHERE category = 'instance.lock_takeover' ORDER BY id DESC LIMIT 1",
      )
      .get() as { data_json: string };
    const takeoverData = JSON.parse(takeoverEvent.data_json) as Record<string, unknown>;
    assert.equal(takeoverData.reason, 'holder_pid_dead');

    // Different host + fresh heartbeat → wait for TTL even if the PID is dead.
    releaseInstanceLock('owner-new');
    insertLock('other-host-holder', deadPid, 'some-other-host');
    const crossHost = acquireInstanceLock({ ownerId: 'owner-x', now: () => now });
    assert.equal(crossHost.acquired, false);
    assert.equal(crossHost.current?.ownerId, 'other-host-holder');

    // Invalid PID on this host is "unknown" → conservative wait.
    releaseInstanceLock('other-host-holder');
    insertLock('invalid-pid-holder', 0, os.hostname());
    const invalidPid = acquireInstanceLock({ ownerId: 'owner-y', now: () => now });
    assert.equal(invalidPid.acquired, false);
    assert.equal(invalidPid.current?.ownerId, 'invalid-pid-holder');

    releaseInstanceLock('invalid-pid-holder');
  } finally {
    await t.close();
  }
});

test('实例锁可在没有告警表时工作：process-lock 不再依赖 alerts', async () => {
  const t = await createTestApp();
  try {
    getDb().exec('DROP TABLE alert_messages');
    const now = new Date('2026-10-27T12:00:00.000Z');

    const first = acquireInstanceLock({ ownerId: 'owner-lone', now: () => now });
    assert.equal(first.acquired, true);
    assert.equal(getInstanceLock()?.ownerId, 'owner-lone');
    assert.equal(
      heartbeatInstanceLock('owner-lone', new Date(now.getTime() + 10_000)),
      true,
    );

    // Takeover only records an `events` row; it must not need an alert table.
    const takeover = acquireInstanceLock({
      ownerId: 'owner-next',
      now: () => new Date(now.getTime() + 200_000),
    });
    assert.equal(takeover.acquired, true);
    assert.equal(takeover.tookOver, true);
    assert.equal(takeover.reason, 'heartbeat_expired');

    releaseInstanceLock('owner-next');
    assert.equal(getInstanceLock(), null);
  } finally {
    await t.close();
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`service on port ${port} did not become healthy`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 20_000): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('child exit timed out')), timeoutMs).unref(),
  );
  const [code] = (await Promise.race([once(child, 'exit'), timeout])) as [number | null];
  return code;
}

test(
  '双进程启动：第二个进程启动失败并写 instance.lock_conflict，强杀后可立即接管',
  { timeout: 120_000 },
  async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'drama-lock-'));
    const portA = await freePort();
    const portB = await freePort();
    const portC = await freePort();
    let first: ChildProcess | null = null;
    let third: ChildProcess | null = null;
    try {
      const baseEnv = {
        ...process.env,
        APP_DATA_DIR: dataDir,
        APP_HOST: '127.0.0.1',
        APP_WORKER_ENABLED: '0',
        APP_LOG_LEVEL: 'silent',
        TELEGRAM_ADAPTER: 'mock',
        APP_ALLOW_TEST_ROUTES: '0',
      };
      const dbPath = path.join(dataDir, 'app.db');

      first = spawn(process.execPath, ['server/src/index.ts'], {
        cwd: repoRoot,
        env: { ...baseEnv, APP_PORT: String(portA) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let firstErr = '';
      first.stderr?.on('data', (chunk) => {
        firstErr += String(chunk);
      });
      await waitForHealth(portA);
      const firstPid = first.pid as number;

      const second = spawn(process.execPath, ['server/src/index.ts'], {
        cwd: repoRoot,
        env: { ...baseEnv, APP_PORT: String(portB) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let secondErr = '';
      second.stderr?.on('data', (chunk) => {
        secondErr += String(chunk);
      });
      const secondCode = await waitForExit(second, 30_000);
      assert.notEqual(secondCode, 0, `second process should fail; stderr=${secondErr}`);
      assert.equal(second.exitCode !== 0, true);

      let db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      try {
        const row = db
          .prepare(
            "SELECT message, data_json FROM events WHERE category = 'instance.lock_conflict' ORDER BY id DESC LIMIT 1",
          )
          .get() as { message: string; data_json: string } | undefined;
        assert.ok(row, `instance.lock_conflict event missing; first stderr=${firstErr}`);
        assert.match(row.message, /实例锁/);
        const data = JSON.parse(row.data_json) as Record<string, unknown>;
        assert.equal(data.pid, second.pid);

        // P2-4: a lock conflict must also leave an alert row. With no recent
        // QQ interaction it is explicitly skipped rather than retried forever.
        const alert = db
          .prepare(
            "SELECT state, last_error, title, content FROM alert_messages WHERE event_type = 'instance.lock_conflict' ORDER BY id DESC LIMIT 1",
          )
          .get() as
          | { state: string; last_error: string | null; title: string; content: string }
          | undefined;
        assert.ok(alert, 'instance.lock_conflict P0 alert row missing');
        assert.equal(alert.state, 'skipped');
        assert.equal(alert.last_error, 'no_recent_group');
        assert.match(alert.title, /实例锁冲突/);
        assert.equal(/https?:\/\//i.test(alert.content), false);
        assert.equal(alert.content.includes(dataDir), false);
      } finally {
        db.close();
      }

      // Hard kill: Windows does not run exit handlers, so the lock row keeps a
      // fresh heartbeat with a dead PID.
      first.kill('SIGKILL');
      await waitForExit(first, 15_000);
      assert.ok(first.exitCode !== null || first.signalCode !== null);

      const restartStartedAt = Date.now();
      third = spawn(process.execPath, ['server/src/index.ts'], {
        cwd: repoRoot,
        env: { ...baseEnv, APP_PORT: String(portC) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let thirdErr = '';
      third.stderr?.on('data', (chunk) => {
        thirdErr += String(chunk);
      });
      await waitForHealth(portC, 20_000);
      const restartElapsed = Date.now() - restartStartedAt;
      assert.ok(
        restartElapsed < 30_000,
        `restart after a dead holder should not wait for the 90s TTL (took ${restartElapsed}ms)`,
      );

      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      try {
        const takeoverRow = db
          .prepare(
            "SELECT data_json FROM events WHERE category = 'instance.lock_takeover' ORDER BY id DESC LIMIT 1",
          )
          .get() as { data_json: string } | undefined;
        assert.ok(takeoverRow, `takeover event missing; third stderr=${thirdErr}`);
        const takeoverData = JSON.parse(takeoverRow.data_json) as Record<string, unknown>;
        assert.equal(takeoverData.reason, 'holder_pid_dead');
        assert.equal(Number(takeoverData.previousPid), firstPid);

        const lock = db
          .prepare('SELECT pid, owner_id FROM instance_lock WHERE id = 1')
          .get() as { pid: number; owner_id: string } | undefined;
        assert.ok(lock);
        assert.equal(Number(lock.pid), third.pid);
      } finally {
        db.close();
      }
    } finally {
      for (const child of [first, third]) {
        if (child && child.exitCode === null) {
          child.kill('SIGKILL');
          await waitForExit(child, 10_000).catch(() => undefined);
        }
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
