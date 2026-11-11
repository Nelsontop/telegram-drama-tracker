/**
 * Task retirement after the scheduler rebuild budget is exhausted
 * (docs/implementation/task-retirement-plan.md).
 *
 * User policy: once a task has been rebuilt more than three times it is deleted
 * so it can never block an episode forever, and the auto candidate that fed it
 * is disabled so the next scan does not rebuild the same bad attachment.
 *
 * Covers:
 *  - failed + auto candidate at the cap → task (and staging/attempt residue)
 *    removed, candidate rejected, warning event; a rescan does not resurrect it;
 *  - a new candidate with a different attachment_key can build a new task;
 *  - rebuilds below the cap keep the 10m/1h/6h backoff unchanged;
 *  - a human-confirmed candidate keeps the awaiting_manual path;
 *  - legacy awaiting_manual tasks are cleaned up only when auto;
 *  - a task without candidate linkage is deleted with an event, candidates
 *    untouched;
 *  - the daily reconcile respects the rejected-candidate tombstone instead of
 *    resurrecting the retired task every day.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { replaceSubscriptionKeywords } from '../src/services/catalog.ts';
import { ensureEpisode } from '../src/services/download.ts';
import { maybeRunDailyReconcile } from '../src/services/reconcile.ts';
import { tickScheduler } from '../src/services/scheduler.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  REBUILD_BACKOFF_MS,
  REBUILD_HARD_CAP,
  RETIRED_CANDIDATE_REASON,
  createTask,
  rebuildOrEscalate,
  retireExhausted,
  type TaskRow,
} from '../src/services/task-queue.ts';
import {
  createTestApp,
  makeMp4,
  seedTelegramFixtures,
  type TestApp,
} from '../src/testing/harness.ts';

const CHANNEL_KEY = 'retirement-channel';

interface MessageSpec {
  messageKey: string;
  text: string;
  attachment?: { key: string; fileName: string };
}

interface Scene {
  t: TestApp;
  sourceId: number;
  addDrama(title: string): { dramaId: number; subscriptionId: number };
  setNextRun(subscriptionId: number, at: Date): void;
  tick(now: Date): Promise<void>;
  /** Rewrite the channel fixtures (used to post a new attachment mid-test). */
  reseed(messages: MessageSpec[]): Promise<void>;
  close(): Promise<void>;
}

function fixtureSpec(messages: MessageSpec[]) {
  return {
    channels: [
      { channelKey: CHANNEL_KEY, title: '退休测试频道', username: '@retirement', accessible: true },
    ],
    messages: {
      [CHANNEL_KEY]: messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: message.attachment
          ? [
              {
                attachmentKey: message.attachment.key,
                fileName: message.attachment.fileName,
                content: makeMp4({ episode: 1, paddingBytes: 4096 }),
              },
            ]
          : [],
      })),
    },
  };
}

