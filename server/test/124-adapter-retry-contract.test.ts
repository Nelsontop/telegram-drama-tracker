/**
 * Slice arch-S5 — 适配器失败的「可重试性」是一等维度。
 *
 * 改造前，「暂时不行，等一下再来」被编码成一句中文：适配器抛
 * `AdapterError('unsupported', …占用…)`，服务层用 `message.includes('占用')`
 * 认出它。同一句话里还挤着两件完全不同的事（发送内容为空、token 格式非法），
 * 于是 `mapBotFallbackError` 把整个 `unsupported` 当成了「忙」——内容为空的
 * 失败也会被排进兜底队列，然后永远重试不到成功。
 *
 * 本文件钉住六条不变量（E1–E6）：
 *
 *  - E1 码 → `retry: now | after(ms) | never` 的映射表（`stale_history` 的
 *    `retryAfterSeconds` 是契约的一部分）；
 *  - E2 服务层不再 `includes('占用')`（源码断言 + 行为断言）；
 *  - E3 三种含义三个码，`unsupported → busy` 分支消失；
 *  - E4 `stale_history` 有真实消费者：`runScan` 用它决定下次扫描时间；
 *  - E5 游标方言（mock 下标 ↔ Telegram mid）不一致时显式失败；
 *  - E6 mock 适配器对等价条件抛等价的码（fault）。
 *
 * Run: node --test --test-concurrency=1 server/test/124-adapter-retry-contract.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AdapterError,
  BOT_CHAT_BUSY_RETRY_AFTER_SECONDS,
  DEFAULT_RETRY_AFTER_SECONDS,
  STALE_HISTORY_RETRY_AFTER_SECONDS,
  adapterRetryDelayMs,
  adapterRetryPolicy,
  type AdapterErrorCode,
  type WebAdapter,
} from '../src/adapters/types.ts';
import { MockTelegramAdapter } from '../src/adapters/mock.ts';
import {
  BOT_CHAT_BUSY_MESSAGE,
  PlaywrightTelegramAdapter,
} from '../src/adapters/playwright.ts';
import { HEAD_RELOAD_COOLDOWN_MS } from '../src/adapters/playwright/head-guard.ts';
import { getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { toBotQueryError } from '../src/services/bot-query.ts';
import { mapBotFallbackError } from '../src/services/qq/bot-fallback.ts';
import { getAdapter, setAdapterForTests } from '../src/runtime.ts';
import { tickScheduler } from '../src/services/scheduler.ts';
import { toTelegramAppError } from '../src/services/telegram.ts';
import {
  CURSOR_DIALECT_NAMESPACE,
  CursorDialectMismatchError,
  cursorDialectFor,
  cursorDialectOf,
  formatCursorValue,
  parseCursorValue,
  planScan,
  recordScan,
  resetCursorDialectsForTests,
  type CursorState,
} from '../src/services/scan-plan.ts';
import {
  resetScanRetryWindowsForTests,
  runScan,
  scanRetryWindowUntil,
} from '../src/services/scan-run.ts';
import { createTestApp, seedSubscription, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ helpers */

const CHANNEL_KEY = 'retry-contract-channel';

function sourceOf(file: string): string {
  return readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
}

const NEVER_SCANNED: CursorState = {
  exists: false,
  backfillDone: false,
  backfillPages: 0,
  catchUpRemaining: null,
  latestCursor: null,
  backfillCursor: null,
};

function scannedCursors(latestCursor: string, backfillCursor: string | null): CursorState {
  return {
    exists: true,
    backfillDone: false,
    backfillPages: 1,
    catchUpRemaining: 0,
    latestCursor,
    backfillCursor,
  };
}

