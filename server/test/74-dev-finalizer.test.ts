/**
 * Slice 3A — independent finalizer + systemd-run launcher.
 *
 * Every external effect is injected: the finalizer never runs systemctl, git,
 * a real service, or a network health check in this suite. SQLite helpers are
 * exercised against a throwaway database so the `pending` notification and
 * `qqDevEnabled=0` contracts are verified for real.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  launchFinalizer,
  type FinalizerCommandResult,
} from '../src/services/dev/deploy.ts';

const finalizerUrl = new URL('../../scripts/dev-finalizer.mjs', import.meta.url).href;
const finalizer = (await import(finalizerUrl)) as {
  runFinalizer: (deps: Record<string, unknown>) => Promise<{
    ok: boolean;
    skipped?: boolean;
    status: string | null;
    error: string | null;
  }>;
  createDbHelpers: (dbPath: string, options?: Record<string, unknown>) => {
    getJob(id: number): { command_id: number | null; status: string } | null;
    updateJob(
      id: number,
      patch: Record<string, unknown>,
    ): { status: string; finishedAt?: string | null };
    notify(id: number, text: string): boolean;
    disableDev(): boolean;
    close(): void;
  };
  redactSensitive(value: unknown): string;
};

const SERVICE = 'drama-tracker';
const REPO = '/srv/drama-tracker-test';
const EXPECTED_SCHEMA = '026_qq_dev_jobs.sql';
const PREV_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MERGE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

interface CommandCall {
  command: string;
  args: string[];
  options: { timeoutMs?: number; env?: Record<string, string> };
}

interface HarnessState {
  nowMs: number;
  resetDone: boolean;
  jobStatus: string;
  calls: CommandCall[];
  healthCalls: string[];
  logs: string[];
  updates: Array<Record<string, unknown>>;
  notices: string[];
  disabled: number;
  marker: Record<string, unknown> | null;
  pushOk: boolean;
  pushStderr: string;
  healthMode: 'healthy' | 'rollback-ok' | 'rollback-fail' | 'healthy-rollback-ok';
  failureTail: string;
  /** Queue of `systemctl show` snapshots; exhausted queue → empty stdout. */
  serviceStates: Array<{ mainPid: number; nRestarts: number }>;
  restartFails: boolean;
  /** `build.worker.lastTickAt` mode for the new build. */
  heartbeat: 'absent' | 'null' | 'malformed' | 'fresh' | 'stale';
  pidAlive: boolean;
}

interface Harness {
  state: HarnessState;
  deps: Record<string, unknown>;
  commands(): string[][];
}