async function createScene(messages: MessageSpec[]): Promise<Scene> {
  const t = await createTestApp({ telegramReady: true });
  // The suite's shared default (500MB) is a production floor; these fixtures are
  // tiny, so the matcher floor is disabled exactly like 38-initial-catchup.
  updateSettings({ minDownloadSizeMb: 0 });
  await seedTelegramFixtures(t.dataDir, fixtureSpec(messages));
  const stamp = nowIso();
  const sourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
         VALUES (?, '退休测试频道', '@retirement', 'healthy', NULL, ?, ?)`,
      )
      .run(CHANNEL_KEY, stamp, stamp).lastInsertRowid,
  );
  return {
    t,
    sourceId,
    addDrama: (title) => {
      const now = nowIso();
      const dramaId = Number(
        getDb()
          .prepare(
            `INSERT INTO dramas (title, year, total_episodes, status, media_type, created_at, updated_at)
             VALUES (?, 2026, 1, 'watching', 'tv', ?, ?)`,
          )
          .run(title, now, now).lastInsertRowid,
      );
      const subscriptionId = Number(
        getDb()
          .prepare(
            `INSERT INTO subscriptions
               (drama_id, source_id, quality_pref, start_episode,
                schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at, next_run_at,
                created_at, updated_at)
             VALUES (?, ?, NULL, NULL, 3600, 'Asia/Shanghai', 1, 1, NULL, NULL, ?, ?)`,
          )
          .run(dramaId, sourceId, now, now).lastInsertRowid,
      );
      replaceSubscriptionKeywords(subscriptionId, 'include', [title]);
      return { dramaId, subscriptionId };
    },
    setNextRun: (subscriptionId, at) => {
      getDb()
        .prepare('UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?')
        .run(at.toISOString(), nowIso(), subscriptionId);
    },
    tick: async (now) => {
      await tickScheduler({ now: () => now });
    },
    reseed: (next) => seedTelegramFixtures(t.dataDir, fixtureSpec(next)),
    close: () => t.close(),
  };
}

function episodeMessage(messageKey: string, title: string, episode: number): MessageSpec {
  return {
    messageKey,
    text: `${title} 第${episode}集 1080p`,
    attachment: { key: `att-${messageKey}`, fileName: `${messageKey}.mp4` },
  };
}

interface TaskSubset {
  id: number;
  state: string;
  candidate_id: number | null;
  scheduler_rebuilds: number;
  hard_failures: number;
  next_retry_at: string | null;
}

interface CandidateSubset {
  id: number;
  verdict: string;
  review_state: string;
  reason: string;
}

function row<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

function count(sql: string, ...params: (string | number | null)[]): number {
  return Number(row<{ n: number }>(sql, ...params)?.n ?? 0);
}

function eventRows(
  category: string,
): { severity: string; message: string; data_json: string | null }[] {
  return getDb()
    .prepare('SELECT severity, message, data_json FROM events WHERE category = ? ORDER BY id ASC')
    .all(category) as { severity: string; message: string; data_json: string | null }[];
}

function taskRow(dramaId: number): TaskSubset | undefined {
  return row<TaskSubset>(
    `SELECT id, state, candidate_id, scheduler_rebuilds, hard_failures, next_retry_at
       FROM download_tasks WHERE drama_id = ? ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
}

function candidateRow(subscriptionId: number): CandidateSubset | undefined {
  return row<CandidateSubset>(
    'SELECT id, verdict, review_state, reason FROM candidates WHERE subscription_id = ? ORDER BY id ASC LIMIT 1',
    subscriptionId,
  );
}

function failTask(taskId: number, rebuilds: number): void {
  getDb()
    .prepare(
      `UPDATE download_tasks
          SET state = 'failed', scheduler_rebuilds = ?, hard_failures = max_attempts,
              next_retry_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(rebuilds, nowIso(), taskId);
}

/** Insert one matched/auto candidate as if a new attachment had been posted. */
function insertCandidate(input: {
  subscriptionId: number;
  sourceId: number;
  dramaId: number;
  messageKey: string;
  attachmentKey: string;
  episode: number;
}): number {
  const stamp = nowIso();
  return Number(
    getDb()
      .prepare(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, '1080p', 8192, ?, ?, 'matched', 'test', 'auto', 1, ?, ?, ?)`,
      )
      .run(
        input.subscriptionId,
        input.sourceId,
        input.dramaId,
        input.messageKey,
        `${input.messageKey} raw`,
        input.attachmentKey,
        `${input.attachmentKey}.mp4`,
        input.episode,
        stamp,
        stamp,
      ).lastInsertRowid,
  );
}

/* --------------------------------------------------------- retirement */

