import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Route } from 'playwright-core';
import {
  TRACKER_DOMAINS,
  defaultLaunchArgs,
  isTrackerHost,
  resolveProxySettings,
  trackerRouteHandler,
} from '../src/adapters/playwright/browser.ts';

/**
 * 这批用例只覆盖 Chromium 启动参数、代理解析与请求层拦截这三条纯函数路径：
 *   - defaultLaunchArgs 默认注入 --host-resolver-rules（广告/统计域名黑洞），
 *     且规则里绝不能出现 telegram.org / t.me，否则会直接把 Telegram 自己整站打死；
 *   - CHROMIUM_ALLOW_TRACKERS=1 能临时放开黑洞，方便排查页面加载问题；
 *   - CHROMIUM_NO_SANDBOX=1 仍然只追加 no-sandbox 两个开关；
 *   - resolveProxySettings 只接受 http/https/socks4/socks5；
 *   - TRACKER_DOMAINS / isTrackerHost / trackerRouteHandler 是代理场景下真正生效的
 *     请求层拦截（不启动浏览器、不产生网络请求）。
 * 真实 Chromium 启动、socks5 出网成功与否属于线上实测项，不在这里断言。
 */

const RESOLVER_PREFIX = '--host-resolver-rules=';

function resolverRuleArgs(args: string[]): string[] {
  return args.filter((arg) => arg.startsWith(RESOLVER_PREFIX));
}

test('defaultLaunchArgs 默认注入唯一一条 --host-resolver-rules 黑洞规则', () => {
  const args = defaultLaunchArgs({});
  assert.ok(Array.isArray(args));
  assert.ok(args.length > 0);

  const resolverArgs = resolverRuleArgs(args);
  assert.equal(resolverArgs.length, 1, '只允许一条 --host-resolver-rules，重复会互相覆盖');

  const rules = resolverArgs[0].slice(RESOLVER_PREFIX.length);
  assert.ok(rules.length > 0);
  assert.ok(rules.includes('MAP *.facebook.com ~NOTFOUND'));
  assert.ok(rules.includes('MAP *.criteo.com ~NOTFOUND'));

  // 每条规则都必须是 “MAP <域名模式> ~NOTFOUND”，避免半截规则被 Chromium 静默忽略。
  const entries = rules.split(',').map((entry) => entry.trim());
  assert.ok(entries.length >= 10, `规则条数过少：${entries.length}`);
  for (const entry of entries) {
    assert.match(entry, /^MAP \S+ ~NOTFOUND$/, `规则格式不对：${entry}`);
  }

  // 关键负向断言：黑洞规则不能波及 Telegram 自身。
  assert.equal(rules.includes('telegram.org'), false);
  assert.equal(rules.includes('t.me'), false);
  const joined = args.join('\n');
  assert.equal(joined.includes('telegram.org'), false);
  assert.equal(joined.includes('t.me'), false);
});

test('CHROMIUM_ALLOW_TRACKERS=1 时不注入 --host-resolver-rules', () => {
  const args = defaultLaunchArgs({ CHROMIUM_ALLOW_TRACKERS: '1' });
  assert.equal(resolverRuleArgs(args).length, 0);
  assert.equal(
    args.some((arg) => arg.includes('host-resolver-rules')),
    false,
  );
  // 其它默认开关不受影响。
  assert.ok(args.includes('--no-first-run'));
  assert.equal(args.includes('--no-sandbox'), false);
});

test('CHROMIUM_NO_SANDBOX=1 时追加 --no-sandbox', () => {
  const args = defaultLaunchArgs({ CHROMIUM_NO_SANDBOX: '1' });
  assert.ok(args.includes('--no-sandbox'));
  // 黑洞规则与 no-sandbox 互不影响，仍然只有一条。
  assert.equal(resolverRuleArgs(args).length, 1);
});

test('resolveProxySettings 只解析受支持的代理协议', () => {
  const socks = resolveProxySettings({ TELEGRAM_PROXY_SERVER: 'socks5://127.0.0.1:20170' });
  assert.deepEqual(socks, { server: 'socks5://127.0.0.1:20170' });

  const http = resolveProxySettings({ TELEGRAM_PROXY_SERVER: 'http://127.0.0.1:7890' });
  assert.deepEqual(http, { server: 'http://127.0.0.1:7890' });

  assert.equal(resolveProxySettings({ TELEGRAM_PROXY_SERVER: 'ftp://127.0.0.1:20170' }), null);
  assert.equal(resolveProxySettings({ TELEGRAM_PROXY_SERVER: 'not-a-url' }), null);
  assert.equal(resolveProxySettings({}), null);
});

test('isTrackerHost 命中 apex 与任意子域，不误伤相似域名与 Telegram 自身', () => {
  assert.equal(isTrackerHost('www.facebook.com'), true);
  assert.equal(isTrackerHost('facebook.com'), true);
  assert.equal(isTrackerHost('notfacebook.com'), false);
  assert.equal(isTrackerHost('telegram.org'), false);
  assert.equal(isTrackerHost('t.me'), false);
  assert.equal(isTrackerHost(''), false);

  // 大小写与 FQDN 尾部点、深层子域
  assert.equal(isTrackerHost('WWW.Facebook.COM.'), true);
  assert.equal(isTrackerHost('connect.facebook.net'), true);
  assert.equal(isTrackerHost('s3.t.img.example.cnzz.com'), true);
  // 后缀伪装：把埋点域名当前缀的第三方域名不能命中
  assert.equal(isTrackerHost('facebook.com.evil.example'), false);
  assert.equal(isTrackerHost('example.com'), false);
});

test('TRACKER_DOMAINS 保持 20 条，且派生的解析层规则原样保留', () => {
  assert.equal(TRACKER_DOMAINS.length, 20);
  const resolverArgs = resolverRuleArgs(defaultLaunchArgs({}));
  assert.equal(resolverArgs.length, 1);
  const rules = resolverArgs[0].slice(RESOLVER_PREFIX.length);
  assert.ok(rules.includes('MAP *.facebook.com ~NOTFOUND'));
  assert.ok(rules.includes('MAP *.51.la ~NOTFOUND'));
  assert.ok(rules.includes('MAP *.umeng.com ~NOTFOUND'));
});

test('trackerRouteHandler 在请求层 abort 埋点域名、放行内容页', async () => {
  const calls: Array<{ action: 'abort' | 'continue'; url: string }> = [];
  const fakeRoute = (url: string): Route =>
    ({
      request: () => ({ url: () => url }),
      abort: async () => {
        calls.push({ action: 'abort', url });
      },
      continue: async () => {
        calls.push({ action: 'continue', url });
      },
    }) as unknown as Route;

  await trackerRouteHandler(fakeRoute('https://www.facebook.com/tr?id=1'));
  await trackerRouteHandler(fakeRoute('https://baike.baidu.com/item/x'));
  // URL 解析失败按普通请求放行，不能抛错也不能 abort。
  await trackerRouteHandler(fakeRoute('not-a-url'));

  assert.deepEqual(
    calls.map((call) => call.action),
    ['abort', 'continue', 'continue'],
  );
});