function makeHarness(overrides: Partial<HarnessState> = {}): Harness {
  const state: HarnessState = {
    nowMs: Date.parse('2026-11-06T12:00:00.000Z'),
    resetDone: false,
    jobStatus: 'verifying',
    calls: [],
    healthCalls: [],
    logs: [],
    updates: [],
    notices: [],
    disabled: 0,
    marker: null,
    pushOk: true,
    pushStderr: '',
    healthMode: 'healthy',
    failureTail: '',
    serviceStates: [],
    restartFails: false,
    heartbeat: 'fresh',
    pidAlive: true,
    ...overrides,
  };
  const nowIso = () => new Date(state.nowMs).toISOString();

  const runCommand = async (
    command: string,
    args: string[],
    options: { timeoutMs?: number; env?: Record<string, string> },
  ): Promise<FinalizerCommandResult> => {
    state.calls.push({ command, args: [...args], options });
    if (command === 'systemctl') {
      if (args.includes('show')) {
        const snapshot = state.serviceStates.shift();
        if (!snapshot) {
          return { ok: true, code: 0, stdout: '', stderr: '', error: null };
        }
        return {
          ok: true,
          code: 0,
          stdout: `MainPID=${snapshot.mainPid}\nNRestarts=${snapshot.nRestarts}\n`,
          stderr: '',
          error: null,
        };
      }
      if (args.includes('restart') && state.restartFails) {
        return { ok: false, code: 1, stdout: '', stderr: 'restart failed', error: null };
      }
      return { ok: true, code: 0, stdout: '', stderr: '', error: null };
    }
    if (args.includes('rev-parse')) {
      return { ok: true, code: 0, stdout: `${MERGE_SHA}\n`, stderr: '', error: null };
    }
    if (args.includes('reset')) {
      state.resetDone = true;
      return { ok: true, code: 0, stdout: '', stderr: '', error: null };
    }
    if (args.includes('push')) {
      return state.pushOk
        ? { ok: true, code: 0, stdout: '', stderr: '', error: null }
        : { ok: false, code: 1, stdout: '', stderr: state.pushStderr, error: null };
    }
    if (args.includes('ls-remote')) {
      return {
        ok: true,
        code: 0,
        stdout: `${MERGE_SHA}\trefs/heads/main\n`,
        stderr: '',
        error: null,
      };
    }
    return { ok: true, code: 0, stdout: '', stderr: '', error: null };
  };

  const health = async (url: string) => {
    state.healthCalls.push(url);
    const startedAt = nowIso();
    if (url.endsWith('/api/health/ready')) {
      return {
        ok: true,
        status: 200,
        body: { status: 'ready', schemaVersion: EXPECTED_SCHEMA },
      };
    }
    if (
      state.resetDone &&
      (state.healthMode === 'rollback-ok' || state.healthMode === 'healthy-rollback-ok')
    ) {
      return {
        ok: true,
        status: 200,
        body: { status: 'ok', schemaVersion: EXPECTED_SCHEMA, startedAt },
      };
    }
    if (state.healthMode === 'healthy' || state.healthMode === 'healthy-rollback-ok') {
      const worker =
        state.heartbeat === 'absent'
          ? undefined
          : {
              lastTickAt:
                state.heartbeat === 'null'
                  ? null
                  : state.heartbeat === 'malformed'
                    ? 'not-a-date'
                    : new Date(
                        state.heartbeat === 'fresh' ? state.nowMs - 5_000 : state.nowMs - 120_000,
                      ).toISOString(),
            };
      return {
        ok: true,
        status: 200,
        body: {
          status: 'ok',
          schemaVersion: EXPECTED_SCHEMA,
          startedAt,
          build: { commit: MERGE_SHA, startedAt },
          ...(worker ? { worker } : {}),
        },
      };
    }
    if (state.healthMode === 'rollback-fail' && state.resetDone) {
      return {
        ok: true,
        status: 200,
        body: {
          status: 'ok',
          schemaVersion: EXPECTED_SCHEMA,
          startedAt,
          build: { commit: 'not-the-prev-sha', startedAt },
        },
      };
    }
    return {
      ok: true,
      status: 200,
      body: {
        status: 'ok',
        schemaVersion: EXPECTED_SCHEMA,
        startedAt,
        build: { commit: 'not-the-merge-sha', startedAt },
      },
    };
  };

  const deps: Record<string, unknown> = {
    jobId: 42,
    repoRoot: REPO,
    dbPath: '/srv/drama-tracker-test/data/app.db',
    service: SERVICE,
    port: 3100,
    prevSha: PREV_SHA,
    mergeSha: MERGE_SHA,
    expectedSchema: EXPECTED_SCHEMA,
    gitCommand: '/usr/bin/git',
    runCommand,
    health,
    sleep: async (ms: number) => {
      state.nowMs += Math.max(1, ms);
    },
    now: () => new Date(state.nowMs),
    getJob: async () => ({
      id: 42,
      status: state.jobStatus,
      command_id: 9,
      head_sha: MERGE_SHA,
      merge_sha: MERGE_SHA,
    }),
    updateJob: async (patch: Record<string, unknown>) => {
      state.updates.push(patch);
      state.jobStatus = String(patch.status);
    },
    notify: async (text: string) => {
      state.notices.push(text);
      return true;
    },
    disableDev: () => {
      state.disabled += 1;
      return true;
    },
    readMarker: async () => state.marker,
    writeMarker: async (marker: Record<string, unknown>) => {
      state.marker = marker;
    },
    log: async (line: string) => {
      state.logs.push(line);
    },
    readFailureTail: async () => state.failureTail,
    isPidAlive: () => state.pidAlive,
    healthTimeoutMs: 4_000,
    healthIntervalMs: 2_000,
    rollbackTimeoutMs: 4_000,
  };

  return {
    state,
    deps,
    commands: () => state.calls.map((call) => [call.command, ...call.args]),
  };
}