test('退休: failed 达上限 + auto 候选 → 删除任务/停用候选/清理暂存，二次扫描不重建', async () => {
  const scene = await createScene([episodeMessage('e1', '退休剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('退休剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);

    const task = taskRow(dramaId);
    assert.ok(task, 'first scan must create the task');
    assert.equal(task.state, 'queued');
    const candidate = candidateRow(subscriptionId);
    assert.ok(candidate);
    assert.equal(candidate.review_state, 'auto');
    assert.equal(candidate.verdict, 'matched');

    // Staging residue + attempt row must both be gone after retirement.
    const staging = path.join(scene.t.downloadsDir, `task-${task.id}`);
    await mkdir(path.join(staging, 'attempt-1'), { recursive: true });
    await writeFile(path.join(staging, 'attempt-1', 'payload.tmp'), 'partial payload');
    getDb()
      .prepare(
        "INSERT INTO task_attempts (task_id, attempt_no, state, started_at) VALUES (?, 1, 'failed', ?)",
      )
      .run(task.id, nowIso());
    assert.equal(existsSync(staging), true);

    failTask(task.id, REBUILD_HARD_CAP);
    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId),
      0,
      'task row is deleted',
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?', task.id),
      0,
      'attempts cascade with the task row',
    );
    const retired = candidateRow(subscriptionId);
    assert.ok(retired);
    assert.equal(retired.verdict, 'excluded');
    assert.equal(retired.review_state, 'rejected');
    assert.equal(retired.reason, RETIRED_CANDIDATE_REASON);
    assert.equal(existsSync(staging), false, 'staging directory is removed');

    const events = eventRows('task.retired');
    assert.equal(events.length, 1, 'exactly one retirement event');
    assert.equal(events[0]!.severity, 'warning');
    assert.match(events[0]!.message, /自动重试 3 次仍失败，已自动删除并停用候选/);
    const data = JSON.parse(events[0]!.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.dramaId, dramaId);
    assert.equal(data.episode, 1);
    assert.equal(data.candidateId, candidate.id);
    assert.equal(data.candidateRetired, true);
    for (const forbidden of ['targetPath', 'target_path', 'rawText', 'messageText', 'path']) {
      assert.equal(forbidden in data, false, `event data must not contain ${forbidden}`);
    }

    // Rescan: the ingest upsert must neither resurrect the task nor flip the
    // rejected candidate back to auto/matched (no failure->delete->rebuild loop).
    const rescanAt = new Date(base.getTime() + 120_000);
    scene.setNextRun(subscriptionId, new Date(rescanAt.getTime() - 60_000));
    await scene.tick(rescanAt);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId),
      0,
      'the rejected candidate must not rebuild a task',
    );
    const stillRejected = candidateRow(subscriptionId);
    assert.equal(stillRejected?.review_state, 'rejected');
    assert.equal(stillRejected?.verdict, 'excluded');
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ?', subscriptionId),
      1,
      're-ingesting the same attachment must not create a second candidate',
    );
  } finally {
    await scene.close();
  }
});

