/**
 * ARCH2-04 / S5 — final-reply state machine (`services/qq/final-reply.ts`).
 *
 * ADR-0002: every command must answer "was the final reply sent" from data, so
 * the module owning that answer owns the whole write path. These tests pin the
 * seam directly (no transport, no flusher):
 *
 *  1. enqueue writes `pending` + clears `next_at`, keeps the attempt budget by
 *     default (an exhausted command is not silently re-armed), resets it only
 *     with `{ resetAttempts: true }` — which is what the dev-notify path does —
 *     and never resurrects a finalised command;
 *  2. claim is the single double-send guard: `claimed` once, `busy` while a live
 *     sender holds `sending`, `claimed` again from a stale `sending`, `sent`
 *     after a successful delivery, `missing` for an unknown id;
 *  3. `settleFinalReply` is the single settlement entry: it counts attempts,
 *     computes the retry timestamp / quota backoff and decides the terminal
 *     `failed` state from the attempt cap (no caller may compute those);
 *  4. the eligibility guard covers *every* write, so a delivered row is
 *     byte-identical after any settlement / delay / enqueue / skip / recovery;
 *  5. the flusher queries (due list / startup recovery / counters) answer from
 *     the same predicate, and a terminal `failed` row is never selected again;
 *  6. `scripts/dev-finalizer.mjs` imports the one predicate binding (no mirrored
 *     literal, no source-text comparison) and its own `notify` UPDATE refuses a
 *     delivered command.
 *
 * Run: node --test --test-concurrency=1 server/test/88-final-reply.test.ts
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  FINAL_REPLY_ELIGIBLE,
  FINAL_REPLY_SENDING_RECOVERY_MS,
  claimFinalReply,
  dueFinalReplyIds,
  enqueueFinalReply,
  finalReplyStats,
  readFinalReply,
  recoverSendingFinalReplies,
  settleFinalReply,
  skipFinalReply,
} from '../src/services/qq/final-reply.ts';
import { notifyDevJob } from '../src/services/dev/notify.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

const PREDICATE_URL = new URL('../src/services/qq/final-reply-predicate.mjs', import.meta.url);
const FINALIZER_URL = new URL('../../scripts/dev-finalizer.mjs', import.meta.url);
const predicate = (await import(PREDICATE_URL.href)) as { FINAL_REPLY_ELIGIBLE: string };
const finalizer = (await import(FINALIZER_URL.href)) as {
  FINAL_REPLY_ELIGIBLE: string;
  createDbHelpers: (dbPath: string) => {
    notify(jobId: number, text: string): boolean;
    close(): void;
  };
};

async function withApp(body: (app: TestApp) => void | Promise<void>): Promise<void> {
  const app = await createTestApp();
  try {
    await body(app);
  } finally {
    await app.close();
  }
}

/** Only the base command row is raw SQL: the state machine owns every other column. */
function createCommand(messageId: string): number {
  const stamp = nowIso();
  return run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, raw_text, command, state, created_at, updated_at)
     VALUES ('official', 'group-final', ?, '测试', 'watch', 'received', ?, ?)`,
    messageId,
    stamp,
    stamp,
  ).lastInsertRowid;
}

function finalReplyError(commandId: number): string | null {
  return (
    get<{ final_reply_error: string | null }>(
      'SELECT final_reply_error FROM qq_commands WHERE id = ?',
      commandId,
    )?.final_reply_error ?? null
  );
}

function countRows(commandId: number): number {
  return Number(
    get<{ n: number }>('SELECT COUNT(*) AS n FROM qq_commands WHERE id = ?', commandId)?.n ?? 0,
  );
}

/** Every column, so "the row did not change" is checked field by field. */
function rowSnapshot(commandId: number): Record<string, unknown> | null {
  return (
    get<Record<string, unknown>>('SELECT * FROM qq_commands WHERE id = ?', commandId) ?? null
  );
}

function setEnv(name: string, value: string): () => void {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

/* ------------------------------------------------------------------ */
/* 1. enqueue                                                          */
/* ------------------------------------------------------------------ */

test('enqueue（默认）：只写文本/state/next_at，耗尽的重试预算与 error 保持不变', async () => {
  await withApp(() => {
    const commandId = createCommand('final-enqueue');
    // An exhausted delivery: a new text must not hand it a fresh budget.
    run(
      `UPDATE qq_commands
          SET final_reply_state = 'failed', final_reply_attempts = 5,
              final_reply_error = '旧错误', final_reply_next_at = ?
        WHERE id = ?`,
      new Date(Date.now() + 60_000).toISOString(),
      commandId,
    );

    assert.equal(enqueueFinalReply(commandId, '第一条最终回复'), true);
    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending');
    assert.equal(row?.text, '第一条最终回复');
    assert.equal(row?.attempts, 5, '默认不清零 attempts');
    assert.equal(row?.nextAt, null, 'next_at 仍清空，便于立即投递');
    assert.equal(row?.sent, 0);
    assert.equal(finalReplyError(commandId), '旧错误', '默认不清空 error');

    // Same command again: one row, still one pending state, budget untouched.
    assert.equal(enqueueFinalReply(commandId, '第二条最终回复'), true);
    const echoed = readFinalReply(commandId);
    assert.equal(echoed?.state, 'pending');
    assert.equal(echoed?.text, '第二条最终回复');
    assert.equal(echoed?.attempts, 5);
    assert.equal(countRows(commandId), 1);

    // A finalised command can never be re-armed (that would double-notify).
    assert.equal(settleFinalReply(commandId, { status: 'sent' }).status, 'sent');
    assert.equal(readFinalReply(commandId)?.attempts, 6, '一次成功投递记一次尝试');
    assert.equal(enqueueFinalReply(commandId, '迟到的通知'), false);
    assert.equal(readFinalReply(commandId)?.text, '第二条最终回复');
  });
});

test('enqueue({ resetAttempts: true })：按要求清零 attempts 并清空 error', async () => {
  await withApp(() => {
    const commandId = createCommand('final-enqueue-reset');
    run(
      `UPDATE qq_commands
          SET final_reply_state = 'failed', final_reply_attempts = 4,
              final_reply_error = '预算用尽', final_reply_next_at = ?
        WHERE id = ?`,
      new Date(Date.now() + 60_000).toISOString(),
      commandId,
    );

    assert.equal(
      enqueueFinalReply(commandId, '重来一次', { resetAttempts: true }),
      true,
    );
    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending');
    assert.equal(row?.text, '重来一次');
    assert.equal(row?.attempts, 0, 'resetAttempts 必须清零 attempts');
    assert.equal(row?.nextAt, null);
    assert.equal(row?.sent, 0);
    assert.equal(finalReplyError(commandId), null, 'resetAttempts 必须清空 error');
  });
});

test('dev 通知路径：notifyDevJob 仍重置预算（历史行为）', async () => {
  await withApp(() => {
    const commandId = createCommand('final-dev-notify');
    run(
      `UPDATE qq_commands
          SET final_reply_state = 'failed', final_reply_attempts = 5,
              final_reply_error = '预算用尽', final_reply_next_at = ?
        WHERE id = ?`,
      new Date(Date.now() + 60_000).toISOString(),
      commandId,
    );

    assert.equal(notifyDevJob({ id: 42, commandId }, 'branch_ready'), true);
    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending');
    assert.equal(row?.attempts, 0, 'dev 通知沿用「新预算」行为');
    assert.equal(row?.nextAt, null);
    assert.equal(finalReplyError(commandId), null);
    assert.match(String(row?.text ?? ''), /开发任务 #42/);

    // Already-notified command: the eligibility predicate still refuses.
    settleFinalReply(commandId, { status: 'sent' });
    assert.equal(notifyDevJob({ id: 42, commandId }, 'failed', 'x'), false);
  });
});

/* ------------------------------------------------------------------ */
/* 2. claim-before-send                                                */
/* ------------------------------------------------------------------ */

test('claim：只有一次 claimed，之后是 sent；新鲜 sending 是 busy，过期 sending 可接管；未知 id 是 missing', async () => {
  await withApp(() => {
    assert.equal(claimFinalReply(999_999), 'missing');

    const commandId = createCommand('final-claim');
    enqueueFinalReply(commandId, '回复');
    // Two flushers racing for the same row: exactly one wins the claim.
    assert.deepEqual(
      [claimFinalReply(commandId), claimFinalReply(commandId)],
      ['claimed', 'busy'],
      '并发 flusher 不得拿到第二个 claim',
    );
    assert.equal(readFinalReply(commandId)?.state, 'sending');
    assert.equal(claimFinalReply(commandId), 'busy', 'live sender 持有 claim 时是 busy');

    settleFinalReply(commandId, { status: 'sent' });
    assert.equal(claimFinalReply(commandId), 'sent');

    // A crash during send leaves the row in `sending` with no live sender.
    const staleId = createCommand('final-claim-stale');
    enqueueFinalReply(staleId, '回复');
    assert.equal(claimFinalReply(staleId), 'claimed');
    const staleAt = new Date(Date.now() - FINAL_REPLY_SENDING_RECOVERY_MS - 1_000).toISOString();
    run('UPDATE qq_commands SET updated_at = ? WHERE id = ?', staleAt, staleId);
    assert.equal(claimFinalReply(staleId), 'claimed', '过期 claim 必须能被接管并重发');
    assert.equal(claimFinalReply(staleId), 'busy', '接管后又是一次新鲜占用');
  });
});

/* ------------------------------------------------------------------ */
/* 3. settle: attempts / next_at / cap all owned by the module         */
/* ------------------------------------------------------------------ */

test('settle(sent)：sent=1、state=sent、attempts 递增、next_at/error 清空', async () => {
  await withApp(() => {
    const commandId = createCommand('final-settle-sent');
    enqueueFinalReply(commandId, '回复');
    run(
      `UPDATE qq_commands
          SET final_reply_attempts = 2, final_reply_error = '旧错误',
              final_reply_next_at = ?
        WHERE id = ?`,
      new Date(Date.now() + 60_000).toISOString(),
      commandId,
    );
    assert.equal(claimFinalReply(commandId), 'claimed');

    const settlement = settleFinalReply(commandId, { status: 'sent' });
    assert.equal(settlement.status, 'sent');
    assert.equal(settlement.attempts, 3);
    assert.equal(settlement.nextAt, null);

    const row = readFinalReply(commandId);
    assert.equal(row?.sent, 1);
    assert.equal(row?.state, 'sent');
    assert.equal(row?.attempts, 3);
    assert.equal(row?.nextAt, null);
    assert.equal(finalReplyError(commandId), null);
    assert.equal(finalReplyStats().sent, 1);
  });
});

test('settle(failed)：attempts 递增并排定重试；到上限是终态 failed，flusher 不再选中', async () => {
  const restoreRetry = setEnv('QQ_FINAL_REPLY_RETRY_MS', '60000');
  const restoreMax = setEnv('QQ_FINAL_REPLY_MAX_ATTEMPTS', '3');
  try {
    await withApp(() => {
      const commandId = createCommand('final-retry');
      enqueueFinalReply(commandId, '回复');
      assert.equal(claimFinalReply(commandId), 'claimed');

      const startedAt = Date.now();
      const first = settleFinalReply(commandId, { status: 'failed', error: '发送失败' });
      assert.equal(first.status, 'pending');
      assert.equal(first.attempts, 1);
      const retried = readFinalReply(commandId);
      assert.equal(retried?.state, 'pending', '还有预算时保持 pending 以便重试');
      assert.equal(retried?.attempts, 1);
      assert.equal(retried?.sent, 0);
      assert.equal(retried?.nextAt !== null, true);
      const nextAt = Date.parse(retried?.nextAt ?? '');
      assert.ok(Number.isFinite(nextAt), 'next_at 必须是可解析的时间');
      assert.ok(
        nextAt >= startedAt + 60_000 - 2_000,
        `next_at 必须按 QQ_FINAL_REPLY_RETRY_MS 延后（实际 ${retried?.nextAt}）`,
      );
      assert.equal(finalReplyError(commandId), '发送失败');

      // Second failed attempt: attempts keeps growing, retry stays scheduled.
      assert.equal(
        settleFinalReply(commandId, { status: 'deferred', backoffMs: 0 }).status,
        'pending',
      );
      assert.equal(claimFinalReply(commandId), 'claimed');
      const second = settleFinalReply(commandId, { status: 'failed', error: '发送失败' });
      assert.equal(second.attempts, 2);
      assert.equal(second.status, 'pending');
      assert.equal(readFinalReply(commandId)?.attempts, 2);
      assert.equal(readFinalReply(commandId)?.state, 'pending');

      // The cap (QQ_FINAL_REPLY_MAX_ATTEMPTS=3): terminal, no retry slot, unsent.
      assert.equal(
        settleFinalReply(commandId, { status: 'deferred', backoffMs: 0 }).status,
        'pending',
      );
      assert.equal(claimFinalReply(commandId), 'claimed');
      const third = settleFinalReply(commandId, { status: 'failed', error: '达到上限' });
      assert.equal(third.status, 'failed');
      assert.equal(third.attempts, 3);
      assert.equal(third.nextAt, null);

      const failed = readFinalReply(commandId);
      assert.equal(failed?.state, 'failed');
      assert.equal(failed?.attempts, 3);
      assert.equal(failed?.nextAt, null);
      assert.equal(failed?.sent, 0);
      assert.equal(finalReplyError(commandId), '达到上限');
      assert.equal(
        dueFinalReplyIds(50).includes(commandId),
        false,
        '终态不得再被 flusher 选中',
      );
      assert.equal(finalReplyStats().pending, 0);
      assert.equal(finalReplyStats().failed, 1);
    });
  } finally {
    restoreRetry();
    restoreMax();
  }
});

test('settle(quota_deferred)：记录这次被拒的尝试，next_at 按配额退避（不是重试间隔）', async () => {
  await withApp(() => {
    const commandId = createCommand('final-quota');
    enqueueFinalReply(commandId, '回复');
    assert.equal(claimFinalReply(commandId), 'claimed');

    const startedAt = Date.now();
    const settlement = settleFinalReply(commandId, {
      status: 'quota_deferred',
      backoffMs: 45_000,
      error: 'QQ 接口限频（code 40034100）：主动消息频控',
    });
    assert.equal(settlement.status, 'pending');
    assert.equal(settlement.attempts, 1, '被配额拒绝也是一次真实尝试');

    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending', '配额退避不能丢队列（ADR-0002/0005）');
    assert.equal(row?.sent, 0);
    assert.equal(row?.attempts, 1);
    const horizon = Date.parse(String(row?.nextAt)) - startedAt;
    assert.ok(
      horizon >= 44_000 && horizon <= 50_000,
      `next_at 必须按配额退避延后（实际 ${horizon}ms）`,
    );
    assert.match(String(finalReplyError(commandId) ?? ''), /40034100/);
  });
});

test('settle(deferred)：只推迟 next_at，不消耗尝试、不改 error', async () => {
  await withApp(() => {
    const commandId = createCommand('final-policy-defer');
    enqueueFinalReply(commandId, '回复');
    run(
      "UPDATE qq_commands SET final_reply_attempts = 2, final_reply_error = '旧错误' WHERE id = ?",
      commandId,
    );

    const startedAt = Date.now();
    const settlement = settleFinalReply(commandId, { status: 'deferred', backoffMs: 120_000 });
    assert.equal(settlement.status, 'pending');
    assert.equal(settlement.attempts, 2, '策略等待不算尝试');

    const row = readFinalReply(commandId);
    assert.equal(row?.state, 'pending');
    assert.equal(row?.attempts, 2);
    assert.equal(finalReplyError(commandId), '旧错误');
    const horizon = Date.parse(String(row?.nextAt)) - startedAt;
    assert.ok(
      horizon >= 119_000 && horizon <= 125_000,
      `next_at 必须按给定 horizon 延后（实际 ${horizon}ms）`,
    );
    assert.equal(
      dueFinalReplyIds(50).includes(commandId),
      false,
      '未到期不得被 flusher 选中',
    );
  });
});

test('settle：未知 id 返回 missing，不抛错', async () => {
  await withApp(() => {
    assert.equal(settleFinalReply(999_999, { status: 'sent' }).status, 'missing');
    assert.equal(settleFinalReply(999_999, { status: 'failed', error: 'x' }).status, 'missing');
  });
});

/* ------------------------------------------------------------------ */
/* 4. I1: a delivered row is untouchable from every entry point        */
/* ------------------------------------------------------------------ */

test('sent 行对所有结算/延迟/入队/skip/恢复入口逐字段不变', async () => {
  await withApp(() => {
    const commandId = createCommand('final-frozen');
    enqueueFinalReply(commandId, '已送达');
    settleFinalReply(commandId, { status: 'sent' });
    // Even a lying state column must not matter: the eligibility predicate is
    // `final_reply_sent = 0`, so the row stays frozen whatever the state says.
    run(
      "UPDATE qq_commands SET final_reply_state = 'sending', final_reply_attempts = 4 WHERE id = ?",
      commandId,
    );
    const before = rowSnapshot(commandId);
    assert.equal(before?.final_reply_sent, 1);
    assert.notEqual(before, null);

    assert.equal(settleFinalReply(commandId, { status: 'sent' }).status, 'unchanged');
    assert.equal(
      settleFinalReply(commandId, { status: 'deferred', backoffMs: 60_000 }).status,
      'unchanged',
    );
    assert.equal(
      settleFinalReply(commandId, {
        status: 'quota_deferred',
        backoffMs: 60_000,
        error: '退避',
      }).status,
      'unchanged',
    );
    assert.equal(
      settleFinalReply(commandId, { status: 'failed', error: '失败' }).status,
      'unchanged',
    );
    assert.equal(enqueueFinalReply(commandId, '迟到的通知'), false);
    skipFinalReply(commandId);
    assert.equal(
      recoverSendingFinalReplies(),
      0,
      '恢复只能把未送达的 sending 行还给 pending',
    );
    assert.equal(claimFinalReply(commandId), 'sent');

    assert.deepEqual(rowSnapshot(commandId), before, 'sent=1 的行必须逐字段不变');
  });
});

/* ------------------------------------------------------------------ */
/* 5. flusher queries + counters                                      */
/* ------------------------------------------------------------------ */

test('投递台账：due 列表只含到期 pending，启动恢复把 sending 还给 pending，统计不含消息文本', async () => {
  await withApp(() => {
    const dueId = createCommand('final-due');
    enqueueFinalReply(dueId, '第一条');
    const scheduledId = createCommand('final-scheduled');
    enqueueFinalReply(scheduledId, '第二条');
    settleFinalReply(scheduledId, { status: 'deferred', backoffMs: 60_000 });
    const claimedId = createCommand('final-claimed');
    enqueueFinalReply(claimedId, '第三条');
    assert.equal(claimFinalReply(claimedId), 'claimed');

    assert.deepEqual(dueFinalReplyIds(20), [dueId]);

    const stats = finalReplyStats();
    assert.equal(stats.pending, 2, 'pending = 到期 + 已排期');
    assert.equal(stats.sending, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.sent, 0);
    assert.equal(stats.skipped, 0);
    assert.ok(stats.oldestPendingAt !== null);
    assert.equal('text' in stats, false, '统计不得包含消息文本');

    assert.equal(recoverSendingFinalReplies(), 1);
    assert.equal(readFinalReply(claimedId)?.state, 'pending');
    assert.equal(finalReplyStats().sending, 0);

    skipFinalReply(dueId);
    const skipped = readFinalReply(dueId);
    assert.equal(skipped?.sent, 1);
    assert.equal(skipped?.state, 'skipped');
    assert.equal(finalReplyStats().skipped, 1);
  });
});

/* ------------------------------------------------------------------ */
/* 6. single predicate source + the finalizer's own guard              */
/* ------------------------------------------------------------------ */

test('谓词只有一个来源：模块、脚本、predicate 文件是同一个 import', async () => {
  // Same runtime binding, not a copy of the SQL text: both modules import
  // `final-reply-predicate.mjs` (no source-text comparison anywhere).
  assert.equal(predicate.FINAL_REPLY_ELIGIBLE, FINAL_REPLY_ELIGIBLE);
  assert.equal(finalizer.FINAL_REPLY_ELIGIBLE, FINAL_REPLY_ELIGIBLE);
  assert.equal(FINAL_REPLY_ELIGIBLE, 'final_reply_sent = 0');
});

test('dev-finalizer 的 notify 用同一谓词，已送达指令不会被重新排队', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'final-reply-predicate-'));
  const dbPath = path.join(dir, 'finalizer.db');
  const db = new DatabaseSync(dbPath);
  let helpers: ReturnType<typeof finalizer.createDbHelpers> | null = null;
  try {
    db.exec(`
      CREATE TABLE dev_jobs (id INTEGER PRIMARY KEY, command_id INTEGER);
      CREATE TABLE qq_commands (
        id INTEGER PRIMARY KEY,
        final_reply_text TEXT,
        final_reply_sent INTEGER NOT NULL DEFAULT 0,
        final_reply_state TEXT NOT NULL DEFAULT 'none',
        final_reply_attempts INTEGER NOT NULL DEFAULT 0,
        final_reply_error TEXT,
        final_reply_next_at TEXT,
        updated_at TEXT
      );
    `);
    db.exec(`
      INSERT INTO dev_jobs (id, command_id) VALUES (1, 7), (2, 8);
      INSERT INTO qq_commands (id, final_reply_sent, final_reply_state, final_reply_attempts, updated_at)
        VALUES (7, 1, 'sent', 2, '2026-11-01T00:00:00.000Z'),
               (8, 0, 'pending', 0, '2026-11-01T00:00:00.000Z');
    `);

    helpers = finalizer.createDbHelpers(dbPath);
    const before = db
      .prepare('SELECT * FROM qq_commands WHERE id = 7')
      .get() as Record<string, unknown>;

    assert.equal(
      helpers.notify(1, '迟到的开发任务通知'),
      false,
      '已送达的指令不得被重新排队',
    );
    assert.deepEqual(
      db.prepare('SELECT * FROM qq_commands WHERE id = 7').get(),
      before,
      'notify 的谓词必须是 final_reply_sent = 0',
    );

    // Control: an unsent command is still armed by the same UPDATE.
    assert.equal(helpers.notify(2, '开发任务 #8 已上线'), true);
    const armed = db
      .prepare(
        'SELECT final_reply_text, final_reply_state, final_reply_sent FROM qq_commands WHERE id = 8',
      )
      .get() as { final_reply_text: string; final_reply_state: string; final_reply_sent: number };
    assert.equal(armed.final_reply_text, '开发任务 #8 已上线');
    assert.equal(armed.final_reply_state, 'pending');
    assert.equal(armed.final_reply_sent, 0);
  } finally {
    helpers?.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
