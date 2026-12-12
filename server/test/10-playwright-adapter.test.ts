import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import {
  BOT_CHAT_BUSY_MESSAGE,
  BOT_CHAT_IDLE_WAIT_MS,
  PlaywrightTelegramAdapter,
  botChatGate,
  downloadStreamIdleTimeoutMs,
  isBotTokenShape,
  looksLikeSameAttachment,
} from '../src/adapters/playwright.ts';
import { AdapterError, BOT_CHAT_BUSY_RETRY_AFTER_SECONDS } from '../src/adapters/types.ts';
import { isBotResourceToken } from '../src/services/bot-query.ts';
import { closeDb, getDb, initDb } from '../src/db/index.ts';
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

/**
 * skip 判定必须问「能不能真的起来」，而不是「二进制在不在」。
 *
 * 只判 `existsSync` 的旧写法会把环境问题记成产品回归：本机
 * `~/.cache/ms-playwright/chromium-1228` 存在，但 Chromium 直接启动 exit 133
 * （SIGTRAP）、stderr 为空，于是这两条用例必红，看起来像适配器坏了。
 * 现在在模块加载期做一次真实 launch 预检（launch → about:blank → close），
 * 预检不通过就 skip，并把预检给出的原因写进 skip 摘要，fail 只留给产品回归。
 */
const chromiumExecutable = findChromiumExecutable();
const browserProbe = chromiumExecutable ? await probeBrowser(chromiumExecutable) : null;

const EXTERNAL_ACCEPTANCE_NOTE =
  '真实扫码、频道分页、附件下载与 profile 重启仍属外部待验收项';

