/**
 * feat-12-05-bot-fallback-queue — 兜底排队（design §2/§3/§4/§6）。
 *
 * 覆盖五层：
 *  1. 入队：同群同归一化片名去重、每群 pending ≤3、过期行先清理再入队；
 *  2. 忙 → 入队 → 空闲执行：mock 适配器成功建剧/候选/任务，主动消息回群，
 *     队列行 done；同一条请求先 busy 一次时保持 pending 并推进 next_attempt_at；
 *  3. 失败路径：5 次仍 busy → failed + 超时文案；not_connected 保持 pending
 *     退避 60s；TTL 过期行不执行；
 *  4. 接线：watch-plan 的 queued → bot_queued（命令 done + 追加文案）；
 *     download worker 在 claim 结束且空闲时驱动队列，15s 节流，pump 异常只记 incident；
 *  5. 设置：qqBotFallbackQueueEnabled 默认 true、可持久化、校验布尔。
 *
 * 不访问真实 Telegram / QQ：机器人交互全部由 mock 适配器的脚本化 fixture 提供，
 * 主动消息由 fake QQ transport 记录。
 *
 * Run: node --test --test-concurrency=1 server/test/113-bot-fallback-queue.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { getDb } from '../src/db/index.ts';
import { AppError } from '../src/lib/errors.ts';
import { nowIso } from '../src/lib/util.ts';
import type { IncidentInput } from '../src/services/incident.ts';
import {
  resetBotQueryStateForTests,
  type BotSearchPage,
} from '../src/services/bot-query.ts';
import { resetActiveMessageStateForTests } from '../src/services/qq/active-message.ts';
import {
  ambiguousHint,
  botFallbackDownload,
  resetBotFallbackCooldownForTests,
  type BotFallbackDeps,
} from '../src/services/qq/bot-fallback.ts';
import {
  BOT_FALLBACK_QUEUE_BUSY_BACKOFF_MS,
  BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP,
  BOT_FALLBACK_QUEUE_RETRY_BACKOFF_MS,
  BOT_FALLBACK_QUEUE_TTL_MS,
  ambiguousText,
  botFallbackQueueStats,
  enqueueBotFallbackRequest,
  processBotFallbackQueue,
} from '../src/services/qq/bot-fallback-queue.ts';
import type { BindResult } from '../src/services/qq/bind.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import type { CommandOutcome } from '../src/services/qq/command-lifecycle.ts';
import {
  executeWatchPlan,
  planWatch,
  type WatchExecutionContext,
  type WatchSettings,
} from '../src/services/qq/watch-plan.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, type TestApp } from '../src/testing/harness.ts';
import {
  awaitDownloadWorkerIdle,
  downloadTick,
  resetDownloadWorkerDepsForTests,
  setDownloadWorkerDepsForTests,
} from '../src/workers/download-worker.ts';

/* ------------------------------------------------------------------ */
/* fixtures：标题 / 适配器脚本 / QQ transport                          */
/* ------------------------------------------------------------------ */

const QUERY = '白色黑手党时代';
const RESOURCE_TOKEN = 'queueToken0001';
const DOCUMENT_ID = '92001';
const MEDIA_FILE_NAME = '[youxiu]【tvzongheba】白色黑手党时代 E01.mp4';
const GROUP = 'group-queue';

const RESOURCE_CAPTION = `片名：白色黑手党时代 01
又名：Doctor X：白色黑手党时代 / 医生X：白色黑手党时代
地区：韩国
首映：2026-10-09(韩国)
主演：金智媛 / 李姃垠
类型：剧情`;

interface ResultSpec {
  title: string;
  episode: number | null;
  token: string;
}

interface BotPage {
  text: string;
  entities: Array<{ kind: string; offset: number; length: number; url: string }>;
}

/** `序号 片名 [集数] 年份 地区`（`parseBotResultLine` 的格式），实体指向 token。 */
function botPage(results: ResultSpec[]): BotPage {
  const lines = results.map((result, index) => {
    const no = String(index + 1).padStart(2, '0');
    const episode = result.episode === null ? '' : `${String(result.episode).padStart(2, '0')} `;
    return `${no} ${result.title} ${episode}2026 韩国`;
  });
  const text = `${lines.join('\n')}\n\n第 1/21 页·影片 404 部`;
  const entities: BotPage['entities'] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    entities.push({
      kind: 'messageEntityTextUrl',
      offset,
      length: line.length,
      url: `https://t.me/Youxiu_bot?start=${results[index]!.token}`,
    });
    offset += line.length + 1;
  }
  return { text, entities };
}

