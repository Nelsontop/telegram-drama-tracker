import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { PlaywrightTelegramAdapter } from '../src/adapters/playwright.ts';
import { classifyFailure } from '../src/adapters/playwright/failure.ts';
import {
  AdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
  type WebAdapter,
} from '../src/adapters/types.ts';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { setAdapterForTests } from '../src/runtime.ts';
import {
  resetTelegramSessionRevocation,
  toTelegramAppError,
} from '../src/services/telegram.ts';
import { restoreTelegramSessionOnStartup } from '../src/services/telegram-restore.ts';
import { createTestApp } from '../src/testing/harness.ts';

/**
 * launch 阶段失败的独立语义（2026-12-05 线上故障回归）。
 *
 * 故障形态：`CHROMIUM_EXECUTABLE` 指向的 full Chrome for Testing 149 在本机启动即
 * SIGTRAP（exit 133、stderr 全空）；Playwright 只抛
 * `Target page, context or browser has been closed`，旧逻辑按运行期的
 * `Target page...closed` 分支归成 `network`，用户被文案引去查代理。
 *
 * 这里只覆盖不依赖真实登录的部分：launch 分类纯函数、HTTP 映射、运行期回归，
 * 以及启动恢复对确定性失败不重试。真实 Chromium 二进制能否运行属于线上实测项，
 * 不在断言范围（真实复现走 /tmp 脚本，见本次改动回报）。
 */

/** 线上原始错误原文（含渲染进程退出证据）。 */
const SIGTRAP_ERROR = new Error(
  'browserType.launchPersistentContext: Target page, context or browser has been closed\n' +
    '<process did exit: exitCode=null, signal=SIGTRAP>',
);

