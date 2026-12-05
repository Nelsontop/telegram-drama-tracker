/**
 * 切片：网页级瞬时不可读 → 全局熔断（2026-12-05 16:35 现场）
 *
 * 现场（生产 `data/app.db` + `logs/app.log`，Lead 已核实）：
 *   16:35:11–16:35:42（本地，UTC 08:35）**31 秒内** 8 条任务（#171–#178）全部被判
 *   永久失败，每条都是同一个错误 `attachment_unavailable`：来源消息 mid 不可读，
 *   页面缓存与 getMessageByPeer 都没返回该消息，历史窗口加载（offsetId 回退，
 *   100 个 mid）也没找到目标 mid。每条任务 3 次硬失败、每次退避 10s，于是
 *   8 × 3 ≈ 24 条失败记录在 31 秒内刷屏，用户看到「怎么又多了这么多失败的任务」。
 *   17:30 重启（加载已提交的适配器）后同一批消息恢复正常，#170 已重新下载成功
 *   ——说明这是**页面级瞬时不可读**，不是消息真的被删。
 *
 * 本用例钉住的契约（两道闸）：
 *   1. `services/adapter-failure-breaker.ts`：纯内存、可注入时钟。窗口
 *      (ADAPTER_FAILURE_WINDOW_MS=5min) 内第 3 次网页类错误
 *      (`attachment_unavailable` / `web_changed`) → 暂停认领
 *      ADAPTER_QUEUE_PAUSE_MS=10min，清零计数，只写一条 `category:'adapter'` 事件；
 *      暂停期间再失败不叠加、不重复写事件；成功后清零并解锁；
 *      `network` / `staging_missing` 等非网页类错误一律不计数。
 *   2. `services/download.ts`：
 *      - fatal 分支先 `noteAdapterFailure(code)`，网页类错误的退避改成指数
 *        （第 1 次 60s、第 2 次 300s），其它 fatal 仍是 10s；
 *      - `claimAndProcessOne` 认领前看熔断：暂停中直接返回 null，**不认领、不改行、
 *        不写 attempt**（media lane 的 finally 释放路径不变）；
 *      - `processTaskInner` 下载成功后 `noteAdapterSuccess()`（页面恢复即解锁）。
 *
 * 为什么要熔断而不是只加长退避：`attachment_unavailable` 是**页面级**故障，单车道
 * 会把队列里每个任务的硬失败预算逐个烧掉；停 10 分钟等页面恢复，比 8 条任务
 * 各烧 3 次、写 24 条失败记录更接近真相。
 *
 * Run: node --test --test-concurrency=1 server/test/115-adapter-failure-breaker.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdmin, createSession } from '../src/auth/store.ts';
import { get, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  ADAPTER_FAILURE_WINDOW_MS,
  ADAPTER_QUEUE_PAUSE_MS,
  adapterQueuePausedUntil,
  isAdapterClassFailure,
  noteAdapterFailure,
  noteAdapterSuccess,
  resetAdapterFailureBreakerForTests,
} from '../src/services/adapter-failure-breaker.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  awaitDownloadWorkerIdle,
  downloadTick,
  resetDownloadWorkerDepsForTests,
  setDownloadWorkerDepsForTests,
} from '../src/workers/download-worker.ts';
import {
  createTestApp,
  makeMp4,
  seedSubscription,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const PASSWORD = 'test-password-123';

/* ------------------------------------------------------------------ */
/* 行断言助手                                                          */
/* ------------------------------------------------------------------ */

interface TaskShape {
  id: number;
  state: string;
  attempts: number;
  hard_failures: number;
  next_retry_at: string | null;
  error_code: string | null;
  error_message: string | null;
}

interface AdapterEventRow {
  message: string;
  data_json: string | null;
}

function adapterEvents(): AdapterEventRow[] {
  return getDb()
    .prepare("SELECT message, data_json FROM events WHERE category = 'adapter' ORDER BY id ASC")
    .all() as unknown as AdapterEventRow[];
}

function taskRow(taskId: number): TaskShape {
  const row = get<TaskShape>('SELECT * FROM download_tasks WHERE id = ?', taskId);
  assert.ok(row, `任务 #${taskId} 不存在`);
  return row;
}

function allTasks(): TaskShape[] {
  return getDb()
    .prepare('SELECT * FROM download_tasks ORDER BY id ASC')
    .all() as unknown as TaskShape[];
}

function countAttempts(taskId: number): number {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', taskId);
  return Number(row?.n ?? 0);
}