/** A ready mock adapter with four channel messages (offset cursor 0..4). */
async function readyMockAdapter(
  body: (adapter: MockTelegramAdapter, fixtureDir: string) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'drama-retry-contract-'));
  const fixtureDir = path.join(dataDir, 'mock', 'telegram');
  await mkdir(fixtureDir, { recursive: true });
  const messages = {
    [CHANNEL_KEY]: [
      { messageKey: '101', text: '剧 第1集', postedAt: '2026-10-01T00:00:00.000Z' },
      { messageKey: '102', text: '剧 第2集', postedAt: '2026-10-02T00:00:00.000Z' },
      { messageKey: '103', text: '剧 第3集', postedAt: '2026-10-03T00:00:00.000Z' },
      { messageKey: '104', text: '剧 第4集', postedAt: '2026-10-04T00:00:00.000Z' },
    ],
  };
  await writeFile(path.join(fixtureDir, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`);
  await writeFile(
    path.join(fixtureDir, 'channels.json'),
    `${JSON.stringify([{ channelKey: CHANNEL_KEY, title: '模拟频道' }], null, 2)}\n`,
  );
  const adapter = new MockTelegramAdapter(dataDir);
  try {
    await adapter.connect();
    let status = await adapter.simulateQrScanned();
    if (status.state === 'password_pending') {
      status = await adapter.submitPassword(process.env.MOCK_TELEGRAM_PASSWORD ?? 'mock-passcode');
    }
    assert.equal(status.state, 'ready');
    await body(adapter, fixtureDir);
  } finally {
    await adapter.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
}

/* --------------------------------------------------- E1 可重试性映射表 */

/**
 * 契约里的每个码都必须有明确的可重试性。新增码时 `adapterRetryPolicy` 的
 * `never` 分支会变成编译错误；这张表再钉住「每个码都被想过一遍」。
 */
const ALL_CODES: readonly AdapterErrorCode[] = [
  'not_connected',
  'unauthorized',
  'flood_wait',
  'network',
  'message_deleted',
  'attachment_unavailable',
  'web_changed',
  'unsupported',
  'browser_launch_failed',
  'storage',
  'stale_history',
  'bot_chat_busy',
  'invalid_request',
  'invalid_cursor',
  'unknown',
];

test('E1 retry 维度：每个码都有 now/after/never，三种「等一下」各有默认秒数', () => {
  for (const code of ALL_CODES) {
    const retry = adapterRetryPolicy(code);
    assert.ok(
      retry.kind === 'now' || retry.kind === 'after' || retry.kind === 'never',
      `${code} 的可重试性必须是 now/after/never，实际 ${JSON.stringify(retry)}`,
    );
  }

  assert.deepEqual(adapterRetryPolicy('stale_history'), {
    kind: 'after',
    afterMs: STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
  });
  assert.deepEqual(adapterRetryPolicy('bot_chat_busy'), {
    kind: 'after',
    afterMs: BOT_CHAT_BUSY_RETRY_AFTER_SECONDS * 1000,
  });
  assert.deepEqual(adapterRetryPolicy('flood_wait'), {
    kind: 'after',
    afterMs: DEFAULT_RETRY_AFTER_SECONDS * 1000,
  });
  // 适配器给的秒数优先于默认值（flood_wait 的唯一可变维度）。
  assert.deepEqual(adapterRetryPolicy('flood_wait', 23), { kind: 'after', afterMs: 23_000 });

  // 「等一下」之外的两类：状态可能变了 vs 同样的输入不会变。
  assert.deepEqual(adapterRetryPolicy('network'), { kind: 'now' });
  assert.deepEqual(adapterRetryPolicy('not_connected'), { kind: 'now' });
  assert.deepEqual(adapterRetryPolicy('unsupported'), { kind: 'never' });
  assert.deepEqual(adapterRetryPolicy('invalid_request'), { kind: 'never' });
  assert.deepEqual(adapterRetryPolicy('invalid_cursor'), { kind: 'never' });

  // `AdapterError` 在构造时就带上派生的 retry：消费者不需要认识码。
  assert.deepEqual(new AdapterError('bot_chat_busy', '忙').retry, {
    kind: 'after',
    afterMs: BOT_CHAT_BUSY_RETRY_AFTER_SECONDS * 1000,
  });
  assert.equal(adapterRetryDelayMs(new AdapterError('bot_chat_busy', '忙')), 15_000);
  assert.equal(adapterRetryDelayMs(new AdapterError('invalid_request', '空')), null);
  assert.equal(adapterRetryDelayMs(new Error('不是适配器错误')), null);
});

/* -------------------------- A · 等待时长以头部守卫的冷却为准（不允许再漂） */

test('A stale_history 的等待 = 头部守卫冷却（HEAD_RELOAD_COOLDOWN_MS），且仍走 after', () => {
  // 60s 会落在 HEAD_RELOAD_COOLDOWN_MS（5 分钟）之内：窗口到期那一拍必然撞上
  // 「距上次重载不足 N 分钟（冷却中）」再失败一次。两个数字必须相等，改一处就红。
  assert.equal(
    STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
    HEAD_RELOAD_COOLDOWN_MS,
    'stale_history 的重试窗口以头部守卫的冷却为准',
  );
  assert.deepEqual(adapterRetryPolicy('stale_history'), {
    kind: 'after',
    afterMs: HEAD_RELOAD_COOLDOWN_MS,
  });
  // 另外两个「等一下」的秒数不受影响。
  assert.equal(BOT_CHAT_BUSY_RETRY_AFTER_SECONDS, 15);
  assert.deepEqual(adapterRetryPolicy('flood_wait'), {
    kind: 'after',
    afterMs: DEFAULT_RETRY_AFTER_SECONDS * 1000,
  });
});

/* ------------------------------- B · 新码在 toTelegramAppError 的映射不漂 */

test('B telegram 映射：三个新码保持既有对外形状与文案', () => {
  const busy = toTelegramAppError(new AdapterError('bot_chat_busy', '随便一句适配器内部文案'));
  assert.equal(busy.statusCode, 503);
  assert.equal(busy.code, 'adapter_busy');
  assert.equal(
    busy.message,
    BOT_CHAT_BUSY_MESSAGE,
    '与 bot-query 的 503 adapter_busy 用同一句用户可见文案（固定句子，不透传 message）',
  );

  for (const code of ['invalid_request', 'invalid_cursor'] as const) {
    const mapped = toTelegramAppError(new AdapterError(code, '适配器内部原因'));
    assert.equal(mapped.statusCode, 503, code);
    assert.equal(mapped.code, 'unsupported', code);
    assert.equal(mapped.message, '当前适配器不支持该操作', code);
  }

  // 两个映射器（telegram 全局 / bot-query 专用）对这三个码必须给出同一个对外形状，
  // 否则「换一条路由就换了说法」——这正是这次补丁要堵的漂移。
  // `bot_chat_busy` 用真实适配器抛的那句 message（`toBotQueryError` 透传适配器
  // message，telegram 侧固定句子；真实抛点两边的字面量相同）。
  const realistic: { code: 'bot_chat_busy' | 'invalid_request' | 'invalid_cursor'; message: string }[] = [
    { code: 'bot_chat_busy', message: BOT_CHAT_BUSY_MESSAGE },
    { code: 'invalid_request', message: '发送内容不能为空' },
    { code: 'invalid_cursor', message: '无效的扫描游标：abc' },
  ];
  for (const item of realistic) {
    const viaTelegram = toTelegramAppError(new AdapterError(item.code, item.message));
    const viaBotQuery = toBotQueryError(new AdapterError(item.code, item.message));
    assert.equal(viaBotQuery.statusCode, viaTelegram.statusCode, `${item.code} status`);
    assert.equal(viaBotQuery.code, viaTelegram.code, `${item.code} code`);
    assert.equal(viaBotQuery.message, viaTelegram.message, `${item.code} message`);
  }
});

test('B telegram 映射：其它码的分支一个都没变（回归表）', () => {
  const cases: { code: AdapterErrorCode; status: number; http: string; message: string }[] = [
    { code: 'not_connected', status: 409, http: 'not_connected', message: 'Telegram 尚未授权' },
    { code: 'unauthorized', status: 409, http: 'reauth_required', message: '授权已失效，请重新授权' },
    { code: 'flood_wait', status: 429, http: 'rate_limited', message: 'Telegram 请求过于频繁，请稍后再试' },
    { code: 'web_changed', status: 503, http: 'web_changed', message: '官方 Web 页面已变化，适配器需要更新' },
    { code: 'unsupported', status: 503, http: 'unsupported', message: '当前适配器不支持该操作' },
    { code: 'network', status: 503, http: 'network', message: '网络不可用，请检查网络或代理' },
    { code: 'message_deleted', status: 409, http: 'message_deleted', message: '来源消息已被删除' },
    {
      code: 'attachment_unavailable',
      status: 409,
      http: 'attachment_unavailable',
      message: '附件不可用或已被删除',
    },
    { code: 'storage', status: 507, http: 'storage', message: '暂存目录写入失败' },
    // 没有显式分支的码仍走默认（`adapter_error`），新码不许从这里漏出来。
    { code: 'unknown', status: 503, http: 'adapter_error', message: 'Telegram 适配器暂时不可用' },
    {
      code: 'browser_launch_failed',
      status: 503,
      http: 'browser_launch_failed',
      message:
        '浏览器（Chromium）启动失败，请检查 CHROMIUM_EXECUTABLE 指向的构建在本机是否可运行（不是网络问题）',
    },
  ];
  for (const item of cases) {
    const mapped = toTelegramAppError(new AdapterError(item.code, '内部原因'));
    assert.equal(mapped.statusCode, item.status, `${item.code} status`);
    assert.equal(mapped.code, item.http, `${item.code} code`);
    assert.equal(mapped.message, item.message, `${item.code} message`);
  }
});

/* --------------------------------------------- E2/E3 服务层不再读中文文案 */

test('E2 grep 契约：server/src 里不存在 includes(\'占用\')，busy 只由码判定', () => {
  const botQuery = sourceOf('services/bot-query.ts');
  assert.equal(
    (botQuery.match(/includes\('占用'\)/g) ?? []).length,
    0,
    "busy 判定不得再依赖中文文案（S5/E2）",
  );
  assert.match(botQuery, /error\.code === 'bot_chat_busy'/, 'busy 由码判定');
});

test('E3 三种含义三个码：unsupported 不再承担「暂时」与「输入非法」', () => {
  const fallback = sourceOf('services/qq/bot-fallback.ts');
  assert.equal(
    (fallback.match(/'unsupported'/g) ?? []).length,
    0,
    'mapBotFallbackError 的 unsupported → busy 分支必须消失（S5/E3）',
  );

  // 原始适配器错误（跳过 bot-query 包装）时的结论：
  assert.deepEqual(mapBotFallbackError(new AdapterError('bot_chat_busy', '占用')), {
    kind: 'busy',
  });
  assert.equal(mapBotFallbackError(new AdapterError('invalid_request', '内容为空')).kind, 'failed');
  assert.equal(mapBotFallbackError(new AdapterError('invalid_cursor', '游标不对')).kind, 'failed');
  assert.equal(
    mapBotFallbackError(new AdapterError('unsupported', '当前适配器不支持该操作')).kind,
    'failed',
    'unsupported 是「不支持」，不是「等一下」',
  );
  assert.deepEqual(mapBotFallbackError(new AdapterError('not_connected', '未连接')), {
    kind: 'not_connected',
  });
});

/* ------------------------------------------------------ E5 游标方言校验 */

test('E5 方言：mock 是 offset、真实适配器是 message_id', () => {
  assert.equal(cursorDialectOf('mock'), 'offset');
  assert.equal(cursorDialectOf('playwright'), 'message_id');
});

test('E5 planScan: 切换适配器后复用旧游标 → 显式失败（不再静默换分页步进）', () => {
  resetCursorDialectsForTests();
  const cursors = scannedCursors('20174', '20160');

  // 第一次扫描：认领真实适配器的方言（mid）。
  const first = planScan({ id: 42 }, { cursor: cursors, dialect: 'message_id' });
  assert.equal(first.backfillCursor, '20160');
  assert.equal(cursorDialectFor(42), 'message_id');

  // 同一个 DB 换成 mock 适配器：152 个字节的差别就是「回补页读到空页、当成读完」。
  assert.throws(
    () => planScan({ id: 42 }, { cursor: cursors, dialect: 'offset' }),
    (error: unknown) => {
      assert.ok(error instanceof CursorDialectMismatchError);
      assert.equal(error.subscriptionId, 42);
      assert.equal(error.stored, 'message_id');
      assert.equal(error.requested, 'offset');
      assert.equal(error.cursor, '20174');
      assert.match(error.message, /不能复用分页位置/);
      return true;
    },
  );

  // 别的订阅不受影响（方言是按订阅记的）。
  assert.equal(planScan({ id: 43 }, { cursor: NEVER_SCANNED, dialect: 'offset' }).mode, 'scheduled');
  assert.equal(cursorDialectFor(43), 'offset');
});

test('E5 planScan: 还没有游标时只认领不失败（冷启动 = 显式兼容）', () => {
  resetCursorDialectsForTests();
  // 冷启动：一行都没扫过，方言记录为空 → 按当前适配器认领。
  planScan({ id: 7 }, { cursor: NEVER_SCANNED, dialect: 'offset' });
  assert.equal(cursorDialectFor(7), 'offset');
  // 还没有游标 ⇒ 即使方言记录不同也不失败（没有可复用的位置）。
  assert.doesNotThrow(() => planScan({ id: 7 }, { cursor: NEVER_SCANNED, dialect: 'message_id' }));

  // 不带 dialect 的纯算术调用不参与校验（单元测试/历史调用）。
  const pure = planScan({ id: 8 }, { cursor: scannedCursors('20174', null) });
  assert.equal(pure.backfillCursor, null);
  assert.equal(cursorDialectFor(8), undefined);
});

test('E5 mock: 一定不是游标的串 → invalid_cursor（不再静默从头开始）', async () => {
  await readyMockAdapter(async (adapter) => {
    for (const cursor of ['offset:2', 'abc', '20174x']) {
      await assert.rejects(
        () => adapter.scan({ channelKey: CHANNEL_KEY, cursor, limit: 2 }),
        (error: unknown) => {
          assert.ok(error instanceof AdapterError);
          assert.equal(error.code, 'invalid_cursor');
          assert.deepEqual(error.retry, { kind: 'never' });
          assert.match(error.message, /游标/);
          return true;
        },
      );
    }
    // 搜索页同一套校验。
    await assert.rejects(
      () => adapter.search({ channelKey: CHANNEL_KEY, query: '剧', cursor: 'abc', limit: 2 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'invalid_cursor');
        return true;
      },
    );

    // 自己产出的下标游标照常分页到结尾。
    const first = await adapter.scan({ channelKey: CHANNEL_KEY, cursor: null, limit: 2 });
    assert.equal(first.nextCursor, '2');
    assert.equal(first.end, false);
    const second = await adapter.scan({ channelKey: CHANNEL_KEY, cursor: '2', limit: 2 });
    assert.equal(second.messages.length, 2);
    assert.equal(second.end, true);

    // 为什么 adapter 不判「mid 当下标」：搜索命中消息的 `messageKey` 可以是任意
    // 十进制数字 fixture key，与 offset 同为数字串，按值分不开。跨适配器的
    // 形状校验因此在 `scan-plan.planScan` 的方言检查里（上面两条用例钉住）。
    const seeded = await adapter.scan({ channelKey: CHANNEL_KEY, cursor: '2009', limit: 2 });
    assert.deepEqual(seeded.messages, [], '越界下标仍按「本频道到底了」处理（既有 fixture 语义）');
    assert.equal(seeded.end, true);
  });
});

test('E5 playwright: 非数字游标抛 invalid_cursor（与 mock 同一个码）', async () => {
  // 适配器的 `parseCursor` 是私有的；源码里只允许有这一处「无效游标」的抛点，
  // 且它必须用 `invalid_cursor`，否则两种适配器对同一件事给出不同的码。
  const playwright = sourceOf('adapters/playwright.ts');
  const hits = playwright.match(/无效的\$\{label\}游标/g) ?? [];
  assert.equal(hits.length, 1, 'parseCursor 是唯一判游标格式的地方');
  const line = playwright.slice(playwright.indexOf(hits[0]!) - 40, playwright.indexOf(hits[0]!) + 140);
  assert.match(line, /invalid_cursor/);
});

/* ------------------------------------------- E6 mock 对等码（fault 触发） */

test('E6 mock fault: botChatBusy → bot_chat_busy（与真实适配器的会话互斥等价）', async () => {
  await readyMockAdapter(async (adapter) => {
    await adapter.setFaults({ botChatBusy: true });
    for (const call of [
      () => adapter.sendPeerText({ peerKey: '@bot', text: '想看 某剧' }),
      () => adapter.readPeerMessages({ peerKey: '@bot', limit: 5 }),
      () => adapter.openBotToken({ peerKey: '@bot', token: 'abcd1234', timeoutMs: 1_000 }),
    ]) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'bot_chat_busy');
        assert.deepEqual(error.retry, {
          kind: 'after',
          afterMs: BOT_CHAT_BUSY_RETRY_AFTER_SECONDS * 1000,
        });
        return true;
      });
    }
    await adapter.setFaults({ botChatBusy: false });
  });
});

test('E6 mock fault: staleHistory → stale_history + retryAfterSeconds（与头部守卫等价）', async () => {
  await readyMockAdapter(async (adapter) => {
    await adapter.setFaults({ staleHistory: true });
    await assert.rejects(
      () => adapter.scan({ channelKey: CHANNEL_KEY, cursor: null, limit: 2 }),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError);
        assert.equal(error.code, 'stale_history');
        assert.equal(error.retryAfterSeconds, STALE_HISTORY_RETRY_AFTER_SECONDS);
        assert.deepEqual(error.retry, {
          kind: 'after',
          afterMs: STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
        });
        return true;
      },
    );
    await adapter.setFaults({ staleHistory: false });
    const page = await adapter.scan({ channelKey: CHANNEL_KEY, cursor: null, limit: 2 });
    assert.equal(page.messages.length, 2, '故障清掉后扫描照常');
  });
});

test('E6 真实适配器与 mock 对等价条件用同一个码（源码断言）', () => {
  const playwright = sourceOf('adapters/playwright.ts');
  const mock = sourceOf('adapters/mock.ts');
  for (const code of ['bot_chat_busy', 'stale_history', 'invalid_request', 'invalid_cursor']) {
    assert.match(playwright, new RegExp(`'${code}'`), `真实适配器必须抛 ${code}`);
    assert.match(mock, new RegExp(`'${code}'`), `mock 必须能抛 ${code}`);
  }
  // 真实适配器的 busy 全部经由码，不再靠文案。
  const busyThrows = playwright.match(/AdapterError\('unsupported', (BOT_CHAT_BUSY_MESSAGE|gate\.message)/g);
  assert.equal(busyThrows, null, 'busy 的三处抛点都必须是 bot_chat_busy');
});

/* ------------------------------------ E4 stale_history 的真实消费者（扫描） */

interface ScanScene {
  t: TestApp;
  subscriptionId: number;
  faultsPath: string;
  setFaults(faults: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

/**
 * 60 集 fixture：比一页（`scan-run.DEFAULT_SCAN_LIMIT` = 50）多，最新页因此
 * **没有**到头，「旧游标读到空页」才真的意味着有历史会丢（恢复重扫必须读回它们）。
 */
const SCENE_EPISODES = 60;
const SCENE_MESSAGES = JSON.stringify(
  {
    [CHANNEL_KEY]: Array.from({ length: SCENE_EPISODES }, (_, index) => ({
      messageKey: String(1000 + index + 1),
      text: `重试契约剧 第${index + 1}集`,
      postedAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    })),
  },
  null,
  2,
);

async function createScanScene(): Promise<ScanScene> {
  const t = await createTestApp({ telegramReady: true });
  await mkdir(path.join(t.dataDir, 'mock', 'telegram'), { recursive: true });
  await writeFile(path.join(t.dataDir, 'mock', 'telegram', 'messages.json'), `${SCENE_MESSAGES}\n`, 'utf8');
  const now = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '重试契约频道', ?, 'healthy', NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, `@${CHANNEL_KEY}`, now, now).lastInsertRowid,
  );
  const dramaId = Number(
    getDb()
      .prepare(
        `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
         VALUES ('重试契约剧', 2026, 12, 'watching', 'tv', ?, ?)`,
      )
      .run(now, now).lastInsertRowid,
  );
  const subscriptionId = seedSubscription({ dramaId, sourceId, intervalSeconds: 3600 });
  const faultsPath = path.join(t.dataDir, 'mock', 'telegram', 'faults.json');
  return {
    t,
    subscriptionId,
    faultsPath,
    async setFaults(faults) {
      await writeFile(faultsPath, `${JSON.stringify(faults)}\n`, 'utf8');
    },
    close: () => t.close(),
  };
}

test('E4 stale_history → runScan 用 retryAfterSeconds 决定下次扫描时间', async () => {
  const scene = await createScanScene();
  resetScanRetryWindowsForTests();
  try {
    const t0 = new Date('2026-12-06T02:00:00.000Z');
    await scene.setFaults({ staleHistory: true });

    // 第一拍：适配器拒绝把旧页当成成功，并把「等这么久」交给上面（= 头部守卫冷却）。
    const failed = await runScan({ subscriptionId: scene.subscriptionId, now: t0, hooks: {} });
    assert.equal(failed.status, 'failed', JSON.stringify(failed));
    assert.equal(
      failed.status === 'failed' ? failed.retryAfterMs : null,
      STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
    );
    assert.equal(
      scanRetryWindowUntil(scene.subscriptionId),
      t0.getTime() + STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
    );

    // 窗口内：调度扫描不再打适配器（故障还在，但结论是「等一下」而不是又一次失败）。
    const skipped = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date(t0.getTime() + 30_000),
      hooks: {},
    });
    assert.equal(skipped.status, 'skipped', JSON.stringify(skipped));
    assert.equal(skipped.status === 'skipped' ? skipped.reason : null, 'retry_later');
    assert.match(skipped.status === 'skipped' ? skipped.detail ?? '' : '', /适配器要求稍后再试/);

    // 手动扫描不受窗口限制（用户明确说「现在就要」），失败时刷新窗口。
    const manual = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date(t0.getTime() + 40_000),
      manual: true,
      hooks: {},
    });
    assert.equal(manual.status, 'failed', '手动扫描仍然撞适配器');
    assert.equal(
      scanRetryWindowUntil(scene.subscriptionId),
      t0.getTime() + 40_000 + STALE_HISTORY_RETRY_AFTER_SECONDS * 1000,
    );

    // 故障清掉后，窗口内的一次**成功**手动扫描立刻让窗口失效（不让它多挡一拍）。
    await scene.setFaults({});
    const manualRecovered = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date(t0.getTime() + 50_000),
      manual: true,
      hooks: {},
    });
    assert.equal(manualRecovered.status, 'scanned', JSON.stringify(manualRecovered));
    assert.equal(scanRetryWindowUntil(scene.subscriptionId), null, '成功即结束「等一下」');

    // 同一时刻的调度扫描因此照常执行（而不是被窗口跳过）。
    const scheduled = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date(t0.getTime() + 101_000),
      hooks: {},
    });
    assert.equal(scheduled.status, 'scanned', JSON.stringify(scheduled));
  } finally {
    resetScanRetryWindowsForTests();
    await scene.close();
  }
});

test('E4 只有 after 类失败才设窗口：授权失效不设（没有等待时长）', async () => {
  const scene = await createScanScene();
  resetScanRetryWindowsForTests();
  try {
    const t0 = new Date('2026-12-06T03:00:00.000Z');
    await scene.setFaults({ unauthorized: true });
    const failed = await runScan({ subscriptionId: scene.subscriptionId, now: t0, hooks: {} });
    // 授权失效在适配器 status 阶段就被当成 adapter_offline 跳过；无论哪条路径，
    // 没有 `after` 就没有窗口。
    assert.equal(scanRetryWindowUntil(scene.subscriptionId), null, JSON.stringify(failed));
  } finally {
    resetScanRetryWindowsForTests();
    await scene.close();
  }
});

/* ================ 补丁 2 · 方言持久化进游标本身（重启后仍然可达） ================ */

interface CursorRow {
  latest_cursor: string | null;
  backfill_cursor: string | null;
  backfill_pages: number;
  backfill_done: number;
  initial_catchup_remaining: number;
}

function cursorRow(subscriptionId: number): CursorRow | undefined {
  return getDb()
    .prepare('SELECT * FROM subscription_cursors WHERE subscription_id = ?')
    .get(subscriptionId) as CursorRow | undefined;
}

/** 直接把一列游标写进库（模拟「上一次进程按另一套适配器写下的位置」）。 */
function seedCursorRow(
  subscriptionId: number,
  input: { latest: string | null; backfill: string | null; backfillPages?: number; catchUp?: number },
): void {
  run('DELETE FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
  const stamp = nowIso();
  run(
    `INSERT INTO subscription_cursors
       (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
        backfill_scanned_at, backfill_done, backfill_pages,
        initial_catchup_remaining, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    subscriptionId,
    input.latest,
    input.latest === null ? null : stamp,
    input.backfill,
    input.backfill === null ? null : stamp,
    input.backfillPages ?? 0,
    input.catchUp ?? 0,
    stamp,
    stamp,
  );
}

function recoveryEvents(subscriptionId: number): { message: string; data_json: string }[] {
  return getDb()
    .prepare(
      `SELECT message, data_json FROM events
        WHERE category = 'subscription' AND ref_id = ? AND message LIKE '%游标方言%'
        ORDER BY id ASC`,
    )
    .all(String(subscriptionId)) as { message: string; data_json: string }[];
}

/** 把适配器换成一个「说 mid 方言」的视图（同一页实现，只换 mode）。 */
function asPlaywrightDialect(base: WebAdapter): WebAdapter {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'mode') return 'playwright';
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as WebAdapter;
}

