import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { recordEvent } from '../src/events.ts';
import {
  alertStatus,
  enqueueAlert,
  formatAlertEvent,
  installAlertEventBridge,
  notifyLockConflict,
  runAlertMaintenance,
  runRetentionCleanup,
  sendDailySummary,
  uninstallAlertEventBridge,
} from '../src/services/alerts.ts';
import { formatEpisodeRanges } from '../src/lib/episodes.ts';
import {
  buildDailyAdditions,
  buildDailySummary,
  buildDailySummaryContent,
  DAILY_SUMMARY_HOUR,
  formatDailyTitleDate,
  nextDailyRunAt,
  type DailyAddition,
  type DailySummary,
} from '../src/services/daily-report.ts';
import { recentGroupCommands, recentGroups } from '../src/services/qq/audience.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
} from '../src/services/qq/transport.ts';
import { sendActiveOnce } from '../src/services/qq/active-message.ts';
import { defaultSettings, resetSettingsCache, updateSettings } from '../src/services/settings.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';
const FAST = { delaysMs: [0, 0, 0] as const };

interface SentMessage {
  groupOpenId: string;
  text: string;
}

type SendHandler = (groupOpenId: string, text: string) => Promise<QqSendResult>;

interface FakeQq {
  transport: QqTransport;
  sent: SentMessage[];
  setHandler(next: SendHandler): void;
}

function createFakeQq(): FakeQq {
  let handler: SendHandler = async () => ({ ok: true, messageId: 'fake-message' });
  const sent: SentMessage[] = [];
  const transport: QqTransport = {
    async start() {
      /* no network */
    },
    async stop() {
      /* no network */
    },
    status() {
      return {
        enabled: true,
        provider: 'official',
        state: 'connected',
        connectedAt: null,
        lastEventAt: null,
        lastError: null,
        appIdMasked: null,
      };
    },
    onMessage() {
      return () => undefined;
    },
    async reply() {
      return { ok: false, passive: true, error: 'not used in alert tests' };
    },
    async sendActive(groupOpenId, text) {
      sent.push({ groupOpenId, text });
      return handler(groupOpenId, text);
    },
  };
  return {
    transport,
    sent,
    setHandler(next) {
      handler = next;
    },
  };
}

let seedSequence = 0;

