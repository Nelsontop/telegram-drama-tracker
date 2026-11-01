/**
 * 切片 A：任务终态即时推送。
 *
 * 线上问题：`progress.ts` 只推给「最近 24 小时内为该剧发过指令」的群，连续追更
 * 的剧超过 24h 就只剩 19:00 日报；另外同 (群, 剧) 60 秒节流是「丢弃」，同分钟
 * 完成的多集会被永久吞掉。
 *
 * 这里用脚本化 fake transport 锁住新契约（无真实 QQ 网络）：
 *  - 指令超过 24h 仍然推送；
 *  - 网页端建的剧（没有任何 drama_id 指令）回退到最近有指令的群；
 *  - 同群同剧连续 3 集完成 → 3 条主动消息，各自带对应集号；
 *  - 同一 task+state 重复事件只发一次；
 *  - failed / needs_review 里程碑照旧推送。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import { ensureEpisode } from '../src/services/download.ts';
import {
  processProgressEventForTests,
  resetProgressNotifierForTests,
  startProgressNotifier,
} from '../src/services/qq/progress.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';

interface SentActive {
  kind: 'active';
  groupOpenId: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentActive[];
}

function createFakeTransport(): FakeTransport {
  const sent: SentActive[] = [];
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    async start() {
      /* fake */
    },
    async stop() {
      /* fake */
    },
    status() {
      return status;
    },
    onMessage() {
      return () => undefined;
    },
    async reply(): Promise<QqSendResult> {
      return { ok: true, messageId: 'fake-passive', passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface PushScene {
  t: TestApp;
  fake: FakeTransport;
  close(): Promise<void>;
}

/** 默认参数启动 progress notifier（throttleMs 默认 0，不再节流）。 */
async function createPushScene(): Promise<PushScene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({ qqNotifyEnabled: true });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  startProgressNotifier();
  return {
    t,
    fake,
    async close() {
      resetProgressNotifierForTests();
      resetQqTransportForTests();
      await t.close();
    },
  };
}

function createDramaRow(title: string): number {
  const stamp = nowIso();
  run(
    `INSERT INTO dramas (title, status, created_at, updated_at)
     VALUES (?, 'watching', ?, ?)`,
    title,
    stamp,
    stamp,
  );
  const row = get<{ id: number }>(
    'SELECT id FROM dramas WHERE title = ? ORDER BY id DESC LIMIT 1',
    title,
  );
  assert.ok(row, `drama ${title} must exist`);
  return row.id;
}

/** 插入一条 QQ 指令审计行；`dramaId` 为 null 表示与具体剧无关的指令。 */
function createCommandRow(input: {
  groupOpenId: string;
  messageId: string;
  dramaId?: number | null;
  createdAt?: string;
  rawText?: string;
}): number {
  const stamp = input.createdAt ?? nowIso();
  run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
        args_json, state, drama_id, subscription_id, error, reply_count, created_at, updated_at)
     VALUES ('official', ?, ?, 'member-1', 'member', ?, 'want', '{}', 'done', ?, NULL, NULL, 0, ?, ?)`,
    input.groupOpenId,
    input.messageId,
    input.rawText ?? '想看 测试剧',
    input.dramaId ?? null,
    stamp,
    stamp,
  );
  const row = get<{ id: number }>(
    'SELECT id FROM qq_commands WHERE message_id = ?',
    input.messageId,
  );
  assert.ok(row, 'command row must exist');
  return row.id;
}

function createTaskRow(input: {
  dramaId: number;
  episodeNumber: number | null;
  state?: string;
  key: string;
}): number {
  const stamp = nowIso();
  const episodeId =
    input.episodeNumber === null ? null : ensureEpisode(input.dramaId, 1, input.episodeNumber).id;
  const result = run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, drama_id, episode_id, target_path, state, attempts, max_attempts,
        created_at, updated_at)
     VALUES (?, 'download', ?, ?, ?, ?, 0, 3, ?, ?)`,
    input.key,
    input.dramaId,
    episodeId,
    `media/${input.key}.mp4`,
    input.state ?? 'completed',
    stamp,
    stamp,
  );
  return Number(result.lastInsertRowid);
}

function milestoneEvent(
  taskId: number,
  to: 'completed' | 'failed' | 'needs_review',
): Parameters<typeof processProgressEventForTests>[0] {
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

function activeReplyRows(): { command_id: number; text: string; ok: number }[] {
  return all<{ command_id: number; text: string; ok: number }>(
    "SELECT command_id, text, ok FROM qq_replies WHERE kind = 'active' ORDER BY id ASC",
  );
}

const HOUR_MS = 60 * 60 * 1000;

test('切片A: 指令回拨 48h 后，completed 仍推送到该群（且不串到其它群）', async () => {
  const scene = await createPushScene();
  try {
    const dramaId = createDramaRow('连续追更剧');
    const commandId = createCommandRow({
      groupOpenId: 'group-old',
      messageId: 'msg-old',
      dramaId,
      rawText: '想看 连续追更剧',
    });
    // 关键复现：指令时间回拨 48h（旧实现按 24h 窗口过滤 → 不推送）。
    run(
      'UPDATE qq_commands SET created_at = ?, updated_at = ? WHERE id = ?',
      new Date(Date.now() - 48 * HOUR_MS).toISOString(),
      new Date(Date.now() - 48 * HOUR_MS).toISOString(),
      commandId,
    );
    // 另一个群最近有无关指令：不得因为回退逻辑而串消息。
    createCommandRow({
      groupOpenId: 'group-unrelated',
      messageId: 'msg-unrelated',
      dramaId: null,
      rawText: '帮助',
    });

    const taskId = createTaskRow({ dramaId, episodeNumber: 1, key: 'old-ep1' });
    await processProgressEventForTests(milestoneEvent(taskId, 'completed'));

    assert.equal(scene.fake.sent.length, 1, JSON.stringify(scene.fake.sent));
    assert.equal(scene.fake.sent[0]?.groupOpenId, 'group-old');
    assert.match(scene.fake.sent[0]?.text ?? '', /《连续追更剧》第 1 集已入库/);

    const audit = activeReplyRows();
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.ok, 1);
    assert.equal(audit[0]?.command_id, commandId, '审计挂在最新的该剧指令上');
  } finally {
    await scene.close();
  }
});