test('补丁2 · 前缀是方言的持久化事实：两列同规则写入，plan 交回裸值', async () => {
  const scene = await createScanScene();
  try {
    resetCursorDialectsForTests();
    assert.equal(CURSOR_DIALECT_NAMESPACE.message_id, 'mid');
    assert.equal(CURSOR_DIALECT_NAMESPACE.offset, 'off');
    assert.deepEqual(parseCursorValue('mid:20174'), {
      dialect: 'message_id',
      value: '20174',
      raw: 'mid:20174',
    });
    assert.deepEqual(parseCursorValue('20174'), { dialect: null, value: '20174', raw: '20174' });
    assert.equal(parseCursorValue(null), null);
    assert.equal(formatCursorValue('offset', '20'), 'off:20');
    assert.equal(formatCursorValue('message_id', null), null);
    // 没有 runtime 之前（`null` 方言）退化成旧格式，读侧会当可疑态处理。
    assert.equal(formatCursorValue(null, '20'), '20');

    recordScan(
      scene.subscriptionId,
      { latestCursor: '20174', backfill: '20160' },
      { dialect: 'message_id' },
    );
    const stored = cursorRow(scene.subscriptionId);
    assert.equal(stored?.latest_cursor, 'mid:20174', '两列都遵循同一规则');
    assert.equal(stored?.backfill_cursor, 'mid:20160');

    // 读侧：交给适配器的永远是裸值。
    const plan = planScan({ id: scene.subscriptionId }, { dialect: 'message_id' });
    assert.equal(plan.backfillCursor, '20160');
    assert.equal(plan.cursorDialect, undefined, '同一方言不产生可疑/恢复结论');
  } finally {
    resetCursorDialectsForTests();
    await scene.close();
  }
});