function seedRecentGroups(groups: string[], createdAt = new Date().toISOString()): void {
  const db = getDb();
  for (const group of groups) {
    seedSequence += 1;
    db.prepare(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, raw_text, state, created_at, updated_at)
       VALUES ('official', ?, ?, 'seed', 'done', ?, ?)`,
    ).run(group, `seed-${seedSequence}`, createdAt, createdAt);
  }
}

async function setupAlerts(
  groups: string[] = ['group-a', 'group-b'],
  createdAt?: string,
): Promise<{ t: TestApp; fake: FakeQq }> {
  const t = await createTestApp({ initialized: true });
  const fake = createFakeQq();
  setQqTransportForTests(fake.transport);
  seedRecentGroups(groups, createdAt);
  return { t, fake };
}

async function teardown(t: TestApp): Promise<void> {
  resetQqTransportForTests();
  await t.close();
}

function alertRow(id: number | undefined): Record<string, unknown> {
  if (id === undefined) throw new Error('alert id missing');
  const row = getDb()
    .prepare('SELECT * FROM alert_messages WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`alert ${id} not found`);
  return row;
}

function latestEvent(category: string): { message: string; data_json: string } | undefined {
  return getDb()
    .prepare(
      'SELECT message, data_json FROM events WHERE category = ? ORDER BY id DESC LIMIT 1',
    )
    .get(category) as { message: string; data_json: string } | undefined;
}

test('P0 立即发到最近 7 天有交互的所有群；P1 只在日报窗口发送；1 小时去重', async () => {
  const { t, fake } = await setupAlerts(['group-a', 'group-b']);
  try {
    const p0 = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'reconcile.gap_found',
        title: '对账发现缺口',
        content: '缺口 2 集',
      },
      FAST,
    );
    assert.equal(p0.queued, true);
    assert.equal(fake.sent.length, 2);
    assert.deepEqual(
      fake.sent.map((message) => message.groupOpenId).sort(),
      ['group-a', 'group-b'],
    );
    // task-26: level stays in DB/events, but never appears in user-visible text.
    assert.equal(fake.sent[0]?.text ?? '', '对账发现缺口\n\n缺口 2 集');
    assert.doesNotMatch(fake.sent[0]?.text ?? '', /【P/);
    assert.match(fake.sent[0]?.text ?? '', /对账发现缺口/);
    assert.match(fake.sent[0]?.text ?? '', /缺口 2 集/);
    assert.equal(alertRow(p0.id).state, 'sent');
    assert.equal(alertRow(p0.id).level, 'P0');

    const sentEvent = latestEvent('alert.sent');
    assert.ok(sentEvent);
    const sentData = JSON.parse(sentEvent.data_json) as Record<string, unknown>;
    assert.equal(sentData.level, 'P0');
    assert.equal(sentData.eventType, 'reconcile.gap_found');
    assert.equal(sentData.attempts, 1);
    assert.equal(Array.isArray(sentData.groups), true);
    assert.equal((sentData.groups as unknown[]).length, 2);

    const p1 = await enqueueAlert(
      {
        level: 'P1',
        eventType: 'daily.summary',
        dedupeKey: 'P1:test-window',
        title: '追剧日报',
        content: '补集 1',
      },
      FAST,
    );
    assert.equal(p1.queued, true);
    assert.equal(fake.sent.length, 2, 'P1 must not bypass the daily window');
    assert.equal(alertRow(p1.id).state, 'pending');

    const maintenance = await runAlertMaintenance({ ...FAST, includeP1: true });
    assert.equal(maintenance.sent, 1);
    assert.equal(fake.sent.length, 4);
    assert.equal(alertRow(p1.id).state, 'sent');

    const duplicate = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'reconcile.gap_found',
        title: '重复缺口',
        content: '重复',
      },
      FAST,
    );
    assert.equal(duplicate.queued, false);
    assert.equal(duplicate.deduped, true);
    assert.equal(fake.sent.length, 4);
  } finally {
    await teardown(t);
  }
});

test('无最近交互群 → skipped + no_recent_group，不重试', async () => {
  const { t, fake } = await setupAlerts([]);
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);

    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'task.awaiting_manual',
        title: '任务转人工',
        content: '任务 #7',
      },
      FAST,
    );
    assert.equal(queued.queued, true);
    assert.equal(fake.sent.length, 0);
    const row = alertRow(queued.id);
    assert.equal(row.state, 'skipped');
    assert.equal(row.last_error, 'no_recent_group');
    assert.equal(row.next_attempt_at, null);

    const maintenance = await runAlertMaintenance({
      ...FAST,
      now: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    assert.equal(maintenance.attempted, 0);
    assert.equal(fake.sent.length, 0);

    const overview = alertStatus();
    assert.equal(overview.counts.skipped, 1);
    assert.equal(overview.recent[0]?.state, 'skipped');
    assert.equal(overview.recent[0]?.lastError, 'no_recent_group');
    assert.equal(overview.lastError, 'no_recent_group');

    const api = await t.client.get('/api/settings/alerts');
    assert.equal(api.status, 200);
    const body = api.body as Record<string, unknown>;
    assert.equal((body.counts as Record<string, number>).skipped, 1);
    assert.equal(JSON.stringify(body).includes('no_recent_group'), true);
    assert.equal(JSON.stringify(body).includes(t.dataDir), false);
  } finally {
    await teardown(t);
  }
});

test('多群扇出：至少一个群成功即已送达，逐群记录失败', async () => {
  const { t, fake } = await setupAlerts(['group-a', 'group-b']);
  try {
    fake.setHandler(async (groupOpenId) =>
      groupOpenId === 'group-b'
        ? { ok: false, error: 'group-b down' }
        : { ok: true, messageId: 'ok' },
    );
    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'task.awaiting_manual',
        title: '任务转人工',
        content: '任务 #7',
      },
      FAST,
    );
    assert.equal(fake.sent.length, 2);
    const row = alertRow(queued.id);
    assert.equal(row.state, 'sent');
    assert.match(String(row.last_error), /group-b/);

    const failedGroups = getDb()
      .prepare("SELECT COUNT(*) AS n FROM events WHERE category = 'alert.group_failed'")
      .get() as { n: number };
    assert.equal(Number(failedGroups.n), 1);

    const before = fake.sent.length;
    await runAlertMaintenance({
      ...FAST,
      now: () => new Date(Date.now() + 60 * 60 * 1000),
    });
    assert.equal(fake.sent.length, before, 'a sent alert must not be retried');
    assert.equal(fake.sent.filter((message) => message.groupOpenId === 'group-a').length, 1);
  } finally {
    await teardown(t);
  }
});

test('首次发送失败 → pending 补发；恢复后不重复补发已成功', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    fake.setHandler(async (_groupOpenId, text) =>
      // 只让「原始告警」的投递失败；「告警通道发送失败」通知本身必须能发出。
      text.split('\n')[0] === '网络抖动原始告警'
        ? { ok: false, error: 'network down' }
        : { ok: true, messageId: 'ok' },
    );
    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'reconcile.gap_found',
        title: '网络抖动原始告警',
        content: 'x',
      },
      FAST,
    );
    // 3 attempts for the original + 1 successful self-alert.
    assert.equal(fake.sent.length, 4);
    const row = alertRow(queued.id);
    assert.equal(row.state, 'pending');
    assert.equal(Number(row.attempts), 3);
    assert.ok(row.next_attempt_at);

    const failedEvent = latestEvent('alert.failed');
    assert.ok(failedEvent);
    const failedData = JSON.parse(failedEvent.data_json) as Record<string, unknown>;
    assert.equal(failedData.level, 'P0');
    assert.equal(failedData.eventType, 'reconcile.gap_found');
    assert.equal(failedData.attempts, 3);
    assert.equal(failedData.reason, 'send_failed');

    fake.setHandler(async () => ({ ok: true, messageId: 'ok' }));
    const future = () => new Date(Date.now() + 10 * 60 * 1000);
    const firstRetry = await runAlertMaintenance({ ...FAST, now: future });
    assert.equal(firstRetry.sent, 1);
    assert.equal(alertRow(queued.id).state, 'sent');

    const afterRetry = fake.sent.length;
    const secondRetry = await runAlertMaintenance({ ...FAST, now: future });
    assert.equal(secondRetry.sent, 0);
    assert.equal(fake.sent.length, afterRetry, 'already sent alerts must not repeat');
  } finally {
    await teardown(t);
  }
});

test('主动消息配额错误 → 30 分钟退避 pending，不丢弃', async () => {
  const now = new Date('2026-10-27T12:00:00.000Z');
  const { t, fake } = await setupAlerts(
    ['group-a'],
    new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  );
  try {
    fake.setHandler(
      async () =>
        ({
          ok: false,
          error: '主动消息配额已用尽 code 40034105',
          failure: {
            kind: 'permission',
            message: '主动消息配额已用尽 code 40034105',
            code: 40034105,
            actionable:
              '未认证/未权限的机器人可能无法主动推送；请在群内 @机器人 发送「帮助」做被动回复测试，或在设置中关闭通知仅使用被动回复',
            retryActiveAfterMs: 30 * 60 * 1000,
          },
        }) as QqSendResult,
    );
    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'qq.gateway_disconnected',
        title: 'QQ 网关断开',
        content: '已断开',
      },
      { ...FAST, now: () => now },
    );
    assert.equal(fake.sent.length, 1, 'quota errors must not burn the retry budget');
    const row = alertRow(queued.id);
    assert.equal(row.state, 'pending');
    assert.equal(Number(row.attempts), 1);
    assert.equal(
      row.next_attempt_at,
      new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    );

    const failedEvent = latestEvent('alert.failed');
    assert.ok(failedEvent);
    const failedData = JSON.parse(failedEvent.data_json) as Record<string, unknown>;
    assert.equal(failedData.reason, 'quota_backoff');
    assert.equal(failedData.eventType, 'qq.gateway_disconnected');

    await runAlertMaintenance({
      ...FAST,
      now: () => new Date(now.getTime() + 10 * 60 * 1000),
    });
    assert.equal(fake.sent.length, 1, 'backoff must not be bypassed');

    fake.setHandler(async () => ({ ok: true, messageId: 'ok' }));
    const retried = await runAlertMaintenance({
      ...FAST,
      now: () => new Date(now.getTime() + 31 * 60 * 1000),
    });
    assert.equal(retried.sent, 1);
    assert.equal(alertRow(queued.id).state, 'sent');
  } finally {
    await teardown(t);
  }
});

test('混合一轮：一个群冷却、另一个群真失败 → 保留真实错误并落通道失败 P0', async () => {
  const now = new Date();
  const { t, fake } = await setupAlerts(
    ['group-cool', 'group-broken'],
    new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  );
  try {
    fake.setHandler(async (groupOpenId) =>
      groupOpenId === 'group-broken'
        ? ({ ok: false, passive: false, error: '网络不可用' } as QqSendResult)
        : ({
            ok: false,
            passive: false,
            error: '主动消息配额已用尽 code 40034100',
            failure: {
              kind: 'rate_limit',
              message: '主动消息配额已用尽 code 40034100',
              code: 40034100,
              actionable:
                '主动消息配额或频控受限；该群暂停主动推送 30 分钟，期间可用「状态」等被动回复查询，恢复后自动继续',
              retryActiveAfterMs: 30 * 60 * 1000,
            },
          } as QqSendResult),
    );
    // Arm the shared cooldown for group-cool in the alert clock domain.
    const preheat = await sendActiveOnce({
      groupOpenId: 'group-cool',
      text: '预热：消耗配额',
      policy: { now: () => now.getTime() },
    });
    assert.equal(preheat.outcome, 'quota');

    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'qq.gateway_disconnected',
        title: 'QQ 网关断开',
        content: '已断开',
      },
      { ...FAST, now: () => now },
    );
    const row = alertRow(queued.id);
    assert.equal(row.state, 'pending');
    // The real transport error must win over the cooldown wording.
    assert.match(String(row.last_error ?? ''), /网络不可用/);
    assert.doesNotMatch(String(row.last_error ?? ''), /冷却/);

    const failedEvent = latestEvent('alert.failed');
    assert.ok(failedEvent);
    const failedData = JSON.parse(failedEvent.data_json) as Record<string, unknown>;
    assert.equal(failedData.reason, 'send_failed');

    // A broken channel is still visible as its own P0 alert.
    const fallback = getDb()
      .prepare("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'alert.send_failed'")
      .get() as { n: number };
    assert.equal(Number(fallback.n), 1, 'the channel-failure P0 must not be suppressed');
  } finally {
    await teardown(t);
  }
});

test('当日主动消息上限：reason=active_daily_cap，保留队列且不发通道失败 P0', async () => {
  const { t } = await setupAlerts(['group-capped']);
  try {
    const db = getDb();
    const command = db
      .prepare("SELECT id FROM qq_commands WHERE group_openid = 'group-capped' LIMIT 1")
      .get() as { id: number } | undefined;
    assert.ok(command);
    const stamp = new Date().toISOString();
    const insert = db.prepare(
      "INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, sent_at) VALUES (?, ?, 'active', 'x', 1, ?)",
    );
    db.exec('BEGIN');
    for (let index = 0; index < 1000; index += 1) insert.run(command.id, index + 1, stamp);
    db.exec('COMMIT');

    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'qq.gateway_disconnected',
        title: 'QQ 网关断开',
        content: '已断开',
      },
      FAST,
    );
    const row = alertRow(queued.id);
    assert.equal(row.state, 'pending');
    assert.equal(Number(row.attempts), 0, 'a cap deferral spends no attempt');
    assert.match(String(row.last_error ?? ''), /当日配额已用尽/);

    const failedEvent = latestEvent('alert.failed');
    assert.ok(failedEvent);
    const failedData = JSON.parse(failedEvent.data_json) as Record<string, unknown>;
    assert.equal(failedData.reason, 'active_daily_cap');

    const fallback = getDb()
      .prepare("SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'alert.send_failed'")
      .get() as { n: number };
    assert.equal(Number(fallback.n), 0, 'a cap is not a broken channel');
  } finally {
    await teardown(t);
  }
});

test('P1 发送失败进入退避后，常规维护也会在到期时补发', async () => {
  const now = new Date('2026-10-27T09:00:00.000Z');
  const { t, fake } = await setupAlerts(
    ['group-a'],
    new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  );
  try {
    fake.setHandler(
      async () =>
        ({
          ok: false,
          error: '主动消息配额已用尽 code 40034105',
          failure: {
            kind: 'permission',
            message: '主动消息配额已用尽 code 40034105',
            code: 40034105,
            actionable:
              '未认证/未权限的机器人可能无法主动推送；请在群内 @机器人 发送「帮助」做被动回复测试，或在设置中关闭通知仅使用被动回复',
            retryActiveAfterMs: 30 * 60 * 1000,
          },
        }) as QqSendResult,
    );
    const summary = await sendDailySummary({ ...FAST, now: () => now });
    assert.equal(summary.queued, true);
    assert.equal(fake.sent.length, 1);
    const row = getDb()
      .prepare(
        "SELECT * FROM alert_messages WHERE event_type = 'daily.summary' ORDER BY id DESC LIMIT 1",
      )
      .get() as Record<string, unknown>;
    assert.equal(row.state, 'pending');
    assert.equal(
      row.next_attempt_at,
      new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    );

    await runAlertMaintenance({
      ...FAST,
      now: () => new Date(now.getTime() + 10 * 60 * 1000),
    });
    assert.equal(fake.sent.length, 1, 'P1 backoff must not be bypassed');

    fake.setHandler(async () => ({ ok: true, messageId: 'ok' }));
    const retried = await runAlertMaintenance({
      ...FAST,
      now: () => new Date(now.getTime() + 31 * 60 * 1000),
    });
    assert.equal(retried.sent, 1);
    assert.equal(alertRow(Number(row.id)).state, 'sent');
  } finally {
    await teardown(t);
  }
});

test('告警正文与审计不含数据目录路径、URL、AppSecret/API Key', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    const dirty =
      '见 https://secret.example/x 与 D:\\data\\app.db、/var/lib/secret，AppSecret=abc123，sk-live-123456789';
    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'reconcile.gap_found',
        title: '敏感内容',
        content: dirty,
      },
      FAST,
    );
    const row = alertRow(queued.id);
    const audit = JSON.stringify({
      content: row.content,
      sent: fake.sent.map((message) => message.text),
      events: getDb()
        .prepare(
          "SELECT message, data_json FROM events WHERE category IN ('alert.sent', 'alert.failed', 'alert.group_failed', 'alert.skipped')",
        )
        .all(),
      overview: alertStatus(),
    });
    for (const marker of [
      'https://',
      'D:\\data',
      '/var/lib',
      'AppSecret=abc123',
      'sk-live-123456789',
      t.dataDir,
    ]) {
      assert.equal(audit.includes(marker), false, `audit leaks ${marker}`);
    }
    assert.match(fake.sent[0]?.text ?? '', /\[路径已省略\]|\[密钥已省略\]/);
  } finally {
    await teardown(t);
  }
});

test('P1 日报汇总今日补集、重试、失败、待人工与需核对独立计数', async () => {
  const now = new Date('2026-10-27T09:00:00.000Z');
  const { t, fake } = await setupAlerts(
    ['group-a'],
    new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  );
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO dramas (title, status, created_at, updated_at)
       VALUES ('测试剧', 'watching', ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    const dramaId = Number(
      (db.prepare('SELECT id FROM dramas ORDER BY id DESC LIMIT 1').get() as { id: number }).id,
    );
    db.prepare(
      `INSERT INTO episodes (drama_id, season_number, episode_number)
       VALUES (?, 1, 1)`,
    ).run(dramaId);
    const episodeId = Number(
      (db.prepare('SELECT id FROM episodes ORDER BY id DESC LIMIT 1').get() as { id: number }).id,
    );
    db.prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
          verify_state, archived_at, created_at)
       VALUES (?, ?, NULL, '1080p', 'x/y.mp4', 1, 'sha', 'verified', ?, ?)`,
    ).run(dramaId, episodeId, now.toISOString(), now.toISOString());
    db.prepare(
      `INSERT INTO download_tasks
         (idempotency_key, target_path, state, created_at, updated_at)
       VALUES ('daily-failed', 'x/z.mp4', 'failed', ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    db.prepare(
      `INSERT INTO download_tasks
         (idempotency_key, target_path, state, created_at, updated_at)
       VALUES ('daily-manual', 'x/m.mp4', 'awaiting_manual', ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    db.prepare(
      `INSERT INTO download_tasks
         (idempotency_key, target_path, state, created_at, updated_at)
       VALUES ('daily-review', 'x/r.mp4', 'needs_review', ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    const taskId = Number(
      (db.prepare("SELECT id FROM download_tasks WHERE idempotency_key = 'daily-failed'").get() as {
        id: number;
      }).id,
    );
    db.prepare(
      `INSERT INTO task_attempts (task_id, attempt_no, state, started_at)
       VALUES (?, 2, 'failed', ?)`,
    ).run(taskId, now.toISOString());

    const result = await sendDailySummary({ ...FAST, now: () => now });
    assert.equal(result.queued, true);
    assert.equal(result.summary.awaitingManual, 1);
    assert.equal(result.summary.needsReview, 1);
    assert.equal(fake.sent.length, 1);
    const content = fake.sent[0]?.text ?? '';
    // task-26: plain-text card layout with per-drama additions, no markdown/level.
    assert.equal(
      content,
      '追剧日报 2026年10月27日\n\n📺 今日补集\n· 《测试剧》第 1 集\n\n⚠️ 重试 1 · 失败 1\n📋 待人工 1 · 待核对 1',
    );
    assert.equal(content.includes('**'), false, '推送渠道是纯文本，不得出现 markdown 星号');
    assert.doesNotMatch(content, /【P|重试次数|失败数|需核对/);
    assert.equal(result.summary.additions.length, 1);
    assert.equal(result.summary.additions[0]?.title, '测试剧');
    assert.deepEqual(result.summary.additions[0]?.episodes, [1]);

    const stored = alertRow(
      Number(
        (getDb()
          .prepare("SELECT id FROM alert_messages WHERE event_type = 'daily.summary' ORDER BY id DESC LIMIT 1")
          .get() as { id: number }).id,
      ),
    );
    assert.equal(
      stored.content,
      '📺 今日补集\n· 《测试剧》第 1 集\n\n⚠️ 重试 1 · 失败 1\n📋 待人工 1 · 待核对 1',
    );
    assert.equal(String(stored.title), '追剧日报 2026年10月27日');
    // QQ 客户端会把 ISO 日期（`2026-10-27`）识别成可点击的日期/链接，标题必须
    // 是中文日期，且不含 `-`、`/`、`.`（斜杠像路径、点号像域名，都会被链接化）。
    const title = String(stored.title);
    assert.match(title, /^追剧日报 \d{4}年\d{1,2}月\d{1,2}日$/);
    assert.equal(title.includes('-'), false, '标题不得含半角连字符');
    assert.equal(title.includes('/'), false, '标题不得含斜杠');
    assert.equal(title.includes('.'), false, '标题不得含点号（会被当成域名）');
    assert.equal(String(stored.dedupe_key), 'P1:daily:2026-10-27');

    const again = await sendDailySummary({ ...FAST, now: () => now });
    assert.equal(again.queued, false);
    assert.equal(fake.sent.length, 1);
  } finally {
    await teardown(t);
  }
});

/**
 * 残风险 D：`confirmCandidate` 只判 `media_type`，网页确认的日期候选会让
 * `dramas.variety_format` 停留在 NULL，而 `episodes.episode_number` 已经是合成键
 * `202610272`。日报的补集行必须按日期报，不能落成「第 202610272 集」。
 */
test('P1 日报补集：variety_format 为 NULL 的综艺按日期报，不出现合成集号', async () => {
  const now = new Date('2026-10-27T09:00:00.000Z');
  const { t, fake } = await setupAlerts(
    ['group-a'],
    new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
  );
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO dramas (title, status, media_type, variety_format, total_episodes,
                          created_at, updated_at)
       VALUES ('D未判定综艺', 'watching', 'variety', NULL, 24, ?, ?)`,
    ).run(now.toISOString(), now.toISOString());
    const dramaId = Number(
      (db.prepare('SELECT id FROM dramas ORDER BY id DESC LIMIT 1').get() as { id: number }).id,
    );
    // 2026-10-27 下半期 = YYYYMMDD * 10 + 2（`units.dateEpisodeKey`），只允许留在库里。
    db.prepare(
      `INSERT INTO episodes (drama_id, season_number, episode_number, air_date, part)
       VALUES (?, 1, 202610272, '2026-10-27', 2)`,
    ).run(dramaId);
    const episodeId = Number(
      (db.prepare('SELECT id FROM episodes ORDER BY id DESC LIMIT 1').get() as { id: number }).id,
    );
    db.prepare(
      `INSERT INTO media_files
         (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
          verify_state, archived_at, created_at)
       VALUES (?, ?, NULL, '2160p', 'x/v.mp4', 1, 'sha', 'verified', ?, ?)`,
    ).run(dramaId, episodeId, now.toISOString(), now.toISOString());

    const summary = buildDailySummary(now);
    assert.equal(summary.additions.length, 1, JSON.stringify(summary.additions));
    const addition = summary.additions[0];
    assert.equal(addition?.title, 'D未判定综艺');
    assert.deepEqual(addition?.dates, ['2026-10-27 下']);
    assert.deepEqual(addition?.episodes, [], '合成键不得进入集号列表');

    const result = await sendDailySummary({ ...FAST, now: () => now });
    assert.equal(result.queued, true);
    const content = fake.sent[0]?.text ?? '';
    assert.match(content, /· 《D未判定综艺》2026-10-27 下/);
    assert.ok(!content.includes('202610272'), `日报不得出现合成集号：${content}`);
    assert.doesNotMatch(content, /第 2026(\d{2})?\d{4,}/);
  } finally {
    await teardown(t);
  }
});

