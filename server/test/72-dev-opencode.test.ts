/**
 * Slice 2B2 — real OpenCode `/goal` + judge-loop fallback.
 *
 * The fake-runner tests exercise the driver contract without a model:
 *  - `/goal` producing a commit → mode `goal`, one round;
 *  - `/goal` not committing → plain prompt + `--session` continuation → mode
 *    `fallback` once a commit exists;
 *  - no progress → `goal_incomplete` after the bounded rounds, never `ok`;
 *  - timeout/cancel/sandbox-unavailable are structured errors;
 *  - `OPENCODE_CONFIG` / `XDG_CONFIG_HOME` live inside the mounted job home;
 *  - the production worker resolves to `realDevAgentRunner`.
 *
 * The last test reads `artifacts/implementation/dev-agent-slice2b2/<run>/smoke/
 * result.json` from the real host smoke run. It skips (with an explicit reason)
 * when no smoke artifact exists in this checkout.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AGENT_MAX_FALLBACK_ROUNDS,
  createDevAgentRunner,
  detectGoalActivation,
  extractSessionId,
  judgeAgentProgress,
  realDevAgentRunner,
} from '../src/services/dev/agent.ts';
import { homeOpencodeConfigPath } from '../src/services/dev/agent-config.ts';
import type { DevAgentRequest } from '../src/services/dev/runner.ts';
import type { DevJob } from '../src/services/dev/types.ts';
import type { RunInSandboxInput, RunInSandboxResult } from '../src/services/dev/sandbox.ts';
import {
  productionAgentRunner,
  resolveAgentRunner,
} from '../src/workers/dev-worker.ts';

const API_KEY = 'sk-smoke-secret-abcdef123456';
const JOB_TOKEN = 'job-token-xyz';

interface Fixture {
  root: string;
  jobRoot: string;
  repoDir: string;
  homeDir: string;
  logDir: string;
  briefPath: string;
  scriptPath: string;
}

async function createFixture(script: string): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dev-72-'));
  const jobRoot = path.join(root, 'job');
  const repoDir = path.join(jobRoot, 'repo');
  const homeDir = path.join(jobRoot, 'home');
  const logDir = path.join(jobRoot, 'logs');
  const briefPath = path.join(jobRoot, 'brief.md');
  await mkdir(repoDir, { recursive: true });
  await mkdir(path.join(homeDir, 'bin'), { recursive: true });
  await mkdir(logDir, { recursive: true });
  await writeFile(briefPath, '# 开发任务 #7\n目标：修正覆盖率统计\n');
  await writeFile(path.join(repoDir, 'README.md'), 'base\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'fixture@localhost'], { cwd: repoDir });
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'base commit'], { cwd: repoDir });
  const scriptPath = path.join(homeDir, 'bin', 'opencode');
  await writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return { root, jobRoot, repoDir, homeDir, logDir, briefPath, scriptPath };
}

function makeJob(overrides: Partial<DevJob> = {}): DevJob {
  return {
    id: 7,
    groupOpenId: 'group',
    requesterOpenId: 'owner',
    requesterRole: 'owner',
    sourceMessageId: `msg-${Math.random().toString(36).slice(2)}`,
    commandId: null,
    title: '修复覆盖统计',
    requestText: '覆盖率算错了',
    brief: {
      goal: '修正覆盖率统计',
      current: '多算一集',
      expected: '与已播集数一致',
      acceptance: '测试通过',
      outOfScope: '不改 UI',
      risk: '低',
    },
    risk: '低',
    status: 'running',
    clarifyRound: 0,
    clarifyExpiresAt: null,
    branch: 'auto/7',
    worktreePath: null,
    baseSha: null,
    headSha: null,
    prevMainSha: null,
    mergeSha: null,
    opencodeSessionId: null,
    opencodePid: null,
    attempt: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: null,
    deadlineAt: null,
    verifyLevel: null,
    logPath: null,
    error: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

interface SandboxCall {
  args: string[];
  env: Record<string, string>;
  command: string;
  cwd: string;
}

/**
 * Emulates `runInSandbox` by executing the fake `opencode` script directly.
 * No bwrap required, so these driver-contract tests run everywhere.
 */
