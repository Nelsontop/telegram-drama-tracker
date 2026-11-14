import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
  type WebAdapter,
} from '../src/adapters/types.ts';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { setAdapterForTests } from '../src/runtime.ts';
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
    `INSERT INTO sources (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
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

/* ------------------------------------------------ startup retry behaviour */

interface RestoreFakeAdapter extends WebAdapter {
  connectCalls: number;
}

function telegramStatus(
  state: TelegramConnectionState,
  accountLabel: string | null = null,
): TelegramStatus {
  return {
    state,
    mode: 'playwright',
    accountLabel,
    accountId: state === 'ready' ? 'test-account' : null,
    lastError: null,
    lastStateAt: nowIso(),
    buildFingerprint: null,
    capabilities: { qrLogin: true, scan: true, download: true, linkProbe: true },
  };
}

function createRestoreAdapter(hooks: {
  onConnect: (call: number) => void;
  onStatus: () => TelegramConnectionState;
}): RestoreFakeAdapter {
  const unused = (): never => {
    throw new Error('not used');
  };
  const adapter: RestoreFakeAdapter = {
    mode: 'playwright',
    connectCalls: 0,
    async connect() {
      adapter.connectCalls += 1;
      hooks.onConnect(adapter.connectCalls);
      return telegramStatus(hooks.onStatus());
    },
    async status() {
      return telegramStatus(hooks.onStatus());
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

/** Persisted authorization that survives a process restart. */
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

function eventCount(where: string): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE category = 'telegram' AND ${where}`,
  );
  return row?.n ?? 0;
}

test('自动恢复：失败后按退避重试，重试成功', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    let state: TelegramConnectionState = 'disconnected';
    const adapter = createRestoreAdapter({
      onConnect: (call) => {
        if (call <= 2) {
          state = 'error';
          throw new AdapterError(
            'web_changed',
            '等待 Telegram Web 登录/主界面就绪超时（60 秒）：最后识别状态 loading',
          );
        }
        state = 'ready';
      },
      onStatus: () => state,
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0, 0, 0] });

    assert.equal(result.restored, true);
    assert.equal(result.reason, null);
    assert.equal(adapter.connectCalls, 3, '两次失败后第三次成功');
    assert.equal(
      eventCount("message LIKE '%已自动恢复 Telegram 会话%'"),
      1,
      '成功事件只记一条',
    );
    assert.equal(
      eventCount("severity = 'warning' AND message LIKE '%自动恢复 Telegram 会话失败%'"),
      1,
      '首次失败只记一条 warning',
    );
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('自动恢复：全部尝试失败时停在次数上限，不逐次记 warning', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    let state: TelegramConnectionState = 'disconnected';
    const adapter = createRestoreAdapter({
      onConnect: () => {
        state = 'error';
        throw new AdapterError('web_changed', '等待 Telegram Web 登录/主界面就绪超时（60 秒）');
      },
      onStatus: () => state,
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0, 0, 0] });

    assert.equal(result.restored, false);
    assert.match(String(result.reason), /web_changed/);
    assert.equal(adapter.connectCalls, 4, '默认总尝试 4 次');
    assert.equal(
      eventCount("severity = 'warning' AND message LIKE '%自动恢复 Telegram 会话失败%'"),
      1,
      '失败链只记一条 warning，而不是每次一条',
    );
    const final = get<{ severity: string; message: string }>(
      `SELECT severity, message FROM events
        WHERE category = 'telegram' AND message LIKE '%已尝试 4 次%'
        ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(final, '最终失败事件存在');
    assert.equal(final.severity, 'error');
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('自动恢复：会话已撤销时不发起 connect', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    markAuthRequired('测试撤销');
    const adapter = createRestoreAdapter({
      onConnect: () => {
        throw new Error('must not connect');
      },
      onStatus: () => 'disconnected',
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0] });

    assert.equal(result.restored, false);
    assert.equal(result.reason, 'session revoked');
    assert.equal(adapter.connectCalls, 0);
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('自动恢复：从未授权时不发起 connect', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    const adapter = createRestoreAdapter({
      onConnect: () => {
        throw new Error('must not connect');
      },
      onStatus: () => 'disconnected',
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0] });

    assert.equal(result.restored, false);
    assert.equal(result.reason, 'no previous authorization');
    assert.equal(adapter.connectCalls, 0);
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('自动恢复：等待重试期间适配器已就绪时不再 connect 或重复记成功事件', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    let state: TelegramConnectionState = 'disconnected';
    const adapter = createRestoreAdapter({
      onConnect: (call) => {
        if (call === 1) {
          // A manual connect finishes in parallel (and holds the profile lock).
          state = 'ready';
          throw new AdapterError(
            'unsupported',
            'Chromium profile 目录正被其它进程占用或残留单实例锁',
          );
        }
        throw new Error('must not reconnect');
      },
      onStatus: () => state,
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0, 0, 0] });

    assert.equal(result.restored, true);
    assert.equal(adapter.connectCalls, 1, '已就绪时不得再次 connect');
    assert.equal(
      eventCount("message LIKE '%已自动恢复 Telegram 会话%'"),
      0,
      '手动连接已记成功事件，恢复流程不得重复记',
    );
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});

test('自动恢复：失败后状态为 qr_pending 时停止重试并提示重新扫码', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    resetTelegramSessionRevocation();
    seedAuthorizedProfile();
    let state: TelegramConnectionState = 'disconnected';
    const adapter = createRestoreAdapter({
      onConnect: () => {
        state = 'qr_pending';
        throw new AdapterError('web_changed', '无法识别 Telegram Web 登录主界面');
      },
      onStatus: () => state,
    });
    setAdapterForTests(adapter);

    const result = await restoreTelegramSessionOnStartup({ delaysMs: [0, 0, 0] });

    assert.equal(result.restored, false);
    assert.match(String(result.reason), /qr_pending/);
    assert.equal(adapter.connectCalls, 1, '会话已失效时不再重试');
    const warning = get<{ message: string }>(
      `SELECT message FROM events
        WHERE category = 'telegram' AND severity = 'warning'
        ORDER BY id DESC LIMIT 1`,
    );
    assert.ok(warning, '存在 warning 事件');
    assert.match(warning.message, /扫码/);
  } finally {
    resetTelegramSessionRevocation();
    await t.close();
  }
});