/* ------------- 日报窗口：本地 19:00（DAILY_SUMMARY_HOUR / nextDailyRunAt） ------------- */

test('日报窗口：DAILY_SUMMARY_HOUR=19，nextDailyRunAt 以本地 19:00 为界且严格返回下一次', () => {
  const timeZone = 'Asia/Shanghai';
  assert.equal(DAILY_SUMMARY_HOUR, 19, '日报窗口改为本地 19:00');
  const cases: ReadonlyArray<readonly [string, string]> = [
    // 18:00 本地 → 当天 19:00。
    ['2026-10-27T10:00:00.000Z', '2026-10-27T11:00:00.000Z'],
    // 18:59:59 本地 → 当天 19:00。
    ['2026-10-27T10:59:59.000Z', '2026-10-27T11:00:00.000Z'],
    // 恰好 19:00 本地 → 次日 19:00（严格下一次，不返回当前时刻）。
    ['2026-10-27T11:00:00.000Z', '2026-10-28T11:00:00.000Z'],
    // 20:00 本地 → 次日 19:00。
    ['2026-10-27T12:00:00.000Z', '2026-10-28T11:00:00.000Z'],
  ];
  for (const [nowIso, expectedIso] of cases) {
    assert.equal(
      nextDailyRunAt(new Date(nowIso), timeZone).toISOString(),
      expectedIso,
      `nextDailyRunAt(${nowIso}, ${timeZone})`,
    );
  }
});