test('classifyFailure(launch)：自检失败时归 browser_launch_failed，保留 SIGTRAP 证据且不泄露绝对路径', () => {
  const error = classifyFailure(SIGTRAP_ERROR, {
    phase: 'launch',
    surface: 'driver',
    probe: { ok: false, reason: '启动 Chromium 失败：/home/x/chrome' },
  });

  assert.equal(error.code, 'browser_launch_failed');
  assert.ok(error instanceof AdapterError);
  assert.match(error.message, /SIGTRAP/, '二进制崩溃证据不能被截断或清洗掉');
  assert.match(error.message, /exitCode=null/, '退出码片段要保留');
  assert.match(error.message, /自检失败/);
  assert.match(error.message, /chrome/, 'basename 仍然可见，便于定位是哪个构建');
  assert.equal(
    error.message.includes('/home/x/chrome'),
    false,
    '响应/事件文案里不得出现可执行文件的绝对路径',
  );
  assert.equal(/\/home\//.test(error.message), false);
  assert.match(error.message, /browserType\.launchPersistentContext/);
});

test('classifyFailure(launch)：自检可通过时仍归 browser_launch_failed，指向 profile/启动参数', () => {
  const error = classifyFailure(SIGTRAP_ERROR, {
    phase: 'launch',
    surface: 'driver',
    probe: { ok: true, reason: null },
  });

  assert.equal(error.code, 'browser_launch_failed');
  assert.match(error.message, /自检可通过/);
  assert.equal(error.message.includes('自检失败'), false, '自检通过时不能写成自检失败');
  assert.match(error.message, /profile/);
});

test('classifyFailure(launch)：自检本身异常（probe=null）不抛异常且归类不变', () => {
  const error = classifyFailure(SIGTRAP_ERROR, {
    phase: 'launch',
    surface: 'driver',
    probe: null,
  });

  assert.equal(error.code, 'browser_launch_failed');
  assert.match(error.message, /自检可通过|自检失败/);
});

test('toTelegramAppError：browser_launch_failed → 503，文案指向 CHROMIUM_EXECUTABLE 而不是网络', () => {
  const appError = toTelegramAppError(
    classifyFailure(SIGTRAP_ERROR, {
      phase: 'launch',
      surface: 'driver',
      probe: { ok: false, reason: '启动 Chromium 失败：/home/x/chrome' },
    }),
  );

  assert.equal(appError.statusCode, 503);
  assert.equal(appError.code, 'browser_launch_failed');
  assert.match(appError.message, /CHROMIUM_EXECUTABLE/);
  assert.match(appError.message, /不是网络问题/);
  assert.equal(appError.message.includes('/home/x/chrome'), false, '不得出现 profile/可执行文件绝对路径');
  assert.equal(/browser-profile/.test(appError.message), false, '不得出现 profile 目录名');
});

test('回归：连接之后的 Target closed 仍是 network（运行期语义没被改坏）', () => {
  const scanError = classifyFailure(
    new Error('Target page, context or browser has been closed'),
    { phase: 'scan', surface: 'driver' },
  );
  assert.equal(scanError.code, 'network');

  // launch 之外的既有分支同样保持原样。
  assert.equal(
    classifyFailure(new Error('spawn /x/chrome ENOENT'), { phase: 'connect', surface: 'driver' })
      .code,
    'unsupported',
  );
  assert.equal(
    classifyFailure(new Error('ProcessSingleton: cannot open user data directory'), {
      phase: 'connect',
      surface: 'driver',
    }).code,
    'unsupported',
  );
});

/* -------------------------------------------------- doConnect launch 边界 */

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

test('doConnect：可执行文件存在但无法执行时，launch 失败归 browser_launch_failed（不再冒充网络）', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'drama-launch-fail-'));
  const fakeExecutable = path.join(dataDir, 'not-a-real-chromium');
  const previous = process.env.CHROMIUM_EXECUTABLE;
  try {
    // 文件存在（能通过 findChromiumExecutable 的存在性检查）但不是可执行 ELF：
    // 正是线上「二进制在本机起不来」的最小等价物。
    await writeFile(fakeExecutable, 'not an executable\n', 'utf8');
    process.env.CHROMIUM_EXECUTABLE = fakeExecutable;

    const adapter = new PlaywrightTelegramAdapter(makeConfig(dataDir));
    try {
      await assert.rejects(
        () => adapter.connect(),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError, '必须抛出 AdapterError');
          assert.equal(error.code, 'browser_launch_failed', `实际错误码：${error.code}`);
          assert.equal(error.message.includes(dataDir), false, '文案不得带绝对路径');
          assert.match(error.message, /not-a-real-chromium|自检/);
          return true;
        },
      );
      const status = await adapter.status();
      assert.equal(status.state, 'error');
      assert.equal(status.lastError?.includes(dataDir), false, 'lastError 不得带绝对路径');
      assert.equal(
        status.lastError?.includes('Target page, context or browser has been closed') ||
          status.lastError?.includes('自检') ||
          false,
        true,
        `lastError 应有 launch 阶段证据：${status.lastError}`,
      );
    } finally {
      await adapter.shutdown();
    }
  } finally {
    if (previous === undefined) delete process.env.CHROMIUM_EXECUTABLE;
    else process.env.CHROMIUM_EXECUTABLE = previous;
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- startup restore behaviour */

function telegramStatus(state: TelegramConnectionState): TelegramStatus {
  return {
    state,
    mode: 'playwright',
    accountLabel: null,
    accountId: null,
    lastError: null,
    lastStateAt: nowIso(),
    buildFingerprint: null,
  };
}

interface LaunchFailureAdapter extends WebAdapter {
  connectCalls: number;
}

function createLaunchFailureAdapter(): LaunchFailureAdapter {
  const unused = (): never => {
    throw new Error('not used');
  };
  const adapter: LaunchFailureAdapter = {
    mode: 'playwright',
    connectCalls: 0,
    async connect() {
      adapter.connectCalls += 1;
      throw new AdapterError('browser_launch_failed', '模拟：Chromium 启动自检失败');
    },
    async status() {
      return telegramStatus('error');
    },
    async disconnect() {
      return unused();
    },
    async getQr() {
      return unused();
    },
    async submitPassword() {
      return unused();
    },
    async listChannels() {
      return unused();
    },
    async resolveChannel() {
      return unused();
    },
    async scan() {
      return unused();
    },
    async search() {
      return unused();
    },
    async download() {
      return unused();
    },
    async probe() {
      return unused();
    },
    async shutdown() {
      unused();
    },
  };
  return adapter;
}

/** 重启前已授权的 profile（与 12 号用例同一写法）。 */
function seedAuthorizedProfile(): void {
  const now = nowIso();
  run(
    `INSERT INTO telegram_profile
       (id, profile_dir, state, account_label, account_id, build_fingerprint, last_error, last_state_at, connected_at)
     VALUES (1, 'browser-profile', 'disconnected', NULL, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       state = 'disconnected',
       connected_at = excluded.connected_at,
       last_state_at = excluded.last_state_at`,
    now,
    now,
  );
}

test('启动恢复：browser_launch_failed 不重试（只 connect 1 次）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    const adapter = createLaunchFailureAdapter();
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ attempts: 4, delaysMs: [0, 0, 0] });

    assert.equal(result.restored, false);
    assert.match(String(result.reason), /browser_launch_failed/);
    assert.equal(
      adapter.connectCalls,
      1,
      '确定性 launch 失败不得按 4 次退避重试（只会在日志里刷假失败）',
    );
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});
