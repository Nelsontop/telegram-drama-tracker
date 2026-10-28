import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import {
  PlaywrightTelegramAdapter,
  downloadStreamIdleTimeoutMs,
  looksLikeSameAttachment,
} from '../src/adapters/playwright.ts';
import { AdapterError } from '../src/adapters/types.ts';
import {
  PROFILE_LOCK_FILE,
  acquireProfileLock,
  findChromiumExecutable,
  probeBrowser,
  profileLockPath,
  readProfileLock,
  releaseProfileLock,
} from '../src/adapters/playwright/browser.ts';

/**
 * These tests cover only what is verifiable on a machine without a real
 * Telegram account: Chromium discovery, the fail-closed connect path, the
 * single-writer profile lock, and (when a Chromium binary exists) a minimal
 * launch → about:blank → close probe.
 *
 * Real QR authorization, real channel pagination, real attachment download,
 * profile-restart persistence and Linux container/ARM64 behavior are external
 * acceptance items and remain "待验收"; they are NOT asserted here.
 */

async function withTempProfile<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-telegram-profile-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeConfig(dataDir: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    downloadsDir: path.join(dataDir, 'downloads'),
    mediaDir: path.join(dataDir, 'media'),
    adapterMode: 'playwright',
    staticDir: path.join(dataDir, 'static'),
    sessionSecret: 'test-session-secret-not-used',
    allowTestRoutes: false,
    workerEnabled: false,
    workerIntervalMs: 1000,
    logLevel: 'silent',
  };
}

function lockJson(pid: number, host: string): string {
  return `${JSON.stringify(
    { pid, host, startedAt: new Date().toISOString(), adapter: 'test' },
    null,
    2,
  )}\n`;
}

test('findChromiumExecutable 只返回真实存在的可执行文件', () => {
  const found = findChromiumExecutable();
  if (found !== null) {
    assert.equal(existsSync(found), true, `发现路径必须真实存在：${found}`);
  }

  const missingPath = path.join(tmpdir(), 'definitely-missing-chromium-for-test.exe');
  const missing = findChromiumExecutable({ CHROMIUM_EXECUTABLE: missingPath });
  assert.notEqual(missing, missingPath);
  if (missing !== null) assert.equal(existsSync(missing), true);
});

test('profile 锁互斥：活跃锁会阻止第二个写入者', async () => {
  await withTempProfile(async (dir) => {
    const first = await acquireProfileLock(dir);
    try {
      assert.equal((await readProfileLock(dir))?.pid, process.pid);
      await assert.rejects(
        () => acquireProfileLock(dir),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError, '第二个写入者必须收到 AdapterError');
          assert.ok(
            error.code === 'unsupported' || error.code === 'network',
            `错误码应为 unsupported/network，实际 ${error.code}`,
          );
          assert.match(error.message, /活跃写入者|拒绝|profile/);
          return true;
        },
      );
    } finally {
      await releaseProfileLock(first);
    }

    // After a clean release the next writer is allowed.
    const second = await acquireProfileLock(dir);
    await releaseProfileLock(second);
    assert.equal(await readProfileLock(dir), null);
    assert.equal(existsSync(profileLockPath(dir)), false);
  });
});

test('profile 锁：已退出进程留下的陈旧锁会被接管', async () => {
  await withTempProfile(async (dir) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(child, 'exit');
    assert.ok(child.pid, '子进程必须有 pid');
    await writeFile(profileLockPath(dir), lockJson(child.pid!, hostname()), 'utf8');

    const lock = await acquireProfileLock(dir);
    try {
      assert.equal(lock.pid, process.pid);
      assert.equal((await readProfileLock(dir))?.pid, process.pid);
    } finally {
      await releaseProfileLock(lock);
    }
  });
});

test('profile 锁：来自其它主机的锁保守拒绝', async () => {
  await withTempProfile(async (dir) => {
    await writeFile(profileLockPath(dir), lockJson(process.pid, 'other-container-host'), 'utf8');
    await assert.rejects(
      () => acquireProfileLock(dir),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'unsupported');
        assert.match(error.message, /活跃写入者|profile/);
        return true;
      },
    );
  });
});

test('profile 锁：损坏的锁文件拒绝启动并给出中文原因', async () => {
  await withTempProfile(async (dir) => {
    await writeFile(profileLockPath(dir), 'not-json', 'utf8');
    await assert.rejects(
      () => acquireProfileLock(dir),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'unsupported');
        assert.match(error.message, /无法解析|profile/);
        return true;
      },
    );
  });
});