/* ------------------- task-26: 日报纯文本卡片式排版（buildDailySummaryContent） ------------------- */

function addition(
  title: string,
  episodes: number[],
  mediaType: DailyAddition['mediaType'] = 'tv',
  dramaId = title.length,
): DailyAddition {
  return { dramaId, title, mediaType, episodes, dates: [] };
}

function summaryOf(overrides: Partial<DailySummary> = {}): DailySummary {
  return {
    dateKey: '2026-10-27',
    addedEpisodes: 0,
    retries: 0,
    failures: 0,
    awaitingManual: 0,
    needsReview: 0,
    additions: [],
    ...overrides,
  };
}

test('task26 日报内容：无补集 → 「📺 今日无补集」', () => {
  assert.equal(
    buildDailySummaryContent(summaryOf()),
    '📺 今日无补集\n\n✅ 无异常\n📋 待处理 0 项',
  );
});

test('task26 日报内容：单集/连续/多段不连续/电影 精确匹配', () => {
  assert.equal(
    buildDailySummaryContent(summaryOf({ additions: [addition('庆余年', [3])] })),
    '📺 今日补集\n· 《庆余年》第 3 集\n\n✅ 无异常\n📋 待处理 0 项',
  );
  assert.equal(
    buildDailySummaryContent(summaryOf({ additions: [addition('繁花', [8, 9, 10])] })),
    '📺 今日补集\n· 《繁花》第 8-10 集\n\n✅ 无异常\n📋 待处理 0 项',
  );
  assert.equal(
    formatEpisodeRanges([1, 3, 4, 5, 9, 10, 12]),
    '1、3-5、9-10、12',
    '连续段压缩、不连续用顿号',
  );
  assert.equal(
    buildDailySummaryContent(summaryOf({ additions: [addition('漫长的季节', [1, 3, 4, 5])] })),
    '📺 今日补集\n· 《漫长的季节》第 1、3-5 集\n\n✅ 无异常\n📋 待处理 0 项',
  );
  // 电影不显示集号。
  assert.equal(
    buildDailySummaryContent(
      summaryOf({ additions: [addition('空枪', [], 'movie'), addition('繁花', [8, 9, 10])] }),
    ),
    '📺 今日补集\n· 《空枪》电影\n· 《繁花》第 8-10 集\n\n✅ 无异常\n📋 待处理 0 项',
  );  // 多部多集组合（按标题码位排序：庆余年 < 空枪 < 繁花）。
  assert.equal(
    buildDailySummaryContent(
      summaryOf({
        additions: [
          addition('繁花', [8, 9, 10]),
          addition('庆余年', [3]),
          addition('空枪', [], 'movie'),
        ],
      }),
    ),
    '📺 今日补集\n· 《庆余年》第 3 集\n· 《空枪》电影\n· 《繁花》第 8-10 集\n\n✅ 无异常\n📋 待处理 0 项',
  );
});

