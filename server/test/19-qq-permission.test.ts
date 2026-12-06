/**
 * QQ active-message permission handling (task-19).
 *
 * Real-world reproduction: the bot connected over WS and passive replies worked,
 * but the settings page "发送测试消息" (an ACTIVE message) failed with
 * `40034105 主动消息失败, 无权限`. These tests pin down the degraded behavior:
 *  - /api/qq/test explains the permission problem instead of a bare platform error;
 *  - quality input accepts 4K/4k and stores the canonical 2160p;
 *  - the progress notifier backs off 30 min per group on 40034105/40034100,
 *    audits once, keeps passive flows untouched and never spams.
 *
 * No real QQ network access: a scripted fake transport is injected.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { recordEvent, type AppEvent } from '../src/events.ts';
import { seedSubscription, createTestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import type { QqSendFailure } from '../src/services/qq/official.ts';
import {
  processProgressEventForTests,
  resetProgressNotifierForTests,
  startProgressNotifier,
} from '../src/services/qq/progress.ts';
import { qqRuntimeStatus, startQqRuntime, stopQqRuntime } from '../src/services/qq/runtime.ts';

const PERMISSION_FAILURE: QqSendFailure = {
  ok: false,
  passive: false,
  error: 'QQ 接口权限不足（code 40034105，主动消息无权限）：主动消息失败, 无权限',
  // The transport classifies once; the send result carries the whole value.
  failure: {
    kind: 'permission',
    message: 'QQ 接口权限不足（code 40034105，主动消息无权限）：主动消息失败, 无权限',
    code: 40034105,
    actionable:
      '未认证/未权限的机器人可能无法主动推送；请在群内 @机器人 发送「帮助」做被动回复测试，或在设置中关闭通知仅使用被动回复',
    retryActiveAfterMs: 30 * 60 * 1000,
  },
};

interface ScriptedTransport extends QqTransport {
  startedCount(): number;
  activeSends: { groupOpenId: string; text: string }[];
  setActiveResult(result: QqSendResult): void;
}

function createScriptedTransport(): ScriptedTransport {
  let started = 0;
  let activeResult: QqSendResult = { ok: true, messageId: 'active-ok', passive: false };
  const handlers = new Set<(message: QqIncomingMessage) => void>();
  const activeSends: { groupOpenId: string; text: string }[] = [];
  return {
    activeSends,
    setActiveResult(result: QqSendResult): void {
      activeResult = result;
    },
    startedCount: () => started,
    async start(): Promise<void> {
      started += 1;
    },
    async stop(): Promise<void> {
      started = 0;
    },
    status(): QqTransportStatus {
      return {
        enabled: started > 0,
        provider: 'official',
        state: started > 0 ? 'connected' : 'disabled',
        connectedAt: started > 0 ? nowIso() : null,
        lastEventAt: null,
        lastError: null,
        appIdMasked: '****9208',
      };
    },
    onMessage(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async reply() {
      return { ok: true, messageId: 'passive-ok', passive: true };
    },
    async sendActive(groupOpenId, text) {
      activeSends.push({ groupOpenId, text });
      return activeResult;
    },
  };
}

function taskEvent(taskId: number, to: 'completed' | 'failed'): AppEvent {
  return {
    id: 0,
    createdAt: nowIso(),
    severity: 'info',
    category: 'task',
    refType: 'task',
    refId: String(taskId),
    message: `task ${taskId} -> ${to}`,
    data: { from: 'downloading', to },
  };
}

function activeReplyRows(commandId: number): { id: number; ok: number; error: string | null; text: string }[] {
  return all<{ id: number; ok: number; error: string | null; text: string }>(
    "SELECT id, ok, error, text FROM qq_replies WHERE command_id = ? AND kind = 'active' ORDER BY id ASC",
    commandId,
  );
}

function countBackoffEvents(): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM events WHERE category = 'qq' AND message LIKE '%暂停主动推送%'",
  );
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------- active test message */

