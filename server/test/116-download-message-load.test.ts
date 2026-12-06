import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { messageHashForChannel } from '../src/adapters/playwright/web-state.ts';

/**
 * 切片：目标消息不在已加载历史窗口时，按消息链接强制加载一次再下载。
 *
 * 事故现场（16:35 31 秒 8 条、17:51 8 秒 8 条）：`startDownloadInPage` 拿不到
 * 消息体时统一返回 `attachment_unavailable`，但真实原因是「消息不在页面缓存」——
 * `getHistory` 回退只拿得到 100 个 mid，`getMessageByPeer` 对未加载消息返回
 * undefined。修复把这条分支改成 `message_not_loaded`，适配器再按
 * `#@channel/mid` 打开消息后重试；「消息读到但没有可下载文档」仍是
 * `attachment_unavailable`（终态，不重试）。
 *
 * 验证边界：本机起不了 Chromium，`forceLoadMessageByLinkInPage` 的页面行为
 * （hash 跳转、250ms 轮询、DOM `[data-mid]` 判据）**只能靠真实会话验证**，由
 * 18:31 扫描后的真实队列复核。这里只钉可离线验证的部分：纯函数映射 + 页面
 * 函数源码级回归锁（防止分支被改回 `attachment_unavailable`）。
 */

const WEB_STATE_URL = new URL('../src/adapters/playwright/web-state.ts', import.meta.url);
const PLAYWRIGHT_URL = new URL('../src/adapters/playwright.ts', import.meta.url);
const FAILURE_URL = new URL('../src/adapters/playwright/failure.ts', import.meta.url);

function readSource(url: URL): string {
  return readFileSync(url, 'utf8');
}

/** 截出某个导出的函数体（到下一个顶层 export 为止）。 */
function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}`);
  if (start < 0) throw new Error(`源码里找不到函数 ${name}`);
  const next = source.indexOf('\nexport ', start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

/* ------------------------------------------------------- messageHashForChannel */

test('messageHashForChannel: 用户名频道拼出消息链接 hash', () => {
  assert.equal(messageHashForChannel('luolimeimei', 4294986659), '#@luolimeimei/4294986659');
});

test('messageHashForChannel: 短 key / 数字 key / -100 前缀 / bot token / 非法 mid 一律 null', () => {
  // 用户名至少 4 位且字母开头。
  assert.equal(messageHashForChannel('abc', 42), null);
  assert.equal(messageHashForChannel('1chan', 42), null);
  // 数字 peer（-100… 与纯数字）拼不出 @username 链接。
  assert.equal(messageHashForChannel('-1001234567890', 42), null);
  assert.equal(messageHashForChannel('1001234567890', 42), null);
  // bot token 含 ':'（`123456:AA...`），不是用户名。
  assert.equal(messageHashForChannel('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', 42), null);
  assert.equal(messageHashForChannel('luolimeimei', 0), null);
  assert.equal(messageHashForChannel('luolimeimei', -7), null);
  assert.equal(messageHashForChannel('luolimeimei', Number.NaN), null);
  assert.equal(messageHashForChannel('luolimeimei', Number.POSITIVE_INFINITY), null);
});

/* ------------------------------------------- startDownloadInPage 源码级回归锁 */

test('PageFailureCode 增加 message_not_loaded', () => {
  const source = readSource(WEB_STATE_URL);
  const union = /export type PageFailureCode =([\s\S]*?);\n/.exec(source);
  assert.ok(union, '找不到 PageFailureCode 联合类型');
  assert.match(union[1]!, /'message_not_loaded'/);
});

test('startDownloadInPage: 查找失败返回 message_not_loaded（不是 attachment_unavailable）', () => {
  const body = extractFunction(readSource(WEB_STATE_URL), 'startDownloadInPage');
  assert.match(
    body,
    /return fail\(\s*'message_not_loaded',\s*`来源消息 mid=\$\{arg\.mid\} 不可读/,
    '历史窗口回退也找不到消息时必须返回 message_not_loaded，适配器才有机会按链接强制加载',
  );
  assert.doesNotMatch(
    body,
    /fail\(\s*'attachment_unavailable',\s*`来源消息 mid=/,
    '查找失败不能退回 attachment_unavailable：那会让任务按终态丢弃',
  );
});

test('startDownloadInPage: 消息读到但没有文档仍是 attachment_unavailable', () => {
  const body = extractFunction(readSource(WEB_STATE_URL), 'startDownloadInPage');
  const hits = body.match(/'attachment_unavailable'/g) ?? [];
  assert.equal(hits.length, 1, 'attachment_unavailable 只应保留「没有可下载文档」这一处');
  assert.match(
    body,
    /fail\(\s*'attachment_unavailable',\s*'来源消息没有可下载的文档/,
    '没有文档是终态：不得改成 message_not_loaded 触发无意义的重试',
  );
});

/* -------------------------------------------------- 适配器接线（源码级） */

test('download(): 只对 message_not_loaded 且非 bot 来源按链接强制加载并重试', () => {
  const source = readSource(PLAYWRIGHT_URL);
  assert.match(
    source,
    /if \(!start\.ok && start\.code === 'message_not_loaded' && request\.peerKind !== 'bot'\) \{/,
    '强制加载必须限定在 message_not_loaded 且非 bot 来源',
  );
  assert.match(
    source,
    /const hash = messageHashForChannel\(request\.channelKey, mid\);/,
    'hash 必须由 channelKey + mid 推导（数字 peer / bot token 得到 null 时跳过）',
  );
  assert.match(source, /page\.evaluate\(forceLoadMessageByLinkInPage, \{/);
  assert.match(source, /timeoutMs: 15_000/);
  // 加载成功后必须重新 evaluate 同一个页面函数，且参数取自同一组 startArg。
  assert.match(source, /if \(loaded\.ok\) \{[\s\S]{0,400}?page\.evaluate\(startDownloadInPage, startArg\)/);
});

test('download(): 按链接加载失败/超时归为可重试 network，并留 best-effort 事件', () => {
  const source = readSource(PLAYWRIGHT_URL);
  assert.match(
    source,
    /throw new AdapterError\('network', `按消息链接加载目标消息失败：\$\{message\}`\)/,
    'evaluate 抛错必须映射成 network（可重试），不能变成 unknown',
  );
  assert.match(source, /目标消息不在页面缓存，已按链接加载（\$\{loaded\.via\}）/);
  assert.match(source, /目标消息不在页面缓存，按链接加载失败：\$\{loaded\.reason\}/);
});

test('失败码表: message_not_loaded 有防御映射到 attachment_unavailable', () => {
  const source = readSource(FAILURE_URL);
  assert.match(
    source,
    /message_not_loaded: 'attachment_unavailable',/,
    '漏处理的 message_not_loaded 不能落到 default 变成 unknown',
  );
  assert.equal(
    /message_not_loaded[^\n]*'unknown'/.test(source),
    false,
    'message_not_loaded 不得映射成 unknown',
  );
});
