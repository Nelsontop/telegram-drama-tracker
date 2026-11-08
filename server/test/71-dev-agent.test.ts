/**
 * Slice 2B1 — model credential proxy + OpenCode config + fake agent driver.
 *
 * The proxy tests use a real loopback upstream (fake provider) so auth header
 * injection, JSON/SSE passthrough and shutdown are exercised over HTTP. The
 * agent tests use a fake `opencode` shell script inside a real bwrap sandbox;
 * a real OpenCode `/goal` smoke test belongs to Slice 2B2.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildDevAgentConfig,
  modelKeyFor,
  renderAgentBrief,
  writeAgentConfig,
} from '../src/services/dev/agent-config.ts';
import {
  AGENT_OBJECTIVE_MAX,
  AGENT_POLICY_LINE,
  buildOpencodeInvocation,
  createDevAgentRunner,
  sanitizeAgentError,
} from '../src/services/dev/agent.ts';
import {
  proxySessionId,
  startDevLlmProxy,
  upstreamHeaders,
} from '../src/services/dev/llm-proxy.ts';
import { detectBwrapSupport } from '../src/services/dev/sandbox.ts';
import { cancelJob, createJob, getJob } from '../src/services/dev/jobs.ts';
import {
  runDevJob,
  type DevAgentRequest,
  type DevGit,
} from '../src/services/dev/runner.ts';
import type { DevJob } from '../src/services/dev/types.ts';
import type { VerifyCommandRunner } from '../src/services/dev/verify.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';

const API_KEY = 'sk-real-secret-1234567890';
const JOB_TOKEN = 'job-token-abc';

/* ----------------------------------------------------------- fake upstream */