test('POST /api/qq/test：主动消息 40034105 返回可操作 hint（HTTP 200 且不泄露密钥）', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createScriptedTransport();
  setQqTransportForTests(fake);
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const saved = await t.client.put('/api/qq/config', {
      enabled: true,
      appId: '1906029208',
      appSecret: 'super-secret-value',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(fake.startedCount(), 1);
    const stamp = nowIso();
    run(
      `INSERT INTO qq_groups (group_openid, title, allowed, first_seen_at, last_seen_at)
       VALUES ('group-1', '测试群', 1, ?, ?)`,
      stamp,
      stamp,
    );

    fake.setActiveResult(PERMISSION_FAILURE);
    const failed = await t.client.post('/api/qq/test', {});
    assert.equal(failed.status, 200, '配置语义：HTTP 200 + ok:false');
    const failedBody = failed.body as Record<string, unknown>;
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.errorCode, '40034105');
    assert.equal(failedBody.error, '主动消息无权限');
    assert.equal(failedBody.errorKind, 'permission');
    assert.equal(failedBody.groupOpenId, 'group-1');
    assert.equal(failedBody.retryActiveAfterMs, 30 * 60 * 1000);
    const hint = String(failedBody.hint ?? '');
    assert.match(hint, /@机器人/);
    assert.match(hint, /帮助/);
    assert.match(hint, /关闭通知/);
    assert.ok(!JSON.stringify(failedBody).includes('super-secret-value'));

    // The failure is audited with its platform code.
    const audit = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM events WHERE category = 'qq' AND message = 'QQ 机器人测试消息发送失败'",
    );
    assert.ok(Number(audit?.n ?? 0) >= 1);

    // A transport that carries no classified value names no code: the response
    // must not guess one out of the error text (no reverse parsing anywhere).
    fake.setActiveResult({
      ok: false,
      passive: false,
      error: 'QQ 接口权限不足（code 40034105）：主动消息失败, 无权限',
    });
    const unclassified = await t.client.post('/api/qq/test', {});
    assert.equal(unclassified.status, 200);
    const unclassifiedBody = unclassified.body as Record<string, unknown>;
    assert.equal(unclassifiedBody.ok, false);
    assert.equal('errorCode' in unclassifiedBody, false);
    assert.equal('errorKind' in unclassifiedBody, false);
    assert.doesNotMatch(String(unclassifiedBody.hint ?? ''), /@机器人/);

    // A code outside the platform table keeps its `errorCode` presentation: the
    // number travels inside the value, and no table semantics are invented.
    fake.setActiveResult({
      ok: false,
      passive: false,
      error: 'QQ 接口调用失败（HTTP 400）（code 40034199）：未知平台错误',
      failure: {
        kind: 'unknown',
        message: 'QQ 接口调用失败（HTTP 400）（code 40034199）：未知平台错误',
        code: 40034199,
      },
    });
    const undocumented = await t.client.post('/api/qq/test', {});
    assert.equal(undocumented.status, 200);
    const undocumentedBody = undocumented.body as Record<string, unknown>;
    assert.equal(undocumentedBody.ok, false);
    assert.equal(undocumentedBody.errorCode, '40034199');
    assert.equal(undocumentedBody.errorKind, 'unknown');
    assert.equal('retryActiveAfterMs' in undocumentedBody, false);

    // A healthy send keeps working.
    fake.setActiveResult({ ok: true, messageId: 'active-1', passive: false });
    const ok = await t.client.post('/api/qq/test', {});
    assert.equal(ok.status, 200);
    const okBody = ok.body as Record<string, unknown>;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.messageId, 'active-1');
  } finally {
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});

/* ------------------------------------------------------------ quality aliases */

test('PUT /api/qq/config：默认画质接受 4K/4k/2160p 并统一落库 2160p', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createScriptedTransport();
  setQqTransportForTests(fake);
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const cases: [string, string][] = [
      ['4K', '2160p'],
      ['4k', '2160p'],
      ['2160p', '2160p'],
      ['1080P', '1080p'],
      ['７２０Ｐ', '720p'],
    ];
    for (const [input, expected] of cases) {
      const saved = await t.client.put('/api/qq/config', { defaultQuality: input });
      assert.equal(saved.status, 200, `${input} 应被接受: ${JSON.stringify(saved.body)}`);
      const config = (saved.body as { config: Record<string, unknown> }).config;
      assert.equal(config.defaultQuality, expected, `${input} 应归一为 ${expected}`);
    }
    const rejected = await t.client.put('/api/qq/config', { defaultQuality: '8K' });
    assert.equal(rejected.status, 400);
    const settingsRow = get<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'qqDefaultQuality'",
    );
    assert.equal(settingsRow?.value, '720p');
  } finally {
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});

/* --------------------------------------------------------- progress backoff */