test('task26 日报内容：异常组合 + 超过 5 部截断为「等 N 部」', () => {
  assert.equal(
    buildDailySummaryContent(
      summaryOf({
        additions: [addition('繁花', [8, 9, 10]), addition('空枪', [], 'movie')],
        retries: 1,
        failures: 2,
        awaitingManual: 1,
        needsReview: 3,
      }),
    ),
    '📺 今日补集\n· 《空枪》电影\n· 《繁花》第 8-10 集\n\n⚠️ 重试 1 · 失败 2\n📋 待人工 1 · 待核对 3',
  );

  const seven = ['A剧', 'B剧', 'C剧', 'D剧', 'E剧', 'F剧', 'G剧'].map((title, index) =>
    addition(title, [index + 1]),
  );
  assert.equal(
    buildDailySummaryContent(summaryOf({ additions: seven })),
    [
      '📺 今日补集',
      '· 《A剧》第 1 集',
      '· 《B剧》第 2 集',
      '· 《C剧》第 3 集',
      '· 《D剧》第 4 集',
      '· 《E剧》第 5 集',
      '· 等 7 部',
      '',
      '✅ 无异常',
      '📋 待处理 0 项',
    ].join('\n'),
  );
});

test('task26 日报内容：无 markdown/路径/密钥/任务 id，长度受控，负数按 0', () => {
  const samples = [
    summaryOf(),
    summaryOf({
      additions: [addition('繁花', [8, 9, 10]), addition('空枪', [], 'movie')],
      retries: 4,
      failures: 2,
      awaitingManual: 3,
      needsReview: 7,
    }),
    summaryOf({
      retries: -2,
      failures: -3,
      awaitingManual: -4,
      needsReview: -5,
      additions: [addition('测试剧', [1])],
    }),
  ];
  for (const sample of samples) {
    const content = buildDailySummaryContent(sample);
    assert.equal(content.includes('**'), false);
    assert.doesNotMatch(content, /```|【P/);
    assert.doesNotMatch(content, /https?:\/\/|[A-Za-z]:\\|\/var\/|sk-[A-Za-z0-9]/);
    assert.doesNotMatch(content, /任务\s*#?\s*\d+/);
    assert.ok(content.length <= 900);
    assert.match(content.split('\n')[0] ?? '', /^📺 (今日补集|今日无补集)$/);
  }
  assert.equal(
    buildDailySummaryContent(
      summaryOf({ retries: -2, failures: -3, awaitingManual: -4, needsReview: -5 }),
    ),
    '📺 今日无补集\n\n✅ 无异常\n📋 待处理 0 项',
  );
});

test('task26 日报标题日期：ISO → 中文日期且不含 - / .；异常格式原样返回', () => {
  // QQ 客户端会把 ISO 日期（`2026-12-02`）识别成可点击的日期/链接。换成 `/`
  // 像路径、换成 `.` 像域名，同样会被链接化，所以标题只能写中文日期。
  assert.equal(formatDailyTitleDate('2026-12-02'), '2026年12月2日');
  assert.equal(formatDailyTitleDate('2026-10-27'), '2026年10月27日');
  assert.equal(formatDailyTitleDate('2026-01-05'), '2026年1月5日', '月/日去前导零');
  assert.equal(formatDailyTitleDate(' 2026-12-02 '), '2026年12月2日', 'trim 后判断');
  for (const bad of ['', '   ', '2026-12-2', '2026/12/02', '2026.12.02', '20261202', 'unknown']) {
    assert.equal(formatDailyTitleDate(bad), bad, `异常格式原样返回：${JSON.stringify(bad)}`);
  }
  const title = `追剧日报 ${formatDailyTitleDate('2026-12-02')}`;
  assert.match(title, /^追剧日报 \d{4}年\d{1,2}月\d{1,2}日$/);
  for (const marker of ['-', '/', '.']) {
    assert.equal(title.includes(marker), false, `标题不得含 ${marker}（会触发客户端链接/域名识别）`);
  }
});

test('task26 buildDailyAdditions：按本地日界汇总，tv 去重排序、movie 无集号、按标题稳定排序', async () => {
  const { t } = await setupAlerts(['group-a']);
  try {
    const db = getDb();
    const now = new Date('2026-10-27T09:00:00.000Z');
    const stamp = now.toISOString();
    const makeDrama = (title: string, mediaType: string): number => {
      db.prepare(
        `INSERT INTO dramas (title, status, media_type, created_at, updated_at)
         VALUES (?, 'watching', ?, ?, ?)`,
      ).run(title, mediaType, stamp, stamp);
      return Number(
        (db.prepare('SELECT id FROM dramas ORDER BY id DESC LIMIT 1').get() as { id: number }).id,
      );
    };
    const makeEpisode = (dramaId: number, episodeNumber: number): number => {
      db.prepare(
        `INSERT INTO episodes (drama_id, season_number, episode_number) VALUES (?, 1, ?)
         ON CONFLICT (drama_id, season_number, episode_number) DO NOTHING`,
      ).run(dramaId, episodeNumber);
      return Number(
        (
          db
            .prepare(
              'SELECT id FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = ?',
            )
            .get(dramaId, episodeNumber) as { id: number }
        ).id,
      );
    };
    let mediaSeq = 0;
    const addMedia = (
      dramaId: number,
      episodeId: number | null,
      archivedAt: string,
      verifyState = 'verified',
    ): void => {
      mediaSeq += 1;
      db.prepare(
        `INSERT INTO media_files
           (drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
            verify_state, archived_at, created_at)
         VALUES (?, ?, NULL, '1080p', ?, 1, 'sha', ?, ?, ?)`,
      ).run(
        dramaId,
        episodeId,
        `media/${dramaId}-${episodeId ?? 'movie'}-${mediaSeq}.mp4`,
        verifyState,
        archivedAt,
        archivedAt,
      );
    };

    const fanhua = makeDrama('繁花', 'tv');
    for (const episodeNumber of [10, 8, 9, 8]) {
      addMedia(fanhua, makeEpisode(fanhua, episodeNumber), stamp);
    }
    const movie = makeDrama('空枪', 'movie');
    // schema: media_files.episode_id is NOT NULL — movies still get a placeholder
    // episode row; media_type='movie' is what suppresses the episode number.
    addMedia(movie, makeEpisode(movie, 1), stamp);
    const qingyu = makeDrama('庆余年', 'tv');
    addMedia(qingyu, makeEpisode(qingyu, 3), stamp);
    // 昨天归档（本地日界之外）与 missing 不算今日补集。
    const yesterday = makeDrama('昨天剧', 'tv');
    addMedia(yesterday, makeEpisode(yesterday, 1), '2026-10-25T00:00:00.000Z');
    const missing = makeDrama('缺失剧', 'tv');
    addMedia(missing, makeEpisode(missing, 1), stamp, 'missing');

    const additions = buildDailyAdditions(
      '2026-10-27T00:00:00.000Z',
      '2026-10-28T00:00:00.000Z',
    );
    assert.equal(additions.length, 3, JSON.stringify(additions));
    assert.deepEqual(
      additions.map((item) => [item.title, item.mediaType, item.episodes]),
      [
        ['庆余年', 'tv', [3]],
        ['空枪', 'movie', []],
        ['繁花', 'tv', [8, 9, 10]],
      ],
    );
    // 稳定排序：同样数据再查一次顺序不变。
    assert.deepEqual(
      buildDailyAdditions('2026-10-27T00:00:00.000Z', '2026-10-28T00:00:00.000Z').map(
        (item) => item.title,
      ),
      ['庆余年', '空枪', '繁花'],
    );

    const real = buildDailySummary(now);
    assert.equal(real.additions.length, 3);
    // addedEpisodes 仍按 media_files 行数统计（含 missing 与重复归档行）：4 + 1 + 1 + 1 = 7。
    assert.equal(real.addedEpisodes, 7);
  } finally {
    await teardown(t);
  }
});

test('task26 告警发送失败通知：不得含 markdown 星号/级别前缀，字段改为纯文本标签', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    // P0 立即投递；失败后生成「告警通道发送失败」P0 通知。
    fake.setHandler(async () => ({
      ok: false,
      error: '连接被重置',
      failure: { kind: 'network', message: '连接被重置', code: 500 },
    }));
    await enqueueAlert(
      {
        level: 'P0',
        eventType: 'daily.summary',
        title: '追剧日报 2026年10月27日',
        content: '📺 今日无补集\n\n✅ 无异常\n📋 待处理 0 项',
      },
      { ...FAST, now: () => new Date('2026-10-27T09:00:00.000Z') },
    );
    const rows = getDb()
      .prepare("SELECT title, content FROM alert_messages WHERE event_type = 'alert.send_failed'")
      .all() as Array<{ title: string; content: string }>;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const content = rows[0]!.content;
    assert.equal(content.includes('**'), false, '全文件不得再有 markdown 星号');
    assert.doesNotMatch(content, /【P/);
    assert.match(content, /原告警：追剧日报 2026年10月27日/);
    assert.match(content, /错误：/);
    assert.match(content, /已落盘，将在下一次维护窗口补发/);
    // 出站文本同样只有标题 + 正文，不带级别前缀。
    for (const message of fake.sent) assert.doesNotMatch(message.text, /【P/);
  } finally {
    await teardown(t);
  }
});

test('事件桥接：契约事件转成 P0 卡片告警（无 JSON 代码块/无级别前缀）并发到最近群', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    installAlertEventBridge();
    recordEvent({
      severity: 'error',
      category: 'reconcile.gap_found',
      message: '对账发现 2 个缺口',
      data: { gaps: 2 },
    });
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 15_000,
      label: 'reconcile alert',
    });
    // task-26: 首行 {emoji} {title}，空行，正文为人话事件摘要。
    assert.equal(
      fake.sent[0]?.text,
      '⚠️ 对账发现缺口\n\n对账发现 2 个缺口',
      JSON.stringify(fake.sent[0]),
    );
    assert.equal(fake.sent[0]?.text?.includes('```'), false, '不得把 JSON 代码块推进群');
    assert.equal(fake.sent[0]?.text?.includes('**'), false);

    recordEvent({
      severity: 'error',
      category: 'task.awaiting_manual',
      message: '任务 #9 转人工',
      data: { taskId: 9 },
    });
    await waitFor(async () => fake.sent.length >= 2, {
      timeoutMs: 15_000,
      label: 'manual alert',
    });
    assert.equal(fake.sent[1]?.text, '⚠️ 任务转人工\n\n任务 #9 转人工');
    for (const message of fake.sent) {
      assert.doesNotMatch(message.text, /```|【P|\*\*/);
      assert.doesNotMatch(message.text, /https?:\/\/|[A-Za-z]:\\|\/var\/|sk-[A-Za-z0-9]/);
    }
  } finally {
    uninstallAlertEventBridge();
    await teardown(t);
  }
});

test('task26 formatAlertEvent：各分类 emoji + 纯文本卡片，未知分类用 🔔', () => {
  const event = (category: string, message: string, data?: unknown) =>
    ({
      id: 0,
      createdAt: new Date().toISOString(),
      severity: 'error' as const,
      category,
      message,
      data,
    }) as Parameters<typeof formatAlertEvent>[0];
  assert.equal(
    formatAlertEvent(event('reconcile.gap_found', '发现 3 个缺口', { gaps: 3 }), '对账发现缺口'),
    '⚠️ 对账发现缺口\n\n发现 3 个缺口',
  );
  assert.equal(
    formatAlertEvent(event('task.awaiting_manual', '任务 #4 转人工'), '任务转人工'),
    '⚠️ 任务转人工\n\n任务 #4 转人工',
  );
  assert.equal(
    formatAlertEvent(event('qq.gateway_disconnected', 'QQ 网关已断开'), 'QQ 网关断开'),
    '🔌 QQ 网关断开\n\nQQ 网关已断开',
  );
  assert.equal(
    formatAlertEvent(event('instance.lock_conflict', '实例锁冲突'), '实例锁冲突'),
    '🔒 实例锁冲突\n\n实例锁冲突',
  );
  assert.equal(
    formatAlertEvent(event('some.other.event', '未知事件'), '未知事件'),
    '🔔 未知事件\n\n未知事件',
  );
  // 无标题时仍输出 emoji；空 message 只留标题行。
  assert.equal(formatAlertEvent(event('reconcile.gap_found', '')), '⚠️');
  // 事件 JSON 里的路径/密钥不得进正文。
  const dirty = formatAlertEvent(
    event('reconcile.gap_found', '见 https://x/y 与 D:\\data\\app.db、sk-live-123456', { path: 'D:\\data' }),
    '对账发现缺口',
  );
  assert.doesNotMatch(dirty, /```|https?:\/\/|[A-Za-z]:\\|sk-live/);
  assert.match(dirty, /对账发现缺口/);
});

test('task26 实例锁冲突通知：🔒 卡片式纯文本，含行动建议，无 markdown/级别前缀', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    await notifyLockConflict({
      ownerId: 'owner-1',
      pid: 4321,
      hostname: 'test-host',
      startedAt: '2026-10-28T01:00:00.000Z',
      heartbeatAt: '2026-10-28T01:00:30.000Z',
    });
    const row = getDb()
      .prepare("SELECT level, title, content FROM alert_messages WHERE event_type = 'instance.lock_conflict'")
      .get() as { level: string; title: string; content: string } | undefined;
    assert.ok(row, 'lock conflict alert must be queued');
    assert.equal(row.level, 'P0', 'P0 分级行为不变');
    assert.equal(row.content.startsWith('🔒 '), true, JSON.stringify(row.content));
    assert.match(row.content, /另一个实例正在使用同一个数据目录/);
    assert.match(row.content, /重新启动即可/);
    assert.doesNotMatch(row.content, /```|\*\*|【P/);
    assert.doesNotMatch(row.content, /https?:\/\/|[A-Za-z]:\\/);
    for (const message of fake.sent) assert.doesNotMatch(message.text, /```|\*\*|【P/);
  } finally {
    await teardown(t);
  }
});

test('保留策略：按 30/90/180 天清理过期数据且保留未过期数据', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const db = getDb();
    const now = new Date('2026-10-27T12:00:00.000Z');
    const old = (days: number) =>
      new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    const fresh = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

    for (const [createdAt, label] of [
      [old(31), 'old'],
      [fresh, 'fresh'],
    ] as const) {
      db.prepare(
        `INSERT INTO events (created_at, severity, category, message)
         VALUES (?, 'info', 'test', ?)`,
      ).run(createdAt, `event-${label}`);
    }

    for (const [createdAt, label] of [
      [old(91), 'old'],
      [fresh, 'fresh'],
    ] as const) {
      db.prepare(
        `INSERT INTO qq_commands
           (provider, group_openid, message_id, raw_text, state, created_at, updated_at)
         VALUES ('official', 'g', ?, ?, 'completed', ?, ?)`,
      ).run(`msg-${label}`, `cmd-${label}`, createdAt, createdAt);
      const commandId = Number(
        (
          db.prepare('SELECT id FROM qq_commands WHERE message_id = ?').get(`msg-${label}`) as {
            id: number;
          }
        ).id,
      );
      db.prepare(
        `INSERT INTO qq_replies (command_id, msg_seq, kind, text, sent_at)
         VALUES (?, 1, 'passive', 'reply', ?)`,
      ).run(commandId, createdAt);
    }

    for (const [createdAt, label] of [
      [old(181), 'old'],
      [fresh, 'fresh'],
    ] as const) {
      db.prepare(
        `INSERT INTO download_tasks
           (idempotency_key, target_path, state, created_at, updated_at)
         VALUES (?, ?, 'completed', ?, ?)`,
      ).run(`retention-${label}`, `retention/${label}.mp4`, createdAt, createdAt);
      const taskId = Number(
        (
          db.prepare('SELECT id FROM download_tasks WHERE idempotency_key = ?').get(
            `retention-${label}`,
          ) as { id: number }
        ).id,
      );
      db.prepare(
        `INSERT INTO task_attempts (task_id, attempt_no, state, started_at)
         VALUES (?, 1, 'completed', ?)`,
      ).run(taskId, createdAt);
    }

    let yields = 0;
    const result = await runRetentionCleanup({
      now: () => now,
      batchSize: 1,
      yieldToEventLoop: async () => {
        yields += 1;
      },
    });
    assert.equal(result.events, 1);
    assert.equal(result.qqCommands, 1);
    assert.equal(result.qqReplies, 1);
    assert.equal(result.taskAttempts, 1);
    assert.ok(yields > 0, 'cleanup must yield between batches');

    const eventLabels = (
      db.prepare("SELECT message FROM events WHERE category = 'test' ORDER BY message").all() as {
        message: string;
      }[]
    ).map((row) => row.message);
    assert.deepEqual(eventLabels, ['event-fresh']);
    const commandLabels = (
      db.prepare('SELECT message_id FROM qq_commands ORDER BY message_id').all() as {
        message_id: string;
      }[]
    ).map((row) => row.message_id);
    assert.deepEqual(commandLabels, ['msg-fresh']);
    const replyCount = db.prepare('SELECT COUNT(*) AS n FROM qq_replies').get() as { n: number };
    assert.equal(Number(replyCount.n), 1);
    const attemptCount = db.prepare('SELECT COUNT(*) AS n FROM task_attempts').get() as {
      n: number;
    };
    assert.equal(Number(attemptCount.n), 1);
  } finally {
    await t.close();
  }
});