test('切片A: 剧没有任何指令（网页端创建）→ 回退推送到最近有指令的群', async () => {
  const scene = await createPushScene();
  try {
    const dramaId = createDramaRow('网页建的剧');
    assert.equal(
      all('SELECT id FROM qq_commands WHERE drama_id = ?', dramaId).length,
      0,
      '该剧不能有任何 drama_id 指令',
    );
    createCommandRow({
      groupOpenId: 'group-web-viewer',
      messageId: 'msg-other-drama',
      dramaId: null,
      rawText: '状态',
    });

    const taskId = createTaskRow({ dramaId, episodeNumber: 5, key: 'web-ep5' });
    await processProgressEventForTests(milestoneEvent(taskId, 'completed'));

    assert.equal(scene.fake.sent.length, 1, JSON.stringify(scene.fake.sent));
    assert.equal(scene.fake.sent[0]?.groupOpenId, 'group-web-viewer');
    assert.match(scene.fake.sent[0]?.text ?? '', /《网页建的剧》第 5 集已入库/);
    assert.equal(activeReplyRows().length, 1);
  } finally {
    await scene.close();
  }
});

test('切片A: 同群同剧连续 3 集完成 → 3 条主动消息与 3 条审计（默认不节流）', async () => {
  const scene = await createPushScene();
  try {
    const dramaId = createDramaRow('连更三集剧');
    const commandId = createCommandRow({
      groupOpenId: 'group-continuous',
      messageId: 'msg-continuous',
      dramaId,
      rawText: '想看 连更三集剧',
    });

    const taskIds = [1, 2, 3].map((episode) =>
      createTaskRow({ dramaId, episodeNumber: episode, key: `cont-ep${episode}` }),
    );
    // 同一进程内连续三个事件，旧实现会因 60 秒节流丢掉第 2/3 条。
    for (const taskId of taskIds) {
      await processProgressEventForTests(milestoneEvent(taskId, 'completed'));
    }

    assert.equal(scene.fake.sent.length, 3, JSON.stringify(scene.fake.sent));
    const texts = scene.fake.sent.map((item) => item.text);
    for (const [index, episode] of [1, 2, 3].entries()) {
      assert.equal(texts[index], `✅ 《连更三集剧》第 ${episode} 集已入库`);
      assert.equal(scene.fake.sent[index]?.groupOpenId, 'group-continuous');
    }

    const audit = activeReplyRows();
    assert.equal(audit.length, 3, JSON.stringify(audit));
    for (const row of audit) {
      assert.equal(row.ok, 1);
      assert.equal(row.command_id, commandId);
    }
    assert.deepEqual(
      audit.map((row) => row.text),
      texts,
      '审计文本与发送文本一致',
    );
  } finally {
    await scene.close();
  }
});

test('切片A: 同一 task+state 重复事件只发一次', async () => {
  const scene = await createPushScene();
  try {
    const dramaId = createDramaRow('去重测试剧');
    createCommandRow({
      groupOpenId: 'group-dedupe',
      messageId: 'msg-dedupe',
      dramaId,
      rawText: '想看 去重测试剧',
    });
    const taskId = createTaskRow({ dramaId, episodeNumber: 7, key: 'dedupe-ep7' });
    const event = milestoneEvent(taskId, 'completed');

    await processProgressEventForTests(event);
    await processProgressEventForTests(event);
    // 再模拟一条来自事件总线的同状态事件（网关重投/重复 tick）。
    await processProgressEventForTests({ ...event, message: 'duplicate' });

    assert.equal(scene.fake.sent.length, 1, JSON.stringify(scene.fake.sent));
    assert.equal(activeReplyRows().length, 1);
  } finally {
    await scene.close();
  }
});

test('切片A: failed / needs_review 里程碑仍按原样推送', async () => {
  const scene = await createPushScene();
  try {
    const dramaId = createDramaRow('异常状态剧');
    createCommandRow({
      groupOpenId: 'group-failures',
      messageId: 'msg-failures',
      dramaId,
      rawText: '想看 异常状态剧',
    });
    const failedTask = createTaskRow({
      dramaId,
      episodeNumber: 2,
      state: 'failed',
      key: 'bad-ep2',
    });
    const reviewTask = createTaskRow({
      dramaId,
      episodeNumber: 3,
      state: 'needs_review',
      key: 'review-ep3',
    });

    await processProgressEventForTests(milestoneEvent(failedTask, 'failed'));
    await processProgressEventForTests(milestoneEvent(reviewTask, 'needs_review'));

    assert.equal(scene.fake.sent.length, 2, JSON.stringify(scene.fake.sent));
    assert.match(scene.fake.sent[0]?.text ?? '', /《异常状态剧》第 2 集下载失败/);
    assert.match(scene.fake.sent[1]?.text ?? '', /《异常状态剧》第 3 集需要人工处理/);
    for (const item of scene.fake.sent) {
      assert.equal(item.groupOpenId, 'group-failures');
      assert.equal(/https?:\/\//i.test(item.text), false);
    }
    assert.equal(activeReplyRows().length, 2);
    assert.deepEqual(
      activeReplyRows().map((row) => row.ok),
      [1, 1],
    );
  } finally {
    await scene.close();
  }
});
