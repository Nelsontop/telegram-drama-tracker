/**
 * c4 — 适配器失败语义的**码表对拍**（唯一出口 `classifyFailure`）。
 *
 * 改造前同一件事有四个入口：`classifyAdapterFailure`（driver 原生错误）、
 * `mapPageFailure`（13 分支 switch）、`mapBotPageFailure`（先复核登录态）、
 * `adapterErrorFromMessage`（页面二手文本）。`FLOOD_WAIT` 正则 3 份、
 * `CHANNEL_PRIVATE` 2 份、鉴权 token 集合两份且不一致
 * （`:453` 认 `SESSION_EXPIRED|AUTH_RESTART`，`:2652` 不认）。
 *
 * 本文件把改造前的行为固化成表并逐条对拍，钉三件事：
 *  1. **零漂移**：同一路径同一输入，`code` 与 `retry` 与 ad4b591 完全一致；
 *  2. **分叉只在表里**：`SESSION_EXPIRED`/`AUTH_RESTART` 在 driver 认、在页面二手
 *     文本不认——这是保留的分叉，不是漏配（收敛会改变页面路径的对外码）；
 *  3. **码表/正则只有一份**：driver 文件里不再有 page code switch、`FLOOD_WAIT`
 *     或 `CHANNEL_PRIVATE` 的字面正则。
 *
 * 期望值来源：ad4b591 上四个入口的 349 行行为快照
 * （`artifacts/e2e/c4-adapter-failure/<runId>/behavior-before.json`，由
 * `capture/replay.mjs` 重放比对，0 差异）。这里按维度展开，覆盖同一块空间：
 * 13 个 page code × 27 条文本 × 7 个阶段 × 登录态两态。
 *
 * Run: node --test --test-concurrency=1 server/test/126-adapter-failure-table.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AdapterError, type AdapterErrorCode } from '../src/adapters/types.ts';
import {
  classifyFailure,
  needsAuthorizationProbe,
  timeoutCodeForPhase,
  type TimeoutPhase,
} from '../src/adapters/playwright/failure.ts';
import type { PageFailure, PageFailureCode } from '../src/adapters/playwright/web-state.ts';

const FAILURE_URL = new URL('../src/adapters/playwright/failure.ts', import.meta.url);
const DRIVER_URL = new URL('../src/adapters/playwright.ts', import.meta.url);
const PAGE_LABEL = '测试上下文';
const BOT_LABEL = '测试机器人会话';

function failureOf(code: PageFailureCode, reason = '样例原因'): PageFailure {
  return { ok: false, code, reason };
}

/* ------------------------------------------------------------- 1. page 码表 */

/** 13 个 page code → 适配器码（来自改造前 `mapPageFailure` 的 switch）。 */
const PAGE_TABLE: ReadonlyArray<readonly [PageFailureCode, AdapterErrorCode]> = [
  ['no_capability', 'web_changed'],
  ['not_found', 'unauthorized'],
  ['forbidden', 'unauthorized'],
  ['flood_wait', 'flood_wait'],
  ['network', 'network'],
  ['message_deleted', 'message_deleted'],
  ['message_not_loaded', 'attachment_unavailable'],
  ['attachment_unavailable', 'attachment_unavailable'],
  ['unsupported', 'unsupported'],
  ['cancelled', 'network'],
  ['resolve_error', 'unknown'],
  ['web_changed', 'web_changed'],
  ['unknown', 'unknown'],
];

test('page 码表：13 个 page code 逐条对拍', () => {
  for (const [pageCode, expected] of PAGE_TABLE) {
    const error = classifyFailure(failureOf(pageCode), {
      phase: 'page',
      surface: 'page',
      context: PAGE_LABEL,
    });
    assert.equal(error.code, expected, `${pageCode} 应映射为 ${expected}`);
  }
});

