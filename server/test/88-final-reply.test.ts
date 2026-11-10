/**
 * ARCH2-04 — final-reply state machine (`services/qq/final-reply.ts`).
 *
 * ADR-0002: every command must answer "was the final reply sent" from data, so
 * the UPDATE that carries that answer used to be copied into `workflow.ts`,
 * `dev/notify.ts` and `scripts/dev-finalizer.mjs`. These tests pin the seam
 * directly (no transport, no flusher):
 *
 *  1. enqueue writes `pending` + clears `next_at`, keeps the attempt budget by
 *     default (an exhausted command is not silently re-armed), resets it only
 *     with `{ resetAttempts: true }` — which is what the dev-notify path does —
 *     and never resurrects a finalised command;
 *  2. claim is the single double-send guard: `claimed` once, `busy` while a live
 *     sender holds `sending`, `claimed` again from a stale `sending`, `sent`
 *     after a successful delivery, `missing` for an unknown id;
 *  3. a failed attempt records the attempt and schedules the retry, while the
 *     cap is a terminal `failed` state;
 *  4. the flusher queries (due list / startup recovery / counters) answer from
 *     the same predicate;
 *  5. `scripts/dev-finalizer.mjs` keeps exactly one mirrored copy of that
 *     predicate and it is byte-identical to `FINAL_REPLY_ELIGIBLE`.
 *
 * Run: node --test --test-concurrency=1 server/test/88-final-reply.test.ts
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  FINAL_REPLY_ELIGIBLE,
  FINAL_REPLY_SENDING_RECOVERY_MS,
  claimFinalReply,
  deferFinalReply,
  dueFinalReplyIds,
  enqueueFinalReply,
  finalReplyStats,
  markFinalReplyExhausted,
  markFinalReplyFailed,
  markFinalReplySent,
  readFinalReply,
  recoverSendingFinalReplies,
  skipFinalReply,
} from '../src/services/qq/final-reply.ts';
import { notifyDevJob } from '../src/services/dev/notify.ts';
import { createTestApp } from '../src/testing/harness.ts';

const MODULE_SOURCE_URL = new URL('../src/services/qq/final-reply.ts', import.meta.url);
const FINALIZER_SOURCE_URL = new URL('../../scripts/dev-finalizer.mjs', import.meta.url);
const finalizer = (await import(FINALIZER_SOURCE_URL.href)) as {
  FINAL_REPLY_ELIGIBLE: string;
};

async function withApp(body: () => void | Promise<void>): Promise<void> {
  const app = await createTestApp();
  try {
    await body();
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
    markFinalReplySent(commandId, 6);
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
    markFinalReplySent(commandId, 1);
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
    assert.equal(claimFinalReply(commandId), 'claimed');
    assert.equal(readFinalReply(commandId)?.state, 'sending');
    assert.equal(claimFinalReply(commandId), 'busy', '并发 flusher 不得拿到第二个 claim');

    markFinalReplySent(commandId, 1);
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
/* 3. attempts / next_at bookkeeping                                   */
/* ------------------------------------------------------------------ */

test('markFinalReplyFailed：attempts 递增并排定重试；markFinalReplyExhausted 是终态', async () => {
  const restoreRetry = setEnv('QQ_FINAL_REPLY_RETRY_MS', '60000');
  try {
    await withApp(() => {
      const commandId = createCommand('final-retry');
      enqueueFinalReply(commandId, '回复');
      assert.equal(claimFinalReply(commandId), 'claimed');

      const startedAt = Date.now();
      markFinalReplyFailed(commandId, 1, '发送失败');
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
      deferFinalReply(commandId, { nextAt: new Date(Date.now() - 1_000).toISOString() });
      assert.equal(claimFinalReply(commandId), 'claimed');
      markFinalReplyFailed(commandId, 2, '发送失败');
      const second = readFinalReply(commandId);
      assert.equal(second?.attempts, 2);
      assert.equal(second?.state, 'pending');

      // The cap: terminal, no retry slot, still unsent.
      markFinalReplyExhausted(commandId, 3, '达到上限');
      const failed = readFinalReply(commandId);
      assert.equal(failed?.state, 'failed');
      assert.equal(failed?.attempts, 3);
      assert.equal(failed?.nextAt, null);
      assert.equal(failed?.sent, 0);
      assert.equal(finalReplyError(commandId), '达到上限');
    });
  } finally {
    restoreRetry();
  }
});

/* ------------------------------------------------------------------ */
/* 4. flusher queries + counters                                      */
/* ------------------------------------------------------------------ */

test('投递台账：due 列表只含到期 pending，启动恢复把 sending 还给 pending，统计不含消息文本', async () => {
  await withApp(() => {
    const dueId = createCommand('final-due');
    enqueueFinalReply(dueId, '第一条');
    const scheduledId = createCommand('final-scheduled');
    enqueueFinalReply(scheduledId, '第二条');
    deferFinalReply(scheduledId, { nextAt: new Date(Date.now() + 60_000).toISOString() });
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
/* 5. dev-finalizer mirror                                            */
/* ------------------------------------------------------------------ */

test('dev-finalizer.mjs 只有一份镜像谓词，且与 FINAL_REPLY_ELIGIBLE 完全相同', async () => {
  const [moduleSource, finalizerSource] = await Promise.all([
    readFile(MODULE_SOURCE_URL, 'utf8'),
    readFile(FINALIZER_SOURCE_URL, 'utf8'),
  ]);

  assert.equal(FINAL_REPLY_ELIGIBLE, 'final_reply_sent = 0');
  assert.equal(finalizer.FINAL_REPLY_ELIGIBLE, FINAL_REPLY_ELIGIBLE);

  // Exactly one literal copy on each side: everything else is interpolated.
  const occurrences = (source: string): number => source.match(/final_reply_sent = 0/g)?.length ?? 0;
  assert.equal(occurrences(moduleSource), 1, '模块里只能有一处谓词字面量');
  assert.equal(occurrences(finalizerSource), 1, 'finalizer 里只能有一处镜像字面量');
  // …and the mirror is actually what the notify UPDATE uses.
  assert.match(finalizerSource, /WHERE id = \? AND \$\{FINAL_REPLY_ELIGIBLE\}/);
});
