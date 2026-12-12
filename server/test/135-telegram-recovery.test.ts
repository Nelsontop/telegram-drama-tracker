/**
 * 运行期 Telegram 会话自愈（2026-12-11 P1 事故根因修复）。
 *
 * 事故：04:55Z 重启 → 启动恢复 4 次全失败 → 05:01:06Z 记 final error → 之后
 * **5 小时 38 分钟**没有任何 connect/restore 尝试（`telegram_profile.state='error'`
 * 不动，scheduler 每 2 分钟 `adapter_offline` 跳过全部订阅），直到人工重启。
 *
 * Covers:
 *  1. `error` + 退避到期 → connect 一次 → 镜像 `ready`、一条 info 恢复事件、
 *     来源从 `reauth_required` 回到 `unknown`；
 *  2. 失败 → 1 分钟内不重连、warning 只一条；时钟推过 1 分钟 → 再连（streak=2，退避 2 分钟）；
 *  3. `ready` → 不 connect，streak/退避清零；
 *  4. 未 arm / pause / revoked / 从未授权 / `qr_pending` / `starting` → 不 connect；
 *  5. `unsupported` → 下一次尝试在 30 分钟后（不是 2 分钟）；
 *  6. `telegramRecoveryHealth()` 字段与 `/api/health` 暴露值；
 *  7. connect 后落到 `qr_pending` → 记 warning、进入 paused、后续 tick 不再 connect；
 *  8. 单飞：一拍在飞时第二拍立即返回，`inFlight` 在 `finally` 清掉；
 *  9. pause 后人工扫码把会话推回 `ready`（不经过 `POST /connect`）→ 下一拍清 paused
 *     且不 connect，之后再崩溃仍能正常自愈（ready 判定必须排在 paused 之前）；
 * 10. 管理员主动断开（paused + `disconnected`）不会被自动拉起。
 *
 * 所有 tick 都用注入时钟，不真实 sleep。
 *
 * Run: node --test --test-concurrency=1 server/test/135-telegram-recovery.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
  type WebAdapter,
} from '../src/adapters/types.ts';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { setAdapterForTests } from '../src/runtime.ts';
import {
  markAuthRequired,
  refreshStatusFromAdapter,
  resetTelegramSessionRevocation,
} from '../src/services/telegram.ts';
import {
  HARD_FAILURE_DELAY_MS,
  RECOVERY_DELAYS_MS,
  armTelegramRecovery,
  pauseTelegramRecovery,
  resetTelegramRecoveryForTests,
  telegramRecoveryHealth,
  telegramRecoveryPaused,
  telegramRecoveryTick,
  type TelegramRecoveryHealth,
} from '../src/services/telegram-recovery.ts';
import { createTestApp } from '../src/testing/harness.ts';

/** 固定起点：事故当天 05:10Z（启动恢复 05:01:06Z 失败后的第一个运行期窗口）。 */
const T0 = Date.parse('2026-12-11T05:10:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

/* ------------------------------------------------------------- 测试基座 */

interface Clock {
  now(): number;
  advance(ms: number): void;
}

function makeClock(startMs: number = T0): Clock {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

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

/**
 * 持久化授权（`connected_at` 有值）+ 上一次会话停在 `state`。
 * `connectedAt: null` 模拟「从未授权」。
 */
function seedProfile(
  state: TelegramConnectionState = 'error',
  connectedAt: string | null = nowIso(),
): void {
  const now = nowIso();
  run(
    `INSERT INTO telegram_profile
       (id, profile_dir, state, account_label, account_id, build_fingerprint, last_error, last_state_at, connected_at)
     VALUES (1, 'browser-profile', ?, ?, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       state = excluded.state,
       account_label = excluded.account_label,
       account_id = excluded.account_id,
       last_error = NULL,
       last_state_at = excluded.last_state_at,
       connected_at = excluded.connected_at`,
    state,
    state === 'ready' ? '测试账号' : null,
    now,
    connectedAt,
  );
}

function profileState(): string {
  const row = get<{ state: string }>('SELECT state FROM telegram_profile WHERE id = 1');
  return row?.state ?? 'missing';
}

function eventCount(where: string): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE category = 'telegram' AND ${where}`,
  );
  return Number(row?.n ?? 0);
}

function lastEvent(where: string): { severity: string; message: string } | undefined {
  return get<{ severity: string; message: string }>(
    `SELECT severity, message FROM events WHERE category = 'telegram' AND ${where}
      ORDER BY id DESC LIMIT 1`,
  );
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
  };
}

interface RecoveryFakeAdapter extends WebAdapter {
  connectCalls: number;
  statusCalls: number;
}

/**
 * `test/12` 的 `createRestoreAdapter` 同形状：connect 决定会话落到哪个状态
 * （可抛 `AdapterError` 模拟失败），status 回报当前状态。
 */
function createRecoveryAdapter(hooks: {
  connect: (call: number) => TelegramConnectionState | Promise<TelegramConnectionState>;
  status?: () => TelegramConnectionState;
}): RecoveryFakeAdapter {
  const unused = (): never => {
    throw new Error('not used');
  };
  let state: TelegramConnectionState = 'disconnected';
  const adapter: RecoveryFakeAdapter = {
    mode: 'playwright',
    connectCalls: 0,
    statusCalls: 0,
    async connect() {
      adapter.connectCalls += 1;
      state = await hooks.connect(adapter.connectCalls);
      return telegramStatus(state);
    },
    async status() {
      adapter.statusCalls += 1;
      return telegramStatus((hooks.status ?? (() => state))());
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

function cleanup(): void {
  resetTelegramRecoveryForTests();
  resetTelegramSessionRevocation();
}

/* ------------------------------------------------------- 1) 到点自动恢复 */

test('135/1 运行期自愈：error 状态的授权 profile 到点自动重连，来源恢复为 unknown', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    insertSource('chan-recovery-1', 'reauth_required');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({ connect: () => 'ready' });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });

    assert.equal(adapter.connectCalls, 1, 'error 状态到期后必须尝试一次 connect');
    assert.equal(profileState(), 'ready', '成功恢复必须把适配器状态镜像回 telegram_profile');
    assert.equal(
      sourceHealth('chan-recovery-1'),
      'unknown',
      'applyAdapterStateToSources(ready) 把 reauth_required 恢复为 unknown',
    );

    const info = lastEvent("severity = 'info' AND message LIKE '%运行期自动恢复%'");
    assert.ok(info, '成功恢复必须记一条 info 事件');
    assert.match(info.message, /第 1 次尝试/);
    assert.equal(
      eventCount("severity = 'info' AND message LIKE '%运行期自动恢复%'"),
      1,
      '成功事件只记一条',
    );

    const health = telegramRecoveryHealth();
    assert.equal(health.streak, 0, '成功后失败链清零');
    assert.equal(health.nextAttemptAt, null, '成功后不再有待执行的退避');
    assert.equal(health.lastError, null);
    assert.deepEqual(RECOVERY_DELAYS_MS, [60_000, 120_000, 300_000, 600_000, 900_000]);
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------------------------------------- 2) 失败退避与告警节流 */

test('135/2 失败按 1/2 分钟退避，同一轮失败链只记一条 warning', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({
      connect: () => {
        throw new AdapterError('network', 'net::ERR_TIMED_OUT');
      },
      status: () => 'error',
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, '到期立即尝试');
    let health = telegramRecoveryHealth();
    assert.equal(health.streak, 1);
    assert.equal(health.attempts, 1);
    assert.equal(health.nextAttemptAt, new Date(T0 + MIN).toISOString(), '首次失败退避 1 分钟');
    assert.equal(
      eventCount("severity = 'warning' AND message LIKE '%自动重连失败%'"),
      1,
      '首次失败记一条 warning',
    );
    const warning = lastEvent("severity = 'warning' AND message LIKE '%自动重连失败%'");
    assert.match(String(warning?.message), /约 1 分钟后重试/);
    assert.match(String(warning?.message), /network/);

    // 退避未到期：一拍都不该 connect。
    clock.advance(30_000);
    await telegramRecoveryTick({ now: clock.now });
    clock.advance(MIN - 31_000);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, '1 分钟内不重连');

    // 推到 1 分钟：第二次尝试，退避变成 2 分钟，warning 仍然只有一条。
    clock.advance(1_000);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 2, '退避到期后再次 connect');
    health = telegramRecoveryHealth();
    assert.equal(health.streak, 2);
    assert.equal(health.attempts, 2);
    assert.equal(
      health.nextAttemptAt,
      new Date(T0 + MIN + 2 * MIN).toISOString(),
      '第二次失败退避 2 分钟',
    );
    assert.equal(
      eventCount("severity = 'warning' AND message LIKE '%自动重连失败%'"),
      1,
      '同一轮失败链只记第一条 warning',
    );

    // 再往后一拍：5 分钟档。
    clock.advance(2 * MIN);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 3);
    assert.equal(telegramRecoveryHealth().streak, 3);
    assert.equal(
      telegramRecoveryHealth().nextAttemptAt,
      new Date(T0 + MIN + 2 * MIN + 5 * MIN).toISOString(),
      '第三次失败退避 5 分钟',
    );
  } finally {
    cleanup();
    await t.close();
  }
});

/* -------------------------------------------------------- 3) ready 不动作 */

test('135/3 ready 会话不 connect，且把 streak/退避清零', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    let mode: TelegramConnectionState = 'error';
    const adapter = createRecoveryAdapter({
      connect: () => {
        throw new AdapterError('network', 'net::ERR_TIMED_OUT');
      },
      status: () => mode,
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(telegramRecoveryHealth().streak, 1, '先制造一条失败链');

    // 人已经在别的路径上把会话恢复到 ready（人工 connect / 扫码完成）。
    mode = 'ready';
    seedProfile('ready');
    clock.advance(MIN);
    await telegramRecoveryTick({ now: clock.now });

    assert.equal(adapter.connectCalls, 1, 'ready 时绝不再 connect');
    const health = telegramRecoveryHealth();
    assert.equal(health.streak, 0, 'ready 清零 streak');
    assert.equal(health.nextAttemptAt, null, 'ready 清零退避');
    assert.equal(health.pausedReason, null, 'ready 清零 pause');
  } finally {
    cleanup();
    await t.close();
  }
});

/* ------------------------------------------- 4) 不该动作的前置条件矩阵 */

test('135/4 未 arm / pause / revoked / 从未授权 / qr_pending / starting 都不 connect', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    const clock = makeClock();
    const adapter = createRecoveryAdapter({ connect: () => 'ready' });
    setAdapterForTests(adapter);

    // (a) 未 arm：启动恢复还没结算。
    seedProfile('error');
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 0, '未 arm 不动作');
    assert.equal(telegramRecoveryHealth().armed, false);

    // (b) pause（管理员主动断开 / 需要扫码）。
    armTelegramRecovery();
    pauseTelegramRecovery('管理员主动断开');
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 0, 'paused 不动作');
    assert.equal(telegramRecoveryHealth().pausedReason, '管理员主动断开');

    // (c) 已撤销：只能人来扫码。
    resetTelegramRecoveryForTests();
    seedProfile('disconnected');
    markAuthRequired('测试撤销');
    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 0, 'revoked 不动作');
    resetTelegramSessionRevocation();

    // (d) 从未授权（没有 connectedAt）。
    resetTelegramRecoveryForTests();
    seedProfile('error', null);
    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 0, '从未授权不动作');

    // (e) qr_pending / password_pending / starting：需要人，不碰。
    for (const state of ['qr_pending', 'password_pending', 'starting'] as const) {
      resetTelegramRecoveryForTests();
      seedProfile(state);
      armTelegramRecovery();
      await telegramRecoveryTick({ now: clock.now });
      assert.equal(adapter.connectCalls, 0, `${state} 不动作`);
    }
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------------------------------------- 5) 硬失败退到 30 分钟 */

test('135/5 unsupported 失败后下一次尝试在 30 分钟后，不是 2 分钟', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({
      connect: () => {
        throw new AdapterError(
          'unsupported',
          'Chromium profile 目录正被其它进程占用或残留单实例锁',
        );
      },
      status: () => 'error',
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1);
    const health = telegramRecoveryHealth();
    assert.equal(health.streak, 1);
    assert.equal(
      health.nextAttemptAt,
      new Date(T0 + HARD_FAILURE_DELAY_MS).toISOString(),
      '硬失败退避 30 分钟',
    );
    assert.equal(HARD_FAILURE_DELAY_MS, 30 * MIN);

    // 2 分钟档（普通失败的第二档）不该生效。
    clock.advance(2 * MIN);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, '2 分钟后不重试');

    clock.advance(HARD_FAILURE_DELAY_MS - 2 * MIN - 1_000);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, '30 分钟前 1 秒仍不重试');

    clock.advance(1_000);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 2, '满 30 分钟后才重试');
    assert.equal(telegramRecoveryHealth().streak, 2);
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------------------------------------- 6) 健康态与 /api/health */

test('135/6 telegramRecoveryHealth 与 /api/health 暴露的字段一致', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({
      connect: () => {
        throw new AdapterError('network', 'net::ERR_TIMED_OUT');
      },
      status: () => 'error',
    });
    setAdapterForTests(adapter);

    const before = await t.client.get('/api/health');
    assert.equal(before.status, 200);
    const beforeBody = before.body as { telegramRecovery: TelegramRecoveryHealth };
    assert.deepEqual(beforeBody.telegramRecovery, telegramRecoveryHealth());
    assert.equal(beforeBody.telegramRecovery.armed, false, '启动恢复结算前未 arm');
    assert.equal(beforeBody.telegramRecovery.nextAttemptAt, null);
    assert.equal(beforeBody.telegramRecovery.inFlight, false);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });

    const health = telegramRecoveryHealth();
    assert.equal(health.armed, true);
    assert.equal(health.pausedReason, null);
    assert.equal(health.inFlight, false, 'inFlight 必须在 finally 清掉');
    assert.equal(health.streak, 1);
    assert.equal(health.attempts, 1);
    assert.equal(health.lastAttemptAt, new Date(T0).toISOString());
    assert.equal(health.nextAttemptAt, new Date(T0 + MIN).toISOString());
    assert.match(String(health.lastError), /network/);

    const after = await t.client.get('/api/health');
    assert.equal(after.status, 200);
    const afterBody = after.body as { telegramRecovery: TelegramRecoveryHealth };
    assert.deepEqual(afterBody.telegramRecovery, health, '/api/health 必须暴露同一份内存态');
    assert.deepEqual(
      Object.keys(afterBody.telegramRecovery).sort(),
      [
        'armed',
        'attempts',
        'inFlight',
        'lastAttemptAt',
        'lastError',
        'nextAttemptAt',
        'pausedReason',
        'streak',
      ],
      '健康检查字段集合固定（前端/值守读它）',
    );
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------------------------------- 7) connect 后回到二维码界面 */

test('135/7 connect 后落到 qr_pending：记 warning、暂停自愈、后续 tick 不再 connect', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({
      connect: () => 'qr_pending',
      status: () => 'qr_pending',
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    await telegramRecoveryTick({ now: clock.now });

    assert.equal(adapter.connectCalls, 1);
    assert.equal(profileState(), 'qr_pending', '镜像状态与适配器一致');
    const health = telegramRecoveryHealth();
    assert.equal(health.pausedReason, '需要重新扫码/两步验证');
    assert.equal(health.nextAttemptAt, null, '暂停后不再保留退避计划');
    const warning = lastEvent("severity = 'warning' AND message LIKE '%需要重新扫码%'");
    assert.ok(warning, '转入人工处理必须记一条 warning');
    assert.match(String(warning?.message), /qr_pending/);

    // 一小时后仍然不自动 connect：等人工扫码，别把二维码界面刷掉。
    clock.advance(HOUR);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, 'paused 后不再自动重连');

    // 人工恢复（扫码 → ready）后路由会重新 arm：自愈重新接管且不重复 connect。
    armTelegramRecovery();
    seedProfile('ready');
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, 'ready 不 connect');
    assert.equal(telegramRecoveryHealth().pausedReason, null);
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------------------------------------------------- 8) 单飞 */

test('135/8 单飞：一拍在飞时第二拍立即返回，inFlight 在 finally 清掉', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = createRecoveryAdapter({
      connect: async (): Promise<TelegramConnectionState> => {
        await gate;
        return 'ready';
      },
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    const first = telegramRecoveryTick({ now: clock.now });
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, '第二拍被 inFlight 挡掉，不叠加 connect');
    assert.equal(telegramRecoveryHealth().inFlight, true);

    release();
    await first;
    assert.equal(adapter.connectCalls, 1);
    assert.equal(telegramRecoveryHealth().inFlight, false, 'inFlight 必须在 finally 清掉');
    assert.equal(telegramRecoveryHealth().streak, 0);
  } finally {
    cleanup();
    await t.close();
  }
});

/* --------------------- 9) paused 不能把「人工扫码已恢复」永久挡在门外 */

test('135/9 paused 后人工扫码把会话推回 ready：下一拍清 paused 且不 connect，之后崩溃仍能自愈', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('error');
    const clock = makeClock();
    let mode: TelegramConnectionState = 'error';
    const adapter = createRecoveryAdapter({
      connect: (call) => {
        // 第一次自动重连把会话带到二维码界面（需要人工扫码）。
        if (call === 1) return 'qr_pending';
        mode = 'ready';
        return 'ready';
      },
      status: () => mode,
    });
    setAdapterForTests(adapter);

    armTelegramRecovery();
    mode = 'qr_pending';
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1);
    assert.equal(
      telegramRecoveryHealth().pausedReason,
      '需要重新扫码/两步验证',
      '落到二维码界面后自动重连必须暂停',
    );

    // 管理员在页面上扫码（**不经过 POST /connect**）：适配器内存态变 ready，
    // 镜像由 UI 轮询 /api/telegram/status 更新。
    mode = 'ready';
    const mirrored = await refreshStatusFromAdapter();
    assert.equal(mirrored.state, 'ready');
    assert.equal(profileState(), 'ready', '镜像已由状态轮询写回 ready');

    // 下一拍：ready 判定排在 paused 之前 → 解除暂停，且绝不 connect。
    clock.advance(MIN);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1, 'paused→ready 的清理不能触发 connect');
    assert.equal(
      telegramRecoveryHealth().pausedReason,
      null,
      '人工扫码恢复后 pause 必须被清掉（否则它会留到进程重启）',
    );

    // 之后再崩溃：pause 已解除，运行期自愈必须能重新拉起会话。
    mode = 'error';
    await refreshStatusFromAdapter();
    assert.equal(profileState(), 'error');
    clock.advance(MIN);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 2, '崩溃后必须自动重连');
    assert.equal(profileState(), 'ready');
    assert.equal(telegramRecoveryHealth().streak, 0);
  } finally {
    cleanup();
    await t.close();
  }
});

/* ------------------------------------------- 11) R2：状态信号立刻刷新镜像 */

interface SignallingAdapter extends RecoveryFakeAdapter {
  /** 模拟适配器 setState/fail 里置的「状态动过」信号。 */
  pendingStateChange: boolean;
}

function withStateSignal(adapter: RecoveryFakeAdapter): SignallingAdapter {
  const signalling = adapter as SignallingAdapter;
  signalling.pendingStateChange = false;
  (signalling as unknown as { consumeStateChangeSignal: () => boolean }).consumeStateChangeSignal =
    () => {
      if (!signalling.pendingStateChange) return false;
      signalling.pendingStateChange = false;
      return true;
    };
  return signalling;
}

function telegramStateEvents(): Array<{ message: string }> {
  return all<{ message: string }>(
    `SELECT message FROM events WHERE category = 'telegram' AND message LIKE 'Telegram 状态变为%'
      ORDER BY id ASC`,
  );
}

test('135/11 R2：适配器状态变化信号 → 下一拍立刻把 disconnected 写进镜像（不等 5 分钟）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    // 镜像停在 ready（浏览器被外部杀掉之前就是这个状态）。
    seedProfile('ready');
    const clock = makeClock();
    const adapter = withStateSignal(
      createRecoveryAdapter({
        connect: () => {
          throw new AdapterError('network', 'net::ERR_TIMED_OUT');
        },
        status: () => 'disconnected',
      }),
    );
    setAdapterForTests(adapter);
    armTelegramRecovery();

    // 第一拍：ready 分支的首次低频复核照常发生（既有语义），本拍不 connect。
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(profileState(), 'disconnected');
    assert.equal(adapter.connectCalls, 0, 'ready 分支绝不在同一拍里 connect');
    const afterFirstTick = telegramStateEvents().length;
    assert.equal(afterFirstTick, 1, '首次复核写一条镜像状态事件');

    // 把镜像拨回 ready，模拟「掉线刚发生、5 分钟窗口还没到」的真实窗口。
    seedProfile('ready');
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(profileState(), 'ready', '没有信号时，5 分钟窗口内镜像不刷新（R2 的缺口本身）');
    assert.equal(adapter.connectCalls, 0, '镜像还停在 ready 时值守与自愈都以为一切正常');

    // 适配器状态变化（setState 置信号）→ 下一拍立刻复核写库，并顺着
    // disconnected 进入重连（connect 这里抛 network，退避 1 分钟）。
    adapter.pendingStateChange = true;
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(profileState(), 'disconnected', '镜像必须在一拍内写出真实状态');
    assert.equal(adapter.connectCalls, 1, 'disconnected 之后立刻进入重连路径');
    assert.equal(telegramRecoveryHealth().streak, 1);
    assert.equal(
      telegramStateEvents().length,
      afterFirstTick + 1,
      '一次状态变化只多写一条镜像事件',
    );

    // 信号被消费后不重复记录，后续拍回到 5 分钟低频复核节奏。
    clock.advance(1_000);
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(telegramStateEvents().length, afterFirstTick + 1);
  } finally {
    cleanup();
    await t.close();
  }
});

test('135/12 R2：telegramRecoveryPaused() 反映人工介入态（供值守区分预期断开）', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('disconnected');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({ connect: () => 'qr_pending' });
    setAdapterForTests(adapter);

    assert.equal(telegramRecoveryPaused(), false, '默认未暂停');

    armTelegramRecovery();
    pauseTelegramRecovery('管理员主动断开');
    assert.equal(telegramRecoveryPaused(), true, '管理员主动断开 → 暂停态');
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 0);
    assert.equal(telegramRecoveryPaused(), true);

    // 人工 connect（POST /connect 会 arm）后暂停解除。
    armTelegramRecovery();
    assert.equal(telegramRecoveryPaused(), false);

    // 落到二维码界面：暂停 + 暂停态对值守可见（state 会停在 qr_pending，不建单）。
    await telegramRecoveryTick({ now: clock.now });
    assert.equal(adapter.connectCalls, 1);
    assert.equal(telegramRecoveryPaused(), true);
    assert.equal(profileState(), 'qr_pending');
  } finally {
    cleanup();
    await t.close();
  }
});

test('135/10 管理员主动断开（paused + disconnected）不会被自动拉起', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    cleanup();
    seedProfile('disconnected');
    const clock = makeClock();
    const adapter = createRecoveryAdapter({ connect: () => 'ready' });
    setAdapterForTests(adapter);

    // 路由顺序：先 pause 再 disconnect —— 这里直接复现暂停后的持久化状态。
    armTelegramRecovery();
    pauseTelegramRecovery('管理员主动断开');
    await telegramRecoveryTick({ now: clock.now });
    clock.advance(HOUR);
    await telegramRecoveryTick({ now: clock.now });

    assert.equal(adapter.connectCalls, 0, 'paused + disconnected 时绝不 connect');
    assert.equal(telegramRecoveryHealth().pausedReason, '管理员主动断开');
  } finally {
    cleanup();
    await t.close();
  }
});