test('page 文案：三类特殊形状与其余保持原样', () => {
  const capability = classifyFailure(failureOf('no_capability'), {
    phase: 'page',
    surface: 'page',
    context: PAGE_LABEL,
  });
  assert.equal(
    capability.message,
    `${PAGE_LABEL}失败：样例原因。官方 Web 页面对象与适配器不匹配，已停止本次操作。`,
  );

  const cancelled = classifyFailure(failureOf('cancelled'), {
    phase: 'download',
    surface: 'page',
    context: PAGE_LABEL,
  });
  assert.equal(cancelled.message, '下载已取消');
  assert.equal(cancelled.retry.kind, 'now');

  const flood = classifyFailure(failureOf('flood_wait'), {
    phase: 'page',
    surface: 'page',
    context: PAGE_LABEL,
  });
  assert.equal(flood.message, `${PAGE_LABEL}失败：样例原因`);
  assert.deepEqual(flood.retry, { kind: 'after', afterMs: 60_000 });

  const floodExplicit = classifyFailure(
    { ok: false, code: 'flood_wait', reason: '样例原因', floodWaitSeconds: 7 },
    { phase: 'page', surface: 'page', context: PAGE_LABEL },
  );
  assert.deepEqual(floodExplicit.retry, { kind: 'after', afterMs: 7_000 });
});

/* ------------------------------------------------------ 2. 文本判据 × 阶段 */

type PhaseMap = Partial<Record<TimeoutPhase, AdapterErrorCode>>;

/** 27 条文本：driver 码（按阶段可覆盖）+ 页面二手文本码。 */
const TEXT_TABLE: ReadonlyArray<{
  readonly text: string;
  readonly driver: AdapterErrorCode;
  readonly page: AdapterErrorCode;
  readonly driverByPhase?: PhaseMap;
}> = [
  { text: 'FLOOD_WAIT_30', driver: 'flood_wait', page: 'flood_wait' },
  { text: 'FLOOD_WAIT_x', driver: 'unknown', page: 'unknown' },
  { text: 'AUTH_KEY_UNREGISTERED', driver: 'unauthorized', page: 'unauthorized' },
  { text: 'AUTH_KEY_INVALID', driver: 'unauthorized', page: 'unauthorized' },
  { text: 'SESSION_REVOKED', driver: 'unauthorized', page: 'unauthorized' },
  // 分叉保留：driver 认，页面二手文本不认（收敛会让页面路径从 unknown 变 unauthorized）。
  { text: 'SESSION_EXPIRED', driver: 'unauthorized', page: 'unknown' },
  { text: 'USER_DEACTIVATED', driver: 'unauthorized', page: 'unauthorized' },
  { text: 'AUTH_RESTART', driver: 'unauthorized', page: 'unknown' },
  { text: 'CHANNEL_PRIVATE', driver: 'unknown', page: 'unauthorized' },
  { text: 'USER_NOT_PARTICIPANT', driver: 'unknown', page: 'unauthorized' },
  { text: 'CHANNEL_INVALID', driver: 'unknown', page: 'unauthorized' },
  { text: 'CHANNEL_PUBLIC_GROUP_NA', driver: 'unknown', page: 'unknown' },
  { text: 'USERNAME_NOT_OCCUPIED', driver: 'unknown', page: 'unknown' },
  { text: 'Target page, context or browser has been closed', driver: 'network', page: 'unknown' },
  { text: 'Protocol error', driver: 'network', page: 'unknown' },
  { text: 'ProcessSingleton', driver: 'unsupported', page: 'unknown' },
  { text: "Executable doesn't exist at /x/chrome", driver: 'unsupported', page: 'unknown' },
  { text: 'spawn /x/chrome ENOENT', driver: 'unsupported', page: 'unknown' },
  { text: 'net::ERR_CONNECTION_RESET', driver: 'network', page: 'network' },
  { text: 'ECONNREFUSED 1.2.3.4:443', driver: 'network', page: 'network' },
  { text: 'EAI_AGAIN', driver: 'network', page: 'unknown' },
  { text: 'socket hang up', driver: 'network', page: 'network' },
  {
    text: 'Timeout of 45000ms exceeded',
    driver: 'web_changed',
    page: 'unknown',
    driverByPhase: {
      connect: 'network',
      navigation: 'network',
      scan: 'network',
      download: 'network',
    },
  },
  {
    text: '操作超时',
    driver: 'web_changed',
    page: 'unknown',
    driverByPhase: {
      connect: 'network',
      navigation: 'network',
      scan: 'network',
      download: 'network',
    },
  },
  { text: 'some random failure', driver: 'unknown', page: 'unknown' },
  { text: '', driver: 'unknown', page: 'unknown' },
];