function fakeSandbox(options: {
  calls: SandboxCall[];
  behaviour?: (call: SandboxCall) => Partial<RunInSandboxResult> | null;
}) {
  return async (input: RunInSandboxInput): Promise<RunInSandboxResult> => {
    const call: SandboxCall = {
      args: input.args ?? [],
      env: { ...(input.env ?? {}) },
      command: input.command,
      cwd: input.cwd ?? input.jobRepo,
    };
    options.calls.push(call);
    const override = options.behaviour?.(call) ?? null;
    if (override) {
      return {
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: 1,
        logPath: path.join(input.logDir, input.logName ?? 'agent.log'),
        spawnError: null,
        sandboxUnavailable: false,
        outputTail: '',
        ...override,
      };
    }
    await mkdir(input.logDir, { recursive: true });
    const env = {
      ...process.env,
      ...call.env,
      HOME: input.jobHome,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
    };
    const started = Date.now();
    const child = spawn(call.command, call.args, {
      cwd: call.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });
    const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
    return {
      ok: exitCode === 0,
      exitCode,
      signal: null,
      timedOut: false,
      cancelled: false,
      durationMs: Date.now() - started,
      logPath: path.join(input.logDir, input.logName ?? 'agent.log'),
      spawnError: null,
      sandboxUnavailable: false,
      outputTail: output,
    };
  };
}

function runnerDeps(fixture: Fixture, calls: SandboxCall[], extra: Record<string, unknown> = {}) {
  const state = { proxyClosed: false };
  const deps = {
    opencodeBin: fixture.scriptPath,
    jobRoot: fixture.jobRoot,
    homeDir: fixture.homeDir,
    loadLlmConfig: () => ({
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'fake-model',
      apiKey: API_KEY,
    }),
    startProxy: async () => ({
      baseUrl: 'http://127.0.0.1:4321/v1',
      token: JOB_TOKEN,
      port: 4321,
      close: async () => {
        state.proxyClosed = true;
      },
    }),
    detectSandbox: async () => ({ available: true, code: null, reason: null }),
    runSandbox: fakeSandbox({ calls }),
    ...extra,
  };
  return { deps, state };
}

function request(fixture: Fixture, overrides: Partial<DevAgentRequest> = {}): DevAgentRequest {
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.repoDir })
    .toString()
    .trim();
  return {
    jobId: 7,
    branch: 'auto/7',
    repoDir: fixture.repoDir,
    briefPath: fixture.briefPath,
    logDir: fixture.logDir,
    timeoutMs: 30_000,
    job: makeJob(),
    baseSha,
    ...overrides,
  };
}

const COMMIT_BODY = [
  'echo "agent change" >> README.md',
  'git add -A',
  'git -c user.name=fake -c user.email=fake@localhost commit -q -m "fake agent commit"',
].join('\n');

function commitCount(repoDir: string): number {
  return Number(
    execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoDir }).toString().trim(),
  );
}

/* ---------------------------------------------------------------- goal path */