test('progress 主动消息 40034105：同群 30 分钟退避、只审计一次、恢复后继续', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createScriptedTransport();
  setQqTransportForTests(fake);
  const BACKOFF_MS = 120;
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const stamp = nowIso();
    run(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, last_error, created_at, updated_at)
       VALUES ('qq-perm-channel', '权限测试频道', NULL, 'unknown', NULL, NULL, ?, ?)`,
      stamp,
      stamp,
    );
    const sourceId = get<{ id: number }>(
      "SELECT id FROM sources WHERE channel_key = 'qq-perm-channel'",
    )?.id;
    assert.ok(sourceId);
    run(
      `INSERT INTO dramas (title, status, created_at, updated_at)
       VALUES ('权限测试剧', 'watching', ?, ?)`,
      stamp,
      stamp,
    );
    const dramaId = get<{ id: number }>(
      "SELECT id FROM dramas WHERE title = '权限测试剧'",
    )?.id;
    assert.ok(dramaId);
    seedSubscription({ dramaId, sourceId, at: stamp });
    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
       VALUES ('official', 'group-1', 'msg-perm', 'member-1', 'owner', '想看 权限测试剧', 'want',
               '{}', 'done', ?, NULL, NULL, 0, ?, ?)`,
      dramaId,
      stamp,
      stamp,
    );
    const commandId = get<{ id: number }>(
      "SELECT id FROM qq_commands WHERE message_id = 'msg-perm'",
    )?.id;
    assert.ok(commandId);

    const taskIds: number[] = [];
    for (let index = 1; index <= 3; index += 1) {
      const inserted = run(
        `INSERT INTO download_tasks
           (idempotency_key, kind, drama_id, target_path, state, attempts, max_attempts, created_at, updated_at)
         VALUES (?, 'download', ?, ?, 'completed', 0, 3, ?, ?)`,
        `qq-perm-task-${index}`,
        dramaId,
        `media/qq-perm-${index}.mp4`,
        stamp,
        stamp,
      );
      taskIds.push(inserted.lastInsertRowid);
    }

    const stop = startProgressNotifier({ throttleMs: 0, permissionBackoffMs: BACKOFF_MS });
    try {
      // 1) Active push hits 40034105 → audited, backoff entered, no throw.
      fake.setActiveResult(PERMISSION_FAILURE);
      await processProgressEventForTests(taskEvent(taskIds[0] as number, 'completed'));
      const rowsAfterFailure = activeReplyRows(commandId);
      assert.equal(rowsAfterFailure.length, 1);
      assert.equal(rowsAfterFailure[0]?.ok, 0);
      assert.match(rowsAfterFailure[0]?.error ?? '', /40034105/);
      assert.equal(countBackoffEvents(), 1, '退避应审计一次');
      assert.equal(fake.activeSends.length, 1);

      // 2) Another milestone inside the cooldown → suppressed (no spam, no rows).
      fake.setActiveResult({ ok: true, messageId: 'active-2', passive: false });
      await processProgressEventForTests(taskEvent(taskIds[1] as number, 'completed'));
      assert.equal(activeReplyRows(commandId).length, 1, '退避期内不得主动发送');
      assert.equal(fake.activeSends.length, 1);
      assert.equal(countBackoffEvents(), 1, '退避事件不得刷屏');

      // 3) After the cooldown the notifier resumes with the queued milestone.
      await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS + 200));
      await processProgressEventForTests(taskEvent(taskIds[2] as number, 'completed'));
      const rowsAfterRecovery = activeReplyRows(commandId);
      assert.equal(rowsAfterRecovery.length, 2);
      assert.equal(rowsAfterRecovery[1]?.ok, 1);
      assert.equal(fake.activeSends.length, 2);
      assert.equal(countBackoffEvents(), 1, '恢复后不应重复审计');
    } finally {
      stop();
    }
  } finally {
    resetProgressNotifierForTests();
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});

/* --------------------------------------------- runtime lifecycle regression */

test('stopQqRuntime 释放 progress 订阅：停止后不再产生幽灵主动消息', async () => {
  const t = await createTestApp({ initialized: true });
  const fake = createScriptedTransport();
  setQqTransportForTests(fake);
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);

    const stamp = nowIso();
    run(
      `INSERT INTO dramas (title, status, created_at, updated_at)
       VALUES ('幽灵测试剧', 'watching', ?, ?)`,
      stamp,
      stamp,
    );
    const dramaId = get<{ id: number }>("SELECT id FROM dramas WHERE title = '幽灵测试剧'")?.id;
    assert.ok(dramaId);
    run(
      `INSERT INTO download_tasks
         (idempotency_key, kind, drama_id, target_path, state, attempts, max_attempts, created_at, updated_at)
       VALUES ('qq-ghost-task', 'download', ?, 'media/ghost.mp4', 'completed', 0, 3, ?, ?)`,
      dramaId,
      stamp,
      stamp,
    );
    const taskId = get<{ id: number }>(
      "SELECT id FROM download_tasks WHERE idempotency_key = 'qq-ghost-task'",
    )?.id;
    assert.ok(taskId);
    run(
      `INSERT INTO qq_commands
         (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
          args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
       VALUES ('official', 'group-1', 'msg-ghost', 'member-1', 'owner', '想看 幽灵测试剧', 'want',
               '{}', 'done', ?, NULL, NULL, 0, ?, ?)`,
      dramaId,
      stamp,
      stamp,
    );

    updateSettings({ qqBotEnabled: true });
    const status = await startQqRuntime();
    assert.equal(status.running, true);
    assert.equal(status.modules.progress, true, 'QQ03 progress 模块应随 runtime 启动');
    assert.equal(fake.startedCount(), 1);

    await stopQqRuntime();
    assert.equal(qqRuntimeStatus().running, false);
    assert.deepEqual(qqRuntimeStatus().modules, { workflow: false, progress: false });

    // A real event-bus milestone after stop must NOT reach the sender.
    fake.setActiveResult({ ok: true, messageId: 'ghost', passive: false });
    recordEvent({
      category: 'task',
      refType: 'task',
      refId: String(taskId),
      message: 'ghost milestone',
      data: { from: 'downloading', to: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(fake.activeSends.length, 0, '停止后不得再有主动消息');
  } finally {
    resetProgressNotifierForTests();
    await stopQqRuntime().catch(() => undefined);
    resetQqTransportForTests();
    await t.close();
  }
});