const PHASES: readonly TimeoutPhase[] = [
  'connect',
  'navigation',
  'page',
  'scan',
  'search',
  'download',
  'status',
];

test('driver 文本判据：27 条输入 × 7 个阶段逐条对拍', () => {
  for (const row of TEXT_TABLE) {
    for (const phase of PHASES) {
      const expected = row.driverByPhase?.[phase] ?? row.driver;
      const error = classifyFailure(new Error(row.text), { phase, surface: 'driver' });
      assert.equal(error.code, expected, `driver/${phase}/${JSON.stringify(row.text)}`);
    }
  }
});

test('页面二手文本：27 条输入逐条对拍', () => {
  for (const row of TEXT_TABLE) {
    const error = classifyFailure(row.text, {
      phase: 'page',
      surface: 'page',
      context: PAGE_LABEL,
    });
    assert.equal(error.code, row.page, `page/${JSON.stringify(row.text)}`);
  }
});

test('driver 文案：限流秒数进 retry，超时按阶段换措辞', () => {
  const flood = classifyFailure(new Error('FLOOD_WAIT_30'), { phase: 'page', surface: 'driver' });
  assert.equal(flood.message, 'Telegram 限流，需等待 30 秒');
  assert.deepEqual(flood.retry, { kind: 'after', afterMs: 30_000 });

  const scanTimeout = classifyFailure(new Error('Timeout of 45000ms exceeded'), {
    phase: 'scan',
    surface: 'driver',
  });
  assert.match(scanTimeout.message, /扫描频道消息等待页面响应超时/);

  const downloadTimeout = classifyFailure(new Error('Timeout of 30000ms exceeded'), {
    phase: 'download',
    surface: 'driver',
  });
  assert.match(downloadTimeout.message, /下载阶段等待页面响应超时/);

  const pageTimeout = classifyFailure(new Error('Timeout of 30000ms exceeded'), {
    phase: 'page',
    surface: 'driver',
  });
  assert.match(pageTimeout.message, /等待页面结构超时（page）/);

  const unknown = classifyFailure(new Error('some random failure'), {
    phase: 'search',
    surface: 'driver',
  });
  assert.match(unknown.message, /Telegram Web 适配器操作失败（search）/);
});

test('AdapterError 原样透传：不重复分类、不改 retryAfterSeconds', () => {
  const original = new AdapterError('stale_history', '头部落后', 300);
  assert.equal(classifyFailure(original, { phase: 'scan', surface: 'driver' }), original);
  assert.equal(
    classifyFailure(original, { phase: 'page', surface: 'page', context: PAGE_LABEL }),
    original,
  );
});

/* -------------------------------------------------------------- 3. bot 路径 */

test('bot 会话：三个码看登录态，其余走 page 码表', () => {
  const expected: ReadonlyArray<readonly [PageFailureCode, AdapterErrorCode, AdapterErrorCode]> = [
    ['no_capability', 'web_changed', 'unauthorized'],
    ['not_found', 'web_changed', 'unauthorized'],
    ['forbidden', 'unauthorized', 'unauthorized'],
    ['flood_wait', 'flood_wait', 'flood_wait'],
    ['network', 'network', 'network'],
    ['message_deleted', 'message_deleted', 'message_deleted'],
    ['message_not_loaded', 'attachment_unavailable', 'attachment_unavailable'],
    ['attachment_unavailable', 'attachment_unavailable', 'attachment_unavailable'],
    ['unsupported', 'unsupported', 'unsupported'],
    ['cancelled', 'network', 'network'],
    ['resolve_error', 'unknown', 'unknown'],
    ['web_changed', 'web_changed', 'unauthorized'],
    ['unknown', 'unknown', 'unknown'],
  ];
  for (const [pageCode, authorizedCode, unauthorizedCode] of expected) {
    const authorized = classifyFailure(failureOf(pageCode), {
      phase: 'page',
      surface: 'bot',
      context: BOT_LABEL,
      authorized: true,
    });
    assert.equal(authorized.code, authorizedCode, `bot/authorized/${pageCode}`);
    const unauthorized = classifyFailure(failureOf(pageCode), {
      phase: 'page',
      surface: 'bot',
      context: BOT_LABEL,
      authorized: false,
    });
    assert.equal(unauthorized.code, unauthorizedCode, `bot/unauthorized/${pageCode}`);
  }
});