async function seedBotFixture(dataDir: string, media: Buffer): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(path.join(root, 'media'), { recursive: true });
  await writeFile(path.join(root, 'media', 'bot-e01.mp4'), media);

  const matched = botPage([
    { title: 'Doctor X：白色黑手党时代', episode: 1, token: RESOURCE_TOKEN },
  ]);
  const fixture = {
    peerKey: '@Youxiu_bot',
    peerId: 7487350635,
    username: 'Youxiu_bot',
    title: '优影臻享',
    queries: {
      [QUERY]: {
        mid: 4001,
        date: 1796443233,
        text: matched.text,
        entities: matched.entities,
      },
    },
    resources: {
      [RESOURCE_TOKEN]: {
        mid: 4101,
        date: 1796443633,
        text: RESOURCE_CAPTION,
        media: {
          documentId: DOCUMENT_ID,
          fileName: MEDIA_FILE_NAME,
          mimeType: 'video/mp4',
          sizeBytes: media.length,
        },
        mediaFile: path.join('media', 'bot-e01.mp4'),
      },
    },
  };
  await writeFile(path.join(root, 'bot.json'), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
}

interface SentMessage {
  groupOpenId: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
}

/** Minimal QQ transport：记录主动消息，别的都是空实现。 */
function createFakeTransport(): FakeTransport {
  const sent: SentMessage[] = [];
  const handlers = new Set<QqMessageHandler>();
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
      handlers.clear();
    },
    status() {
      return status;
    },
    onMessage(handler: QqMessageHandler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async reply(): Promise<QqSendResult> {
      return { ok: true, messageId: 'fake-passive', passive: true };
    },
    async sendActive(groupOpenId: string, text: string): Promise<QqSendResult> {
      sent.push({ groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

interface Scene {
  t: TestApp;
  transport: FakeTransport;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  // 进程内单飞锁 / 资源缓存 / 冷却表 / 主动消息策略跨 app 存活：每个场景清一次。
  resetBotQueryStateForTests();
  resetBotFallbackCooldownForTests();
  resetActiveMessageStateForTests();
  const t = await createTestApp({ telegramReady: true });
  // 合成 MP4 只有几 KB：生产默认 500 MiB 下限会让它连下载闸门都过不去。
  // qqBotEnabled = true 是排队路径的前置条件（主动消息必须真的能发回群）。
  updateSettings({ minDownloadSizeMb: 0, botQueryTimeoutMs: 2_000, qqBotEnabled: true });
  const media = makeMp4({ episode: 1, paddingBytes: 4096 });
  await seedBotFixture(t.dataDir, media);
  const transport = createFakeTransport();
  setQqTransportForTests(transport);
  return {
    t,
    transport,
    async close() {
      resetQqTransportForTests();
      resetActiveMessageStateForTests();
      await t.close();
    },
  };
}

function busyDeps(onSearch?: () => void): BotFallbackDeps {
  return {
    search: async () => {
      onSearch?.();
      throw new AppError(503, 'adapter_busy', '页面正被下载任务占用');
    },
  };
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function one<T>(sql: string, ...params: (string | number | null)[]): T {
  const row = getDb().prepare(sql).get(...params) as T | undefined;
  assert.ok(row, `row not found: ${sql}`);
  return row;
}

interface QueueRow {
  id: number;
  group_open_id: string;
  command_id: number | null;
  title: string;
  normalized_title: string;
  state: string;
  attempts: number;
  next_attempt_at: string | null;
  expires_at: string;
  last_error: string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

function queueRow(id: number): QueueRow {
  return one<QueueRow>('SELECT * FROM bot_fallback_requests WHERE id = ?', id);
}

const EMPTY_PAGE: BotSearchPage = {
  query: 'x',
  page: 1,
  totalPages: 0,
  totalCount: 0,
  results: [],
  cached: false,
  fetchedAt: nowIso(),
};

/* ------------------------------------------------------------------ */
/* 1) 入队：去重 / 每群上限 / TTL                                      */
/* ------------------------------------------------------------------ */

test('入队：同群同归一化片名去重、每群 pending ≤3、过期行先清理再入队', async () => {
  const scene = await createScene();
  try {
    const first = enqueueBotFallbackRequest({
      groupOpenId: 'group-q',
      commandId: 501,
      title: QUERY,
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.pending, 1);

    // 尾部集数被归一化掉：同一部剧只留一条 pending。
    const duplicate = enqueueBotFallbackRequest({
      groupOpenId: 'group-q',
      title: `${QUERY} 第01集`,
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.pending, 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM bot_fallback_requests'), 1);

    const stored = queueRow(first.id);
    assert.equal(stored.state, 'pending');
    assert.equal(stored.command_id, 501);
    assert.equal(stored.normalized_title, QUERY);
    assert.equal(stored.attempts, 0);
    assert.equal(stored.next_attempt_at, null);
    // TTL ≈ 30 分钟（不与真实时钟毫秒级对齐）。
    const ttlMs = Date.parse(stored.expires_at) - Date.parse(stored.created_at);
    assert.ok(
      Math.abs(ttlMs - BOT_FALLBACK_QUEUE_TTL_MS) < 1_000,
      `expires_at 应为 created_at + 30min，实际 ${ttlMs}ms`,
    );

    const second = enqueueBotFallbackRequest({ groupOpenId: 'group-q', title: '第二部排队剧' });
    const third = enqueueBotFallbackRequest({ groupOpenId: 'group-q', title: '第三部排队剧' });
    assert.equal(botFallbackQueueStats().pending, BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP);
    assert.throws(
      () => enqueueBotFallbackRequest({ groupOpenId: 'group-q', title: '第四部排队剧' }),
      (error: unknown) =>
        error instanceof AppError && error.code === 'bot_fallback_queue_full',
      '每群 pending 到 3 条后必须拒绝',
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM bot_fallback_requests'), 3);
    // 上限按群隔离：另一个群仍能入队同一片名。
    assert.equal(
      enqueueBotFallbackRequest({ groupOpenId: 'group-other', title: QUERY }).pending,
      1,
    );

    // 过期：旧行先被标 expired，再把同名请求当成新行入队（不占上限）。
    getDb()
      .prepare("UPDATE bot_fallback_requests SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), second.id);
    const again = enqueueBotFallbackRequest({ groupOpenId: 'group-q', title: '第二部排队剧' });
    assert.equal(again.duplicate, false);
    assert.notEqual(again.id, second.id);
    assert.equal(queueRow(second.id).state, 'expired');
    assert.equal(queueRow(again.id).state, 'pending');
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM bot_fallback_requests WHERE group_open_id = 'group-q' AND state = 'pending'",
      ),
      BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP,
    );
    // 另一个群的那条仍在队列里（水位是全局统计）。
    assert.equal(botFallbackQueueStats().pending, BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP + 1);
    assert.equal(queueRow(third.id).state, 'pending');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 2) 忙 → 入队 → 空闲 → 成功（mock 适配器）                            */
/* ------------------------------------------------------------------ */

test('忙 → 入队 → 空闲执行 → 成功：建剧/任务、主动消息回群、行 done', async () => {
  const scene = await createScene();
  try {
    // 开关关闭 / QQ bot 未启用都退回原来的 busy 语义（不排队）。
    updateSettings({ qqBotFallbackQueueEnabled: false });
    const disabled = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-disabled', commandId: 1 },
      busyDeps(),
    );
    assert.deepEqual(disabled, { kind: 'busy' });
    updateSettings({ qqBotFallbackQueueEnabled: true });

    updateSettings({ qqBotEnabled: false });
    const botOff = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-bot-off', commandId: 2 },
      busyDeps(),
    );
    assert.deepEqual(botOff, { kind: 'busy' });
    updateSettings({ qqBotEnabled: true });
    assert.equal(count('SELECT COUNT(*) AS n FROM bot_fallback_requests'), 0, '开关关闭时不得入队');

    // 忙 → 排队（不新增业务行，也不发主动消息）。
    const queued = await botFallbackDownload(
      { title: QUERY, groupOpenId: GROUP, commandId: 501 },
      busyDeps(),
    );
    assert.deepEqual(queued, { kind: 'queued', pending: 1 });
    assert.equal(scene.transport.sent.length, 0, '入队本身不发主动消息');
    const row = one<QueueRow>('SELECT * FROM bot_fallback_requests');
    assert.equal(row.state, 'pending');
    assert.equal(row.command_id, 501);
    assert.equal(row.group_open_id, GROUP);
    assert.equal(row.attempts, 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);

    // 第一次空闲执行仍 busy：保持 pending、attempts+1、next_attempt_at 前进。
    const t0 = Date.now();
    const firstPass = await processBotFallbackQueue({
      now: () => t0 + 61_000,
      deps: busyDeps(),
    });
    assert.deepEqual(firstPass, { processed: 1 });
    const retried = queueRow(row.id);
    assert.equal(retried.state, 'pending');
    assert.equal(retried.attempts, 1);
    assert.equal(retried.last_error, 'busy');
    assert.equal(
      retried.next_attempt_at,
      new Date(t0 + 61_000 + BOT_FALLBACK_QUEUE_BUSY_BACKOFF_MS).toISOString(),
    );
    assert.equal(scene.transport.sent.length, 0, 'busy 重试不打扰群');

    // 退避 + bot-fallback 冷却都过了：真实 searchBot → mock 适配器成功。
    const secondPass = await processBotFallbackQueue({ now: () => t0 + 122_000 });
    assert.deepEqual(secondPass, { processed: 1 });

    const done = queueRow(row.id);
    assert.equal(done.state, 'done');
    assert.equal(done.attempts, 2);
    assert.equal(done.last_error, null);
    assert.ok(done.result_json, 'done 行必须留下结果快照');
    const result = JSON.parse(done.result_json) as Record<string, unknown>;
    assert.equal(result.kind, 'started');
    assert.equal(result.episode, 1);
    assert.equal(result.duplicate, false);
    assert.equal(result.send, 'sent');
    assert.equal(typeof result.dramaId, 'number');
    assert.equal(typeof result.taskId, 'number');

    assert.equal(scene.transport.sent.length, 1);
    assert.equal(scene.transport.sent[0]?.groupOpenId, GROUP);
    assert.equal(
      scene.transport.sent[0]?.text,
      `排队任务完成：《${QUERY}》机器人索引里有，已开始下载第 1 集。`,
    );

    // mock 适配器真实建好了剧 / 机器人订阅 / 候选 / 下载任务。
    const drama = one<{ id: number; title: string }>(
      'SELECT * FROM dramas WHERE id = ?',
      Number(result.dramaId),
    );
    assert.equal(drama.title, QUERY);
    assert.equal(
      count('SELECT COUNT(*) AS n FROM subscriptions WHERE drama_id = ? AND kind = ?', drama.id, 'bot'),
      1,
    );
    assert.equal(
      count('SELECT COUNT(*) AS n FROM candidates WHERE drama_id = ?', drama.id),
      1,
      '机器人资源必须落成候选',
    );
    const task = one<{ id: number; state: string; drama_id: number; automated: number }>(
      'SELECT * FROM download_tasks WHERE id = ?',
      Number(result.taskId),
    );
    assert.equal(task.drama_id, drama.id);
    assert.equal(task.state, 'queued');
    assert.equal(Number(task.automated), 0);

    // 队列清空：没有 pending/running 残留。
    assert.deepEqual(botFallbackQueueStats(), { pending: 0, running: 0 });
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3) 失败路径：5 次 busy / not_connected / TTL                        */
/* ------------------------------------------------------------------ */

/** 机器人第 1 页：只填匹配需要的字段（index/title/episode/token）。 */
function pageOf(titles: readonly string[]): BotSearchPage {
  return {
    query: 'x',
    page: 1,
    totalPages: 1,
    totalCount: titles.length,
    results: titles.map((title, index) => ({
      index: index + 1,
      title,
      episode: 1,
      year: 2026,
      region: '韩国',
      token: `nearToken${index + 1}`,
    })),
    cached: false,
    fetchedAt: nowIso(),
  };
}

test('排队结果 ambiguous：单条近失配用单数文案，多条仍是「多个」', async () => {
  // R3 之后近失配（包含成立、短边 <4）也算 `ambiguous`，可能只有一条候选；
  // 主动消息里的「多个」必须按条数收敛，否则群里看着像 bug。
  const scene = await createScene();
  try {
    const single = enqueueBotFallbackRequest({ groupOpenId: 'group-near-1', title: '黑手党' });
    assert.deepEqual(
      await processBotFallbackQueue({
        deps: { search: async () => pageOf(['黑手党时代']) },
      }),
      { processed: 1 },
    );
    assert.equal(queueRow(single.id).state, 'done');
    assert.equal(
      scene.transport.sent[0]?.text,
      '排队任务完成：《黑手党》机器人里有相近结果（黑手党时代），请回复更完整的片名。',
    );

    const plural = enqueueBotFallbackRequest({ groupOpenId: 'group-near-2', title: '黑手党' });
    assert.deepEqual(
      await processBotFallbackQueue({
        deps: { search: async () => pageOf(['黑手党时代', '黑手党家族']) },
      }),
      { processed: 1 },
    );
    assert.equal(queueRow(plural.id).state, 'done');
    assert.equal(
      scene.transport.sent[1]?.text,
      '排队任务完成：《黑手党》机器人里有多个相近结果（黑手党时代 / 黑手党家族），请回复更完整的片名。',
    );
    // 近失配零业务写入
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('5 次仍 busy → failed + 超时文案，且只发一条主动消息', async () => {
  const scene = await createScene();
  try {
    const enqueued = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: QUERY });
    let searches = 0;
    const base = Date.now();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const result = await processBotFallbackQueue({
        now: () => base + attempt * 61_000,
        deps: busyDeps(() => {
          searches += 1;
        }),
      });
      assert.deepEqual(result, { processed: 1 });
      const row = queueRow(enqueued.id);
      if (attempt < 5) {
        assert.equal(row.state, 'pending', `第 ${attempt} 次 busy 后仍应 pending`);
        assert.equal(row.attempts, attempt);
      } else {
        assert.equal(row.state, 'failed');
        assert.equal(row.attempts, 5);
        assert.equal(row.last_error, 'busy');
        const payload = JSON.parse(String(row.result_json)) as Record<string, unknown>;
        assert.equal(payload.kind, 'failed');
        assert.equal(payload.attempts, 5);
      }
    }
    assert.equal(searches, 5);
    assert.equal(scene.transport.sent.length, 1);
    assert.equal(
      scene.transport.sent[0]?.text,
      `排队超时：《${QUERY}》没能查到，请重发「想看 ${QUERY}」。`,
    );
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);
  } finally {
    await scene.close();
  }
});

test('not_connected：保持 pending、退避 60s，未到点不再取走', async () => {
  const scene = await createScene();
  try {
    const enqueued = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: QUERY });
    const now = Date.now();
    const offline: BotFallbackDeps = {
      search: async () => {
        throw new AppError(503, 'not_connected', 'Telegram 会话未就绪');
      },
    };
    const first = await processBotFallbackQueue({ now: () => now, deps: offline });
    assert.deepEqual(first, { processed: 1 });
    const row = queueRow(enqueued.id);
    assert.equal(row.state, 'pending');
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, 'not_connected');
    assert.equal(
      row.next_attempt_at,
      new Date(now + BOT_FALLBACK_QUEUE_RETRY_BACKOFF_MS).toISOString(),
    );
    assert.equal(scene.transport.sent.length, 0, 'not_connected 不打扰群');

    // 退避未到：下一次 process 取不到这一行。
    const second = await processBotFallbackQueue({ now: () => now + 1_000, deps: offline });
    assert.deepEqual(second, { processed: 0 });
  } finally {
    await scene.close();
  }
});

test('TTL 过期：清理为 expired 且不执行；未过期的行照常处理', async () => {
  const scene = await createScene();
  try {
    const expired = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: '过期的排队剧' });
    const live = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: '未过期的排队剧' });
    getDb()
      .prepare("UPDATE bot_fallback_requests SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), expired.id);

    const result = await processBotFallbackQueue({
      deps: { search: async () => EMPTY_PAGE },
    });
    assert.deepEqual(result, { processed: 1 });
    const expiredRow = queueRow(expired.id);
    assert.equal(expiredRow.state, 'expired');
    assert.equal(expiredRow.attempts, 0, '过期行不得被执行');
    const liveRow = queueRow(live.id);
    assert.equal(liveRow.state, 'done');
    assert.equal(liveRow.attempts, 1);
    assert.equal(
      scene.transport.sent.length,
      1,
      '只为未过期的那条发「没找到」文案',
    );
    assert.equal(
      scene.transport.sent[0]?.text,
      '排队任务完成：《未过期的排队剧》频道和机器人都没找到。',
    );
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3.5) 与下载互斥（CAVEAT-1）                                         */
/* ------------------------------------------------------------------ */

/**
 * 造一条最小下载任务（只填 NOT NULL 列）。队列 pump 的互斥探测只看 state：
 * queued / downloading 都必须让 pump 整轮跳过。
 */
function insertDownloadTask(idempotencyKey: string, state: string): void {
  getDb()
    .prepare(
      `INSERT INTO download_tasks (idempotency_key, target_path, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      idempotencyKey,
      `/tmp/${idempotencyKey}.mp4`,
      state,
      nowIso(),
      nowIso(),
    );
}

test('有可运行/在飞下载时 pump 整轮跳过：行保持 pending、search 零调用', async () => {
  const scene = await createScene();
  try {
    const enqueued = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: QUERY });
    insertDownloadTask('queue-probe-queued', 'queued');
    let searches = 0;
    const deps: BotFallbackDeps = {
      search: async () => {
        searches += 1;
        return EMPTY_PAGE;
      },
    };

    assert.deepEqual(await processBotFallbackQueue({ deps }), {
      processed: 0,
      skipped: 'busy_downloads',
    });
    assert.equal(searches, 0, '有下载任务时不得问机器人');
    let row = queueRow(enqueued.id);
    assert.equal(row.state, 'pending');
    assert.equal(row.attempts, 0, '跳过时任何行都不动');

    // 在飞（downloading）同样算占用。
    getDb()
      .prepare("UPDATE download_tasks SET state = 'downloading' WHERE idempotency_key = ?")
      .run('queue-probe-queued');
    assert.deepEqual(await processBotFallbackQueue({ deps }), {
      processed: 0,
      skipped: 'busy_downloads',
    });
    assert.equal(searches, 0);
    row = queueRow(enqueued.id);
    assert.equal(row.state, 'pending');
    assert.equal(row.attempts, 0);

    // 下载结束后恢复处理（不再有任务占用适配器）。
    getDb()
      .prepare("UPDATE download_tasks SET state = 'completed' WHERE idempotency_key = ?")
      .run('queue-probe-queued');
    assert.deepEqual(await processBotFallbackQueue({ deps }), { processed: 1 });
    assert.equal(searches, 1);
    assert.equal(queueRow(enqueued.id).state, 'done');
    assert.equal(
      scene.transport.sent[0]?.text,
      `排队任务完成：《${QUERY}》频道和机器人都没找到。`,
    );
  } finally {
    await scene.close();
  }
});

test('不双跑：两次 process 并发时同一行只被 claim 一次', async () => {
  const scene = await createScene();
  try {
    const enqueued = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: QUERY });
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    let searches = 0;
    const slow: BotFallbackDeps = {
      search: async () => {
        searches += 1;
        await searchGate;
        return EMPTY_PAGE;
      },
    };

    // 第一次调用先同步 claim 到 running 再等 search；第二次进来只能看到 running。
    const first = processBotFallbackQueue({ deps: slow });
    const second = processBotFallbackQueue({ deps: slow });
    assert.deepEqual(await second, { processed: 0 });
    releaseSearch();
    assert.deepEqual(await first, { processed: 1 });
    assert.equal(searches, 1, '同一行不得问两次机器人');
    assert.equal(queueRow(enqueued.id).state, 'done');
    assert.equal(queueRow(enqueued.id).attempts, 1);
    assert.equal(scene.transport.sent.length, 1);
  } finally {
    await scene.close();
  }
});

test('异常不外抛：注入时间源抛错时 process 仍 resolve，行落 failed', async () => {
  const scene = await createScene();
  try {
    const enqueued = enqueueBotFallbackRequest({ groupOpenId: GROUP, title: QUERY });
    const result = await processBotFallbackQueue({
      deps: {
        now: () => {
          throw new Error('clock boom');
        },
      },
    });
    assert.deepEqual(result, { processed: 1 });
    const row = queueRow(enqueued.id);
    assert.equal(row.state, 'failed');
    assert.match(String(row.last_error), /^threw:/);
    assert.match(String(row.last_error), /clock boom/);
    assert.equal(scene.transport.sent.length, 0, '执行器异常不向群发不完整文案');
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4) watch-plan：queued → bot_queued                                   */
/* ------------------------------------------------------------------ */

const WATCH_SETTINGS: WatchSettings = {
  qqDefaultSourceId: null,
  qqDefaultQuality: '2160p',
  schedulerIntervalSeconds: 3600,
  timezone: 'Asia/Shanghai',
};

function bindResult(overrides: Partial<BindResult> = {}): BindResult {
  return {
    status: 'no_match',
    sourceId: null,
    sourceTitle: null,
    matchedEpisodes: 0,
    matched: [],
    sizeBlocked: [],
    sizeBlockedMessages: [],
    bestQuality: null,
    qualityFallback: false,
    usedDefaultSource: false,
    candidates: [],
    inferredMediaType: null,
    movieHints: [],
    matchedMessages: [],
    matchedKeywords: [],
    search: [],
    usedFallbackScan: false,
    translation: { keywords: [], source: 'none', error: null },
    ...overrides,
  };
}

async function noMatchPlan(title: string, allowBotFallback = true) {
  const plan = await planWatch({
    title,
    allowBotFallback,
    settings: WATCH_SETTINGS,
    deps: { bind: async () => bindResult({ status: 'no_match' }) },
  });
  assert.equal(plan.kind, 'no_match');
  return plan;
}

test('plan 层 queued：命令 done、回复追加「已排队」，allowBotFallback=false 仍不询问', async () => {
  const plan = await noMatchPlan(QUERY);
  const patches: CommandOutcome[] = [];
  const calls: Array<{ title: string; groupOpenId?: string }> = [];
  const ctx: WatchExecutionContext = {
    commandId: 501,
    settings: WATCH_SETTINGS,
    groupOpenId: 'group-watch',
    answer: (outcome) => patches.push(outcome),
    deps: {
      botFallback: async (input) => {
        calls.push(input);
        return { kind: 'queued', pending: 2 };
      },
    },
  };

  const outcome = await executeWatchPlan(ctx, plan);
  assert.equal(outcome.kind, 'bot_queued');
  if (outcome.kind !== 'bot_queued') return;
  assert.equal(outcome.pending, 2);
  assert.deepEqual(outcome.reply, [
    ...plan.reply,
    `当前机器人会话正忙，《${QUERY}》已排队，等空档自动查并回复。`,
  ]);
  assert.deepEqual(patches, [{ kind: 'terminal', reason: 'handled', error: null }]);
  assert.deepEqual(calls, [{ title: QUERY, groupOpenId: 'group-watch' }]);

  // G1 闸门保持：不允许兜底的计划（选 N / 继续追）连队列都不能碰。
  const blockedPlan = await noMatchPlan(QUERY, false);
  const blockedCalls: Array<{ title: string; groupOpenId?: string }> = [];
  const blockedOutcome = await executeWatchPlan(
    {
      commandId: 502,
      settings: WATCH_SETTINGS,
      groupOpenId: 'group-watch',
      answer: () => undefined,
      deps: {
        botFallback: async (input) => {
          blockedCalls.push(input);
          return { kind: 'queued', pending: 1 };
        },
      },
    },
    blockedPlan,
  );
  assert.equal(blockedOutcome.kind, 'no_match');
  assert.equal(blockedCalls.length, 0, 'allowBotFallback=false 不得入队');
});

/* ------------------------------------------------------------------ */
/* 5) download worker：空闲驱动 + 15s 节流 + incident                  */
/* ------------------------------------------------------------------ */

function stubWorkerDeps() {
  return {
    isMaintenanceActive: () => false,
    ensureStartupReconcile: async () => undefined,
    reclaimExpiredLeases: async () => 0,
    promoteWaitingTasks: async () => ({
      network: 0,
      auth: 0,
      storage: 0,
      awaitingManual: 0,
    }),
    // 认领门禁（R3，并行切片）：这组用例只关心「claim 结束后」的空闲驱动，
    // 直接说「有活且已授权」，让 tick 走到 claim + pump。
    hasRunnable: () => true,
    readiness: async () => ({ ready: true, state: 'ready' as const, reason: null }),
    owner: () => 'test-owner',
  };
}

test('worker：claim 结束且空闲时驱动队列一次，15s 内第二次 tick 不再探', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const calls: Array<{ limit?: number }> = [];
  setDownloadWorkerDepsForTests({
    ...stubWorkerDeps(),
    now: () => new Date(nowMs),
    claimAndProcessOne: async () => null,
    processBotFallbackQueue: async (options) => {
      calls.push({ limit: options?.limit });
      return { processed: 0 };
    },
  });
  try {
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(calls.length, 1, 'claim 结束后的空闲 tick 必须驱动一次队列');
    assert.equal(calls[0]?.limit, 1);

    nowMs += 5_000;
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(calls.length, 1, '15s 内不得重复探队列');

    nowMs += 11_000; // 距上次 16s
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(calls.length, 2);
  } finally {
    resetDownloadWorkerDepsForTests();
  }
});

test('worker：没有可运行下载时（认领前空闲）也驱动队列，且不认领', async () => {
  const calls: Array<{ limit?: number }> = [];
  let claimCalls = 0;
  setDownloadWorkerDepsForTests({
    ...stubWorkerDeps(),
    hasRunnable: () => false,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    claimAndProcessOne: async () => {
      claimCalls += 1;
      return null;
    },
    processBotFallbackQueue: async (options) => {
      calls.push({ limit: options?.limit });
      return { processed: 0 };
    },
  });
  try {
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(claimCalls, 0, '空闲 tick 不得认领下载');
    assert.equal(calls.length, 1, '没有在飞下载时也必须给排队任务空档');
    assert.equal(calls[0]?.limit, 1);
  } finally {
    resetDownloadWorkerDepsForTests();
  }
});

test('worker：有可运行下载时连 pump 都不调用（worker 侧互斥探测）', async () => {
  const scene = await createScene();
  try {
    insertDownloadTask('queue-worker-probe', 'queued');
    const calls: unknown[] = [];
    setDownloadWorkerDepsForTests({
      ...stubWorkerDeps(),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      claimAndProcessOne: async () => null,
      processBotFallbackQueue: async (options) => {
        calls.push(options);
        return { processed: 0 };
      },
    });
    try {
      await downloadTick();
      await awaitDownloadWorkerIdle();
      assert.equal(calls.length, 0, '有下载任务时 worker 不得调用排队 pump');
    } finally {
      resetDownloadWorkerDepsForTests();
    }
  } finally {
    await scene.close();
  }
});

test('worker：排队 pump 抛错只记 incident，tick 不失败也不产生未处理 rejection', async () => {
  const incidents: IncidentInput[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  setDownloadWorkerDepsForTests({
    ...stubWorkerDeps(),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    claimAndProcessOne: async () => null,
    processBotFallbackQueue: async () => {
      throw new Error('queue pump boom');
    },
    reportIncident: (input) => {
      incidents.push(input);
    },
  });
  try {
    await downloadTick();
    await awaitDownloadWorkerIdle();
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.kind, 'incident.worker_tick_failed');
    assert.equal(incidents[0]?.title, '机器人排队任务异常');
    assert.deepEqual(incidents[0]?.context, {
      worker: 'download',
      source: 'bot_fallback_queue',
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    resetDownloadWorkerDepsForTests();
  }
});

/* ------------------------------------------------------------------ */
/* 7) 近失配文案：与频道侧同一条规则（ADR-0008）                        */
/* ------------------------------------------------------------------ */

test('近失配文案：规则只在 bot-fallback 里，排队侧与频道侧打印同一句', async () => {
  // The queue prefix + the shared clause.
  assert.equal(
    ambiguousText('黑手党', ['黑手党时代']),
    '排队任务完成：《黑手党》机器人里有相近结果（黑手党时代），请回复更完整的片名。',
  );
  assert.equal(
    ambiguousText('黑手党', ['黑手党时代', '黑手党家族']),
    '排队任务完成：《黑手党》机器人里有多个相近结果（黑手党时代 / 黑手党家族），请回复更完整的片名。',
  );
  assert.ok(
    ambiguousText('黑手党', ['黑手党时代']).endsWith(ambiguousHint(['黑手党时代'])),
    'the queue must reuse the shared clause verbatim',
  );
  assert.ok(
    ambiguousText('黑手党', ['黑手党时代', '黑手党家族']).endsWith(
      ambiguousHint(['黑手党时代', '黑手党家族']),
    ),
  );
  assert.equal(ambiguousHint([]), '有相近结果，请回复更完整的片名。');

  // Cross-surface: the channel ladder prints the same sentence behind its own
  // prefix, driven end to end through `executeWatchPlan` (a fresh `想看 X` plan
  // whose bot lookup answers `ambiguous`).
  const plan = await planWatch({
    title: '黑手党',
    allowBotFallback: true,
    settings: {
      qqDefaultSourceId: null,
      qqDefaultQuality: '2160p',
      schedulerIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
    },
    deps: { bind: async () => bindResult({ status: 'no_match' }) },
  });
  assert.equal(plan.kind, 'no_match');
  const patches: CommandOutcome[] = [];
  const outcome = await executeWatchPlan(
    {
      commandId: 1,
      settings: {
        qqDefaultSourceId: null,
        qqDefaultQuality: '2160p',
        schedulerIntervalSeconds: 3600,
        timezone: 'Asia/Shanghai',
      },
      answer: (outcome) => patches.push(outcome),
      deps: {
        botFallback: async () => ({ kind: 'ambiguous', titles: ['黑手党时代'] }),
      },
    },
    plan,
  );
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.ok(
    outcome.reply[outcome.reply.length - 1]?.endsWith(ambiguousHint(['黑手党时代'])),
    'the channel ladder must print the same clause',
  );
  assert.match(outcome.reply[outcome.reply.length - 1] ?? '', /^机器人里/);

  // Only the owner may spell the rule out: the closing request exists once.
  for (const file of ['watch-plan.ts', 'bot-fallback-queue.ts']) {
    const source = readFileSync(new URL(`../src/services/qq/${file}`, import.meta.url), 'utf8');
    assert.equal(
      source.includes('请回复更完整的片名'),
      false,
      `${file} must use bot-fallback.ambiguousHint instead of restating the rule`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* 6) 设置                                                             */
/* ------------------------------------------------------------------ */

test('设置：qqBotFallbackQueueEnabled 默认 true、可持久化且校验布尔', async () => {
  const scene = await createScene();
  try {
    assert.equal(getSettings().qqBotFallbackQueueEnabled, true);

    assert.throws(
      () =>
        updateSettings({
          qqBotFallbackQueueEnabled: 'yes' as unknown as boolean,
        }),
      /必须是布尔值/,
    );

    updateSettings({ qqBotFallbackQueueEnabled: false });
    assert.equal(getSettings().qqBotFallbackQueueEnabled, false);
    const stored = one<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'qqBotFallbackQueueEnabled'",
    );
    assert.equal(stored.value, '0', '关掉后必须落库（否则下一次保存会丢）');
    updateSettings({ qqBotFallbackQueueEnabled: true });
    assert.equal(getSettings().qqBotFallbackQueueEnabled, true);
  } finally {
    await scene.close();
  }
});
