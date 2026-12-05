/**
 * R3：认领前不看 Telegram 授权状态 —— 2026-12-05 重启窗口回归。
 *
 * 现场（data/app.db + events + task_attempts + logs/app.log，Lead 已核实）：
 *   08:11:46 进程重启，`startWorkerLoop()` 早于 `restoreTelegramSessionOnStartup()`
 *   启动，worker 每秒 tick；08:11:49 / 08:11:52 / 08:12:01 连续认领
 *   #168 / #170 / #171，三条全部在 0.3 秒内以 `not_connected` 失败（Telegram 还没
 *   授权），白烧 attempts / hard_failures；08:12:02 `promoteWaitingTasks` 看到
 *   adapter ready 又把它们翻回 `retry_scheduled`。2026-11-08 02:07–03:42 出现过同
 *   形态（#100–#103 连续 downloading → waiting_auth）。
 *
 * 本用例钉住 `services/download-gate.ts` + `workers/download-worker.ts` 的契约：
 *   1. `downloadReadiness`：ready 透传；adapter 抛错不抛；disconnected /
 *      qr_pending / error 都不算 ready；3000ms 缓存（TTL 内只问一次 status），
 *      环境变量可覆盖且非法值回落；单次 status 超时视为未就绪；
 *   2. `parkTasksBlockedByAuth`：只把「可运行」行落到 waiting_auth(not_connected)，
 *      不动 attempts / hard_failures / network_retries / recovery_retries，不碰
 *      在飞/已持有租约/未到期的行，并写「等待 Telegram 授权」事件；
 *   3. tick 门禁：未授权时**不认领**（不设 inFlight、不调 claimAndProcessOne）——
 *      这正是不再白烧尝试的那条断言；授权恢复后由既有 promote 反向拉起并完成；
 *   4. 空闲短路：没有任何可运行任务时，tick 不得去读 adapter.status。
 *
 * Run: node --test --test-concurrency=1 server/test/113-download-claim-gate.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { MockTelegramAdapter } from '../src/adapters/mock.ts';
import type {
  TelegramConnectionState,
  TelegramStatus,
  WebAdapter,
} from '../src/adapters/types.ts';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { getAdapter, setAdapterForTests } from '../src/runtime.ts';
import {
  downloadReadiness,
  hasRunnableDownloadTask,
  parkTasksBlockedByAuth,
  resetDownloadReadinessCacheForTests,
  setDownloadReadinessCacheTtlForTests,
} from '../src/services/download-gate.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTask } from '../src/services/task-queue.ts';
import {
  awaitDownloadWorkerIdle,
  downloadTick,
  downloadWorkerInFlight,
  resetDownloadWorkerDepsForTests,
  setDownloadWorkerDepsForTests,
} from '../src/workers/download-worker.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  seedTelegramReadyState,
  type TestApp,
} from '../src/testing/harness.ts';

const PASSWORD = 'test-password-123';

/* ------------------------------------------------------------------ */
/* 适配器与行断言助手                                                  */
/* ------------------------------------------------------------------ */

function mockAdapter(): MockTelegramAdapter {
  const adapter = getAdapter();
  assert.ok(adapter instanceof MockTelegramAdapter, '测试必须运行在 mock 适配器上');
  return adapter;
}

function adapterStatus(
  state: TelegramConnectionState,
  lastError: string | null = null,
): TelegramStatus {
  return {
    state,
    mode: 'mock',
    accountLabel: null,
    accountId: null,
    lastError,
    lastStateAt: nowIso(),
    buildFingerprint: null,
    capabilities: { qrLogin: true, scan: true, download: true, linkProbe: true },
  };
}

/** 最小适配器替身：只有 status 有意义，其余成员用不到（close 时会调 shutdown）。 */
function fakeAdapter(status: () => Promise<TelegramStatus>): WebAdapter {
  return {
    mode: 'mock',
    status,
    shutdown: async () => undefined,
  } as unknown as WebAdapter;
}

interface TaskRowShape {
  state: string;
  attempts: number;
  hard_failures: number;
  network_retries: number;
  recovery_retries: number;
  error_code: string | null;
  error_message: string | null;
  next_retry_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  generation: number;
}