test('未知设置键被忽略且不影响解析', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);
    const defaults = defaultSettings();
    // Legacy keys from the old JSON settings document now live as plain rows;
    // unknown keys must not be exposed or break known-key parsing.
    const upsert = getDb().prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    upsert.run('notifyEnabled', '1', new Date().toISOString());
    upsert.run('notifyWebhookUrl', 'https://legacy.test/hook', new Date().toISOString());
    resetSettingsCache();

    const settings = await t.client.get('/api/settings');
    assert.equal(settings.status, 200);
    const body = settings.body as Record<string, unknown>;
    assert.equal('notifyEnabled' in body, false);
    assert.equal('notifyWebhookUrl' in body, false);
    assert.equal(body.timezone, defaults.timezone);
    assert.equal(body.schedulerIntervalSeconds, defaults.schedulerIntervalSeconds);
  } finally {
    await t.close();
  }
});

test('readiness 使用设置中的有效媒体目录', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login(ADMIN, PASSWORD);
    assert.equal(login.status, 200);
    const effective = path.join(t.dataDir, 'effective-media');
    await mkdir(effective, { recursive: true });
    updateSettings({ mediaDir: effective });
    await rm(t.config.mediaDir, { recursive: true, force: true });

    const ready = await t.client.get('/api/health/ready');
    assert.equal(ready.status, 200);
    const checks = (ready.body as { checks: Record<string, unknown> }).checks;
    assert.equal(checks.mediaVisible, true);
  } finally {
    await t.close();
  }
});

