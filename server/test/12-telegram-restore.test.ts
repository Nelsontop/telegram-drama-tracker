import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  markAuthRequired,
  resetTelegramSessionRevocation,
} from '../src/services/telegram.ts';
import { restoreTelegramSessionOnStartup } from '../src/services/telegram-restore.ts';
import { applyAdapterStateToSources } from '../src/services/sources.ts';
import { createTestApp } from '../src/testing/harness.ts';

function insertSource(channelKey: string, health: string): void {
  const now = nowIso();
  run(
    `INSERT INTO sources (channel_key, title, username, health, cursor_json, last_scan_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    channelKey,
    `频道 ${channelKey}`,
    channelKey,
    health,
    now,
    now,
  );
}

function sourceHealth(channelKey: string): string {
  const row = get<{ health: string }>(
    'SELECT health FROM sources WHERE channel_key = ?',
    channelKey,
  );
  return row?.health ?? 'missing';
}

test('重启窗口内的 disconnected 不会把来源误标为需要重新授权', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    insertSource('chan-restart', 'healthy');
    resetTelegramSessionRevocation();

    applyAdapterStateToSources('disconnected');
    assert.equal(sourceHealth('chan-restart'), 'healthy', '重启后未重连不应降级来源健康度');

    // Explicit revocation (admin logout / adapter unauthorized) must still demote.
    markAuthRequired('测试撤销');
    applyAdapterStateToSources('disconnected');
    assert.equal(sourceHealth('chan-restart'), 'reauth_required');

    // Successful (re)connect restores them to "unknown" pending the next scan.
    applyAdapterStateToSources('ready');
    assert.equal(sourceHealth('chan-restart'), 'unknown');
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('状态接口在未撤销时不会因适配器未连接而把来源标红', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    insertSource('chan-status', 'healthy');
    resetTelegramSessionRevocation();
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const status = await t.client.get('/api/telegram/status');
    assert.equal(status.status, 200);
    const body = status.body as { status: { state: string } };
    assert.equal(body.status.state, 'disconnected');
    assert.equal(sourceHealth('chan-status'), 'healthy');
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('mock 适配器启动时不尝试恢复真实浏览器会话', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const result = await restoreTelegramSessionOnStartup();
    assert.equal(result.restored, false);
    assert.match(String(result.reason), /mock/);
  } finally {
    await t.close();
  }
});
