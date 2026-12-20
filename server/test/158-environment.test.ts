/**
 * 环境向导（environment wizard）后端契约（artifacts/environment-wizard/contract.md §1/§2/§4）：
 *  - 匿名 GET/POST 环境接口 → 401；
 *  - 管理员 GET /api/environment 返回完整 EnvironmentStatus（宿主 Node 25 时 node.ok=false）；
 *  - POST /api/environment/install：无效 tool → 400；显式无效 CHROMIUM_EXECUTABLE → 409 且不启动安装；
 *  - loadConfig 适配器选择：override → env → auto（Chromium 可用才选 playwright）。
 *
 * CHROMIUM_EXECUTABLE 在本文件里始终指向一个不存在的路径，任何检测都不会真的启动浏览器，
 * 也不会触发安装任务。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import type { EnvironmentStatus } from '../src/services/environment.ts';
import { createTestApp } from '../src/testing/harness.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';

const ORIGINAL_CHROMIUM = process.env.CHROMIUM_EXECUTABLE;
const ORIGINAL_ADAPTER = process.env.TELEGRAM_ADAPTER;
const INVALID_CHROMIUM = path.join(tmpdir(), `drama-env-test-missing-chromium-${process.pid}`);

function setEnv(name: 'CHROMIUM_EXECUTABLE' | 'TELEGRAM_ADAPTER', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

before(() => {
  assert.equal(existsSync(INVALID_CHROMIUM), false, '测试用的“缺失”Chromium 路径不应存在');
  process.env.CHROMIUM_EXECUTABLE = INVALID_CHROMIUM;
});

after(() => {
  setEnv('CHROMIUM_EXECUTABLE', ORIGINAL_CHROMIUM);
  setEnv('TELEGRAM_ADAPTER', ORIGINAL_ADAPTER);
});

test('158：匿名访问环境接口返回 401', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const read = await t.client.get('/api/environment');
    assert.equal(read.status, 401, JSON.stringify(read.body));
    assert.equal(read.error?.code, 'unauthorized');

    const install = await t.client.post('/api/environment/install', { tool: 'chromium' });
    assert.equal(install.status, 401, JSON.stringify(install.body));
    assert.equal(install.error?.code, 'unauthorized');
  } finally {
    await t.close();
  }
});

test('158：管理员 GET /api/environment 返回完整状态，适配器 source 为 override', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal((await t.client.login(ADMIN, PASSWORD)).status, 200);
    const response = await t.client.get('/api/environment');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as EnvironmentStatus;

    assert.deepEqual(
      Object.keys(body).sort(),
      [
        'adapter',
        'checkedAt',
        'chromium',
        'ffmpeg',
        'ffprobe',
        'guide',
        'issues',
        'jobs',
        'node',
        'platform',
        'proxy',
        'ready',
        'storage',
        'telegram',
      ].sort(),
    );
    assert.equal(typeof body.checkedAt, 'string');
    assert.ok(Number.isFinite(Date.parse(body.checkedAt)), 'checkedAt 应为 ISO 时间');

    const hostMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);
    assert.deepEqual(body.node, {
      version: process.version,
      required: '>=24 <25',
      ok: hostMajor === 24,
    });
    assert.deepEqual(body.platform, { os: process.platform, arch: process.arch });

    assert.deepEqual(Object.keys(body.adapter).sort(), [
      'chromiumRequired',
      'mode',
      'restartRequired',
      'source',
    ]);
    assert.equal(body.adapter.mode, 'mock');
    assert.equal(body.adapter.source, 'override');
    assert.equal(body.adapter.chromiumRequired, false);
    assert.equal(body.adapter.restartRequired, false);

    assert.deepEqual(Object.keys(body.chromium).sort(), [
      'executable',
      'found',
      'installHint',
      'installable',
      'reason',
      'usable',
    ]);
    assert.equal(body.chromium.found, false);
    assert.equal(body.chromium.usable, false);
    assert.equal(body.chromium.executable, null);
    assert.match(String(body.chromium.reason), /CHROMIUM_EXECUTABLE/);
    assert.equal(typeof body.chromium.installable, 'boolean');
    assert.equal(typeof body.chromium.installHint, 'string');

    assert.deepEqual(Object.keys(body.ffmpeg).sort(), [
      'executable',
      'found',
      'installHint',
      'installable',
      'reason',
      'version',
    ]);
    assert.deepEqual(Object.keys(body.ffprobe).sort(), ['executable', 'found', 'reason', 'version']);
    assert.equal(typeof body.ffmpeg.found, 'boolean');
    assert.equal(typeof body.ffmpeg.installable, 'boolean');
    assert.equal(typeof body.ffmpeg.installHint, 'string');
    assert.equal(typeof body.ffprobe.found, 'boolean');

    for (const key of ['downloads', 'media'] as const) {
      const diagnosis = body.storage[key];
      assert.equal(typeof diagnosis.ok, 'boolean');
      assert.equal(typeof diagnosis.path, 'string');
    }
    assert.ok(body.proxy === null || typeof body.proxy === 'string');
    assert.equal(typeof body.telegram.state, 'string');
    assert.ok(body.telegram.lastError === null || typeof body.telegram.lastError === 'string');
    assert.deepEqual(body.guide, { connected: false, sources: 0, dramas: 0 });
    assert.deepEqual(body.jobs, []);

    assert.ok(Array.isArray(body.issues));
    for (const issue of body.issues) {
      assert.equal(typeof issue.id, 'string');
      assert.ok(['blocking', 'recommended', 'optional'].includes(issue.severity));
      assert.equal(typeof issue.title, 'string');
      assert.equal(typeof issue.detail, 'string');
      assert.ok(
        issue.action === null ||
          ['install-chromium', 'install-ffmpeg', 'recheck', 'settings', 'sources', 'library'].includes(
            issue.action,
          ),
      );
    }
    if (hostMajor !== 24) {
      assert.ok(
        body.issues.some((issue) => issue.id === 'node' && issue.severity === 'blocking'),
        'Node 版本不匹配时应报 blocking 问题',
      );
    }

    const chromiumIssue = body.issues.find((issue) => issue.id === 'chromium');
    assert.ok(chromiumIssue, 'Chromium 不可用时应出现在 issues');
    assert.equal(chromiumIssue.severity, 'optional', 'override(mock) 下 Chromium 不是必需项');
    if (body.chromium.installable) assert.equal(chromiumIssue.action, 'install-chromium');

    const expectedReady =
      body.node.ok &&
      body.storage.downloads.ok &&
      body.storage.media.ok &&
      (!body.adapter.chromiumRequired || body.chromium.usable) &&
      !body.adapter.restartRequired;
    assert.equal(body.ready, expectedReady);

    const refreshed = await t.client.get('/api/environment?refresh=1');
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal((refreshed.body as EnvironmentStatus).chromium.found, false);
  } finally {
    await t.close();
  }
});

test('158：POST /api/environment/install 无效 tool → 400，显式无效 CHROMIUM_EXECUTABLE → 409', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal((await t.client.login(ADMIN, PASSWORD)).status, 200);

    for (const body of [{ tool: 'nope' }, {}, { tool: 123 }]) {
      const result = await t.client.post('/api/environment/install', body);
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.equal(result.error?.code, 'bad_request');
    }

    const blocked = await t.client.post('/api/environment/install', { tool: 'chromium' });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.error?.code, 'conflict');
    assert.match(blocked.error?.message ?? '', /CHROMIUM_EXECUTABLE/);

    // 没有任务被创建：非法请求和显式环境变量冲突都在启动安装前被拦下。
    const after = await t.client.get('/api/environment');
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.deepEqual((after.body as EnvironmentStatus).jobs, []);
  } finally {
    await t.close();
  }
});

test('158：loadConfig 按 override → env → auto(Chromium) 选择适配器', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drama-env-config-'));
  const missing = path.join(dir, 'missing-chromium');
  const dummy = path.join(dir, 'dummy-chromium');
  writeFileSync(dummy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const previousAdapter = process.env.TELEGRAM_ADAPTER;
  const previousChromium = process.env.CHROMIUM_EXECUTABLE;
  try {
    delete process.env.TELEGRAM_ADAPTER;
    process.env.CHROMIUM_EXECUTABLE = missing;
    const autoMock = loadConfig({ dataDir: dir });
    assert.equal(autoMock.adapterMode, 'mock');
    assert.equal(autoMock.adapterModeSource, 'auto');

    process.env.CHROMIUM_EXECUTABLE = dummy;
    const autoPlaywright = loadConfig({ dataDir: dir });
    assert.equal(autoPlaywright.adapterMode, 'playwright');
    assert.equal(autoPlaywright.adapterModeSource, 'auto');

    process.env.TELEGRAM_ADAPTER = 'mock';
    const envMock = loadConfig({ dataDir: dir });
    assert.equal(envMock.adapterMode, 'mock');
    assert.equal(envMock.adapterModeSource, 'env');

    const overridden = loadConfig({ dataDir: dir, adapterMode: 'mock' });
    assert.equal(overridden.adapterMode, 'mock');
    assert.equal(overridden.adapterModeSource, 'override');

    // 显式 playwright 找不到浏览器时维持 playwright（失败关闭，不回退 mock）。
    process.env.CHROMIUM_EXECUTABLE = missing;
    process.env.TELEGRAM_ADAPTER = 'playwright';
    const explicitPlaywright = loadConfig({ dataDir: dir });
    assert.equal(explicitPlaywright.adapterMode, 'playwright');
    assert.equal(explicitPlaywright.adapterModeSource, 'env');

    process.env.TELEGRAM_ADAPTER = 'unknown-mode';
    process.env.CHROMIUM_EXECUTABLE = dummy;
    const unknownEnv = loadConfig({ dataDir: dir });
    assert.equal(unknownEnv.adapterMode, 'playwright');
    assert.equal(unknownEnv.adapterModeSource, 'auto');
  } finally {
    setEnv('TELEGRAM_ADAPTER', previousAdapter);
    setEnv('CHROMIUM_EXECUTABLE', previousChromium);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('158：未初始化匿名 GET /api/setup/environment 返回 200 完整环境状态', async () => {
  const t = await createTestApp();
  try {
    const response = await t.client.get('/api/setup/environment');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as EnvironmentStatus;
    assert.equal(typeof body.checkedAt, 'string');
    assert.equal(typeof body.node.version, 'string');
    assert.equal(body.node.required, '>=24 <25');
    assert.equal(typeof body.node.ok, 'boolean');
    assert.equal(typeof body.platform.os, 'string');
    assert.equal(body.adapter.mode, 'mock');
    assert.equal(body.adapter.source, 'override');
    assert.equal(body.chromium.found, false);
    assert.equal(body.chromium.usable, false);
    assert.equal(body.chromium.executable, null);
    assert.match(String(body.chromium.reason), /CHROMIUM_EXECUTABLE/);
    assert.ok(Array.isArray(body.jobs));
    assert.ok(Array.isArray(body.issues));
    assert.deepEqual(body.guide, { connected: false, sources: 0, dramas: 0 });

    const refreshed = await t.client.get('/api/setup/environment?refresh=1');
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal((refreshed.body as EnvironmentStatus).chromium.found, false);
    const refreshedTrue = await t.client.get('/api/setup/environment?refresh=true');
    assert.equal(refreshedTrue.status, 200, JSON.stringify(refreshedTrue.body));
  } finally {
    await t.close();
  }
});

test('158：未初始化匿名 POST /api/setup/environment/install 无效 tool → 400', async () => {
  const t = await createTestApp();
  try {
    for (const payload of [{ tool: 'nope' }, {}, { tool: 123 }]) {
      const result = await t.client.post('/api/setup/environment/install', payload);
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.equal(result.error?.code, 'bad_request');
    }

    const status = await t.client.get('/api/setup/environment');
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.deepEqual((status.body as EnvironmentStatus).jobs, []);
  } finally {
    await t.close();
  }
});

test('158：未初始化匿名 POST chromium + 显式无效 CHROMIUM_EXECUTABLE → 409 且不创建任务', async () => {
  const t = await createTestApp();
  try {
    const blocked = await t.client.post('/api/setup/environment/install', { tool: 'chromium' });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.error?.code, 'conflict');
    assert.match(blocked.error?.message ?? '', /CHROMIUM_EXECUTABLE/);

    const status = await t.client.get('/api/setup/environment');
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.deepEqual((status.body as EnvironmentStatus).jobs, []);
  } finally {
    await t.close();
  }
});

test('158：初始化后 GET/POST /api/setup/environment 均 409', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const read = await t.client.get('/api/setup/environment');
    assert.equal(read.status, 409, JSON.stringify(read.body));
    assert.equal(read.error?.code, 'conflict');
    assert.match(read.error?.message ?? '', /系统已完成初始化/);

    for (const payload of [{ tool: 'chromium' }, { tool: 'nope' }]) {
      const install = await t.client.post('/api/setup/environment/install', payload);
      assert.equal(install.status, 409, JSON.stringify(install.body));
      assert.equal(install.error?.code, 'conflict');
      assert.match(install.error?.message ?? '', /系统已完成初始化/);
    }

    const refreshed = await t.client.get('/api/setup/environment?refresh=1');
    assert.equal(refreshed.status, 409, JSON.stringify(refreshed.body));
  } finally {
    await t.close();
  }
});

test('158：无管理员时 /api/environment 仍 401，初始化并登录后仍是 200', async () => {
  const t = await createTestApp();
  try {
    const anonymous = await t.client.get('/api/environment');
    assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));
    assert.equal(anonymous.error?.code, 'unauthorized');
    const anonymousPost = await t.client.post('/api/environment/install', { tool: 'nope' });
    assert.equal(anonymousPost.status, 401, JSON.stringify(anonymousPost.body));
    assert.equal(anonymousPost.error?.code, 'unauthorized');

    const setup = await t.client.setupAdmin(ADMIN, PASSWORD);
    assert.equal(setup.status, 201, JSON.stringify(setup.body));
    assert.equal((await t.client.login(ADMIN, PASSWORD)).status, 200);
    const authorized = await t.client.get('/api/environment');
    assert.equal(authorized.status, 200, JSON.stringify(authorized.body));
    const body = authorized.body as EnvironmentStatus;
    assert.equal(body.adapter.mode, 'mock');
    assert.equal(body.adapter.source, 'override');
    assert.equal(typeof body.node.ok, 'boolean');
  } finally {
    await t.close();
  }
});