test('补丁2 · 生产路径：库里的 mid 游标 + offset 适配器（重启后 Map 为空）→ 清游标重扫', async () => {
  const scene = await createScanScene();
  try {
    // 上一次进程（真实适配器）写下 mid 位置。
    seedCursorRow(scene.subscriptionId, { latest: 'mid:20174', backfill: 'mid:20160', backfillPages: 1 });
    // 重启：进程内方言记录为空 —— 这正是生产上唯一可能的路径。
    resetCursorDialectsForTests();
    assert.equal(cursorDialectFor(scene.subscriptionId), undefined);

    const outcome = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date('2026-12-06T04:00:00.000Z'),
      hooks: {},
    });

    // 关键：不是「读到空页 → end:true → 0 条消息」的静默漏历史，而是清游标后从头部重扫。
    if (outcome.status !== 'scanned') assert.fail(`恢复后必须扫描成功：${JSON.stringify(outcome)}`);
    assert.ok(outcome.messages >= SCENE_EPISODES, `必须真的重读到消息：${outcome.messages}`);
    const events = recoveryEvents(scene.subscriptionId);
    assert.equal(events.length, 1, '清游标要留一条事件');
    assert.match(events[0]!.message, /已清空游标并从头部重扫/);
    const data = JSON.parse(events[0]!.data_json) as { reason?: string; stored?: string };
    assert.equal(data.reason, 'dialect_changed');
    assert.equal(data.stored, 'message_id');

    // 重扫后按当前适配器（mock = offset）写回带前缀的位置。
    const after = cursorRow(scene.subscriptionId);
    assert.ok(after, '重扫会重建游标行');
    for (const value of [after!.latest_cursor, after!.backfill_cursor]) {
      if (value === null) continue;
      assert.equal(parseCursorValue(value)?.dialect, 'offset', `写回的值必须带 off: 前缀：${value}`);
    }
  } finally {
    resetCursorDialectsForTests();
    await scene.close();
  }
});