test('bot 会话：not_found 未复核时不给 409（按已登录处理）', () => {
  const error = classifyFailure(failureOf('not_found'), {
    phase: 'page',
    surface: 'bot',
    context: BOT_LABEL,
  });
  assert.equal(error.code, 'web_changed');
  assert.match(error.message, /不是授权失效/);

  const unauthorized = classifyFailure(failureOf('not_found'), {
    phase: 'page',
    surface: 'bot',
    context: BOT_LABEL,
    authorized: false,
  });
  assert.match(unauthorized.message, /需要重新授权/);
});

test('needsAuthorizationProbe：恰好三个码需要先复核登录态', () => {
  const probed = PAGE_TABLE.map(([code]) => code).filter((code) =>
    needsAuthorizationProbe(failureOf(code)),
  );
  assert.deepEqual(probed.sort(), ['no_capability', 'not_found', 'web_changed']);
});

/* --------------------------------------------------------- 4. 阶段 / 结构 */

test('timeoutCodeForPhase：阶段 → 超时码的唯一表', () => {
  const expected: ReadonlyArray<readonly [TimeoutPhase, AdapterErrorCode]> = [
    ['connect', 'network'],
    ['navigation', 'network'],
    ['download', 'network'],
    ['scan', 'network'],
    ['page', 'web_changed'],
    ['search', 'web_changed'],
    ['status', 'web_changed'],
  ];
  for (const [phase, code] of expected) {
    assert.equal(timeoutCodeForPhase(phase), code, phase);
  }
});

test('launch 阶段：自检三态都归 browser_launch_failed，acquire 证据保留', () => {
  const error = new Error('Target page, context or browser has been closed <process did exit: 133>');
  for (const probe of [
    { ok: true, reason: null },
    { ok: false, reason: 'SIGTRAP (exit 133)' },
    null,
  ]) {
    const classified = classifyFailure(error, { phase: 'launch', surface: 'driver', probe });
    assert.equal(classified.code, 'browser_launch_failed');
    assert.match(classified.message, /<process did exit: 133>/);
  }
});

test('结构：码表与文本判据只有一份，driver 文件不再自带正则', () => {
  const failureSource = readFileSync(FAILURE_URL, 'utf8');
  const driverSource = readFileSync(DRIVER_URL, 'utf8');

  // 13 分支 switch 已经收成一张表：driver 文件里不再有 page code 的 case。
  assert.equal(/case 'message_not_loaded':/.test(driverSource), false);
  assert.equal(/adapterErrorFromMessage/.test(driverSource), false);
  // 三份 FLOOD_WAIT / 两份 CHANNEL_PRIVATE 的正则只剩 failure.ts 里的那一份。
  assert.equal(/FLOOD_WAIT_/.test(driverSource), false);
  assert.equal(/CHANNEL_PRIVATE/.test(driverSource), false);
  assert.equal((failureSource.match(/const FLOOD_WAIT_PATTERN =/g) ?? []).length, 1);
  // token 表里各一条（注释里提到旧副本不算）。
  assert.equal((failureSource.match(/'CHANNEL_PRIVATE'/g) ?? []).length, 1);
  assert.equal((failureSource.match(/'AUTH_KEY_UNREGISTERED'/g) ?? []).length, 1);
  assert.equal((failureSource.match(/'SESSION_EXPIRED'/g) ?? []).length, 1);
});