/* ------------------ slice 07: alerts split / module seams ------------------ */

test('日报纯函数在没有 alert 表时仍可用：daily-report 不依赖投递', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    getDb().exec('DROP TABLE alert_messages');
    assert.equal(
      nextDailyRunAt(new Date('2026-10-27T10:00:00.000Z'), 'Asia/Shanghai').toISOString(),
      '2026-10-27T11:00:00.000Z',
    );
    assert.equal(
      buildDailySummaryContent({
        dateKey: '2026-10-27',
        addedEpisodes: 0,
        retries: 0,
        failures: 0,
        awaitingManual: 0,
        needsReview: 0,
        additions: [],
      }),
      '📺 今日无补集\n\n✅ 无异常\n📋 待处理 0 项',
    );
    const summary = buildDailySummary(new Date('2026-10-27T09:00:00.000Z'));
    assert.equal(summary.dateKey, '2026-10-27');
    assert.deepEqual(summary.additions, []);
  } finally {
    await t.close();
  }
});

test('受众查询只有一份实现：recentGroups 与告警目标一致，且不依赖 alert 表', async () => {
  const { t, fake } = await setupAlerts(['group-new']);
  try {
    seedRecentGroups(['group-new']);
    seedRecentGroups(
      ['group-old'],
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
    );
    assert.deepEqual(recentGroups(), ['group-new'], '去重且只取 7 天窗口内的群');
    assert.deepEqual(
      recentGroupCommands().map((command) => command.groupOpenId),
      recentGroups(),
      'progress 的目标群与告警受众来自同一次查询',
    );
    assert.ok(
      recentGroupCommands().every((command) => Number.isInteger(command.id) && command.id > 0),
      '每条目标群都带着最新的指令 id（审计行挂靠）',
    );
    assert.deepEqual(
      recentGroups(new Date('2030-01-01T00:00:00.000Z')),
      [],
      '窗口是参数，不是硬编码',
    );

    // Alert delivery consumes the very same audience.
    await enqueueAlert(
      {
        level: 'P0',
        eventType: 'reconcile.gap_found',
        title: '对账发现缺口',
        content: '缺口 1 集',
      },
      FAST,
    );
    assert.deepEqual(
      [...new Set(fake.sent.map((message) => message.groupOpenId))],
      recentGroups(),
    );

    // The audience query must not read alert tables at all.
    getDb().exec('DROP TABLE alert_messages');
    assert.deepEqual(recentGroups(), ['group-new']);
  } finally {
    await teardown(t);
  }
});