test('补丁2 · 反向：库里的 off 游标 + 消息 id 适配器（重启后 Map 为空）→ 清游标重扫', async () => {
  const scene = await createScanScene();
  const original = getAdapter();
  try {
    seedCursorRow(scene.subscriptionId, { latest: 'off:3', backfill: 'off:2', backfillPages: 1 });
    resetCursorDialectsForTests();
    setAdapterForTests(asPlaywrightDialect(original));

    const outcome = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date('2026-12-06T04:10:00.000Z'),
      hooks: {},
    });
    assert.equal(outcome.status, 'scanned', JSON.stringify(outcome));
    const events = recoveryEvents(scene.subscriptionId);
    assert.equal(events.length, 1);
    const data = JSON.parse(events[0]!.data_json) as { stored?: string; requested?: string };
    assert.equal(data.stored, 'offset');
    assert.equal(data.requested, 'message_id');

    const after = cursorRow(scene.subscriptionId);
    assert.ok(after);
    for (const value of [after!.latest_cursor, after!.backfill_cursor]) {
      if (value === null) continue;
      assert.equal(parseCursorValue(value)?.dialect, 'message_id', `按 message_id 方言写回：${value}`);
    }
  } finally {
    setAdapterForTests(original);
    resetCursorDialectsForTests();
    await scene.close();
  }
});

