import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterError } from '../src/adapters/types.ts';
import { withAdapterTimeout } from '../src/adapters/playwright.ts';
import { classifyFailure } from '../src/adapters/playwright/failure.ts';
import { classifyDownloadError } from '../src/services/download.ts';

/**
 * 切片 H2：下载期超时归为可重试网络错误 + 保留 web_changed 原因。
 *
 * 生产事故（task #129《后会友期》期下 seg1）里，`page.evaluate` 在读取下载流时
 * 卡到硬超时，被统一抛成 `web_changed` → 任务策略视为终态、不自动重试；
 * 且 `classifyDownloadError` 的 `web_changed` 分支丢弃了原始错误文本。
 *
 * 断言范围：
 *  - `withAdapterTimeout` 默认 `page` 阶段（`web_changed`），下载链路显式传 `download`（`network`）；
 *  - `classifyFailure` 对超时按阶段区分（download/navigation → network）；
 *  - `web_changed` 落库文案保留原始细节，但仍是 review（不自动重试）；
 *  - 既有 network / message_deleted 分类不被放宽或改写。
 */

const NEVER = new Promise<never>(() => {
  /* 永不 settle：由 withAdapterTimeout 的 10ms 定时器兜底 */
});

test('withAdapterTimeout: 默认超时抛 web_changed', async () => {
  await assert.rejects(
    () => withAdapterTimeout(NEVER, 10, '等待页面结构超时'),
    (error: unknown) => {
      assert.ok(error instanceof AdapterError);
      assert.equal(error.code, 'web_changed');
      assert.equal(error.message, '等待页面结构超时');
      return true;
    },
  );
});

test('withAdapterTimeout: 传 download 阶段时超时抛 network', async () => {
  await assert.rejects(
    () => withAdapterTimeout(NEVER, 10, '读取浏览器下载流超时', 'download'),
    (error: unknown) => {
      assert.ok(error instanceof AdapterError);
      assert.equal(error.code, 'network');
      assert.equal(error.message, '读取浏览器下载流超时');
      return true;
    },
  );
});

test('withAdapterTimeout: 未超时时原样返回结果', async () => {
  const value = await withAdapterTimeout(Promise.resolve('ok'), 10, '不应触发超时');
  assert.equal(value, 'ok');
});

test('classifyFailure: 下载阶段超时 → network（走网络重试预算）', () => {
  const error = classifyFailure(new Error('Timeout of 30000ms exceeded'), {
    phase: 'download',
    surface: 'driver',
  });
  assert.equal(error.code, 'network');
  assert.match(error.message, /Timeout of 30000ms exceeded/);
});

test('classifyFailure: 页面阶段超时仍是 web_changed（不放宽结构变更判定）', () => {
  const error = classifyFailure(new Error('Timeout of 30000ms exceeded'), {
    phase: 'page',
    surface: 'driver',
  });
  assert.equal(error.code, 'web_changed');
  assert.match(error.message, /等待页面结构超时（page）/);
});

test('classifyFailure: navigation/connect 超时行为不变', () => {
  const driver = (message: string, phase: 'navigation' | 'connect') =>
    classifyFailure(new Error(message), { phase, surface: 'driver' });
  assert.equal(driver('Timeout of 45000ms exceeded', 'navigation').code, 'network');
  assert.equal(driver('Timeout of 60000ms exceeded', 'connect').code, 'network');
});

test('classifyDownloadError: web_changed 保留原始细节，但仍是 review（不自动重试）', () => {
  const reason = '等待页面结构超时（download）：Timeout of 30000ms exceeded';
  const disposition = classifyDownloadError(new AdapterError('web_changed', reason));
  assert.equal(disposition.kind, 'review');
  assert.equal(disposition.code, 'web_changed');
  assert.match(disposition.message, /网页适配待更新，任务需要人工核对/);
  assert.match(disposition.message, /等待页面结构超时（download）/);
  assert.match(disposition.message, /Timeout of 30000ms exceeded/);
});

test('classifyDownloadError: 下载超时归 network 后仍走网络重试', () => {
  const error = classifyFailure(new Error('Timeout of 65000ms exceeded'), {
    phase: 'download',
    surface: 'driver',
  });
  const disposition = classifyDownloadError(error);
  assert.equal(disposition.kind, 'network');
  assert.equal(disposition.code, 'network');
});

test('classifyDownloadError: network / message_deleted 既有文案不变', () => {
  const network = classifyDownloadError(new AdapterError('network', '下载已取消'));
  assert.equal(network.kind, 'network');
  assert.equal(network.code, 'network');
  assert.equal(network.message, '下载已取消');

  const deleted = classifyDownloadError(new AdapterError('message_deleted', '来源消息不存在'));
  assert.equal(deleted.kind, 'fatal');
  assert.equal(deleted.code, 'message_deleted');
  assert.equal(deleted.message, '来源消息已删除');
});