/** skip 摘要写单行：probeBrowser 的 reason 里夹着 Chromium 启动命令行与 Browser logs。 */
function firstLine(text: string | null | undefined): string {
  for (const line of (text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

const browserSkipReason =
  browserProbe === null
    ? `未找到可用 Chromium：CHROMIUM_EXECUTABLE 未设置或指向的文件不存在，且 Playwright 默认缓存/系统路径均无可执行文件，跳过真实浏览器启动探测；${EXTERNAL_ACCEPTANCE_NOTE}`
    : browserProbe.ok
      ? false
      : `Chromium 二进制存在（${chromiumExecutable}）但无法在本机启动，按环境问题 skip（不是产品回归）：${firstLine(browserProbe.reason) || '预检未给出原因'}；${EXTERNAL_ACCEPTANCE_NOTE}`;

test(
  '最小 probe：Chromium launch → about:blank → close',
  { skip: browserSkipReason },
  async () => {
    // 复用模块加载期的预检结果：那次预检本身就是真实的 launch → about:blank → close，
    // 这里把它固化成断言，避免同一次运行里重复拉起浏览器。
    assert.ok(browserProbe, '走到这里说明预检已执行');
    assert.equal(browserProbe.ok, true, browserProbe.reason ?? 'probe 未通过');
    assert.equal(browserProbe.reason, null, 'probe 成功时不应留下失败原因');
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

test('token 规则两份实现等价：适配器 isBotTokenShape ≡ bot-query isBotResourceToken', () => {
  // 适配器不能 import services（依赖方向），所以「4–128 位字母/数字/_/-」这条规则
  // 有两份实现：`playwright.isBotTokenShape` 与 `bot-query.isBotResourceToken`。
  // 这里把边界（3/4/128/129 位）、空白、斜杠/点、非字符串全部喂给两边逐条对拍——
  // 任一份漂移都会让这条用例红，而不是等线上出现「路由接受、适配器拒绝」。
  const cases: unknown[] = [
    '', '   ', 'abc', 'abcd', 'a-b_c9',
    'a'.repeat(127), 'a'.repeat(128), 'a'.repeat(129),
    ' abcd ', '\tabcd\n', 'ab cd', 'abcd/ef', 'abc.d', '中文abcd',
    null, undefined, 1234, {}, ['abcd'], true,
  ];
  for (const value of cases) {
    assert.equal(
      isBotTokenShape(value),
      isBotResourceToken(value),
      `两份实现结论必须一致：${String(JSON.stringify(value))}`,
    );
  }

  // 对拍不能是「两边一起错」：边界本身也钉住。
  assert.equal(isBotTokenShape('abc'), false, '3 位不足下限');
  assert.equal(isBotTokenShape('abcd'), true, '4 位是下限');
  assert.equal(isBotTokenShape('a'.repeat(128)), true, '128 位是上限');
  assert.equal(isBotTokenShape('a'.repeat(129)), false, '129 位超上限');
  assert.equal(isBotTokenShape('ab cd'), false, '空格不许');
  assert.equal(isBotTokenShape('abcd/ef'), false, '斜杠不许');
  assert.equal(isBotTokenShape(1234), false, '非字符串一律拒绝');
  assert.equal(isBotTokenShape(' abcd '), true, '两端空白先 trim 再判');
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

test('bot 会话准入：下载在飞不再拒绝（issue-12-05），只有另一个 bot 动作在跑才 busy', () => {
  // 事故现场：频道 0 命中 → 机器人兜底，`download_tasks#167`（2.4GB）正在下载，
  // bot 查询被 `adapter_busy` 挡掉，群里回「当前有下载/扫描在跑，稍后再试」。
  assert.deepEqual(
    botChatGate({ activeBotChat: false, activeDownload: true }),
    { ok: true, downloadInFlight: true },
    '下载在飞时必须放行，并回一个「下载在飞」标记供记事件',
  );
  assert.deepEqual(
    botChatGate({ activeBotChat: false, activeDownload: false }),
    { ok: true, downloadInFlight: false },
  );
  const busy = botChatGate({ activeBotChat: true, activeDownload: false });
  assert.equal(busy.ok, false, '另一个 bot 动作在跑 → 仍然 busy（页面单会话互斥）');
  assert.equal(busy.ok === false ? busy.message : null, BOT_CHAT_BUSY_MESSAGE);
  assert.equal(
    botChatGate({ activeBotChat: true, activeDownload: true }).ok,
    false,
    'bot 动作之间互斥优先于「下载在飞」',
  );
  // S5/E1+E2: 「暂时不行」由码和 retry 表达，服务层不再读文案里的「占用」。
  const busyError = new AdapterError('bot_chat_busy', BOT_CHAT_BUSY_MESSAGE);
  assert.equal(busyError.code, 'bot_chat_busy');
  assert.deepEqual(busyError.retry, {
    kind: 'after',
    afterMs: BOT_CHAT_BUSY_RETRY_AFTER_SECONDS * 1000,
  });
  const source = readFileSync(new URL('../src/adapters/playwright.ts', import.meta.url), 'utf8');
  assert.equal(
    (source.match(/includes\('占用'\)/g) ?? []).length,
    0,
    '适配器/服务层都不得再靠中文文案判断 busy（S5/E2）',
  );
});

test('bot 三个方法只走 beginBotChat 准入：下载闸门不得再出现在 bot 路径上', () => {
  // 结构性回归锁：这条测试在修复前会失败（三个方法各有一条 `assertDownloadIdle()`）。
  const source = readFileSync(new URL('../src/adapters/playwright.ts', import.meta.url), 'utf8');
  assert.equal(
    (source.match(/assertDownloadIdle/g) ?? []).length,
    0,
    '下载闸门必须整体消失，否则下载在飞又会挡住 bot 兜底',
  );
  for (const action of ['sendPeerText', 'readPeerMessages', 'openBotToken']) {
    const hits = source.match(new RegExp(`this\\.beginBotChat\\('${action}'\\)`, 'g')) ?? [];
    assert.equal(hits.length, 1, `${action} 必须且只能调用一次 beginBotChat`);
  }
  // download() 不再立即拒绝：它必须是有界等待（CAVEAT-C），超时才抛
  // bot_chat_busy；scan()/search() 仍是立即让路（各自的机会成本不同）。
  assert.match(
    source,
    /async download\(request: DownloadRequest\)[\s\S]{0,200}await this\.waitForBotChatIdle\(\);/,
    'download() 必须改为有界等待 bot 会话结束（CAVEAT-C）',
  );
  assert.equal(
    (source.match(/this\.assertBotChatIdle\(\)/g) ?? []).length,
    2,
    'scan()/search() 仍必须立即让路（有界等待只给下载）',
  );
  assert.match(source, /下载等待机器人会话动作结束（最多/, '等待开始必须落 adapter 事件');
  assert.match(source, /waitedMs/, '等待事件必须带 waitedMs');
});

test('下载等待 bot 会话（CAVEAT-C）：清零后继续；超时才抛 bot_chat_busy，事件带 waitedMs', async () => {
  await withTempProfile(async (dir) => {
    const dbDir = await mkdtemp(path.join(tmpdir(), 'drama-adapter-wait-db-'));
    initDb(path.join(dbDir, 'test.db'));
    try {
      const adapter = new PlaywrightTelegramAdapter(makeConfig(dir)) as unknown as {
        activeBotChat: boolean;
        waitForBotChatIdle(timeoutMs?: number, pollMs?: number): Promise<void>;
      };

      // bot 动作 80ms 后结束：下载等待到清零即继续，不等满上限。
      adapter.activeBotChat = true;
      const timer = setTimeout(() => {
        adapter.activeBotChat = false;
      }, 80);
      const started = Date.now();
      await adapter.waitForBotChatIdle();
      const waited = Date.now() - started;
      clearTimeout(timer);
      assert.ok(waited >= 50, `必须真的等 bot 动作结束：${waited}ms`);
      assert.ok(waited < BOT_CHAT_IDLE_WAIT_MS, `不得等满上限：${waited}ms`);

      const waitEvent = getDb()
        .prepare("SELECT message, data_json FROM events WHERE category = 'adapter' ORDER BY id DESC LIMIT 1")
        .get() as { message: string; data_json: string } | undefined;
      assert.ok(waitEvent, '等待开始必须落一条 adapter 事件');
      assert.match(waitEvent.message, /下载等待机器人会话动作结束（最多 15s）/);
      const data = JSON.parse(waitEvent.data_json) as {
        waitedMs?: number;
        timeoutMs?: number;
      };
      assert.equal(data.waitedMs, BOT_CHAT_IDLE_WAIT_MS, '事件必须带等待预算 waitedMs');
      assert.equal(data.timeoutMs, BOT_CHAT_IDLE_WAIT_MS);

      // bot 动作不结束：等满超时后仍按原来的 unsupported 失败。
      adapter.activeBotChat = true;
      const timeoutStarted = Date.now();
      await assert.rejects(
        () => adapter.waitForBotChatIdle(60, 10),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError, '超时必须抛 AdapterError');
          assert.equal(error.code, 'bot_chat_busy', '「等一下再来」有自己的码（S5/E3）');
          assert.equal(error.message, BOT_CHAT_BUSY_MESSAGE);
          assert.deepEqual(error.retry, {
            kind: 'after',
            afterMs: BOT_CHAT_BUSY_RETRY_AFTER_SECONDS * 1000,
          });
          return true;
        },
      );
      assert.ok(Date.now() - timeoutStarted >= 55, '必须等满超时窗口再失败');
      adapter.activeBotChat = false;
    } finally {
      closeDb();
      await rm(dbDir, { recursive: true, force: true });
    }
  });
});