test('补丁2 · 旧游标无前缀 = 可疑态：回补读到空页 + end → 判方言不符并重扫，不当成「扫完了」', async () => {
  const scene = await createScanScene();
  try {
    // 旧格式（无前缀）的 mid 位置落进一个按 offset 分页的适配器：offset 2009 越界。
    seedCursorRow(scene.subscriptionId, { latest: '2009', backfill: '2009', backfillPages: 1 });
    resetCursorDialectsForTests();

    const outcome = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date('2026-12-06T04:20:00.000Z'),
      hooks: {},
    });

    if (outcome.status !== 'scanned') assert.fail(`恢复后必须扫描成功：${JSON.stringify(outcome)}`);
    assert.ok(
      outcome.messages >= SCENE_EPISODES,
      '旧游标读出空页时必须重扫，绝不把这一页当成历史终点',
    );
    const events = recoveryEvents(scene.subscriptionId);
    assert.equal(events.length, 1);
    const data = JSON.parse(events[0]!.data_json) as { reason?: string; stored?: string | null };
    assert.equal(data.reason, 'legacy_cursor_empty_page');
    assert.equal(data.stored, null, '旧游标没有方言可报');
    assert.equal(cursorRow(scene.subscriptionId)?.backfill_done, 1, '重扫后回补按真实情况收尾');
  } finally {
    resetCursorDialectsForTests();
    await scene.close();
  }
});