function countAllAttempts(): number {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM task_attempts');
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------------ */
/* 端到端场景：N 条真正可下载的任务（同一频道、不同集）                  */
/* ------------------------------------------------------------------ */

interface Scene {
  t: TestApp;
  taskIds: number[];
  attachmentKeys: string[];
  setFaults(faults: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
}

let sequence = 0;

async function createScene(taskCount: number): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // 合成 MP4 只有几 KB：生产 500 MiB 下限会先把候选判成「太小」。
  updateSettings({ minDownloadSizeMb: 0 });
  sequence += 1;
  const channelKey = `breakerchannel${sequence}`;
  const content = makeMp4({ episode: 1, paddingBytes: 2048 });
  const attachmentKeys: string[] = [];
  const messages = [];
  for (let index = 0; index < taskCount; index += 1) {
    const attachmentKey = `breaker-${sequence}-${index}`;
    attachmentKeys.push(attachmentKey);
    messages.push({
      messageKey: String(9000 + sequence * 10 + index),
      text: `熔断测试 第${index + 1}集 1080p`,
      attachments: [{ attachmentKey, fileName: `breaker-${index}.mp4`, content }],
    });
  }
  await seedTelegramFixtures(t.dataDir, {
    channels: [{ channelKey, title: '熔断测试频道', username: `@breaker${sequence}` }],
    messages: { [channelKey]: messages },
  });
  const stamp = nowIso();
  const sourceId = Number(
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, '熔断测试频道', NULL, 'healthy', NULL, ?, ?)`,
      channelKey,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const dramaId = Number(
    run(
      `INSERT INTO dramas (title, year, total_episodes, status, created_at, updated_at)
       VALUES (?, 2026, ?, 'watching', ?, ?)`,
      `熔断测试剧${sequence}`,
      taskCount,
      stamp,
      stamp,
    ).lastInsertRowid,
  );
  const subscriptionId = seedSubscription({ dramaId, sourceId, enabled: false, at: stamp });

  const admin = createAdmin('admin', PASSWORD);
  const session = createSession(admin.id);
  const cookie = `drama_session=${encodeURIComponent(session.token)}`;
  const taskIds: number[] = [];
  for (let index = 0; index < taskCount; index += 1) {
    const episodeNumber = index + 1;
    const candidateId = Number(
      run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '1080p', ?, ?, ?, 'matched', '熔断测试候选', 'auto', 1, ?, ?, ?)`,
        subscriptionId,
        sourceId,
        dramaId,
        messages[index]?.messageKey ?? '',
        `https://t.me/${channelKey}/${messages[index]?.messageKey ?? ''}`,
        messages[index]?.text ?? '',
        content.length,
        attachmentKeys[index],
        `breaker-${index}.mp4`,
        episodeNumber,
        stamp,
        stamp,
      ).lastInsertRowid,
    );
    const created = await t.client.post(`/api/candidates/${candidateId}/download`, undefined, {
      cookie,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    taskIds.push((created.body as { task: { id: number } }).task.id);
  }
  return {
    t,
    taskIds,
    attachmentKeys,
    async setFaults(faults) {
      const dir = path.join(t.dataDir, 'mock', 'telegram');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'faults.json'), `${JSON.stringify(faults)}\n`, 'utf8');
    },
    close: () => t.close(),
  };
}

/** 假时钟：worker 的 `now` seam 同时喂给认领、回收、promote 与熔断闸门。 */
let clockAt = 0;

function installClock(at: number): void {
  clockAt = at;
  setDownloadWorkerDepsForTests({ now: () => new Date(clockAt) });
}

async function tick(): Promise<void> {
  await downloadTick();
  await awaitDownloadWorkerIdle();
}

/* ------------------------------------------------------------------ */
/* 1. 纯函数：窗口 / 阈值 / 暂停 / 事件 / 成功解锁                       */
/* ------------------------------------------------------------------ */

