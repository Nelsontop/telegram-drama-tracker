/**
 * Slice 06: one policy layer over active messages (`active-message.ts`).
 *
 * Before this slice the platform's shared active-message quota was managed by
 * five competing implementations: a cooldown map in `progress.ts`, a second map
 * in `workflow.ts`, `MAX(msg_seq)+1` computed in two modules, a per-send quota
 * guess in `alerts.ts`, no policy at all in the settings test message, and
 * per-code retry values in `official.ts` that no sender read.
 *
 * These tests pin the single implementation: one cooldown for every sender, a
 * daily cap, text dedupe, a unique `msg_seq` per command even for concurrent
 * callers, the documented quota code classification, and — per ADR-0005 — an
 * alert that hits the cooldown keeps its queue entry instead of failing.
 *
 * No real QQ network access: a scripted fake transport is injected.
 *
 * Run: node --test --test-concurrency=1 server/test/89-active-message.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, getDb, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';
import {
  activeCooldownRemaining,
  activeDeferHorizonMs,
  resetActiveMessageStateForTests,
  sendActiveOnce,
} from '../src/services/qq/active-message.ts';
import {
  resetProgressNotifierForTests,
  stopProgressNotifier,
} from '../src/services/qq/progress.ts';
import { deliverFinalReply } from '../src/services/qq/workflow.ts';
import { enqueueFinalReply, readFinalReply } from '../src/services/qq/final-reply.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
} from '../src/services/qq/transport.ts';
import {
  ALERT_QUOTA_BACKOFF_MS,
  enqueueAlert,
  runAlertMaintenance,
} from '../src/services/alerts.ts';

interface FakeQq {
  transport: QqTransport;
  sent: { groupOpenId: string; text: string }[];
  /** Reply with this result once, then fall back to `defaultResult`. */
  pushResult(result: QqSendResult): void;
  setDefault(result: QqSendResult): void;
}

function createFakeQq(): FakeQq {
  const sent: { groupOpenId: string; text: string }[] = [];
  const queue: QqSendResult[] = [];
  let fallback: QqSendResult = { ok: true, messageId: 'fake-active', passive: false };
  return {
    sent,
    pushResult(result: QqSendResult): void {
      queue.push(result);
    },
    setDefault(result: QqSendResult): void {
      fallback = result;
    },
    transport: {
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
          connectedAt: nowIso(),
          lastEventAt: null,
          lastError: null,
          appIdMasked: '****test',
        };
      },
      onMessage(): () => void {
        return () => undefined;
      },
      async reply(): Promise<QqSendResult> {
        return { ok: true, messageId: 'fake-passive', passive: true };
      },
      async sendActive(groupOpenId: string, text: string): Promise<QqSendResult> {
        sent.push({ groupOpenId, text });
        return queue.shift() ?? fallback;
      },
    } satisfies QqTransport,
  };
}

/** Minimal `qq_commands` row so active replies have a real audit parent. */
function seedCommand(groupOpenId: string, suffix: string): number {
  const stamp = nowIso();
  return run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
        args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
     VALUES ('official', ?, ?, 'member-1', 'owner', '想看 测试剧', 'want',
             '{}', 'done', NULL, NULL, NULL, 0, ?, ?)`,
    groupOpenId,
    `msg-${suffix}`,
    stamp,
    stamp,
  ).lastInsertRowid;
}

function seedRecentGroup(groupOpenId: string): void {
  // Alerts pick targets from commands issued in the last 7 days.
  const stamp = nowIso();
  run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
        args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
     VALUES ('official', ?, ?, 'member-1', 'owner', '状态', 'status',
             '{}', 'done', NULL, NULL, NULL, 0, ?, ?)`,
    groupOpenId,
    `alert-seed-${groupOpenId}`,
    stamp,
    stamp,
  );
}

function replyRows(commandId: number): { msg_seq: number; ok: number; error: string | null }[] {
  return all<{ msg_seq: number; ok: number; error: string | null }>(
    'SELECT msg_seq, ok, error FROM qq_replies WHERE command_id = ? ORDER BY msg_seq ASC',
    commandId,
  );
}