function taskRow(taskId: number): TaskRowShape {
  const row = get<TaskRowShape>('SELECT * FROM download_tasks WHERE id = ?', taskId);
  assert.ok(row, `任务 #${taskId} 不存在`);
  return row;
}

function countAttempts(taskId: number): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?',
    taskId,
  );
  return Number(row?.n ?? 0);
}

function taskEventMessage(taskId: number, pattern: string): string | null {
  const row = get<{ message: string }>(
    `SELECT message FROM events
      WHERE category = 'task' AND ref_id = ? AND message LIKE ?
      ORDER BY id DESC LIMIT 1`,
    String(taskId),
    `%${pattern}%`,
  );
  return row?.message ?? null;
}

/* ------------------------------------------------------------------ */
/* 端到端场景：一条真正的可下载任务                                     */
/* ------------------------------------------------------------------ */

interface Scene {
  t: TestApp;
  taskId: number;
  close(): Promise<void>;
}

let sequence = 0;

async function createQueuedTask(options: { telegramReady: boolean }): Promise<Scene> {
  const t = await createTestApp({ telegramReady: options.telegramReady });
  // 合成 MP4 只有几 KB：生产 500 MiB 下限会先把候选判成「太小」。
  updateSettings({ minDownloadSizeMb: 0 });
  sequence += 1;
  const channelKey = `gatechannel${sequence}`;
  const messageKey = String(7000 + sequence);
  const attachmentKey = `gate-att-${sequence}`;
  const content = makeMp4({ episode: 1, paddingBytes: 4096 });
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey, title: '门禁测试频道', username: `@gate${sequence}` }],
    messages: {
      [channelKey]: [
        {
          messageKey,
          text: '门禁测试 第1集 1080p',
          attachments: [{ attachmentKey, fileName: `gate-${sequence}.mp4`, content }],
        },
      ],
    },
  });
  const now = nowIso();
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '门禁测试频道', NULL, 'healthy', NULL, ?, ?)`,
      channelKey,
      now,
      now,
    ).lastInsertRowid,
  );
  const dramaId = Number(
    run(
      `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
       VALUES (?, 2026, 1, 'watching', ?, ?)`,
      `门禁测试剧${sequence}`,
      now,
      now,
    ).lastInsertRowid,
  );
  const subscriptionId = Number(
    run(
      `INSERT INTO subscriptions
         (drama_id, source_id, quality_pref, start_episode, schedule_interval_seconds,
          timezone, enabled, rule_version, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 0, 1, ?, ?)`,
      dramaId,
      sourceId,
      now,
      now,
    ).lastInsertRowid,
  );
  const candidateId = Number(
    run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '门禁测试 第1集 1080p', '1080p', ?, ?, ?, 'matched',
               '门禁测试候选', 'auto', 1, 1, ?, ?)`,
      subscriptionId,
      sourceId,
      dramaId,
      messageKey,
      `https://t.me/${channelKey}/${messageKey}`,
      content.length,
      attachmentKey,
      `gate-${sequence}.mp4`,
      now,
      now,
    ).lastInsertRowid,
  );
  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const created = await t.client.post(`/api/candidates/${candidateId}/download`, undefined, {
    cookie: `drama_session=${encodeURIComponent(session.token)}`,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const taskId = (created.body as { task: { id: number } }).task.id;
  return { t, taskId, close: () => t.close() };
}

/* ------------------------------------------------------------------ */
/* 1. downloadReadiness 纯函数/缓存                                     */
/* ------------------------------------------------------------------ */

test('downloadReadiness：ready 透传、adapter 抛错不抛、未授权三态都不算 ready', async () => {
  const t = await createTestApp();
  try {
    const original = getAdapter();

    setAdapterForTests(fakeAdapter(async () => adapterStatus('ready')));
    resetDownloadReadinessCacheForTests();
    assert.deepEqual(await downloadReadiness(), { ready: true, state: 'ready', reason: null });

    setAdapterForTests(
      fakeAdapter(async () => {
        throw new Error('adapter exploded');
      }),
    );
    resetDownloadReadinessCacheForTests();
    const thrown = await downloadReadiness();
    assert.equal(thrown.ready, false, 'adapter 抛错必须是「未就绪」，不能让 tick 崩');
    assert.equal(thrown.state, null);
    assert.match(String(thrown.reason), /adapter exploded/);

    for (const state of ['disconnected', 'qr_pending', 'error'] as const) {
      setAdapterForTests(fakeAdapter(async () => adapterStatus(state, '页面未授权')));
      resetDownloadReadinessCacheForTests();
      const readiness = await downloadReadiness();
      assert.equal(readiness.ready, false, `${state} 不许算 ready`);
      assert.equal(readiness.state, state);
    }

    setAdapterForTests(original);
  } finally {
    await t.close();
  }
});

test('downloadReadiness：TTL 内只问一次 status、过期重查、环境变量可覆盖且非法值回落', async () => {
  const t = await createTestApp();
  try {
    const original = getAdapter();
    let calls = 0;
    setAdapterForTests(
      fakeAdapter(async () => {
        calls += 1;
        return adapterStatus('ready');
      }),
    );

    // 假时钟：显式给 now seam，避免依赖真实 3s 等待。
    let at = 1_000_000;
    const clock = (): number => at;

    resetDownloadReadinessCacheForTests();
    setDownloadReadinessCacheTtlForTests(3_000);
    assert.equal((await downloadReadiness(clock)).ready, true);
    assert.equal(calls, 1);
    at += 1_000;
    await downloadReadiness(clock);
    assert.equal(calls, 1, 'TTL 内必须复用缓存，不得再打 adapter.status');
    at += 2_500;
    await downloadReadiness(clock);
    assert.equal(calls, 2, 'TTL 过期后必须重新查询');

    // 环境变量覆盖 TTL=0 → 每次都要真查。
    resetDownloadReadinessCacheForTests();
    process.env.DOWNLOAD_READY_CACHE_MS = '0';
    at += 10;
    await downloadReadiness(clock);
    at += 10;
    await downloadReadiness(clock);
    assert.equal(calls, 4, 'TTL=0 必须禁用缓存');

    // 非法值回落默认 3000ms（命中缓存），而不是被当成 0 禁用。
    process.env.DOWNLOAD_READY_CACHE_MS = 'not-a-number';
    resetDownloadReadinessCacheForTests();
    at += 10;
    await downloadReadiness(clock);
    at += 10;
    await downloadReadiness(clock);
    assert.equal(calls, 5, '非法值必须回落 3000ms 默认');

    setAdapterForTests(original);
  } finally {
    delete process.env.DOWNLOAD_READY_CACHE_MS;
    resetDownloadReadinessCacheForTests();
    await t.close();
  }
});

test('downloadReadiness：status 卡死按超时处理（未就绪 + reason 含 timeout + 迟到 rejection 不炸）', async () => {
  const t = await createTestApp();
  try {
    const original = getAdapter();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    process.env.DOWNLOAD_READY_TIMEOUT_MS = '40';
    try {
      const pending: { reject: ((error: unknown) => void) | null } = { reject: null };
      setAdapterForTests(
        fakeAdapter(
          () =>
            new Promise<TelegramStatus>((_resolve, reject) => {
              pending.reject = reject;
            }),
        ),
      );
      resetDownloadReadinessCacheForTests();
      const startedAt = Date.now();
      const readiness = await downloadReadiness();
      const elapsed = Date.now() - startedAt;
      assert.equal(readiness.ready, false, '超时必须算未就绪');
      assert.equal(readiness.state, null);
      assert.match(String(readiness.reason), /timeout/);
      assert.ok(elapsed < 2_000, `超时保护必须及时返回，实际 ${elapsed}ms`);

      // 超时之后 adapter 才拒绝：不得变成未处理 rejection 把进程带崩。
      pending.reject?.(new Error('late boom'));
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(unhandled, []);

      setAdapterForTests(original);
    } finally {
      delete process.env.DOWNLOAD_READY_TIMEOUT_MS;
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    resetDownloadReadinessCacheForTests();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. 可运行判定与授权落库（SQL 语义）                                   */
/* ------------------------------------------------------------------ */

test('parkTasksBlockedByAuth：只把可运行行落到 waiting_auth，不动预算与在飞行', async () => {
  const t = await createTestApp();
  try {
    const queued = createTask({
      idempotencyKey: 'gate:queued',
      targetPath: 'gate/queued.mp4',
      state: 'queued',
    }).task.id;
    const dueRetry = createTask({
      idempotencyKey: 'gate:due',
      targetPath: 'gate/due.mp4',
      state: 'retry_scheduled',
    }).task.id;
    const futureRetry = createTask({
      idempotencyKey: 'gate:future',
      targetPath: 'gate/future.mp4',
      state: 'retry_scheduled',
    }).task.id;
    run(
      'UPDATE download_tasks SET next_retry_at = ? WHERE id = ?',
      new Date(Date.now() + 600_000).toISOString(),
      futureRetry,
    );
    const downloading = createTask({
      idempotencyKey: 'gate:downloading',
      targetPath: 'gate/downloading.mp4',
      state: 'downloading',
    }).task.id;
    run(
      'UPDATE download_tasks SET lease_owner = ?, lease_expires_at = ?, attempts = 1 WHERE id = ?',
      'worker-live',
      new Date(Date.now() + 60_000).toISOString(),
      downloading,
    );
    const verifying = createTask({
      idempotencyKey: 'gate:verifying',
      targetPath: 'gate/verifying.mp4',
      state: 'verifying',
    }).task.id;
    // 预算计数刻意写成非 0：落 waiting_auth 后必须原样保留。
    run(
      'UPDATE download_tasks SET attempts = 2, hard_failures = 1, network_retries = 3, recovery_retries = 2 WHERE id = ?',
      dueRetry,
    );

    assert.equal(hasRunnableDownloadTask(), true);
    assert.equal(hasRunnableDownloadTask(new Date(Date.now() - 3_600_000)), true);

    const parked = await parkTasksBlockedByAuth();
    assert.equal(parked, 2, '只有 queued + 到期的 retry_scheduled 可运行');

    const queuedRow = taskRow(queued);
    assert.equal(queuedRow.state, 'waiting_auth');
    assert.equal(queuedRow.error_code, 'not_connected');
    assert.equal(queuedRow.error_message, 'Telegram 尚未授权，等待授权恢复后自动重试');
    assert.equal(queuedRow.next_retry_at, null);
    assert.equal(queuedRow.lease_owner, null);
    assert.equal(queuedRow.attempts, 0, '落 waiting_auth 不得消耗 attempts');
    assert.equal(queuedRow.hard_failures, 0);

    const dueRow = taskRow(dueRetry);
    assert.equal(dueRow.state, 'waiting_auth');
    assert.equal(dueRow.attempts, 2, 'attempts 必须原样保留');
    assert.equal(dueRow.hard_failures, 1, 'hard_failures 必须原样保留');
    assert.equal(dueRow.network_retries, 3);
    assert.equal(dueRow.recovery_retries, 2);

    assert.equal(taskRow(futureRetry).state, 'retry_scheduled', '未到重试时间不得落库');
    assert.ok(taskRow(futureRetry).next_retry_at !== null);
    const downloadingRow = taskRow(downloading);
    assert.equal(downloadingRow.state, 'downloading', '在飞任务不得被门禁碰');
    assert.equal(downloadingRow.lease_owner, 'worker-live');
    assert.equal(taskRow(verifying).state, 'verifying');

    // 事件文案是用户可见的「等待授权」提示，不能只是裸状态变更。
    const message = taskEventMessage(queued, '等待 Telegram 授权');
    assert.ok(message, '必须记录「等待 Telegram 授权后自动重试」事件');
    assert.equal(message, `任务 #${queued} 等待 Telegram 授权后自动重试`);

    // 全部落库之后队列里没有可运行行了。
    assert.equal(hasRunnableDownloadTask(), false);
    assert.equal(await parkTasksBlockedByAuth(), 0);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. 重启窗口端到端：未授权 tick 不认领、恢复后自动完成                */
/* ------------------------------------------------------------------ */

test('重启窗口回归：未授权 tick 不认领（attempts=0、无 task_attempts、无下载请求），授权恢复后完成', async () => {
  const scene = await createQueuedTask({ telegramReady: false });
  try {
    resetDownloadReadinessCacheForTests();
    const adapter = mockAdapter();
    assert.equal(taskRow(scene.taskId).state, 'queued');

    // 08:11:49 那一刻：worker 已经 tick，但 Telegram 还没授权。
    await downloadTick();
    await awaitDownloadWorkerIdle();

    const parked = taskRow(scene.taskId);
    assert.equal(parked.state, 'waiting_auth', JSON.stringify(parked));
    assert.equal(parked.error_code, 'not_connected');
    assert.equal(parked.error_message, 'Telegram 尚未授权，等待授权恢复后自动重试');
    assert.equal(parked.next_retry_at, null);
    assert.equal(parked.attempts, 0, '未授权不得白烧 attempts（现场是 attempts=2 / hard_failures=1）');
    assert.equal(parked.hard_failures, 0, '未授权不得消耗 hard_failures');
    assert.equal(parked.lease_owner, null, '从未认领过，不该有租约');
    assert.equal(countAttempts(scene.taskId), 0, '不得写 task_attempts（现场凭空空耗一次硬失败）');
    assert.equal(adapter.downloadRequests.length, 0, '不得向适配器发起下载');
    assert.equal(downloadWorkerInFlight(), false, '门禁路径不得设置 inFlight');
    assert.ok(taskEventMessage(scene.taskId, '等待 Telegram 授权'), '用户可见事件必须落库');

    // 已落 waiting_auth 的任务不再算「可运行」，下一个空转 tick 直接短路。
    assert.equal(hasRunnableDownloadTask(), false);

    // 08:12:03 会话恢复（模拟进程重启后已授权的 profile：新适配器首次
    // loadState 读到 ready；旧实例把 disconnected 缓存在内存里）。
    await seedTelegramReadyState(scene.t.dataDir);
    setAdapterForTests(new MockTelegramAdapter(scene.t.dataDir));
    resetDownloadReadinessCacheForTests();

    await downloadTick();
    await awaitDownloadWorkerIdle();

    const done = taskRow(scene.taskId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.attempts, 1, '恢复后只应该有一次真正的尝试');
    assert.equal(done.hard_failures, 0);
    assert.equal(
      mockAdapter().downloadRequests.length,
      1,
      '恢复后必须真的走一次适配器下载',
    );
    assert.equal(countAttempts(scene.taskId), 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 不误伤正常路径                                                    */
/* ------------------------------------------------------------------ */

test('不误伤正常路径：已授权时第一次 tick 就认领并完成（attempts=1）', async () => {
  const scene = await createQueuedTask({ telegramReady: true });
  try {
    resetDownloadReadinessCacheForTests();
    await downloadTick();
    await awaitDownloadWorkerIdle();
    const done = taskRow(scene.taskId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.attempts, 1);
    assert.equal(mockAdapter().downloadRequests.length, 1);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5. 空闲短路：没有可运行任务时不得读 adapter.status                    */
/* ------------------------------------------------------------------ */

test('空闲短路：没有可运行任务时不打 adapter.status、不认领', async () => {
  const t = await createTestApp();
  try {
    resetDownloadReadinessCacheForTests();
    const adapter = mockAdapter();
    let statusCalls = 0;
    const originalStatus = adapter.status.bind(adapter);
    (adapter as unknown as { status: () => Promise<TelegramStatus> }).status = async () => {
      statusCalls += 1;
      return originalStatus();
    };
    let claimCalls = 0;
    setDownloadWorkerDepsForTests({
      ensureStartupReconcile: async () => undefined,
      reclaimExpiredLeases: async () => 0,
      promoteWaitingTasks: async () => ({ network: 0, auth: 0, storage: 0, awaitingManual: 0 }),
      readiness: async () => {
        throw new Error('idle tick must not ask the adapter for readiness');
      },
      claimAndProcessOne: async () => {
        claimCalls += 1;
        return null;
      },
    });
    try {
      await downloadTick();
      await awaitDownloadWorkerIdle();
      assert.equal(claimCalls, 0, '空闲 tick 不得认领');
      assert.equal(statusCalls, 0, '空闲 tick 不得读 adapter.status');
      assert.equal(downloadWorkerInFlight(), false);
    } finally {
      resetDownloadWorkerDepsForTests();
    }
  } finally {
    await t.close();
  }
});