test('事件桥接与卡片 emoji 共用一张表：桥接标题与推送首行同源', async () => {
  const { t, fake } = await setupAlerts(['group-a']);
  try {
    installAlertEventBridge();
    recordEvent({
      severity: 'error',
      category: 'incident.http_5xx',
      message: '接口 /api/x 返回 500',
      data: {},
    });
    await waitFor(async () => fake.sent.length >= 1, {
      timeoutMs: 15_000,
      label: 'http 5xx alert',
    });
    const row = getDb()
      .prepare(
        "SELECT title FROM alert_messages WHERE event_type = 'incident.http_5xx' ORDER BY id DESC LIMIT 1",
      )
      .get() as { title: string } | undefined;
    assert.equal(row?.title, '接口请求异常', 'the bridge title comes from the shared table');
    assert.equal(fake.sent[0]?.text, '🌐 接口请求异常\n\n接口 /api/x 返回 500');
  } finally {
    uninstallAlertEventBridge();
    await teardown(t);
  }
});

test('task26 每个契约事件的 emoji 都能解析（合并后的单表无遗漏）', () => {
  const expected: ReadonlyArray<readonly [string, string]> = [
    ['reconcile.gap_found', '⚠️'],
    ['task.awaiting_manual', '⚠️'],
    ['qq.gateway_disconnected', '🔌'],
    ['instance.lock_conflict', '🔒'],
    ['incident.uncaught_exception', '💥'],
    ['incident.unhandled_rejection', '💥'],
    ['incident.http_5xx', '🌐'],
    ['incident.worker_tick_failed', '⚙️'],
    ['incident.alert_maintenance_failed', '🔔'],
    ['task.failed_permanently', '❌'],
    ['recovery.failed_permanently', '♻️'],
  ];
  for (const [category, emoji] of expected) {
    const text = formatAlertEvent(
      {
        id: 0,
        createdAt: new Date().toISOString(),
        severity: 'error',
        category,
        message: '正文',
        data: {},
      } as Parameters<typeof formatAlertEvent>[0],
      '标题',
    );
    assert.equal(text, `${emoji} 标题\n\n正文`, `${category} must map to ${emoji}`);
  }
});