test('未找到 Chromium 时 connect 失败关闭（不伪装成功、不回退引擎）', async () => {
  await withTempProfile(async (dir) => {
    const previous = process.env.CHROMIUM_EXECUTABLE;
    process.env.CHROMIUM_EXECUTABLE = path.join(
      tmpdir(),
      'missing-chromium-executable-for-adapter-test',
    );
    const adapter = new PlaywrightTelegramAdapter(makeConfig(dir));
    try {
      await assert.rejects(
        () => adapter.connect(),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError, '必须抛出 AdapterError');
          assert.equal(error.code, 'unsupported');
          assert.match(error.message, /Chromium/);
          return true;
        },
      );
      const status = await adapter.status();
      assert.equal(status.state, 'error');
      assert.equal(status.lastError?.includes('Chromium'), true);
      assert.equal(status.buildFingerprint, null);
    } finally {
      if (previous === undefined) delete process.env.CHROMIUM_EXECUTABLE;
      else process.env.CHROMIUM_EXECUTABLE = previous;
      await adapter.shutdown();
    }
  });
});

const chromiumExecutable = findChromiumExecutable();
const browserSkipReason = chromiumExecutable
  ? false
  : '未找到可用 Chromium：CHROMIUM_EXECUTABLE 未设置且 Playwright 默认缓存/系统路径均不存在，跳过真实浏览器启动探测；真实扫码、频道分页、下载与 profile 重启仍属外部待验收项';

test(
  '最小 probe：Chromium launch → about:blank → close',
  { skip: browserSkipReason },
  async () => {
    assert.ok(chromiumExecutable);
    const result = await probeBrowser(chromiumExecutable);
    assert.equal(result.ok, true, result.reason ?? 'probe 未通过');
  },
);

test(
  '适配器 probe 在未连接时完成可执行文件启动探测，status 保持 disconnected',
  { skip: browserSkipReason },
  async () => {
    await withTempProfile(async (dir) => {
      const adapter = new PlaywrightTelegramAdapter(makeConfig(dir));
      try {
        const result = await adapter.probe();
        assert.equal(result.ok, true, result.reason ?? 'probe 未通过');
        assert.match(result.reason ?? '', /about:blank|尚未连接/);
        const status = await adapter.status();
        assert.equal(status.state, 'disconnected');
        assert.equal(status.mode, 'playwright');
      } finally {
        await adapter.shutdown();
      }
    });
  },
);

test('PROFILE_LOCK_FILE 名称稳定，避免与 Chromium profile 文件冲突', () => {
  assert.equal(PROFILE_LOCK_FILE, '.adapter-profile.lock');
});

/* --------------------- task-14: 附件引用刷新 + 下载流无响应超时 --------------------- */

test('附件引用刷新：key 变化但文件名/大小一致→视为同一附件；否则不匹配', () => {
  // 手工重试事故场景：同一个 2.85GB 文件页面返回了新的 document id。
  assert.equal(
    looksLikeSameAttachment(
      { fileName: '空枪.国语音轨.4K.mp4', sizeBytes: 2_856_000_000 },
      { fileName: '空枪.国语音轨.4K.mp4', totalBytes: 2_856_000_000 },
    ),
    true,
    '文件名与大小都一致 → 同一附件的新引用',
  );
  assert.equal(
    looksLikeSameAttachment(
      { fileName: 'a.mp4', sizeBytes: 100 },
      { fileName: 'b.mp4', totalBytes: 100 },
    ),
    true,
    '大小一致即可认为同一附件（页面可能同时改了文件名）',
  );
  assert.equal(
    looksLikeSameAttachment(
      { fileName: 'a.mp4', sizeBytes: 100 },
      { fileName: 'b.mp4', totalBytes: 200 },
    ),
    false,
    '文件名与大小都不同 → 真正的附件不可用',
  );
  assert.equal(looksLikeSameAttachment(null, { fileName: 'a.mp4', totalBytes: 100 }), false);
  assert.equal(looksLikeSameAttachment({ fileName: '', sizeBytes: null }, {}), false);
});

test('下载流无响应阈值默认 60s，env 可配并夹取到 15s–300s', () => {
  const previous = process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS;
  try {
    delete process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS;
    assert.equal(downloadStreamIdleTimeoutMs(), 60_000, '默认应从 15s 提升到 60s');
    process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS = '30000';
    assert.equal(downloadStreamIdleTimeoutMs(), 30_000);
    process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS = '1000';
    assert.equal(downloadStreamIdleTimeoutMs(), 15_000, '低于下限夹取到 15s');
    process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS = '999999';
    assert.equal(downloadStreamIdleTimeoutMs(), 300_000, '高于上限夹取到 300s');
    process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS = 'abc';
    assert.equal(downloadStreamIdleTimeoutMs(), 60_000, '非法值回退默认');
  } finally {
    if (previous === undefined) delete process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS;
    else process.env.DOWNLOAD_STREAM_IDLE_TIMEOUT_MS = previous;
  }
});