test('breaker 纯函数：窗口内第 3 次网页类失败熔断、暂停不叠加、成功解锁、其它错误码不计数', async () => {
  const t = await createTestApp();
  try {
    resetAdapterFailureBreakerForTests();
    const base = 1_000_000;
    assert.equal(adapterQueuePausedUntil(base), null, '初始必须未熔断');
    assert.deepEqual(adapterEvents(), [], '初始不该有 adapter 事件');

    // 错误码分类：只有网页类（页面读不到附件 / 页面结构变了）参与熔断。
    assert.equal(isAdapterClassFailure('attachment_unavailable'), true);
    assert.equal(isAdapterClassFailure('web_changed'), true);
    assert.equal(isAdapterClassFailure('network'), false);
    assert.equal(isAdapterClassFailure('staging_missing'), false);
    assert.equal(isAdapterClassFailure('message_deleted'), false);
    assert.equal(isAdapterClassFailure(null), false);
    assert.equal(isAdapterClassFailure(undefined), false);

    // 前 2 次：不熔断；混进来的非网页类错误码不能计数。
    noteAdapterFailure('attachment_unavailable', base);
    noteAdapterFailure('network', base + 100);
    noteAdapterFailure('staging_missing', base + 200);
    noteAdapterFailure('attachment_unavailable', base + 1000);
    assert.equal(adapterQueuePausedUntil(base + 1000), null, '第 2 次网页类失败不该熔断');

    // 第 3 次：熔断，暂停到 now + ADAPTER_QUEUE_PAUSE_MS。
    const openedAt = base + 2000;
    noteAdapterFailure('attachment_unavailable', openedAt);
    assert.equal(
      adapterQueuePausedUntil(openedAt),
      openedAt + ADAPTER_QUEUE_PAUSE_MS,
      '第 3 次必须熔断到 now + 10min',
    );
    const events = adapterEvents();
    assert.equal(events.length, 1, '熔断打开只能写一条事件');
    assert.match(events[0]?.message ?? '', /网页适配器连续失败 3 次/);
    assert.match(events[0]?.message ?? '', /暂停认领下载任务 10 分钟/);
    assert.match(events[0]?.message ?? '', /attachment_unavailable/);
    const payload = JSON.parse(events[0]?.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(payload.code, 'attachment_unavailable');
    assert.equal(payload.windowMs, ADAPTER_FAILURE_WINDOW_MS);
    assert.equal(payload.pauseMs, ADAPTER_QUEUE_PAUSE_MS);

    // 暂停期间的失败：保持暂停（顺延不叠加），不重复刷事件。
    noteAdapterFailure('attachment_unavailable', openedAt + 5000);
    noteAdapterFailure('attachment_unavailable', openedAt + 9000);
    assert.equal(
      adapterQueuePausedUntil(openedAt + 9000),
      openedAt + ADAPTER_QUEUE_PAUSE_MS,
      '暂停期间再失败不得无限叠加/缩短',
    );
    assert.equal(adapterEvents().length, 1, '重复失败不得重复写事件');

    // 页面恢复：清零计数并解锁；解锁后第一次失败不得立刻再熔断。
    noteAdapterSuccess();
    assert.equal(adapterQueuePausedUntil(openedAt + 9000), null, '成功后必须解锁');
    noteAdapterFailure('attachment_unavailable', openedAt + 10_000);
    assert.equal(adapterQueuePausedUntil(openedAt + 10_000), null, '成功后的计数从 0 重新累计');
  } finally {
    resetAdapterFailureBreakerForTests();
    await t.close();
  }
});

test('breaker 纯函数：窗口外的旧计数过期，web_changed 同样计数，非网页类错误码永不熔断', async () => {
  const t = await createTestApp();
  try {
    resetAdapterFailureBreakerForTests();
    const base = 2_000_000;

    // 窗口过期：2 次落在窗口内，第 3 次落在窗口外 → 旧计数被丢掉，只剩新的 1 次。
    noteAdapterFailure('attachment_unavailable', base);
    noteAdapterFailure('attachment_unavailable', base + 1000);
    const outside = base + ADAPTER_FAILURE_WINDOW_MS + 5000;
    noteAdapterFailure('attachment_unavailable', outside);
    assert.equal(
      adapterQueuePausedUntil(outside),
      null,
      '窗口外的旧失败不得把第 3 次推成熔断（否则一次失败就永久熔断）',
    );
    assert.deepEqual(adapterEvents(), [], '没熔断就不该写事件');
    // 新窗口重新累计到 3 次才熔断。
    noteAdapterFailure('attachment_unavailable', outside + 1000);
    assert.equal(adapterQueuePausedUntil(outside + 1000), null);
    noteAdapterFailure('attachment_unavailable', outside + 2000);
    assert.equal(adapterQueuePausedUntil(outside + 2000), outside + 2000 + ADAPTER_QUEUE_PAUSE_MS);

    // web_changed（页面结构/能力不匹配）同样是网页类故障。
    resetAdapterFailureBreakerForTests();
    const afterWindowEvents = adapterEvents().length;
    const webBase = outside + 100_000;
    noteAdapterFailure('web_changed', webBase);
    noteAdapterFailure('web_changed', webBase + 10);
    noteAdapterFailure('web_changed', webBase + 20);
    assert.equal(adapterQueuePausedUntil(webBase + 20), webBase + 20 + ADAPTER_QUEUE_PAUSE_MS);
    const webEvents = adapterEvents();
    assert.equal(webEvents.length, afterWindowEvents + 1, 'web_changed 熔断也要写一条事件');
    assert.match(webEvents.at(-1)?.message ?? '', /最近：web_changed/);

    // 普通网络错误 / 暂存缺失 / 其它错误码：多少次都不熔断。
    resetAdapterFailureBreakerForTests();
    const afterWebEvents = adapterEvents().length;
    const otherBase = webBase + 100_000;
    for (const code of ['network', 'staging_missing', 'download_failed', 'flood_wait', null]) {
      for (let i = 0; i < 5; i += 1) noteAdapterFailure(code, otherBase + i);
    }
    assert.equal(adapterQueuePausedUntil(otherBase + 10), null, '非网页类错误码不得触发熔断');
    assert.equal(
      adapterEvents().length,
      afterWebEvents,
      '非网页类错误码不得写熔断事件',
    );
  } finally {
    resetAdapterFailureBreakerForTests();
    await t.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2. 集成：3 条任务各烧一次硬失败 → 第 4 条不被认领；暂停到期后恢复       */
/* ------------------------------------------------------------------ */

test('claimAndProcessOne：连续 3 条任务网页类失败后熔断，第 4 条不认领、只在到期后恢复', async () => {
  const scene = await createScene(4);
  try {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    installClock(Date.now());
    await scene.setFaults({ unavailableAttachments: scene.attachmentKeys });

    // 三次 tick：三条任务各烧掉一次硬失败（attachment_unavailable）。
    for (let index = 0; index < 3; index += 1) {
      await tick();
    }
    const afterThree = allTasks();
    assert.equal(afterThree.length, 4);
    const failed = afterThree.slice(0, 3);
    for (const row of failed) {
      assert.equal(row.state, 'retry_scheduled', `任务 #${row.id} 应进入 retry_scheduled`);
      assert.equal(row.error_code, 'attachment_unavailable');
      assert.equal(row.attempts, 1);
      assert.equal(row.hard_failures, 1);
      assert.equal(countAttempts(row.id), 1);
    }
    const fourth = afterThree[3] as TaskShape;
    assert.equal(fourth.state, 'queued', '第 4 条必须还没被认领');
    assert.equal(fourth.attempts, 0);
    assert.equal(countAttempts(fourth.id), 0);

    // 熔断已打开：只一条事件。
    const pausedUntil = adapterQueuePausedUntil(clockAt);
    assert.ok(pausedUntil !== null, '3 次网页类失败后必须熔断');
    assert.equal(adapterEvents().length, 1, '熔断打开只写一条事件');

    // 暂停中的 tick：不认领、不写 attempt、不改行、不刷事件。
    const attemptsBefore = countAllAttempts();
    await tick();
    await tick();
    const pausedFourth = taskRow(fourth.id);
    assert.equal(pausedFourth.state, 'queued', '熔断期间不得认领');
    assert.equal(pausedFourth.attempts, 0, '熔断期间不得消耗 attempts');
    assert.equal(pausedFourth.hard_failures, 0);
    assert.equal(countAllAttempts(), attemptsBefore, '熔断期间不得写 task_attempts');
    assert.equal(adapterEvents().length, 1, '熔断期间不得重复写事件');

    // 暂停到期：下一次 tick 能正常认领（积压任务开始重新流转）。
    installClock(pausedUntil + 1);
    assert.equal(adapterQueuePausedUntil(clockAt), null, '过了暂停时间必须自动解锁');
    await tick();
    assert.equal(
      countAllAttempts(),
      attemptsBefore + 1,
      '暂停到期后必须恢复认领（且一轮只认领一条）',
    );
    const afterResume = allTasks();
    const totalAttempts = afterResume.reduce((sum, row) => sum + row.attempts, 0);
    assert.equal(totalAttempts, 4, '3 次失败 + 到期后 1 次认领 = 4 次尝试');
  } finally {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. 集成：fatal 网页类错误退避改成 60s / 300s 指数                     */
/* ------------------------------------------------------------------ */

test('fatal 退避：attachment_unavailable 第 1 次 ≈60s、第 2 次 ≈300s（不再是 10s）', async () => {
  const scene = await createScene(1);
  try {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    installClock(Date.now());
    await scene.setFaults({ unavailableAttachments: scene.attachmentKeys });
    const taskId = scene.taskIds[0] as number;

    const firstStartedAt = Date.now();
    await tick();
    const firstEndedAt = Date.now();
    const first = taskRow(taskId);
    assert.equal(first.state, 'retry_scheduled', JSON.stringify(first));
    assert.equal(first.hard_failures, 1);
    assert.match(first.error_message ?? '', /硬失败第 1\/3 次/);
    const firstDelay = Date.parse(first.next_retry_at ?? '') - firstEndedAt;
    assert.ok(
      firstDelay > 59_000 && firstDelay <= 60_500,
      `第 1 次硬失败应退避 ≈60s（实际 ${firstDelay}ms，tick 起点 ${firstStartedAt}）`,
    );

    // 到达重试时间：第二次硬失败 → ≈300s。
    installClock(Date.parse(first.next_retry_at ?? '') + 1000);
    const secondEndedAt = Date.now();
    await tick();
    const second = taskRow(taskId);
    assert.equal(second.state, 'retry_scheduled', JSON.stringify(second));
    assert.equal(second.hard_failures, 2);
    assert.match(second.error_message ?? '', /硬失败第 2\/3 次/);
    const secondDelay = Date.parse(second.next_retry_at ?? '') - secondEndedAt;
    assert.ok(
      secondDelay > 299_000 && secondDelay <= 300_500,
      `第 2 次硬失败应退避 ≈300s（实际 ${secondDelay}ms）`,
    );
    // 两次失败还没到阈值 3，此时不该熔断。
    assert.equal(adapterQueuePausedUntil(clockAt), null, '2 次硬失败不该熔断');

    // 第 3 次仍是「用尽转 failed」的原逻辑，不额外加长。
    installClock(Date.parse(second.next_retry_at ?? '') + 1000);
    await tick();
    const third = taskRow(taskId);
    assert.equal(third.state, 'failed', JSON.stringify(third));
    assert.equal(third.error_code, 'attempts_exhausted');
    assert.equal(third.hard_failures, 3);
    // 同一条任务连续 3 次硬失败只说明「这一条消息读不到」，不是「页面坏了」的
    // 三条证据：熔断器不得被单任务重试打开（否则硬失败预算语义会被搅乱）。
    assert.deepEqual(adapterEvents(), [], '单任务连续硬失败不得写熔断事件');
    assert.equal(adapterQueuePausedUntil(clockAt), null, '单任务连续硬失败不得熔断');
  } finally {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 不误伤：普通网络错误不熔断，退避仍是 10s                            */
/* ------------------------------------------------------------------ */

test('普通网络错误不触发熔断：连续失败仍是 10s 退避、无 adapter 事件', async () => {
  const scene = await createScene(1);
  try {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    installClock(Date.now());
    await scene.setFaults({ networkDown: true });
    const taskId = scene.taskIds[0] as number;

    for (let index = 0; index < 3; index += 1) {
      const endedAt = Date.now();
      await tick();
      const row = taskRow(taskId);
      assert.equal(row.state, 'waiting_network', JSON.stringify(row));
      assert.equal(row.error_code, 'network');
      assert.equal(adapterQueuePausedUntil(clockAt), null, '网络错误不得熔断');
      const delay = Date.parse(row.next_retry_at ?? '') - endedAt;
      // 上界故意不贴着 10.5s 卡：`delay` 的一端是**拍前**读的 `endedAt`，另一端是
      // 这一拍内部算出来的 `next_retry_at`（= 拍内的 now + 10s），所以它天然包含
      // 这一拍自己的耗时。并行跑全量时一拍可以到 500ms+，`10_500` 就成了与真实时间
      // 赛跑（验收里出现过 10506ms 的假红）。
      // 放宽到 11s 不是掩盖缺陷：这条用例要守的是「网络错误仍走 10s 退避、没有被
      // 硬失败退避（300s）或熔断（暂停队列）接管」——下界 9s 挡住「被缩短」，11s 远低于
      // 下一个档位（60s/300s），两者之间的差值只可能是这一拍的执行耗时。
      assert.ok(
        delay > 9_000 && delay <= 11_000,
        `网络错误必须保持 10s 退避（实际 ${delay}ms）`,
      );
      // 到点后被 promoteWaitingTasks 翻回 retry_scheduled，下一轮再认领。
      installClock(Date.parse(row.next_retry_at ?? '') + 1000);
    }
    assert.deepEqual(adapterEvents(), [], '网络错误不得写 adapter 熔断事件');
  } finally {
    resetAdapterFailureBreakerForTests();
    resetDownloadWorkerDepsForTests();
    await scene.close();
  }
});