test('退休: 同集不同 attachment_key 的新候选仍可建任务', async () => {
  const scene = await createScene([episodeMessage('r1', '重发剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('重发剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRow(dramaId);
    assert.ok(task);

    failTask(task.id, REBUILD_HARD_CAP);
    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 0);

    const newCandidateId = insertCandidate({
      subscriptionId,
      sourceId: scene.sourceId,
      dramaId,
      messageKey: 'r1-resend',
      attachmentKey: 'att-r1-resend',
      episode: 1,
    });

    const rescanAt = new Date(base.getTime() + 120_000);
    scene.setNextRun(subscriptionId, new Date(rescanAt.getTime() - 60_000));
    await scene.tick(rescanAt);

    const rebuilt = taskRow(dramaId);
    assert.ok(rebuilt, 'a new attachment must be able to build a task again');
    assert.equal(rebuilt.state, 'queued');
    assert.equal(rebuilt.candidate_id, newCandidateId);
  } finally {
    await scene.close();
  }
});

test('退休: 重建次数未达上限仍按 10m/1h/6h 退避重建', async () => {
  const scene = await createScene([episodeMessage('b1', '退避剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('退避剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRow(dramaId);
    assert.ok(task);

    failTask(task.id, 0);
    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    const rebuilt = taskRow(dramaId);
    assert.ok(rebuilt, 'below the cap the task is re-queued, never deleted');
    assert.equal(rebuilt.state, 'retry_scheduled');
    assert.equal(rebuilt.scheduler_rebuilds, 1);
    assert.equal(rebuilt.hard_failures, 0, 'a rebuild gets a fresh failure budget');
    assert.equal(
      rebuilt.next_retry_at,
      new Date(scanAt.getTime() + REBUILD_BACKOFF_MS[0]!).toISOString(),
      'first backoff is 10 minutes',
    );
    assert.equal(candidateRow(subscriptionId)?.review_state, 'auto', 'candidate stays usable');
    assert.equal(eventRows('task.retired').length, 0);
  } finally {
    await scene.close();
  }
});

test('退休: 人工 confirmed 候选达上限仍转 awaiting_manual，不自动删除', async () => {
  const scene = await createScene([episodeMessage('c1', '人工剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('人工剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRow(dramaId);
    const candidate = candidateRow(subscriptionId);
    assert.ok(task);
    assert.ok(candidate);

    getDb()
      .prepare("UPDATE candidates SET review_state = 'confirmed' WHERE id = ?")
      .run(candidate.id);
    failTask(task.id, REBUILD_HARD_CAP);
    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    const manual = taskRow(dramaId);
    assert.ok(manual, 'a human-confirmed candidate is never auto-retired');
    assert.equal(manual.state, 'awaiting_manual');
    assert.equal(manual.scheduler_rebuilds, REBUILD_HARD_CAP);
    const candidateAfter = candidateRow(subscriptionId);
    assert.equal(candidateAfter?.review_state, 'confirmed');
    assert.equal(candidateAfter?.verdict, 'matched');
    assert.equal(eventRows('task.retired').length, 0);
    assert.equal(eventRows('task.awaiting_manual').length, 1);

    // Later scans must not retire it either (the human decision keeps winning).
    const later = new Date(base.getTime() + 120_000);
    scene.setNextRun(subscriptionId, new Date(later.getTime() - 60_000));
    await scene.tick(later);
    assert.equal(taskRow(dramaId)?.state, 'awaiting_manual');
    assert.equal(eventRows('task.retired').length, 0);
  } finally {
    await scene.close();
  }
});

test('退休: 存量 awaiting_manual 达上限时 auto 候选清理，confirmed 保持', async () => {
  const scene = await createScene([
    episodeMessage('a1', '遗留A', 1),
    episodeMessage('b1', '遗留B', 1),
  ]);
  try {
    const dramaA = scene.addDrama('遗留A');
    const dramaB = scene.addDrama('遗留B');
    const base = new Date('2026-10-29T00:00:00.000Z');
    const due = new Date(base.getTime() - 60_000);
    scene.setNextRun(dramaA.subscriptionId, due);
    scene.setNextRun(dramaB.subscriptionId, due);
    await scene.tick(base);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);

    const taskA = taskRow(dramaA.dramaId);
    const taskB = taskRow(dramaB.dramaId);
    assert.ok(taskA);
    assert.ok(taskB);
    const markAwaitingManual = (taskId: number): void => {
      getDb()
        .prepare(
          `UPDATE download_tasks
              SET state = 'awaiting_manual', scheduler_rebuilds = ?, next_retry_at = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(REBUILD_HARD_CAP, nowIso(), taskId);
    };
    markAwaitingManual(taskA.id);
    markAwaitingManual(taskB.id);
    getDb()
      .prepare("UPDATE candidates SET review_state = 'confirmed' WHERE subscription_id = ?")
      .run(dramaB.subscriptionId);

    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(dramaA.subscriptionId, new Date(scanAt.getTime() - 60_000));
    scene.setNextRun(dramaB.subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaA.dramaId),
      0,
      'an exhausted legacy auto task is retired on the next scan',
    );
    const candidateA = candidateRow(dramaA.subscriptionId);
    assert.equal(candidateA?.verdict, 'excluded');
    assert.equal(candidateA?.review_state, 'rejected');

    const manualB = taskRow(dramaB.dramaId);
    assert.ok(manualB, 'a confirmed legacy task is left for manual handling');
    assert.equal(manualB.state, 'awaiting_manual');
    assert.equal(candidateRow(dramaB.subscriptionId)?.review_state, 'confirmed');
    assert.equal(eventRows('task.retired').length, 1);
  } finally {
    await scene.close();
  }
});

test('退休: 无候选任务达上限 → 删除任务并记录事件，不改动候选', async () => {
  const scene = await createScene([episodeMessage('x1', '无候选剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('无候选剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRow(dramaId);
    assert.ok(task);

    // Anomalous state: the task lost its candidate linkage.
    getDb()
      .prepare(
        `UPDATE download_tasks
            SET candidate_id = NULL, state = 'failed', scheduler_rebuilds = ?,
                hard_failures = max_attempts, next_retry_at = NULL, updated_at = ?
          WHERE id = ?`,
      )
      .run(REBUILD_HARD_CAP, nowIso(), task.id);

    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);

    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId),
      0,
      'a task without candidate linkage is retired too',
    );
    const candidateAfter = candidateRow(subscriptionId);
    assert.equal(candidateAfter?.verdict, 'matched', 'candidates are not touched');
    assert.equal(candidateAfter?.review_state, 'auto');
    const events = eventRows('task.retired');
    assert.equal(events.length, 1);
    assert.match(events[0]!.message, /已自动删除（无候选/);
    const data = JSON.parse(events[0]!.data_json ?? '{}') as Record<string, unknown>;
    assert.equal(data.candidateId, null);
    assert.equal(data.candidateRetired, false);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------- daily reconcile tombstone */

test('退休: 每日对账不复活已退休候选；同集新 attachment_key 仍可建任务', async () => {
  const scene = await createScene([episodeMessage('d1', '对账退休剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('对账退休剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const task = taskRow(dramaId);
    assert.ok(task);

    // Retire the task: the auto candidate becomes a rejected tombstone.
    failTask(task.id, REBUILD_HARD_CAP);
    const scanAt = new Date(base.getTime() + 60_000);
    scene.setNextRun(subscriptionId, new Date(scanAt.getTime() - 60_000));
    await scene.tick(scanAt);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 0);
    assert.equal(candidateRow(subscriptionId)?.review_state, 'rejected');

    // The daily reconcile re-derives `matched` from the raw message; the
    // rejected-candidate tombstone must stop it from recreating the task (and
    // from re-alerting a gap the operator already retired).
    const reconcileNow = new Date(base.getTime() + 120_000);
    const first = await maybeRunDailyReconcile({
      now: reconcileNow,
      lookbackDays: 7,
      force: true,
    });
    assert.equal(first.skipped, false, 'forced reconcile must run');
    assert.equal(first.tasksCreated, 0, 'a retired candidate must not build a task');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', dramaId), 0);
    assert.equal(first.gaps, 0, 'a retired candidate is not reported as a new gap');
    assert.equal(eventRows('reconcile.gap_found').length, 0);
    const afterReconcile = candidateRow(subscriptionId);
    assert.equal(afterReconcile?.review_state, 'rejected', 'the tombstone must survive ingest');
    assert.equal(afterReconcile?.verdict, 'excluded');

    // A new attachment_key for the same episode is a fresh candidate: reconcile
    // must still be able to build a task for it (the guard is per attachment).
    await scene.reseed([
      episodeMessage('d1', '对账退休剧', 1),
      episodeMessage('d2', '对账退休剧', 1),
    ]);
    const second = await maybeRunDailyReconcile({
      now: new Date(reconcileNow.getTime() + 60_000),
      lookbackDays: 7,
      force: true,
    });
    assert.equal(second.skipped, false);
    assert.equal(second.tasksCreated, 1);
    const rebuilt = taskRow(dramaId);
    assert.ok(rebuilt, 'a different attachment must still be downloadable');
    assert.equal(rebuilt.state, 'queued');
    const newCandidate = row<{ id: number; attachment_key: string; review_state: string }>(
      "SELECT id, attachment_key, review_state FROM candidates WHERE subscription_id = ? AND attachment_key = 'att-d2'",
      subscriptionId,
    );
    assert.ok(newCandidate, 'the new attachment must be ingested as a fresh candidate');
    assert.equal(newCandidate.review_state, 'auto');
    assert.equal(rebuilt.candidate_id, newCandidate.id);
  } finally {
    await scene.close();
  }
});

/* ------------------------------- retirement / rebuild verbs (task-queue) */

/** Fresh row: the verbs transition on the current generation. */
function fullTask(taskId: number): TaskRow {
  const task = row<TaskRow>('SELECT * FROM download_tasks WHERE id = ?', taskId);
  assert.ok(task, `task ${taskId} must exist`);
  return task;
}

function candidateById(candidateId: number): CandidateSubset | undefined {
  return row<CandidateSubset>(
    'SELECT id, verdict, review_state, reason FROM candidates WHERE id = ?',
    candidateId,
  );
}

test('退休动词: retireExhausted 删行 + 墓碑候选 + 清理暂存，onRetired 恰好一次', async () => {
  const scene = await createScene([episodeMessage('v1', '动词剧', 1)]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('动词剧');
    const base = new Date('2026-10-29T00:00:00.000Z');
    scene.setNextRun(subscriptionId, new Date(base.getTime() - 60_000));
    await scene.tick(base);
    const scanned = taskRow(dramaId);
    assert.ok(scanned);
    const candidate = candidateRow(subscriptionId);
    assert.ok(candidate);
    failTask(scanned.id, REBUILD_HARD_CAP);

    const staging = path.join(scene.t.downloadsDir, `task-${scanned.id}`);
    await mkdir(path.join(staging, 'attempt-1'), { recursive: true });
    await writeFile(path.join(staging, 'attempt-1', 'payload.tmp'), 'partial payload');
    assert.equal(existsSync(staging), true);

    const stale = fullTask(scanned.id);
    const now = new Date('2026-10-29T01:00:00.000Z');
    const hook: {
      taskId: number;
      season: number | null;
      episode: number | null;
      candidateId: number | null;
      now: Date;
    }[] = [];
    const retired = retireExhausted(stale, now, (info) => {
      hook.push({
        taskId: info.task.id,
        season: info.season,
        episode: info.episode,
        candidateId: info.candidate?.id ?? null,
        now: info.now,
      });
    });

    assert.equal(retired, true);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', scanned.id),
      0,
      'the retired row is deleted',
    );
    assert.equal(existsSync(staging), false, 'the staging directory is removed');
    const tombstone = candidateById(candidate.id);
    assert.equal(tombstone?.verdict, 'excluded');
    assert.equal(tombstone?.review_state, 'rejected');
    assert.equal(tombstone?.reason, RETIRED_CANDIDATE_REASON);
    assert.deepEqual(hook, [
      { taskId: scanned.id, season: 1, episode: 1, candidateId: candidate.id, now },
    ]);

    // An already-deleted row is not retired twice and fires no side effect.
    assert.equal(
      retireExhausted(stale, now, () => {
        throw new Error('onRetired must not fire for an already-gone row');
      }),
      false,
    );
  } finally {
    await scene.close();
  }
});

test('重建动词: rebuildOrEscalate 返回 rebuild / escalate / retired / skipped', async () => {
  const scene = await createScene([]);
  try {
    const { dramaId, subscriptionId } = scene.addDrama('动词剧');
    const sourceId = scene.sourceId;
    const now = new Date('2026-10-29T02:00:00.000Z');
    let seq = 0;
    const makeTask = (input: {
      episode: number;
      state: string;
      errorCode?: string | null;
      rebuilds?: number;
    }): { taskId: number; candidateId: number } => {
      seq += 1;
      const messageKey = `verb-${seq}`;
      const candidateId = insertCandidate({
        subscriptionId,
        sourceId,
        dramaId,
        messageKey,
        attachmentKey: `att-${messageKey}`,
        episode: input.episode,
      });
      const episode = ensureEpisode(dramaId, 1, input.episode);
      const created = createTask({
        idempotencyKey: `verb:${dramaId}:${seq}`,
        candidateId,
        episodeId: episode.id,
        dramaId,
        targetPath: `动词剧/verb-${seq}.mp4`,
      });
      getDb()
        .prepare(
          `UPDATE download_tasks
              SET state = ?, error_code = ?, scheduler_rebuilds = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(input.state, input.errorCode ?? null, input.rebuilds ?? 0, nowIso(), created.task.id);
      return { taskId: created.task.id, candidateId };
    };

    // (a) Below the cap: one backoff step of the 10m/1h/6h ladder.
    const rebuilt = makeTask({ episode: 1, state: 'failed', errorCode: 'attempts_exhausted' });
    assert.equal(rebuildOrEscalate(fullTask(rebuilt.taskId), now), 'rebuild');
    const scheduled = fullTask(rebuilt.taskId);
    assert.equal(scheduled.state, 'retry_scheduled');
    assert.equal(scheduled.scheduler_rebuilds, 1);
    assert.equal(scheduled.hard_failures, 0);
    assert.equal(
      scheduled.next_retry_at,
      new Date(now.getTime() + REBUILD_BACKOFF_MS[0]!).toISOString(),
    );
    assert.equal(
      eventRows('scheduler').filter((event) => event.message.includes(`任务 #${rebuilt.taskId} 失败后自动重建`))
        .length,
      1,
    );

    // (b) At the cap with a human-confirmed candidate: no retirement, manual path.
    const escalated = makeTask({
      episode: 2,
      state: 'failed',
      errorCode: 'attempts_exhausted',
      rebuilds: REBUILD_HARD_CAP,
    });
    getDb()
      .prepare("UPDATE candidates SET review_state = 'confirmed' WHERE id = ?")
      .run(escalated.candidateId);
    assert.equal(rebuildOrEscalate(fullTask(escalated.taskId), now), 'escalate');
    const escalatedRow = fullTask(escalated.taskId);
    assert.equal(escalatedRow.state, 'awaiting_manual');
    assert.equal(escalatedRow.next_retry_at, null);
    const confirmedCandidate = candidateById(escalated.candidateId);
    assert.equal(confirmedCandidate?.review_state, 'confirmed', 'human decisions win');
    assert.equal(confirmedCandidate?.verdict, 'matched');
    assert.equal(
      eventRows('task.awaiting_manual').filter((event) =>
        event.message.includes(`任务 #${escalated.taskId} 自动重建次数用尽`),
      ).length,
      1,
    );

    // (c) At the cap with the auto candidate: the task is retired.
    const exhausted = makeTask({
      episode: 3,
      state: 'failed',
      errorCode: 'attempts_exhausted',
      rebuilds: REBUILD_HARD_CAP,
    });
    assert.equal(rebuildOrEscalate(fullTask(exhausted.taskId), now), 'retired');
    assert.equal(
      count('SELECT COUNT(*) AS n FROM download_tasks WHERE id = ?', exhausted.taskId),
      0,
    );
    assert.equal(candidateById(exhausted.candidateId)?.review_state, 'rejected');

    // (d) A review code the scan must not touch: no state write at all.
    const skipped = makeTask({
      episode: 4,
      state: 'needs_review',
      errorCode: 'archive_conflict',
    });
    assert.equal(rebuildOrEscalate(fullTask(skipped.taskId), now), 'skipped');
    const untouched = fullTask(skipped.taskId);
    assert.equal(untouched.state, 'needs_review');
    assert.equal(untouched.error_code, 'archive_conflict');
    assert.equal(untouched.scheduler_rebuilds, 0);
    assert.equal(untouched.next_retry_at, null);
  } finally {
    await scene.close();
  }
});