interface UpstreamCall {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface FakeUpstream {
  baseUrl: string;
  calls: UpstreamCall[];
  close: () => Promise<void>;
}

async function startFakeUpstream(): Promise<FakeUpstream> {
  const calls: UpstreamCall[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ url: req.url ?? '', headers: req.headers, body });
      let parsed: { stream?: boolean } = {};
      try {
        parsed = JSON.parse(body) as { stream?: boolean };
      } catch {
        parsed = {};
      }
      if (parsed.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'upstream-ok' } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* --------------------------------------------------------------- llm proxy */

test('proxy：无 token 401、未知路径 404、/v1/models 返回当前模型', async () => {
  const upstream = await startFakeUpstream();
  const proxy = await startDevLlmProxy({
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: API_KEY,
    model: 'fake-model',
  });
  try {
    const unauthorized = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'fake-model', messages: [] }),
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(upstream.calls.length, 0);

    const wrongToken = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer not-the-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'fake-model', messages: [] }),
    });
    assert.equal(wrongToken.status, 401);
    assert.equal(upstream.calls.length, 0);

    const models = await fetch(`${proxy.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${proxy.token}` },
    });
    assert.equal(models.status, 200);
    const modelsBody = (await models.json()) as { data: Array<{ id: string }> };
    assert.equal(modelsBody.data[0]?.id, 'fake-model');

    const missing = await fetch(`${proxy.baseUrl}/nope`, {
      headers: { Authorization: `Bearer ${proxy.token}` },
    });
    assert.equal(missing.status, 404);
    assert.notEqual(proxy.token, API_KEY);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('proxy：注入真实 key/UA 并透传 JSON，job token 不会发往上游', async () => {
  const upstream = await startFakeUpstream();
  const proxy = await startDevLlmProxy({
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: API_KEY,
    model: 'fake-model',
  });
  try {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /upstream-ok/);
    assert.equal(upstream.calls.length, 1);
    const call = upstream.calls[0] as UpstreamCall;
    assert.equal(call.url, '/v1/chat/completions');
    assert.equal(call.headers.authorization, `Bearer ${API_KEY}`);
    assert.match(String(call.headers['user-agent']), /dev-agent/);
    assert.equal(String(call.body).includes(proxy.token), false);
    assert.equal(String(call.body).includes('hi'), true);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('proxy：SSE 流式响应逐块透传', async () => {
  const upstream = await startFakeUpstream();
  const proxy = await startDevLlmProxy({
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: API_KEY,
    model: 'fake-model',
  });
  try {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'fake-model', stream: true, messages: [] }),
    });
    assert.equal(response.status, 200);
    assert.match(String(response.headers.get('content-type')), /event-stream/);
    const text = await response.text();
    assert.match(text, /data: \{"choices":\[\{"delta":\{"content":"he"\}\}\]\}/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('proxy：请求体超过上限返回 413 且不转发', async () => {
  const upstream = await startFakeUpstream();
  const proxy = await startDevLlmProxy({
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: API_KEY,
    model: 'fake-model',
    maxBodyBytes: 1024,
  });
  try {
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proxy.token}`,
        'Content-Type': 'application/json',
      },
      body: 'x'.repeat(4096),
    });
    assert.equal(response.status, 413);
    assert.equal(upstream.calls.length, 0);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('proxy：close 后端口不再接受请求', async () => {
  const upstream = await startFakeUpstream();
  const proxy = await startDevLlmProxy({
    upstreamBaseUrl: upstream.baseUrl,
    apiKey: API_KEY,
    model: 'fake-model',
  });
  await proxy.close();
  await assert.rejects(() =>
    fetch(`${proxy.baseUrl}/models`, { headers: { Authorization: `Bearer ${proxy.token}` } }),
  );
  await upstream.close();
});

test('proxy：仅 opencode.ai 上游附加 x-opencode-session', () => {
  const sessionId = proxySessionId(42);
  const opencode = upstreamHeaders('https://opencode.ai/inference/go/openai/v1', API_KEY, sessionId);
  assert.equal(opencode['x-opencode-session'], sessionId);
  assert.match(String(opencode.Authorization), /sk-real-secret/);

  const plain = upstreamHeaders('https://api.deepseek.com/v1', API_KEY, sessionId);
  assert.equal('x-opencode-session' in plain, false);
  assert.equal(plain.Authorization, `Bearer ${API_KEY}`);
});

/* --------------------------------------------------------- agent config */

function configInput() {
  return {
    jobId: 7,
    jobTitle: '修复覆盖统计',
    requestText: '覆盖率算错了',
    brief: {
      goal: '修正覆盖率统计',
      current: '多算一集',
      expected: '与已播集数一致',
      acceptance: '测试通过',
      outOfScope: '不改 UI',
      risk: '低',
    },
    model: 'deepseek-chat',
    proxyBaseUrl: 'http://127.0.0.1:4321/v1',
    proxyToken: JOB_TOKEN,
    briefPath: '/job/home/brief.md',
  };
}

test('agent-config：生成 OpenCode V2 配置（代理/模型/权限），不含真实 key', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dev-config-'));
  try {
    const written = await writeAgentConfig(path.join(root, 'config'), configInput());
    const raw = await readFile(written.configPath, 'utf8');
    const config = JSON.parse(raw) as Record<string, any>;

    assert.equal(config.$schema, 'https://opencode.ai/config.json');
    assert.equal(config.model, 'devproxy/deepseek-chat');
    assert.equal(config.default_agent, 'dev-autopilot');
    assert.equal(config.update, 'disable');
    assert.equal(config.providers.devproxy.settings.baseURL, 'http://127.0.0.1:4321/v1');
    assert.deepEqual(config.providers.devproxy.env, ['DEV_AGENT_LLM_KEY']);
    assert.equal(config.providers.devproxy.models['deepseek-chat'].modelID, 'deepseek-chat');
    assert.equal(config.agents['dev-autopilot'].mode, 'primary');

    const permissions = config.agents['dev-autopilot'].permissions as Array<{
      action: string;
      resource: string;
      effect: string;
    }>;
    assert.ok(permissions.some((rule) => rule.action === 'edit' && rule.effect === 'allow'));
    for (const [action, resource] of [
      ['shell', 'git push *'],
      ['shell', 'systemctl *'],
      ['shell', 'gh *'],
      ['shell', 'sudo *'],
      ['webfetch', '*'],
      ['websearch', '*'],
    ]) {
      assert.ok(
        permissions.some(
          (rule) => rule.action === action && rule.resource === resource && rule.effect === 'deny',
        ),
        `缺少 deny ${action} ${resource}`,
      );
    }

    assert.equal(raw.includes(API_KEY), false, '配置不得包含真实 key');
    assert.equal(raw.includes(JOB_TOKEN), false, '配置只写 env 名，不写 job token 值');

    const brief = await readFile(written.briefPath, 'utf8');
    assert.match(brief, /AGENTS\.md/);
    assert.match(brief, /git add -A && git commit/);
    assert.match(brief, /不要 git push/);
    assert.match(brief, /目标/);
    assert.match(brief, /验收标准/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('agent-config：modelKey 归一化与纯函数渲染', () => {
  assert.equal(modelKeyFor('deepseek-chat'), 'deepseek-chat');
  assert.equal(modelKeyFor('vendor/model:beta'), 'vendor-model-beta');
  assert.equal(modelKeyFor('   '), 'default');

  const config = buildDevAgentConfig(configInput());
  assert.equal(
    JSON.stringify(config).includes(API_KEY),
    false,
    'buildDevAgentConfig 不得含真实 key',
  );
  assert.match(renderAgentBrief(configInput()), /开发任务 #7/);
});

/* ---------------------------------------------------------- invocation */

test('agent：opencode argv 使用 run/standalone/auto/json/agent/title 与 /goal', () => {
  const invocation = buildOpencodeInvocation({
    repoDir: '/job/repo',
    configDir: '/job/config',
    job: { id: 7, title: '修复覆盖统计' } as Pick<DevJob, 'id' | 'title'>,
    goal: '修正覆盖率统计',
    briefPath: '/job/home/brief.md',
  });
  assert.equal(invocation.usedGoalCommand, true);
  assert.equal(invocation.args[0], 'run');
  for (const flag of ['--standalone', '--auto', '--format', 'json', '--agent', 'dev-autopilot']) {
    assert.ok(invocation.args.includes(flag), `缺少 ${flag}`);
  }
  assert.equal(invocation.args[invocation.args.indexOf('--format') + 1], 'json');
  assert.equal(invocation.args[invocation.args.indexOf('--title') + 1], 'dev-7');
  assert.match(invocation.message, /^\/goal /);
  assert.match(invocation.message, /\/job\/home\/brief\.md/);
  assert.equal(invocation.args[invocation.args.length - 1], invocation.message);

  const plain = buildOpencodeInvocation({
    repoDir: '/job/repo',
    configDir: '/job/config',
    job: { id: 8, title: 'x' },
    goal: 'y',
    useGoal: false,
  });
  assert.equal(plain.usedGoalCommand, false);
  assert.equal(plain.message.startsWith('/goal '), false);
});

test('agent：objective 超长时截断到 4000 字符以内', () => {
  const invocation = buildOpencodeInvocation({
    repoDir: '/job/repo',
    configDir: '/job/config',
    job: { id: 9, title: '长目标' },
    goal: 'x'.repeat(20_000),
    briefPath: '/job/home/brief.md',
  });
  assert.ok(invocation.objective.length <= AGENT_OBJECTIVE_MAX);
  assert.ok(invocation.message.length <= AGENT_OBJECTIVE_MAX);
});

test('agent：objective 恒定包含策略自检，超长 goal 也不会截掉策略行', () => {
  const short = buildOpencodeInvocation({
    repoDir: '/job/repo',
    configDir: '/job/config',
    job: { id: 7, title: '修复覆盖统计' },
    goal: '修正覆盖率统计',
    briefPath: '/job/home/brief.md',
  });
  assert.match(short.objective, /不删表/);
  assert.match(short.objective, /package\.json/);
  assert.match(short.objective, /测试夹具用占位符/);
  assert.match(short.objective, /带 WHERE 的 DELETE/);
  assert.match(short.objective, /受保护路径/);
  assert.ok(short.objective.endsWith(AGENT_POLICY_LINE));

  const long = buildOpencodeInvocation({
    repoDir: '/job/repo',
    configDir: '/job/config',
    job: { id: 9, title: '长目标' },
    goal: 'x'.repeat(20_000),
    briefPath: '/job/home/brief.md',
  });
  assert.ok(long.objective.length <= AGENT_OBJECTIVE_MAX, String(long.objective.length));
  assert.ok(long.message.length <= AGENT_OBJECTIVE_MAX);
  assert.ok(long.objective.endsWith(AGENT_POLICY_LINE), '策略行必须保留在尾部');
  assert.match(long.objective, /带 WHERE 的 DELETE/);
  assert.equal(long.objective.includes('x'.repeat(20_000)), false);
});

/* -------------------------------------------------------------- fake agent */

const BWRAP = await detectBwrapSupport();
const sandboxSkip = BWRAP.available ? false : `bwrap 不可用：${BWRAP.reason ?? 'unknown'}`;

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

interface AgentFixture {
  root: string;
  jobRoot: string;
  repoDir: string;
  homeDir: string;
  logDir: string;
  briefPath: string;
  scriptPath: string;
}

async function createAgentFixture(script: string): Promise<AgentFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dev-agent-'));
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

/** Fake agent body that appends a line and commits, like a real job must. */
const COMMIT_SCRIPT = [
  'echo "agent change" >> README.md',
  'git add -A',
  'git -c user.name=fake -c user.email=fake@localhost commit -q -m "fake agent commit"',
].join('\n');

function agentDeps(fixture: AgentFixture, overrides: Record<string, unknown> = {}) {
  const state = { proxyClosed: false, spawned: false };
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
    onSpawn: () => {
      state.spawned = true;
    },
    ...overrides,
  };
  return { deps, state };
}

function makeRequest(fixture: AgentFixture, overrides: Partial<DevAgentRequest> = {}): DevAgentRequest {
  return {
    jobId: 7,
    branch: 'auto/7',
    repoDir: fixture.repoDir,
    briefPath: fixture.briefPath,
    logDir: fixture.logDir,
    timeoutMs: 15_000,
    job: makeJob(),
    ...overrides,
  };
}

test('agent：fake opencode 在沙箱内收到 /goal 参数、job token 与 HOME', { skip: sandboxSkip }, async () => {
  const fixture = await createAgentFixture(
    [
      '#!/bin/sh',
      'echo "ARGS:$@"',
      'echo "TOKEN:$DEV_AGENT_LLM_KEY"',
      'echo "HOME:$HOME"',
      'echo "CONFIG:$OPENCODE_CONFIG"',
      'echo "XDG:$XDG_CONFIG_HOME"',
      'echo "CWD:$(pwd)"',
      COMMIT_SCRIPT,
      'echo \'{"sessionID":"ses_fake_1"}\'',
      'exit 0',
      '',
    ].join('\n'),
  );
  try {
    const { deps, state } = agentDeps(fixture);
    const runner = createDevAgentRunner(deps);
    const result = await runner(makeRequest(fixture));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sessionId, 'ses_fake_1');
    assert.equal(result.mode, 'prompt');
    assert.equal(result.goalRecognized, false);
    assert.equal(result.rounds, 1);
    assert.equal(state.proxyClosed, true);
    assert.ok(result.pid);

    const log = await readFile(path.join(fixture.logDir, 'agent.log'), 'utf8');
    assert.match(log, /--standalone/);
    assert.match(log, /--agent dev-autopilot/);
    assert.match(log, /--title dev-7/);
    assert.match(log, /--format json/);
    assert.match(log, /\/goal /);
    assert.match(log, new RegExp(`TOKEN:${JOB_TOKEN}`));
    assert.match(log, new RegExp(`HOME:${fixture.homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(log, /CWD:.*\/job\/repo/);
    assert.equal(log.includes(API_KEY), false, '日志不得出现真实 key');

    // The config must live inside the mounted job home (not an unmounted path).
    const configPath = path.join(fixture.homeDir, '.config', 'opencode', 'opencode.json');
    assert.equal(result.configPath, configPath);
    const config = await readFile(configPath, 'utf8');
    assert.match(config, /127\.0\.0\.1:4321\/v1/);
    assert.equal(config.includes(API_KEY), false);
    assert.equal(config.includes(JOB_TOKEN), false);
    assert.match(
      log,
      new RegExp(`CONFIG:${configPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    );
    assert.match(
      log,
      new RegExp(
        `XDG:${path.join(fixture.homeDir, '.config').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('agent：超时杀进程组并返回 timedOut', { skip: sandboxSkip }, async () => {
  const fixture = await createAgentFixture('#!/bin/sh\nsleep 20\n');
  try {
    const { deps, state } = agentDeps(fixture);
    const runner = createDevAgentRunner(deps);
    const startedAt = Date.now();
    const result = await runner(makeRequest(fixture, { timeoutMs: 1_000 }));
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.error, 'agent_timeout');
    assert.equal(state.proxyClosed, true);
    assert.ok(Date.now() - startedAt < 10_000, '超时必须真正杀掉进程组');
    const log = await readFile(path.join(fixture.logDir, 'agent.log'), 'utf8');
    assert.match(log, /timed_out/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('agent：AbortSignal 取消杀进程组并返回 cancelled', { skip: sandboxSkip }, async () => {
  const fixture = await createAgentFixture('#!/bin/sh\nsleep 20\n');
  try {
    const controller = new AbortController();
    const { deps, state } = agentDeps(fixture, {
      onSpawn: () => {
        setTimeout(() => controller.abort(), 100);
      },
    });
    const runner = createDevAgentRunner(deps);
    const result = await runner(makeRequest(fixture, { signal: controller.signal }));
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.error, 'agent_cancelled');
    assert.equal(state.proxyClosed, true);
    const log = await readFile(path.join(fixture.logDir, 'agent.log'), 'utf8');
    assert.match(log, /cancelled/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('agent：fake opencode 非零退出 → 结构化失败，错误不含真实 key', { skip: sandboxSkip }, async () => {
  const fixture = await createAgentFixture(
    ['#!/bin/sh', `echo "provider key ${API_KEY}" >&2`, 'exit 3', ''].join('\n'),
  );
  try {
    const { deps, state } = agentDeps(fixture);
    const runner = createDevAgentRunner(deps);
    const result = await runner(makeRequest(fixture));
    assert.equal(result.ok, false);
    assert.equal(result.error, 'opencode_exit_3');
    assert.equal(String(result.error).includes(API_KEY), false);
    assert.equal(state.proxyClosed, true);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('agent：沙箱失败时 sandboxReason 带 bwrap 真实原因，而非笼统文案', async () => {
  const fixture = await createAgentFixture('#!/bin/sh\nexit 0\n');
  try {
    const bwrapReason =
      "bwrap: Can't chdir to /tmp/drama-tracker-dev/1/repo: No such file or directory";
    const { deps } = agentDeps(fixture, {
      detectSandbox: async () => ({ available: true, code: null, reason: null }),
      runSandbox: async () => ({
        ok: false,
        exitCode: 1,
        signal: null,
        timedOut: false,
        cancelled: false,
        durationMs: 1,
        logPath: path.join(fixture.logDir, 'agent.log'),
        spawnError: null,
        sandboxUnavailable: true,
        sandboxReason: bwrapReason,
        outputTail: bwrapReason,
      }),
    });
    const result = await createDevAgentRunner(deps)(makeRequest(fixture));
    assert.equal(result.ok, false);
    assert.equal(result.error, 'sandbox_unavailable');
    assert.equal(result.sandboxUnavailable, true);
    assert.equal(result.sandboxReason, bwrapReason);
    assert.equal(result.detail, bwrapReason);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('agent：未配置模型凭据时直接失败，不启动代理/沙箱', async () => {
  let started = false;
  const runner = createDevAgentRunner({
    loadLlmConfig: () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' }),
    startProxy: async () => {
      started = true;
      throw new Error('should not run');
    },
  });
  const result = await runner({
    jobId: 1,
    branch: 'auto/1',
    repoDir: '/nonexistent',
    briefPath: '/nonexistent',
    logDir: '/nonexistent',
    timeoutMs: 1000,
    job: makeJob({ id: 1 }),
  });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /模型凭据未配置/);
  assert.equal(started, false);
});

test('agent：sanitizeAgentError 去除 key/token 与 URL', () => {
  const text = sanitizeAgentError(`failed ${API_KEY} at http://user:pass@host/x`, [API_KEY, JOB_TOKEN]);
  assert.equal(text.includes(API_KEY), false);
  assert.equal(text.includes('http://'), false);
  assert.match(text, /failed/);
});

/* ------------------------------------------------- runner → agent wiring */

test('runner：运行中取消会通过 AbortSignal 中止 agent', async () => {
  const t = await createTestApp({ initialized: true });
  const root = await mkdtemp(path.join(os.tmpdir(), 'dev-runner-cancel-'));
  try {
    updateSettings({ qqDevEnabled: true, qqDevMaxRuntimeMinutes: 60 });
    const jobId = createJob({
      groupOpenId: 'group-dev',
      requesterOpenid: 'owner-1',
      requesterRole: 'owner',
      sourceMessageId: `cancel-${Date.now()}`,
      commandId: null,
      title: '取消测试',
      requestText: '取消我',
      status: 'queued',
    }).job.id;

    let pushes = 0;
    const git: DevGit = {
      async resolveRepoInfo() {
        return { ok: true, info: { root, remoteUrl: '/remote.git' } };
      },
      async cloneJobRepo(options) {
        return { ok: true, jobDir: options.jobDir, branch: `auto/${options.jobId}`, baseSha: 'base', error: null };
      },
      async cloneLocalBranch(options) {
        return { ok: true, dir: options.dir, headSha: 'head', error: null };
      },
      async headSha() {
        return 'head';
      },
      async isClean() {
        return true;
      },
      async diffFiles() {
        return [{ path: 'server/src/services/coverage.ts', status: 'modified' }];
      },
      async diffText() {
        return '+const x = 1;';
      },
      async commitCount() {
        return 1;
      },
      async pushBranch(_cwd, branch) {
        pushes += 1;
        return { ok: true, branch, error: null };
      },
      async fetchOrigin() {
        return { ok: true, error: null };
      },
    };
    const verifyRunner: VerifyCommandRunner = async () => ({
      ok: true,
      code: 0,
      timedOut: false,
      durationMs: 1,
      error: null,
    });

    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let abortResolve: (() => void) | null = null;
    const aborted = new Promise<void>((resolve) => {
      abortResolve = resolve;
    });
    const agentRunner = async (request: DevAgentRequest) => {
      startedResolve?.();
      await new Promise<void>((done) => {
        if (!request.signal) {
          done();
          return;
        }
        request.signal.addEventListener(
          'abort',
          () => {
            done();
            abortResolve?.();
          },
          { once: true },
        );
      });
      return { ok: false, cancelled: true, error: 'agent_cancelled' };
    };

    const promise = runDevJob(jobId, {
      git,
      agentRunner,
      verifyRunner,
      workspaceRoot: () => root,
    });
    await started;
    cancelJob(jobId, 'cancelled_by_owner');
    await Promise.race([
      aborted,
      new Promise<void>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('AbortSignal 未触发')), 5_000);
        timer.unref?.();
      }),
    ]);
    const result = await promise;
    assert.equal(result.status, 'cancelled');
    assert.equal(getJob(jobId)?.status, 'cancelled');
    assert.equal(pushes, 0);
  } finally {
    await t.app.close();
    await rm(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------- repair round */

test('agent：repair 模式跳过 /goal、复用 --session 并带上策略原因', { skip: sandboxSkip }, async () => {
  const fixture = await createAgentFixture(
    [
      '#!/bin/sh',
      'echo "ARGS:$@"',
      COMMIT_SCRIPT,
      'echo \'{"sessionID":"ses_fake_2"}\'',
      'exit 0',
      '',
    ].join('\n'),
  );
  try {
    const { deps, state } = agentDeps(fixture);
    const runner = createDevAgentRunner(deps);
    const result = await runner(
      makeRequest(fixture, {
        repair: { sessionId: 'ses_prev_1', reasons: ['禁止删表/删列/删除数据'] },
      }),
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.mode, 'fallback');
    assert.equal(result.sessionId, 'ses_prev_1');
    assert.equal(state.proxyClosed, true);

    const log = await readFile(path.join(fixture.logDir, 'agent.log'), 'utf8');
    assert.match(log, /--session ses_prev_1/);
    assert.equal(log.includes('/goal '), false, 'repair 轮不得再走 /goal');
    assert.match(log, /策略拒绝：禁止删表\/删列\/删除数据/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