test('补丁2 · 旧游标无前缀但位置可用：认领方言、不误触恢复，写回时补上前缀', async () => {
  const scene = await createScanScene();
  try {
    // offset 0 在 mock 里是有效的起点：读得到消息，不该被判成方言不符。
    seedCursorRow(scene.subscriptionId, { latest: '4', backfill: '0', backfillPages: 1 });
    resetCursorDialectsForTests();

    const outcome = await runScan({
      subscriptionId: scene.subscriptionId,
      now: new Date('2026-12-06T04:30:00.000Z'),
      hooks: {},
    });
    assert.equal(outcome.status, 'scanned', JSON.stringify(outcome));
    assert.equal(recoveryEvents(scene.subscriptionId).length, 0, '能读到的旧游标不许被清掉');
    const after = cursorRow(scene.subscriptionId);
    assert.ok(after);
    const value = after!.backfill_cursor ?? after!.latest_cursor;
    assert.equal(parseCursorValue(value)?.dialect, 'offset', '写回时补上方言前缀（旧的升格）');
  } finally {
    resetCursorDialectsForTests();
    await scene.close();
  }
});

/* ================= 补丁 2 · tickScheduler 不把 retry_later 当失败 ================= */

test('补丁2 · 300s 窗口内连续两拍 tick：errors 保持 0、不写 warning 事件', async () => {
  const scene = await createScanScene();
  resetScanRetryWindowsForTests();
  try {
    const t0 = new Date('2026-12-06T05:00:00.000Z');
    await scene.setFaults({ staleHistory: true });

    // 第一拍：真的失败（stale_history），记一次 errors + warning 并设窗口。
    const first = await tickScheduler({ now: () => t0 });
    assert.equal(first.errors, 1, JSON.stringify(first));
    const warningsAfterFirst = schedulerWarnings(scene.subscriptionId);
    assert.equal(warningsAfterFirst, 1);

    // 第二、三拍仍在窗口内：runScan 直接答 retry_later，不再打适配器。
    for (const offset of [1_000, 2_000]) {
      const now = new Date(t0.getTime() + offset);
      run('UPDATE subscriptions SET next_run_at = ? WHERE id = ?', now.toISOString(), scene.subscriptionId);
      const tick = await tickScheduler({ now: () => now });
      assert.equal(tick.due, 1, JSON.stringify(tick));
      assert.equal(tick.errors, 0, '「稍后再试」不是失败：不许计数');
      assert.equal(tick.scanned, 0);
      assert.equal(
        schedulerWarnings(scene.subscriptionId),
        1,
        '窗口内不许再写 warning（噪音）',
      );
    }
  } finally {
    resetScanRetryWindowsForTests();
    await scene.close();
  }
});