test('finalizer：健康通过 → push main 校验远程 → succeeded + pending 通知', async () => {
  const harness = makeHarness();
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'succeeded');
  assert.equal(result.ok, true);
  assert.deepEqual(harness.commands(), [
    ['systemctl', '--user', 'show', SERVICE, '-p', 'MainPID', '-p', 'NRestarts'],
    ['systemctl', '--user', 'stop', SERVICE],
    ['systemctl', '--user', 'reset-failed', SERVICE],
    ['systemctl', '--user', 'start', SERVICE],
    ['systemctl', '--user', 'show', SERVICE, '-p', 'MainPID', '-p', 'NRestarts'],
    ['/usr/bin/git', '-C', REPO, 'rev-parse', 'HEAD'],
    ['/usr/bin/git', '-C', REPO, 'push', 'origin', 'HEAD:main'],
    ['/usr/bin/git', '-C', REPO, 'ls-remote', 'origin', 'refs/heads/main'],
  ]);
  assert.equal(harness.state.updates.at(-1)?.status, 'succeeded');
  assert.match(harness.state.notices.at(-1) ?? '', /#42 已上线/);
  assert.doesNotMatch(harness.state.notices.at(-1) ?? '', /https?:|\//);
  assert.equal(harness.state.marker?.status, 'succeeded');
  assert.equal(harness.state.disabled, 0);
});

test('finalizer：健康失败 → stop/reset/restart → 旧代码无 build.commit 也判定健康 → rolled_back', async () => {
  const harness = makeHarness({ healthMode: 'rollback-ok' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.equal(result.ok, false);
  const commands = harness.commands();
  assert.ok(
    commands.some(
      (command) =>
        command[0] === '/usr/bin/git' && command.includes('reset') && command.includes(PREV_SHA),
    ),
    '回滚必须 reset --hard prev sha',
  );
  const stops = commands.filter((command) => command[0] === 'systemctl' && command.includes('stop'));
  assert.equal(stops.length, 2, '初始部署一次 stop，回滚再一次 stop');
  assert.equal(harness.state.jobStatus, 'rolled_back');
  assert.match(harness.state.notices.at(-1) ?? '', /已回滚/);
  assert.equal(harness.state.disabled, 0);
  assert.equal(harness.state.marker?.status, 'rolled_back');
});

test('finalizer：回滚也失败 → rollback_failed + 自动关闭 qqDevEnabled', async () => {
  const harness = makeHarness({ healthMode: 'rollback-fail' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rollback_failed');
  assert.equal(harness.state.jobStatus, 'rollback_failed');
  assert.equal(harness.state.disabled, 1);
  assert.match(harness.state.notices.at(-1) ?? '', /开发功能已暂停/);
  assert.equal(harness.state.marker?.status, 'rollback_failed');
});

test('finalizer：push main 失败 → push_failed，保留 live 新代码且不回滚', async () => {
  const harness = makeHarness({ pushOk: false, pushStderr: 'remote rejected' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'push_failed');
  assert.equal(harness.state.jobStatus, 'push_failed');
  assert.match(harness.state.notices.at(-1) ?? '', /主线推送失败/);
  const commands = harness.commands();
  assert.equal(
    commands.some((command) => command.includes('reset')),
    false,
    'push 失败不得回滚 live 代码',
  );
  assert.equal(commands.filter((command) => command.includes('push')).length, 3, 'push 重试 3 次');
});

test('finalizer：终态任务/已完成 marker 幂等跳过，不执行任何命令', async () => {
  const byMarker = makeHarness({
    marker: { state: 'done', status: 'succeeded' },
  });
  const markerResult = await finalizer.runFinalizer(byMarker.deps);
  assert.equal(markerResult.skipped, true);
  assert.equal(byMarker.state.calls.length, 0);

  const byDb = makeHarness();
  byDb.state.jobStatus = 'succeeded';
  const dbResult = await finalizer.runFinalizer(byDb.deps);
  assert.equal(dbResult.skipped, true);
  assert.equal(byDb.state.calls.length, 0);
});

test('finalizer：DB 写入异常 → deploy_interrupted + 中断通知', async () => {
  const harness = makeHarness();
  harness.deps.updateJob = async () => {
    throw new Error('database is locked');
  };
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'deploy_interrupted');
  assert.match(harness.state.notices.at(-1) ?? '', /上线中断/);
  assert.equal(harness.state.marker?.status, 'deploy_interrupted');
});

test('finalizer：敏感信息不进入日志（URL 凭据/ghp/sk/token）', async () => {
  const harness = makeHarness({
    pushOk: false,
    pushStderr:
      'fatal: https://user:ghp_abcdefgh123@github.com/x/y GIT_TOKEN=super-secret sk-1234567890',
  });
  const result = await finalizer.runFinalizer(harness.deps);
  assert.equal(result.status, 'push_failed');
  const logs = harness.state.logs.join('\n');
  assert.doesNotMatch(logs, /ghp_abcdefgh123/);
  assert.doesNotMatch(logs, /super-secret/);
  assert.doesNotMatch(logs, /sk-1234567890/);
  assert.match(logs, /\*\*\*/);
});

test('finalizer DB：通知写 pending，回滚失败关闭 qqDevEnabled', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dev-finalizer-db-'));
  const dbPath = path.join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE qq_commands (
      id INTEGER PRIMARY KEY,
      final_reply_text TEXT,
      final_reply_state TEXT,
      final_reply_next_at TEXT,
      final_reply_attempts INTEGER DEFAULT 0,
      final_reply_error TEXT,
      final_reply_sent INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    CREATE TABLE dev_jobs (
      id INTEGER PRIMARY KEY,
      command_id INTEGER,
      status TEXT NOT NULL,
      error TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE dev_job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      data_json TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO qq_commands (id, final_reply_text, final_reply_state, final_reply_sent)
      VALUES (9, NULL, NULL, 0);
    INSERT INTO dev_jobs (id, command_id, status, updated_at) VALUES (42, 9, 'verifying', 'x');
  `);
  db.close();
  const helpers = finalizer.createDbHelpers(dbPath);
  try {
    assert.equal(helpers.notify(42, '开发任务 #42 已上线。'), true);
    assert.equal(helpers.disableDev(), true);
    const updated = helpers.updateJob(42, { status: 'rollback_failed', error: 'boom' });
    assert.equal(updated.status, 'rollback_failed');
    assert.ok(Number.isFinite(Date.parse(updated.finishedAt ?? '')));
  } finally {
    helpers.close();
  }
  const check = new DatabaseSync(dbPath);
  try {
    const command = check
      .prepare('SELECT final_reply_text, final_reply_state FROM qq_commands WHERE id = 9')
      .get() as { final_reply_text: string; final_reply_state: string };
    assert.equal(command.final_reply_text, '开发任务 #42 已上线。');
    assert.equal(command.final_reply_state, 'pending');
    const setting = check.prepare("SELECT value FROM app_settings WHERE key = 'qqDevEnabled'").get() as {
      value: string;
    };
    assert.equal(setting.value, '0');
    const job = check
      .prepare('SELECT status, finished_at FROM dev_jobs WHERE id = 42')
      .get() as { status: string; finished_at: string };
    assert.equal(job.status, 'rollback_failed');
    assert.ok(job.finished_at);
    const event = check.prepare('SELECT kind FROM dev_job_events WHERE job_id = 42').get() as {
      kind: string;
    };
    assert.equal(event.kind, 'finalizer');
  } finally {
    check.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('finalizer：worker 心跳陈旧 → 判定不健康并回滚', async () => {
  const harness = makeHarness({ healthMode: 'healthy-rollback-ok', heartbeat: 'stale' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  const logs = harness.state.logs.join('\n');
  assert.match(logs, /worker_stale/);
  assert.equal(
    harness.commands().some((command) => command.includes('push')),
    false,
    '心跳不新鲜时绝不能 push main',
  );
});

test('finalizer：新构建心跳为 null（首轮 tick 前）→ 回滚，不 push main', async () => {
  const harness = makeHarness({ healthMode: 'healthy-rollback-ok', heartbeat: 'null' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.equal(harness.state.jobStatus, 'rolled_back');
  assert.match(harness.state.logs.join('\n'), /worker_stale/);
  assert.equal(
    harness.commands().some((command) => command.includes('push')),
    false,
    '心跳为 null 时绝不能 push main',
  );
});

test('finalizer：新构建缺少 worker 心跳字段 → 回滚，不 push main', async () => {
  const harness = makeHarness({ healthMode: 'healthy-rollback-ok', heartbeat: 'absent' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.match(harness.state.logs.join('\n'), /worker_stale/);
  assert.equal(harness.commands().some((command) => command.includes('push')), false);
});

test('finalizer：新构建心跳不可解析 → 回滚，不 push main', async () => {
  const harness = makeHarness({ healthMode: 'healthy-rollback-ok', heartbeat: 'malformed' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.match(harness.state.logs.join('\n'), /worker_stale/);
  assert.equal(harness.commands().some((command) => command.includes('push')), false);
});

test('finalizer：旧构建无 build.commit → 心跳门槛回退 startedAt，仍可 rolled_back', async () => {
  const harness = makeHarness({ healthMode: 'rollback-ok', heartbeat: 'absent' });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.doesNotMatch(harness.state.logs.join('\n'), /worker_stale/);
});

test('finalizer：心跳新鲜 + MainPID 变化 + NRestarts 增量 1 → succeeded', async () => {
  const harness = makeHarness({
    heartbeat: 'fresh',
    serviceStates: [
      { mainPid: 100, nRestarts: 0 },
      { mainPid: 200, nRestarts: 1 },
    ],
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'succeeded');
  const logs = harness.state.logs.join('\n');
  assert.match(logs, /MainPID 100 → 200/);
});

test('finalizer：MainPID 未变化 → 判定重启失败并回滚', async () => {
  const harness = makeHarness({
    healthMode: 'healthy-rollback-ok',
    serviceStates: [
      { mainPid: 100, nRestarts: 0 },
      { mainPid: 100, nRestarts: 0 },
    ],
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.match(harness.state.logs.join('\n'), /mainpid_unchanged/);
});

test('finalizer：NRestarts 增量超过 2 → 判定重启预算超限并回滚', async () => {
  const harness = makeHarness({
    healthMode: 'healthy-rollback-ok',
    serviceStates: [
      { mainPid: 100, nRestarts: 0 },
      { mainPid: 200, nRestarts: 3 },
    ],
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rolled_back');
  assert.match(harness.state.logs.join('\n'), /nrestarts_exceeded/);
});

test('finalizer：回滚失败后重启重载 kill switch；重启失败则 stop', async () => {
  const harness = makeHarness({ healthMode: 'rollback-fail', restartFails: true });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'rollback_failed');
  assert.equal(harness.state.disabled, 1);
  const commands = harness.commands();
  const restartIndex = commands.findIndex(
    (command) => command[0] === 'systemctl' && command.includes('restart'),
  );
  const stopIndex = commands.findIndex(
    (command, index) =>
      index > restartIndex && command[0] === 'systemctl' && command.includes('stop'),
  );
  assert.ok(restartIndex >= 0, '必须尝试重启以重载设置缓存');
  assert.ok(stopIndex > restartIndex, '重启失败后必须 stop 保证 kill switch 生效');
  assert.equal(harness.state.marker?.killSwitchReloaded, false);
  assert.match(String(harness.state.marker?.error ?? ''), /kill switch 重载失败/);
});

test('finalizer：入参 merge_sha 与任务记录不一致 → deploy_interrupted，不执行任何命令', async () => {
  const harness = makeHarness();
  harness.deps.getJob = async () => ({
    id: 42,
    status: 'verifying',
    command_id: 9,
    head_sha: 'e'.repeat(40),
    merge_sha: 'e'.repeat(40),
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'deploy_interrupted');
  assert.match(String(harness.state.marker?.error ?? ''), /不一致/);
  assert.equal(harness.state.calls.length, 0);
  assert.match(harness.state.notices.at(-1) ?? '', /上线中断/);
});

test('finalizer：stale running marker（pid 已消失）可接管，不永久 skip', async () => {
  const harness = makeHarness({
    marker: { state: 'running', jobId: 42, pid: 999_999 },
    pidAlive: false,
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.status, 'succeeded');
  assert.ok(harness.state.calls.length > 0);
  assert.match(harness.state.logs.join('\n'), /takeover/);
});

test('finalizer：running marker 且 pid 仍存活 → skip', async () => {
  const harness = makeHarness({
    marker: { state: 'running', jobId: 42, pid: 4242 },
    pidAlive: true,
  });
  const result = await finalizer.runFinalizer(harness.deps);

  assert.equal(result.skipped, true);
  assert.equal(harness.state.calls.length, 0);
});

test('deploy：systemd-run 参数为数组、无 shell、传 unit/env/绝对路径', async () => {
  const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const result = await launchFinalizer({
    job: { id: 42 },
    repoRoot: '/srv/drama-tracker-test',
    dbPath: '/srv/drama-tracker-test/data/app.db',
    prevSha: PREV_SHA,
    mergeSha: MERGE_SHA,
    service: SERVICE,
    port: 3100,
    expectedSchema: EXPECTED_SCHEMA,
    nodePath: '/usr/bin/node',
    env: {
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      HOME: '/home/tester',
      PATH: '/usr/bin:/bin',
    },
    runner: async (command, args, options) => {
      calls.push({ command, args, env: options.env });
      return { ok: true, code: 0, stdout: '', stderr: '', error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.unit, 'dev-finalize-42');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'systemd-run');
  const args = calls[0]?.args ?? [];
  assert.deepEqual(args.slice(0, 6), [
    '--user',
    '--collect',
    '--no-block',
    '--unit=dev-finalize-42',
    '--working-directory=/srv/drama-tracker-test',
    '--setenv=XDG_RUNTIME_DIR=/run/user/1000',
  ]);
  assert.ok(args.includes('--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus'));
  assert.ok(args.includes('--setenv=HOME=/home/tester'));
  assert.ok(args.includes('--setenv=PATH=/usr/bin:/bin'));
  assert.ok(args.includes('/usr/bin/node'));
  assert.ok(args.includes('/srv/drama-tracker-test/scripts/dev-finalizer.mjs'));
  assert.ok(args.includes('--job-id') && args.includes('42'));
  assert.ok(args.includes('--prev-sha') && args.includes(PREV_SHA));
  assert.ok(args.includes('--merge-sha') && args.includes(MERGE_SHA));
  assert.ok(args.includes('--expected-schema') && args.includes(EXPECTED_SCHEMA));
  assert.ok(args.includes('--log') && args.includes('/srv/drama-tracker-test/logs/dev-finalizer-42.log'));
  assert.equal(
    args.some((arg) => arg === '-c' || arg === 'sh' || arg.includes('&&') || arg.includes(';')),
    false,
    '不得拼接 shell 命令',
  );
  assert.equal(typeof calls[0]?.env.HOME, 'string');
});

test('deploy：systemd-run 失败返回结构化错误但保留 unit/argv', async () => {
  const result = await launchFinalizer({
    job: { id: 7 },
    repoRoot: '/repo',
    dbPath: '/repo/data/app.db',
    prevSha: 'prev',
    mergeSha: 'merge',
    service: SERVICE,
    port: 1,
    expectedSchema: EXPECTED_SCHEMA,
    nodePath: '/usr/bin/node',
    runner: async () => ({
      ok: false,
      code: 1,
      stdout: '',
      stderr: 'Failed to connect to bus',
      error: null,
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.unit, 'dev-finalize-7');
  assert.ok(result.argv.length > 0);
  assert.match(result.error ?? '', /Failed to connect to bus/);
});