function quotaEventCount(groupOpenId: string): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events
      WHERE category = 'qq' AND message LIKE '%暂停主动推送%' AND data_json LIKE ?`,
    `%${groupOpenId}%`,
  );
  return Number(row?.n ?? 0);
}

const QUOTA_FAILURE: QqSendResult = {
  ok: false,
  passive: false,
  error: 'QQ 接口限频（code 40034100）：主动消息频控',
  // The transport classifies once; `retryActiveAfterMs` is the quota signal.
  failure: {
    kind: 'rate_limit',
    message: 'QQ 接口限频（code 40034100）：主动消息频控',
    code: 40034100,
    actionable:
      '主动消息配额或频控受限；该群暂停主动推送 30 分钟，期间可用「状态」等被动回复查询，恢复后自动继续',
    retryActiveAfterMs: 30 * 60 * 1000,
  },
};

async function withApp(
  body: (context: { t: TestApp; fake: FakeQq }) => Promise<void>,
): Promise<void> {
  const t = await createTestApp();
  const fake = createFakeQq();
  setQqTransportForTests(fake.transport);
  resetActiveMessageStateForTests();
  try {
    await body({ t, fake });
  } finally {
    resetActiveMessageStateForTests();
    resetQqTransportForTests();
    await t.close();
  }
}

/* ------------------------------------------------------------------ */
/* one cooldown for every sender                                      */
/* ------------------------------------------------------------------ */

test('冷却对所有发送者生效：配额失败后同一群的最终回复、进度与告警都被 deferred', async () => {
  await withApp(async ({ fake }) => {
    const finalReplyCommand = seedCommand('group-cool', 'final');
    const progressCommand = seedCommand('group-cool', 'progress');
    fake.pushResult(QUOTA_FAILURE);

    // 1) First sender burns the quota and learns the cooldown.
    const first = await sendActiveOnce({
      groupOpenId: 'group-cool',
      text: '最终回复',
      commandId: finalReplyCommand,
    });
    assert.equal(first.outcome, 'quota');
    assert.equal(first.outcome === 'quota' ? first.failure.code : null, 40034100);
    assert.ok(activeCooldownRemaining('group-cool') > 0, 'quota must arm the shared cooldown');
    assert.equal(fake.sent.length, 1);

    // 2) A different sender in the same group is deferred, not sent and not failed.
    const second = await sendActiveOnce({
      groupOpenId: 'group-cool',
      text: '第 1 集已入库',
      commandId: progressCommand,
      policy: { throttleMs: 0 },
    });
    assert.equal(second.outcome, 'deferred');
    assert.equal(second.outcome === 'deferred' ? second.reason : null, 'cooldown');
    assert.equal(fake.sent.length, 1, 'cooldown must suppress the transport call');

    // 3) The alert path (no command row) shares the same cooldown.
    const third = await sendActiveOnce({ groupOpenId: 'group-cool', text: '告警' });
    assert.equal(third.outcome, 'deferred');
    assert.equal(fake.sent.length, 1);

    // The quota failure is audited, the deferred attempts are not.
    assert.deepEqual(
      replyRows(finalReplyCommand).map((row) => row.ok),
      [0],
    );
    assert.deepEqual(replyRows(progressCommand), []);

    // Another group is unaffected: the quota is per group.
    const otherGroup = await sendActiveOnce({ groupOpenId: 'group-other', text: '告警' });
    assert.equal(otherGroup.outcome, 'sent');
    assert.equal(fake.sent.length, 2);
  });
});

test('一次发送只有一个结果值：sent 带 messageId，quota/failed 带失败详情，deferred 带原因', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-single', 'single');

    const sent = await sendActiveOnce({
      groupOpenId: 'group-single',
      text: '一',
      commandId,
    });
    assert.deepEqual(sent, { outcome: 'sent', messageId: 'fake-active' });

    // Cooldown: the reason is on the value, no callback bag to read.
    fake.pushResult(QUOTA_FAILURE);
    const quota = await sendActiveOnce({ groupOpenId: 'group-single', text: '二' });
    assert.equal(quota.outcome, 'quota');
    assert.equal(quota.outcome === 'quota' ? quota.failure.code : null, 40034100);
    assert.match(
      quota.outcome === 'quota' ? quota.failure.error : '',
      /40034100/,
      'the sanitized platform text is part of the result',
    );

    const deferred = await sendActiveOnce({ groupOpenId: 'group-single', text: '三' });
    assert.deepEqual(deferred, { outcome: 'deferred', reason: 'cooldown' });

    // Unknown transport errors keep the failure detail too.
    fake.pushResult({ ok: false, passive: false, error: '网络不可用' });
    const failed = await sendActiveOnce({ groupOpenId: 'group-single-3', text: '五' });
    assert.equal(failed.outcome, 'failed');
    assert.equal(failed.outcome === 'failed' ? failed.failure.error : null, '网络不可用');
    assert.equal(failed.outcome === 'failed' ? failed.failure.code : 0, null);

    // Empty input is a failed send with a value, not a silent string union.
    const empty = await sendActiveOnce({ groupOpenId: 'group-single-4', text: '   ' });
    assert.equal(empty.outcome, 'failed');
    assert.match(empty.outcome === 'failed' ? empty.failure.error : '', /为空/);
  });
});

test('配额码只审计一次退避事件，冷却结束后恢复发送', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-audit', 'audit');
    // Production uses the per-code value; here a 1s cooldown is short enough to
    // wait out and long enough that a single in-process call can never outlive
    // it. With 20ms the window expired between two awaits on a loaded machine,
    // which turned the "still cooling" step into a false `sent`.
    const policy = { quotaCooldownMs: 1000 };
    fake.pushResult({ ...QUOTA_FAILURE });
    const quota = await sendActiveOnce({
      groupOpenId: 'group-audit',
      text: '一',
      commandId,
      policy,
    });
    assert.equal(quota.outcome, 'quota');
    assert.equal(quotaEventCount('group-audit'), 1);

    // Still cooling down: deferred, and no second event.
    const cooling = await sendActiveOnce({
      groupOpenId: 'group-audit',
      text: '二',
      commandId,
      policy,
    });
    assert.equal(cooling.outcome, 'deferred');
    assert.equal(quotaEventCount('group-audit'), 1);
    assert.equal(fake.sent.length, 1);

    // Bounded poll instead of a fixed sleep: the cooldown is wall-clock, so the
    // test observes its lapse rather than guessing a duration. A regression that
    // never releases the cooldown fails here on the label, not as a race.
    await waitFor(async () => activeCooldownRemaining('group-audit') === 0, {
      timeoutMs: 10_000,
      intervalMs: 10,
      label: 'quota cooldown must lapse',
    });
    assert.equal(activeCooldownRemaining('group-audit'), 0);
    const recovered = await sendActiveOnce({
      groupOpenId: 'group-audit',
      text: '三',
      commandId,
      policy,
    });
    assert.equal(recovered.outcome, 'sent');
    assert.equal(fake.sent.length, 2);
  });
});

/* ------------------------------------------------------------------ */
/* defer horizons: one exhaustive answer per reason                    */
/* ------------------------------------------------------------------ */

test('延迟视界：四种 reason 各有确定答案；cooldown 由 active-message 自己算真实剩余', async () => {
  await withApp(async ({ fake }) => {
    // daily_cap: floored at five minutes, never past the next UTC midnight.
    const capHorizon = activeDeferHorizonMs('daily_cap');
    assert.ok(capHorizon >= 5 * 60 * 1000 && capHorizon <= 30 * 60 * 1000, String(capHorizon));
    // A cap deferral never comes back within a minute (no per-tick re-poll).
    assert.ok(activeDeferHorizonMs('daily_cap') > 60_000);
    // throttle: the throttle window itself.
    assert.equal(activeDeferHorizonMs('throttle'), 60_000);
    // duplicate: the dedupe window (used to fall through the old default branch).
    assert.equal(activeDeferHorizonMs('duplicate'), 30 * 60 * 1000);

    // cooldown: the module that arms the cooldown also reports its remaining
    // time, so the caller needs no second read (the old `activeCooldownRemaining`
    // ternary in `workflow.ts` is gone).
    const commandId = seedCommand('group-horizon', 'horizon');
    fake.pushResult(QUOTA_FAILURE);
    const burned = await sendActiveOnce({
      groupOpenId: 'group-horizon',
      text: '最终回复',
      commandId,
    });
    assert.equal(burned.outcome, 'quota');
    const remaining = activeCooldownRemaining('group-horizon');
    assert.ok(remaining > 0, 'the quota rejection must arm the cooldown');
    const horizon = activeDeferHorizonMs('cooldown', 'group-horizon');
    assert.ok(
      Math.abs(horizon - remaining) <= 1,
      `the cooldown horizon must be the real remaining time (${horizon} vs ${remaining})`,
    );
    // A group with no cooldown is not stretched into a 30-minute poll.
    assert.equal(activeDeferHorizonMs('cooldown', 'group-never-cooled'), 1);
    // Without a group there is nothing to read: the lower bound, never a re-poll.
    assert.equal(activeDeferHorizonMs('cooldown'), 5 * 60 * 1000);
  });
});

/* ------------------------------------------------------------------ */
/* daily cap + dedupe                                                 */
/* ------------------------------------------------------------------ */

test('每日上限：同群第 N+1 条 deferred，另一个群不受影响', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-cap', 'cap');
    const policy = { dailyLimit: 2 };
    const first = await sendActiveOnce({
      groupOpenId: 'group-cap',
      text: '一',
      commandId,
      policy,
    });
    assert.equal(first.outcome, 'sent');
    const second = await sendActiveOnce({
      groupOpenId: 'group-cap',
      text: '二',
      commandId,
      policy,
    });
    assert.equal(second.outcome, 'sent');
    const capped = await sendActiveOnce({
      groupOpenId: 'group-cap',
      text: '三',
      commandId,
      policy,
    });
    assert.equal(capped.outcome, 'deferred');
    assert.equal(capped.outcome === 'deferred' ? capped.reason : null, 'daily_cap');
    assert.ok(
      activeDeferHorizonMs('daily_cap') > 60_000,
      'a cap deferral must not be re-polled within a minute',
    );
    assert.equal(fake.sent.length, 2, 'the daily cap must suppress the transport call');

    const other = await sendActiveOnce({ groupOpenId: 'group-cap-2', text: '一', policy });
    assert.equal(other.outcome, 'sent');
    assert.equal(fake.sent.length, 3);
  });
});

test('文本去重：同一指令同一文本只发一次，新文本照常发送', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-dedupe', 'dedupe');
    const policy = { dedupeText: true };
    const first = await sendActiveOnce({
      groupOpenId: 'group-dedupe',
      text: '✅ 已入库',
      commandId,
      policy,
    });
    assert.equal(first.outcome, 'sent');
    const duplicate = await sendActiveOnce({
      groupOpenId: 'group-dedupe',
      text: '✅ 已入库',
      commandId,
      policy,
    });
    assert.deepEqual(duplicate, { outcome: 'deferred', reason: 'duplicate' });
    assert.equal(fake.sent.length, 1);
    const fresh = await sendActiveOnce({
      groupOpenId: 'group-dedupe',
      text: '✅ 已追平',
      commandId,
      policy,
    });
    assert.equal(fresh.outcome, 'sent');
    assert.equal(fake.sent.length, 2);
  });
});

/* ------------------------------------------------------------------ */
/* msg_seq single writer                                              */
/* ------------------------------------------------------------------ */

test('msg_seq 单写者：两个并发调用者拿到不同序号', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-seq', 'seq');
    const [left, right] = await Promise.all([
      sendActiveOnce({ groupOpenId: 'group-seq', text: '并发一', commandId }),
      sendActiveOnce({ groupOpenId: 'group-seq', text: '并发二', commandId }),
    ]);
    assert.equal(left.outcome, 'sent');
    assert.equal(right.outcome, 'sent');
    assert.equal(fake.sent.length, 2);

    const rows = replyRows(commandId);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => row.msg_seq),
      [1, 2],
      'each reply gets its own sequence',
    );
    const distinct = get<{ n: number }>(
      'SELECT COUNT(DISTINCT msg_seq) AS n FROM qq_replies WHERE command_id = ?',
      commandId,
    );
    assert.equal(Number(distinct?.n ?? 0), 2);
  });
});

test('生产停止路径只清 notifier 自己的状态，共享冷却保留到测试重置', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-stop', 'stop');
    fake.pushResult({ ...QUOTA_FAILURE });
    const first = await sendActiveOnce({ groupOpenId: 'group-stop', text: '一', commandId });
    assert.equal(first.outcome, 'quota');
    assert.ok(activeCooldownRemaining('group-stop') > 0);

    // `runtime.ts` calls this when notifications are disabled or the bot stops.
    stopProgressNotifier();
    assert.ok(
      activeCooldownRemaining('group-stop') > 0,
      'a notifier stop must not wipe the shared cooldown',
    );
    const second = await sendActiveOnce({ groupOpenId: 'group-stop', text: '二', commandId });
    assert.equal(second.outcome, 'deferred');

    // Only the explicit test reset clears the shared policy state.
    resetProgressNotifierForTests();
    assert.equal(activeCooldownRemaining('group-stop'), 0);
  });
});

test('每日上限延迟的最终回复排到 1 分钟以外，不按每个 tick 重试', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-daily', 'daily');
    // The cap counts today's `qq_replies` rows for the group.
    const db = getDb();
    const stamp = nowIso();
    const insert = db.prepare(
      "INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, sent_at) VALUES (?, ?, 'active', 'x', 1, ?)",
    );
    db.exec('BEGIN');
    for (let index = 0; index < 1000; index += 1) insert.run(commandId, index + 1, stamp);
    db.exec('COMMIT');

    enqueueFinalReply(commandId, '最终结果');
    assert.equal(await deliverFinalReply(commandId), 'deferred');
    assert.equal(fake.sent.length, 0, 'a capped group must not hit the transport');
    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending', 'the reply stays queued (ADR-0002/0005)');
    const horizon = Date.parse(String(row?.nextAt)) - Date.now();
    assert.ok(
      Number.isFinite(horizon) && horizon > 60_000,
      `next_at must not be re-polled within a minute (got ${horizon}ms)`,
    );
  });
});

/* ------------------------------------------------------------------ */
/* ADR-0005: alerts are deferred, never dropped                       */
/* ------------------------------------------------------------------ */

test('告警被共享冷却延迟：保留队列条目（待补发），冷却结束后补发', async () => {
  await withApp(async ({ fake }) => {
    seedRecentGroup('group-alert');
    const now = new Date('2026-11-01T12:00:00.000Z');

    // Arm the shared cooldown in the same clock domain the alert scheduler uses.
    fake.pushResult(QUOTA_FAILURE);
    const preheat = await sendActiveOnce({
      groupOpenId: 'group-alert',
      text: '预热：消耗配额',
      policy: { now: () => now.getTime() },
    });
    assert.equal(preheat.outcome, 'quota');

    // An alert in the cooldown window: queued as pending, never failed.
    fake.setDefault({ ok: true, messageId: 'alert-ok', passive: false });
    const queued = await enqueueAlert(
      {
        level: 'P0',
        eventType: 'qq.gateway_disconnected',
        title: 'QQ 网关断开',
        content: '已断开',
      },
      { delaysMs: [0, 0, 0], now: () => now },
    );
    assert.equal(queued.queued, true);
    const row = get<Record<string, unknown>>(
      'SELECT * FROM alert_messages WHERE id = ?',
      queued.id ?? -1,
    );
    assert.ok(row);
    assert.equal(row.state, 'pending', 'a deferred alert stays queued');
    assert.equal(Number(row.attempts), 0, 'a cooldown deferral spends no attempt');
    assert.equal(
      row.next_attempt_at,
      new Date(now.getTime() + ALERT_QUOTA_BACKOFF_MS).toISOString(),
    );
    assert.equal(fake.sent.length, 1, 'the alert itself attempted no send');

    // No "channel broken" fallback alert: the channel is cooling down, not down.
    const fallback = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM alert_messages WHERE event_type = 'alert.send_failed'",
    );
    assert.equal(Number(fallback?.n ?? 0), 0);

    // After the cooldown the queued alert is delivered.
    const later = new Date(now.getTime() + ALERT_QUOTA_BACKOFF_MS + 60_000);
    const result = await runAlertMaintenance({ delaysMs: [0], now: () => later });
    assert.equal(result.sent, 1);
    const after = get<Record<string, unknown>>(
      'SELECT * FROM alert_messages WHERE id = ?',
      queued.id ?? -1,
    );
    assert.equal(after?.state, 'sent');
    assert.equal(fake.sent.length, 2);
  });
});

test('未知失败不占用冷却：保持 failed，冷却时间仍为 0', async () => {
  await withApp(async ({ fake }) => {
    const commandId = seedCommand('group-fail', 'fail');
    fake.pushResult({ ok: false, passive: false, error: '网络不可用' });
    const failed = await sendActiveOnce({ groupOpenId: 'group-fail', text: '文本', commandId });
    assert.equal(failed.outcome, 'failed');
    assert.equal(activeCooldownRemaining('group-fail'), 0);
    assert.deepEqual(
      replyRows(commandId).map((row) => ({ ok: row.ok, error: row.error })),
      [{ ok: 0, error: '网络不可用' }],
    );
    // The channel is still usable right away.
    const retried = await sendActiveOnce({ groupOpenId: 'group-fail', text: '文本二', commandId });
    assert.equal(retried.outcome, 'sent');
  });
});