function schedulerWarnings(subscriptionId: number): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM events
        WHERE category = 'scheduler' AND severity = 'warning' AND ref_id = ?`,
    )
    .get(String(subscriptionId)) as { n: number };
  return Number(row.n);
}

/* ============= 补丁 2 · 两个 app 不共享进程级状态（游标方言 / 重试窗口） ============= */

test('补丁2 · 同一文件里两个 app 不互染：第二个 app 建好后方言记录与重试窗口都是空的', async () => {
  const first = await createScanScene();
  let second: TestApp | null = null;
  try {
    resetCursorDialectsForTests();
    resetScanRetryWindowsForTests();
    // 让第一个 app 记下状态：一次 stale_history 失败 → 窗口 + 方言认领。
    await first.setFaults({ staleHistory: true });
    await runScan({ subscriptionId: first.subscriptionId, now: new Date('2026-12-06T06:00:00.000Z'), hooks: {} });
    assert.notEqual(scanRetryWindowUntil(first.subscriptionId), null, '前提：窗口已建立');
    assert.notEqual(cursorDialectFor(first.subscriptionId), undefined, '前提：方言已认领');

    // 第二个 app（同文件、同进程；两张表都是进程级 Map，按订阅 id 记账）必须从
    // 干净状态开始 —— 否则复用的订阅 id 会带着上一个 app 的方言/窗口。
    second = await createTestApp({});
    assert.equal(scanRetryWindowUntil(first.subscriptionId), null, '重试窗口按订阅 id 记账，必须被清');
    assert.equal(cursorDialectFor(first.subscriptionId), undefined, '游标方言必须被清');
  } finally {
    resetScanRetryWindowsForTests();
    resetCursorDialectsForTests();
    await first.close();
    await second?.close();
  }
});

/* --------------------------------------- 真实适配器的类型面（无浏览器单测） */

test('playwright adapter 的 stale_history 也走同一张 retry 表', () => {
  // 适配器类存在即可（真正的抛点在 test/95 的假页面里跑）；这里只钉住常量来源。
  assert.equal(typeof PlaywrightTelegramAdapter, 'function');
  const playwright = sourceOf('adapters/playwright.ts');
  const stale = playwright.match(/AdapterError\('stale_history', message, (\w+)\)/g) ?? [];
  assert.equal(stale.length, 2, '头部守卫的两处拒绝都在');
  for (const hit of stale) {
    assert.match(hit, /STALE_HISTORY_RETRY_AFTER_SECONDS/, '等待时长是契约常量，不是魔法数字');
  }
  assert.equal((playwright.match(/stale_history', message, 60\)/g) ?? []).length, 0);
});