test('72：/goal 轮产生提交后直接成功（mode=goal，1 轮）', async () => {
  const fixture = await createFixture(
    [
      '#!/bin/sh',
      'echo "ROUND_ARGS:$@"',
      COMMIT_BODY,
      'echo \'{"type":"goal","goalID":"g1","sessionID":"ses_goal_1"}\'',
      'exit 0',
      '',
    ].join('\n'),
  );
  try {
    const calls: SandboxCall[] = [];
    const { deps } = runnerDeps(fixture, calls);
    const result = await createDevAgentRunner(deps)(request(fixture));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, 'goal');
    assert.equal(result.goalRecognized, true);
    assert.equal(result.rounds, 1);
    assert.equal(result.sessionId, 'ses_goal_1');
    assert.equal(result.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0]?.args.at(-1) ?? '', /^\/goal /);
    assert.equal(commitCount(fixture.repoDir), 2);

    // Config is written inside the mounted job home, and both env vars point there.
    const configPath = homeOpencodeConfigPath(fixture.homeDir);
    assert.equal(
      path.resolve(result.configPath ?? ''),
      path.resolve(configPath),
      'OPENCODE_CONFIG 必须位于 jobHome 内',
    );
    assert.equal(calls[0]?.env.OPENCODE_CONFIG, configPath);
    assert.equal(calls[0]?.env.XDG_CONFIG_HOME, path.join(fixture.homeDir, '.config'));
    const raw = await readFile(configPath, 'utf8');
    assert.equal(raw.includes(API_KEY), false);
    assert.equal(raw.includes(JOB_TOKEN), false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ fallback path */

test('72：/goal 未激活但首轮完成 → mode=prompt，不重复执行', async () => {
  const fixture = await createFixture(
    ['#!/bin/sh', COMMIT_BODY, 'echo \'{"sessionID":"ses_prompt_1"}\'', 'exit 0', ''].join('\n'),
  );
  try {
    const calls: SandboxCall[] = [];
    const { deps } = runnerDeps(fixture, calls);
    const result = await createDevAgentRunner(deps)(request(fixture));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, 'prompt');
    assert.equal(result.goalRecognized, false);
    assert.equal(result.rounds, 1);
    assert.equal(calls.length, 1);
    assert.equal(commitCount(fixture.repoDir), 2);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('72：/goal 未产生提交 → 普通 prompt + --session 续跑，直到 judge 通过', async () => {
  const fixture = await createFixture(
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"/goal "*) echo \'{"sessionID":"ses_fb_1"}\'; exit 0;;',
      'esac',
      COMMIT_BODY,
      'echo \'{"sessionID":"ses_fb_1"}\'',
      'exit 0',
      '',
    ].join('\n'),
  );
  try {
    const calls: SandboxCall[] = [];
    const { deps } = runnerDeps(fixture, calls);
    const result = await createDevAgentRunner(deps)(request(fixture));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, 'fallback');
    assert.equal(result.rounds, 2);
    assert.equal(result.sessionId, 'ses_fb_1');
    assert.equal(calls.length, 2);
    assert.match(calls[0]?.args.at(-1) ?? '', /^\/goal /);
    const continuation = calls[1]?.args ?? [];
    assert.ok(continuation.includes('--session'), '续跑必须复用 session');
    assert.equal(continuation[continuation.indexOf('--session') + 1], 'ses_fb_1');
    assert.match(continuation.at(-1) ?? '', /继续/);
    assert.equal(commitCount(fixture.repoDir), 2);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('72：judge 永不通过时 goal_incomplete，不伪造成功', async () => {
  const fixture = await createFixture(
    ['#!/bin/sh', 'echo \'{"sessionID":"ses_stuck"}\'', 'exit 0', ''].join('\n'),
  );
  try {
    const calls: SandboxCall[] = [];
    const { deps } = runnerDeps(fixture, calls);
    const result = await createDevAgentRunner(deps)(request(fixture));
    assert.equal(result.ok, false);
    assert.equal(result.error, 'goal_incomplete');
    assert.equal(result.mode, 'fallback');
    // 1 `/goal` attempt + the bounded fallback rounds.
    assert.equal(result.rounds, 1 + AGENT_MAX_FALLBACK_ROUNDS);
    assert.equal(calls.length, 1 + AGENT_MAX_FALLBACK_ROUNDS);
    assert.equal(commitCount(fixture.repoDir), 1, '不得产生虚假提交');
    assert.equal(result.sessionId, 'ses_stuck');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('72：judgeAgentProgress 以 base..HEAD 提交数与工作区洁净为唯一依据', async () => {
  const fixture = await createFixture('#!/bin/sh\nexit 0\n');
  try {
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.repoDir })
      .toString()
      .trim();
    const before = await judgeAgentProgress({ repoDir: fixture.repoDir, baseSha: base });
    assert.equal(before.done, false);
    assert.equal(before.commits, 0);
    assert.equal(before.clean, true);

    await writeFile(path.join(fixture.repoDir, 'README.md'), 'dirty\n');
    const dirty = await judgeAgentProgress({ repoDir: fixture.repoDir, baseSha: base });
    assert.equal(dirty.done, false);
    assert.equal(dirty.clean, false);

    execFileSync('git', ['checkout', '--', 'README.md'], { cwd: fixture.repoDir });
    await writeFile(path.join(fixture.repoDir, 'README.md'), 'committed\n');
    execFileSync('git', ['add', '-A'], { cwd: fixture.repoDir });
    execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@y', 'commit', '-q', '-m', 'c'], {
      cwd: fixture.repoDir,
    });
    const after = await judgeAgentProgress({ repoDir: fixture.repoDir, baseSha: base });
    assert.equal(after.done, true);
    assert.equal(after.commits, 1);
    assert.equal(after.clean, true);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------- failures */

test('72：沙箱不可用返回结构化 sandbox_unavailable，不启动代理/不跑 opencode', async () => {
  const fixture = await createFixture('#!/bin/sh\nexit 0\n');
  try {
    const calls: SandboxCall[] = [];
    let proxyStarted = false;
    const { deps } = runnerDeps(fixture, calls, {
      detectSandbox: async () => ({
        available: false,
        code: 'sandbox_unavailable',
        reason: 'bwrap: No permissions to creating new namespace',
      }),
      startProxy: async () => {
        proxyStarted = true;
        throw new Error('should not start');
      },
    });
    const result = await createDevAgentRunner(deps)(request(fixture));
    assert.equal(result.ok, false);
    assert.equal(result.error, 'sandbox_unavailable');
    assert.equal(result.sandboxUnavailable, true);
    assert.match(String(result.sandboxReason), /bwrap/);
    assert.equal(proxyStarted, false);
    assert.equal(calls.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('72：超时/取消保持结构化标记，不进入 judge 成功路径', async () => {
  for (const kind of ['timedOut', 'cancelled'] as const) {
    const fixture = await createFixture('#!/bin/sh\nexit 0\n');
    try {
      const calls: SandboxCall[] = [];
      const { deps } = runnerDeps(fixture, calls, {
        runSandbox: fakeSandbox({
          calls,
          behaviour: () => ({ ok: false, [kind]: true, exitCode: null }),
        }),
      });
      const result = await createDevAgentRunner(deps)(request(fixture));
      assert.equal(result.ok, false);
      assert.equal(result[kind], true);
      assert.equal(
        result.error,
        kind === 'timedOut' ? 'agent_timeout' : 'agent_cancelled',
      );
      assert.equal(await judgeAgentProgress({
        repoDir: fixture.repoDir,
        baseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.repoDir })
          .toString()
          .trim(),
      }).then((value) => value.done), false);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

/* ------------------------------------------------------------ pure helpers */

test('72：session id 解析兼容 sessionID/session_id 与缺失', () => {
  assert.equal(extractSessionId('{"sessionID":"ses_abc"}'), 'ses_abc');
  assert.equal(extractSessionId('{"session_id":"ses_def"}'), 'ses_def');
  assert.equal(extractSessionId('{"sessionId":"ses_ghi"}'), 'ses_ghi');
  assert.equal(extractSessionId('no session here'), null);
  assert.equal(extractSessionId(''), null);
});

test('72：goal 激活检测仅认插件事件，不把普通文本当 /goal 成功', () => {
  assert.equal(detectGoalActivation('{"type":"goal","goalID":"x"}'), true);
  assert.equal(detectGoalActivation('{"goalID":"x"}'), true);
  assert.equal(detectGoalActivation('goal continuation failed'), true);
  assert.equal(detectGoalActivation('{"type":"text","text":"/goal 只回复 ok"}'), false);
  assert.equal(detectGoalActivation(''), false);
});

/* ------------------------------------------------------- production wiring */

test('72：生产 worker 默认注入真实 agent runner，测试可覆盖', () => {
  assert.equal(productionAgentRunner(), realDevAgentRunner);
  assert.equal(resolveAgentRunner({}), realDevAgentRunner);
  const fake = async () => ({ ok: false, error: 'fake' });
  assert.equal(resolveAgentRunner({ agentRunner: fake }), fake);
  assert.equal(resolveAgentRunner({ runner: { agentRunner: fake } }), fake);
});

/* --------------------------------------------------------- real smoke evidence */

test('72：真实 /goal 冒烟证据结构化（无 artifacts 则 skip）', async (t) => {
  const base = path.resolve(
    import.meta.dirname,
    '..',
    '..',
    'artifacts',
    'implementation',
    'dev-agent-slice2b2',
  );
  let entries: string[] = [];
  try {
    entries = await readdir(base);
  } catch {
    t.skip('未找到 artifacts/implementation/dev-agent-slice2b2（本机未运行真实冒烟）');
    return;
  }
  const runs: Array<{ dir: string; result: Record<string, any> }> = [];
  for (const entry of entries.sort().reverse()) {
    const resultPath = path.join(base, entry, 'smoke', 'result.json');
    try {
      runs.push({ dir: path.join(base, entry, 'smoke'), result: JSON.parse(await readFile(resultPath, 'utf8')) });
    } catch {
      /* not this run */
    }
  }
  if (runs.length === 0) {
    t.skip('未找到 smoke/result.json（本机未运行真实冒烟）');
    return;
  }
  const latest = runs[0] as { dir: string; result: Record<string, any> };
  const result = latest.result;
  if (result.blocked === true) {
    t.skip(`真实冒烟被环境阻塞：${result.blockedReason ?? 'unknown'}`);
    return;
  }
  assert.equal(result.ok, true, `真实冒烟未通过：${result.error ?? 'unknown'}`);
  assert.equal(result.exitCode, 0);
  assert.equal(result.commit?.produced, true, '必须真的产生 commit');
  assert.ok(
    ['goal', 'prompt', 'fallback'].includes(result.mode),
    `未知 mode：${result.mode}`,
  );
  assert.equal(typeof result.goalRecognized, 'boolean', '必须记录 /goal 是否激活');
  assert.equal(result.secrets?.safe, true, '日志不得包含真实 key/token');
  const logPath = path.join(latest.dir, 'logs', 'agent.log');
  const log = await readFile(logPath, 'utf8');
  assert.ok(log.length > 0, 'agent.log 必须存在且非空');
  assert.match(log, /--standalone/);
  assert.match(log, /--format json/);
});
