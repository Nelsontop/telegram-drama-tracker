import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createDrama, saveSubscription } from '../src/services/catalog.ts';
import {
  parseQqCommand,
} from '../src/services/qq/commands.ts';
import {
  createOfficialQqTransport,
  QQ_GATEWAY_URL,
  QQ_TOKEN_URL,
  type QqFetch,
  type QqHttpResponse,
  type QqSocket,
  type QqSocketFactory,
} from '../src/services/qq/official.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFetch,
} from '../src/services/qq/llm.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  flushPendingFinalReplies,
  qqFinalReplyStats,
  resetQqWorkflowStateForTests,
  waitForGroupIdle,
} from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  createTestApp,
  seedTelegramFixtures,
  waitFor,
  type TestApp,
} from '../src/testing/harness.ts';

/**
 * Package 3 — QQ trigger reliability:
 *  - ack immediately, exactly one final active reply, idempotent + retryable;
 *  - expired msg_id still reaches the group;
 *  - gateway watchdog (connect timeout, op11 ACK, disconnect/recovered events);
 *  - 0 hits creates no drama/subscription/task;
 *  - same-group commands are serialized, different groups run in parallel;
 *  - LLM 500 / non-JSON falls back to rules with sanitized wording.
 *
 * All QQ I/O is an injected fake transport and all LLM I/O an injected fetch.
 * `globalThis.fetch` is replaced by a throwing spy: any real network call fails
 * the test instead of silently leaving the machine.
 */

/* --------------------------------------------------------------- fake QQ IO */

interface SentMessage {
  kind: 'passive' | 'active';
  groupOpenId: string;
  messageId?: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
  handlers: Set<QqMessageHandler>;
  /** Queued scripted results; when empty the call succeeds. */
  passiveResults: QqSendResult[];
  activeResults: QqSendResult[];
  emit(message: QqIncomingMessage): void;
}

function createFakeTransport(): FakeTransport {
  const handlers = new Set<QqMessageHandler>();
  const sent: SentMessage[] = [];
  const passiveResults: QqSendResult[] = [];
  const activeResults: QqSendResult[] = [];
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
    handlers,
    passiveResults,
    activeResults,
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
    async reply(target, text): Promise<QqSendResult> {
      sent.push({
        kind: 'passive',
        groupOpenId: target.groupOpenId,
        messageId: target.messageId,
        text,
      });
      return (
        passiveResults.shift() ?? {
          ok: true,
          messageId: `fake-p-${sent.length}`,
          passive: true,
        }
      );
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return (
        activeResults.shift() ?? {
          ok: true,
          messageId: `fake-a-${sent.length}`,
          passive: false,
        }
      );
    },
    emit(message: QqIncomingMessage) {
      for (const handler of handlers) handler(message);
    },
  };
}

/* ---------------------------------------------------------------- fixtures */

interface FixtureSpec {
  channelKey: string;
  title: string;
  messages: Array<{ messageKey: string; text: string; fileName: string }>;
}

function seedSpec(spec: FixtureSpec): Parameters<typeof seedTelegramFixtures>[1] {
  return {
    channels: [
      {
        channelKey: spec.channelKey,
        title: spec.title,
        username: `@${spec.channelKey}`,
        accessible: true,
      },
    ],
    messages: {
      [spec.channelKey]: spec.messages.map((message) => ({
        messageKey: message.messageKey,
        text: message.text,
        attachments: [
          { attachmentKey: `${message.messageKey}-att`, fileName: message.fileName },
        ],
      })),
    },
  };
}

function insertSource(channelKey: string, title: string): number {
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO sources (channel_key, title, username, health, last_scan_at, created_at, updated_at)
       VALUES (?, ?, NULL, 'healthy', NULL, ?, ?)`,
    )
    .run(channelKey, title, now, now);
  return Number(result.lastInsertRowid);
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function commandRow(messageId: string): Record<string, unknown> | undefined {
  return getDb()
    .prepare('SELECT * FROM qq_commands WHERE message_id = ?')
    .get(messageId) as Record<string, unknown> | undefined;
}

interface DispatchResult {
  kind: string;
  commandId: number | null;
  ignored?: string;
  state: string | null;
  replies: string[];
}

/** Drive the production entry point and wait for its per-group queue to drain. */
async function dispatchIncoming(
  message: QqIncomingMessage,
  fake: FakeTransport,
): Promise<DispatchResult> {
  const before = fake.sent.length;
  const dispatched = await enqueueIncomingMessage(message);
  const immediate = fake.sent.slice(before).map((item) => item.text);
  await drainQqQueueForTests();
  const row =
    dispatched.commandId === null
      ? null
      : (getDb()
          .prepare(
            'SELECT state, intent_kind, final_reply_text FROM qq_commands WHERE id = ?',
          )
          .get(dispatched.commandId) as
          | { state: string | null; intent_kind: string | null; final_reply_text: string | null }
          | undefined);
  const finalText = row?.final_reply_text ?? null;
  return {
    kind: row?.intent_kind ?? dispatched.kind,
    commandId: dispatched.commandId,
    ignored: dispatched.ignored,
    state: row?.state ?? null,
    replies: finalText === null || finalText === '' ? immediate : [...immediate, finalText],
  };
}

let messageCounter = 0;

function nextMessage(
  text: string,
  overrides: Partial<QqIncomingMessage> = {},
): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-main',
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `reliability-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

interface Scene {
  t: TestApp;
  fake: FakeTransport;
  sourceId: number;
  networkCalls: () => number;
  close(): Promise<void>;
}

async function createScene(spec: FixtureSpec): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    // Synthetic MP4 fixtures are a few KB; the production 500 MiB floor would
    // reject every candidate as "too small" and watch would answer no_match.
    minDownloadSizeMb: 0,
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: false,
    qqRateLimitPerUserPerMinute: 50,
    qqRateLimitPerGroupPerMinute: 100,
  });
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  await seedTelegramFixtures(t.dataDir, seedSpec(spec));
  const sourceId = insertSource(spec.channelKey, spec.title);

  // Zero real network: any fetch call during the test is a hard failure.
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error('real network access is forbidden in this test');
  }) as typeof fetch;

  return {
    t,
    fake,
    sourceId,
    networkCalls: () => calls,
    async close() {
      globalThis.fetch = originalFetch;
      await waitForGroupIdle('group-main').catch(() => undefined);
      await waitForGroupIdle('group-a').catch(() => undefined);
      await waitForGroupIdle('group-b').catch(() => undefined);
      resetQqWorkflowStateForTests();
      resetQqTransportForTests();
      resetQqLlmForTests();
      updateSettings({ qqLlmEnabled: false });
      await t.close();
    },
  };
}

const TV_FIXTURE: FixtureSpec = {
  channelKey: 'channel-a',
  title: '测试频道A',
  messages: [
    { messageKey: 'a-101', text: '测试剧 第1集 2160p', fileName: 'a-ep01.mp4' },
    { messageKey: 'a-102', text: '测试剧 第2集 2160p', fileName: 'a-ep02.mp4' },
  ],
};

const FANHUA_FIXTURE: FixtureSpec = {
  channelKey: 'channel-a',
  title: '测试频道A',
  messages: [
    { messageKey: 'fh-101', text: '繁花 第1集 1080p', fileName: 'fh-ep01.mp4' },
  ],
};

/** LLM fake: one scripted handler per call; records request start/end. */
interface LlmCall {
  body: string;
  startedAt: number;
  finishedAt: number;
}

function installLlm(
  handler: (body: string, index: number) => { status?: number; content?: string; delayMs?: number },
): { calls: LlmCall[] } {
  updateSettings({ qqLlmEnabled: true });
  saveQqLlmApiKey('sk-reliability-secret-1234');
  const calls: LlmCall[] = [];
  const fetchImpl: QqLlmFetch = async (_url, init) => {
    const startedAt = Date.now();
    const outcome = handler(init.body, calls.length);
    const delay = outcome.delayMs ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const finishedAt = Date.now();
    calls.push({ body: init.body, startedAt, finishedAt });
    const status = outcome.status ?? 200;
    if (status >= 400) return { ok: false, status, text: async () => '{}' };
    return {
      ok: true,
      status,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: outcome.content ?? '' } }] }),
    };
  };
  setQqLlmFetchForTests(fetchImpl);
  return { calls };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setEnv(name: string, value: string): () => void {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

/* =========================================================== 1) async replies */

test('P3-01: 指令立即 ack，后台完成后只收到一条主动最终回复；重复投递不重发', async () => {
  const scene = await createScene(TV_FIXTURE);
  try {
    const message = nextMessage('想看 测试剧');
    const dispatched = await enqueueIncomingMessage(message);
    assert.equal(dispatched.acked, true);
    assert.equal(dispatched.queued, true);
    // Ack exists before the background scan finishes.
    const passiveAfterAck = scene.fake.sent.filter((item) => item.kind === 'passive');
    assert.equal(passiveAfterAck.length, 1);
    assert.match(passiveAfterAck[0]?.text ?? '', /收到：想看《测试剧》/);
    assert.equal(scene.fake.sent.filter((item) => item.kind === 'active').length, 0);

    // 最终一致性预算（不是延迟断言）：定点实测 638–720ms，60s 只在极端并行负载下兜底；
    // 失败仍然意味着「后台扫描/绑定/最终回复真的没发生」。
    await waitFor(
      async () => Number(commandRow(message.messageId)?.final_reply_sent ?? 0) === 1,
      { timeoutMs: 60_000, label: 'final reply sent' },
    );
    const active = scene.fake.sent.filter((item) => item.kind === 'active');
    assert.equal(active.length, 1, 'exactly one final active reply');
    assert.match(active[0]?.text ?? '', /《测试剧》找到了/);
    assert.doesNotMatch(active[0]?.text ?? '', /收到：想看/);
    assert.equal(/https?:\/\//i.test(active[0]?.text ?? ''), false);

    const row = commandRow(message.messageId);
    assert.equal(row?.final_reply_state, 'sent');
    assert.equal(Number(row?.final_reply_attempts), 1);
    assert.equal(Number(row?.final_reply_sent), 1);
    assert.ok(row?.final_reply_text);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 2);

    // A platform redelivery of the same message_id is ignored completely.
    const sentBefore = scene.fake.sent.length;
    const duplicate = await enqueueIncomingMessage(message);
    assert.equal(duplicate.ignored, 'duplicate');
    assert.equal(duplicate.acked, false);
    await sleep(30);
    assert.equal(scene.fake.sent.length, sentBefore, 'duplicate must not send anything');
    assert.equal(scene.networkCalls(), 0, 'zero real network calls');
  } finally {
    await scene.close();
  }
});

test('P3-02: msg_id 已过期（40034005）时，最终结果仍通过主动消息送达', async () => {
  const scene = await createScene(TV_FIXTURE);
  try {
    scene.fake.passiveResults.push({
      ok: false,
      passive: true,
      error: 'QQ 被动回复窗口已过期（code 40034005）：msg_id 已过期',
      failure: {
        kind: 'passive_expired',
        message: 'QQ 被动回复窗口已过期（code 40034005）：msg_id 已过期',
        code: 40034005,
        actionable: '被动回复窗口已过期（5 分钟或已回复 5 次），请重新 @机器人 触发指令',
      },
    } as QqSendResult);
    const message = nextMessage('想看 测试剧');
    const dispatched = await enqueueIncomingMessage(message);
    assert.equal(dispatched.queued, true);
    // Ack could not use the expired msg_id; it degraded to an active message.
    assert.ok(
      scene.fake.sent.some(
        (item) => item.kind === 'active' && item.text.includes('收到：想看'),
      ),
      'expired passive ack must fall back to active',
    );

    // 最终一致性等待：msg_id 过期后靠主动消息补发落地，不是延迟断言。
    await waitFor(
      async () => Number(commandRow(message.messageId)?.final_reply_sent ?? 0) === 1,
      { timeoutMs: 30_000, label: 'expired msg_id final reply' },
    );
    const finals = scene.fake.sent.filter(
      (item) => item.kind === 'active' && item.text.includes('找到了'),
    );
    assert.equal(finals.length, 1, 'the final result must arrive exactly once');
    assert.match(finals[0]?.text ?? '', /《测试剧》找到了/);
    // The final delivery is audited as a successful active reply.
    const successfulFinal = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM qq_replies WHERE kind = 'active' AND ok = 1 AND text LIKE '%找到了%'",
      )
      .get() as { n: number };
    assert.equal(Number(successfulFinal.n), 1);
  } finally {
    await scene.close();
  }
});

/* ======================================== 2) active quota backoff + retry cap */

test('P3-03: 主动消息频控按退避补发；补发有上限并可从状态接口观测', async () => {
  const restoreBackoff = setEnv('QQ_ACTIVE_BACKOFF_MS', '40');
  const restoreRetry = setEnv('QQ_FINAL_REPLY_RETRY_MS', '0');
  const restoreFlush = setEnv('QQ_FINAL_REPLY_FLUSH_MS', '20');
  const scene = await createScene(TV_FIXTURE);
  try {
    const login = await scene.t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    scene.fake.activeResults.push({
      ok: false,
      passive: false,
      error: 'QQ 接口限频（code 40034100）：主动消息频控',
      failure: {
        kind: 'rate_limit',
        message: 'QQ 接口限频（code 40034100）：主动消息频控',
        code: 40034100,
        actionable:
          '主动消息配额或频控受限；该群暂停主动推送 30 分钟，期间可用「状态」等被动回复查询，恢复后自动继续',
        retryActiveAfterMs: 30 * 60 * 1000,
      },
    } as QqSendResult);

    const message = nextMessage('想看 测试剧');
    await enqueueIncomingMessage(message);
    // 最终一致性等待：等频控失败被记账并进入 pending 补发调度，不是延迟断言。
    await waitFor(
      async () => {
        const row = commandRow(message.messageId);
        return row?.final_reply_state === 'pending' && String(row?.final_reply_error ?? '').includes('40034100');
      },
      { timeoutMs: 30_000, label: 'active quota backoff' },
    );
    // Observable through the admin status endpoint (no message text).
    const status = await scene.t.client.get('/api/qq/status');
    const delivery = (status.body as { delivery: Record<string, unknown> }).delivery;
    assert.ok(Number(delivery.pending) >= 1);
    assert.equal('text' in delivery, false);

    await sleep(60);
    await flushPendingFinalReplies();
    // 显式 flush 后等最终回复落地；退避节奏由 QQ_ACTIVE_BACKOFF_MS=40 + sleep(60) 决定，
    // 不由这个超时决定，所以这里也是最终一致性等待。
    await waitFor(
      async () => Number(commandRow(message.messageId)?.final_reply_sent ?? 0) === 1,
      { timeoutMs: 30_000, label: 'retried final reply' },
    );
    assert.equal(commandRow(message.messageId)?.final_reply_state, 'sent');
    const successfulFinal = getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM qq_replies WHERE kind = 'active' AND ok = 1 AND text LIKE '%找到了%'",
      )
      .get() as { n: number };
    assert.equal(Number(successfulFinal.n), 1, 'exactly one successful final delivery');
    const messages = await scene.t.client.get('/api/qq/messages?limit=1');
    const listed = (messages.body as { commands: Record<string, unknown>[] }).commands[0];
    assert.equal((listed.finalReply as Record<string, unknown>).sent, true);
    assert.equal((listed.finalReply as Record<string, unknown>).state, 'sent');
  } finally {
    await scene.close();
    restoreBackoff();
    restoreRetry();
    restoreFlush();
  }
});

test('P3-04: 活跃补发达到上限后标记 failed 并记录事件，不无限重试', async () => {
  const restoreRetry = setEnv('QQ_FINAL_REPLY_RETRY_MS', '0');
  const restoreMax = setEnv('QQ_FINAL_REPLY_MAX_ATTEMPTS', '3');
  const scene = await createScene(TV_FIXTURE);
  try {
    for (let index = 0; index < 10; index += 1) {
      scene.fake.activeResults.push({
        ok: false,
        passive: false,
        error: '发送失败（模拟）',
      } as QqSendResult);
    }
    const message = nextMessage('想看 测试剧');
    await enqueueIncomingMessage(message);
    // 最终一致性等待：轮询里显式驱动 flush，等补发次数到上限并标记 failed，不是延迟断言。
    await waitFor(
      async () => {
        await flushPendingFinalReplies();
        return commandRow(message.messageId)?.final_reply_state === 'failed';
      },
      { timeoutMs: 30_000, intervalMs: 10, label: 'final reply delivery cap' },
    );
    // Flushing again must not exceed the cap.
    await flushPendingFinalReplies();
    const row = commandRow(message.messageId);
    assert.equal(Number(row?.final_reply_attempts), 3);
    assert.equal(Number(row?.final_reply_sent), 0);
    const failedEvent = getDb()
      .prepare("SELECT message, data_json FROM events WHERE message = 'qq.final_reply_failed' ORDER BY id DESC LIMIT 1")
      .get() as { message: string; data_json: string } | undefined;
    assert.ok(failedEvent, 'failed delivery must be observable as an event');
    assert.equal(JSON.parse(failedEvent.data_json).attempts, 3);
    assert.equal(qqFinalReplyStats().failed >= 1, true);
    assert.equal(qqFinalReplyStats().pending, 0);
  } finally {
    await scene.close();
    restoreRetry();
    restoreMax();
  }
});

/* ==================================================== 3) per-group serialization */

test('P3-05: 同群指令串行处理，不同群可并行', async () => {
  const scene = await createScene(TV_FIXTURE);
  try {
    const llm = installLlm(() => ({
      content: '{"intent":"help","reason":"测试"}',
      delayMs: 40,
    }));
    const a1 = nextMessage('甲一', { groupOpenId: 'group-a', messageId: 'serial-a1' });
    const a2 = nextMessage('甲二', { groupOpenId: 'group-a', messageId: 'serial-a2' });
    const a3 = nextMessage('甲三', { groupOpenId: 'group-a', messageId: 'serial-a3' });
    const b1 = nextMessage('乙一', { groupOpenId: 'group-b', messageId: 'serial-b1' });
    await Promise.all([
      enqueueIncomingMessage(a1),
      enqueueIncomingMessage(a2),
      enqueueIncomingMessage(a3),
      enqueueIncomingMessage(b1),
    ]);
    await Promise.all([
      waitForGroupIdle('group-a'),
      waitForGroupIdle('group-b'),
    ]);
    // 最终一致性等待：等 4 条最终回复全部落地；同群串行/跨群并行由下面的
    // startedAt/finishedAt 断言证明，不由这个超时决定。
    await waitFor(
      async () =>
        ['serial-a1', 'serial-a2', 'serial-a3', 'serial-b1'].every(
          (id) => Number(commandRow(id)?.final_reply_sent ?? 0) === 1,
        ),
      { timeoutMs: 30_000, label: 'all final replies' },
    );

    const callFor = (text: string): LlmCall => {
      const call = llm.calls.find((item) => item.body.includes(`群消息：${text}`));
      assert.ok(call, `missing LLM call for ${text}`);
      return call;
    };
    const groups = [['甲一', '甲二', '甲三'], ['乙一']] as const;
    const [first, second, third] = groups[0].map(callFor);
    assert.ok(second.startedAt >= first.finishedAt, 'group A command 2 must wait for command 1');
    assert.ok(third.startedAt >= second.finishedAt, 'group A command 3 must wait for command 2');
    const other = callFor('乙一');
    const overlaps =
      other.startedAt < first.finishedAt ||
      other.startedAt < second.finishedAt ||
      other.startedAt < third.finishedAt;
    assert.equal(overlaps, true, 'a different group must run in parallel');
    assert.equal(
      ['serial-a1', 'serial-a2', 'serial-a3'].filter(
        (id) => Number(commandRow(id)?.final_reply_sent ?? 0) === 1,
      ).length,
      3,
    );
  } finally {
    await scene.close();
  }
});

/* ===================================================== 4) zero hits (ADR 0004) */

test('P3-06: 0 命中不建剧/订阅/任务；已有剧再次 watch 行为不回归', async () => {
  const scene = await createScene(TV_FIXTURE);
  try {
    const before = {
      dramas: count('SELECT COUNT(*) AS n FROM dramas'),
      subscriptions: count('SELECT COUNT(*) AS n FROM subscriptions'),
      tasks: count('SELECT COUNT(*) AS n FROM download_tasks'),
    };
    const missing = await dispatchIncoming(nextMessage('想看 不存在的剧'), scene.fake);
    assert.equal(missing.state, 'no_match', JSON.stringify(missing));
    assert.match(missing.replies.join('\n'), /没找到《不存在的剧》/);
    assert.deepEqual(
      {
        dramas: count('SELECT COUNT(*) AS n FROM dramas'),
        subscriptions: count('SELECT COUNT(*) AS n FROM subscriptions'),
        tasks: count('SELECT COUNT(*) AS n FROM download_tasks'),
      },
      before,
      '0 hits must not touch dramas/subscriptions/download_tasks',
    );

    // Async production path has the same zero-side-effect guarantee.
    const asyncMissing = nextMessage('想看 也不存在的剧');
    await enqueueIncomingMessage(asyncMissing);
    // 最终一致性等待：等零命中最终回复落地，不是延迟断言。
    await waitFor(
      async () => Number(commandRow(asyncMissing.messageId)?.final_reply_sent ?? 0) === 1,
      { timeoutMs: 30_000, label: 'zero-hit final reply' },
    );
    assert.match(
      String(commandRow(asyncMissing.messageId)?.final_reply_text ?? ''),
      /没找到《也不存在的剧》/,
    );
    assert.deepEqual(
      {
        dramas: count('SELECT COUNT(*) AS n FROM dramas'),
        subscriptions: count('SELECT COUNT(*) AS n FROM subscriptions'),
        tasks: count('SELECT COUNT(*) AS n FROM download_tasks'),
      },
      before,
    );

    // Existing drama + subscription still scans and reports status.
    const drama = createDrama({
      title: '测试剧',
      aliases: [],
      year: null,
      totalEpisodes: null,
      status: 'watching',
      posterUrl: null,
      notes: '既有剧',
    });
    saveSubscription(drama.id, {
      sourceId: scene.sourceId,
      include: ['测试剧'],
      exclude: [],
      qualityPref: '2160p',
      startEpisode: 1,
      scheduleIntervalSeconds: 3600,
      timezone: 'Asia/Shanghai',
      enabled: true,
    });
    const existing = await dispatchIncoming(nextMessage('想看 测试剧'), scene.fake);
    assert.equal(existing.state, 'done', JSON.stringify(existing));
    assert.match(existing.replies.join('\n'), /《测试剧》找到了|正在下载|已经/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1);
    assert.equal(
      Number(getDb().prepare('SELECT enabled FROM subscriptions WHERE drama_id = ?').get(drama.id)?.enabled),
      1,
    );
  } finally {
    await scene.close();
  }
});

/* ================================================= 5) gateway watchdog (WS) */

class FakeSocket implements QqSocket {
  readonly sent: string[] = [];
  closed = false;
  private listeners = new Map<string, ((event: unknown) => void)[]>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatch('close', {});
  }

  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  push(payload: Record<string, unknown>): void {
    this.dispatch('message', { data: JSON.stringify(payload) });
  }

  payloads(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function okJson(payload: unknown): QqHttpResponse {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  };
}

interface GatewayEvents {
  level: 'info' | 'warn' | 'error';
  message: string;
  data?: unknown;
}

interface PersistedGatewayEvent {
  type: string;
  state: string;
  disconnectedMs: number;
}

function createGatewayRig(options: {
  heartbeatIntervalMs: number;
  heartbeatAckTimeoutMs: number;
  connectTimeoutMs: number;
  disconnectAlertMs: number;
  autoReconnect: boolean;
}): {
  transport: ReturnType<typeof createOfficialQqTransport>;
  sockets: FakeSocket[];
  events: GatewayEvents[];
  persisted: PersistedGatewayEvent[];
} {
  const sockets: FakeSocket[] = [];
  const events: GatewayEvents[] = [];
  const persisted: PersistedGatewayEvent[] = [];
  const fetchImpl: QqFetch = async (url) => {
    if (url === QQ_TOKEN_URL) {
      return okJson({ access_token: 'access-test', expires_in: 7200 });
    }
    if (url === QQ_GATEWAY_URL) {
      return okJson({ url: 'wss://api.bot.qq.com/websocket' });
    }
    return okJson({ id: 'sent' });
  };
  const socketFactory: QqSocketFactory = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
  const transport = createOfficialQqTransport({
    appId: '102030405',
    appSecret: 'secret-value',
    fetchImpl,
    socketFactory,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatAckTimeoutMs: options.heartbeatAckTimeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
    disconnectAlertMs: options.disconnectAlertMs,
    reconnectBaseDelayMs: 10,
    autoReconnect: options.autoReconnect,
    logger: {
      info: (message, data) => events.push({ level: 'info', message, data }),
      warn: (message, data) => events.push({ level: 'warn', message, data }),
      error: (message, data) => events.push({ level: 'error', message, data }),
    },
    onGatewayEvent: (event) => persisted.push(event),
  });
  return { transport, sockets, events, persisted };
}

async function connectRig(
  transport: ReturnType<typeof createOfficialQqTransport>,
  socket: FakeSocket,
  readyType: 'READY' | 'RESUMED' = 'READY',
): Promise<void> {
  socket.push({ op: 10, d: { heartbeat_interval: 20 } });
  await waitFor(async () => socket.payloads().some((payload) => payload.op === 2 || payload.op === 6), {
    timeoutMs: 2000,
    label: 'identify/resume',
  });
  socket.push({ op: 0, s: 1, t: readyType, d: { session_id: 'sess-1', shard: [0, 1] } });
  await waitFor(async () => transport.status().state === 'connected', {
    timeoutMs: 2000,
    label: 'gateway connected',
  });
}

test('P3-07: 半开连接（心跳无 op11 ACK）被识别、重连，并产出断连/恢复事件', async () => {
  const rig = createGatewayRig({
    heartbeatIntervalMs: 20,
    heartbeatAckTimeoutMs: 25,
    connectTimeoutMs: 1000,
    disconnectAlertMs: 40,
    autoReconnect: true,
  });
  try {
    await rig.transport.start();
    const first = rig.sockets[0];
    assert.ok(first);
    await connectRig(rig.transport, first);

    // Deliberately never send op 11: the watchdog must force a reconnect.
    await waitFor(async () => rig.sockets.length >= 2, {
      timeoutMs: 3000,
      label: 'half-open reconnect',
    });
    await waitFor(
      async () => rig.events.some((event) => event.message === 'qq.gateway_disconnected'),
      { timeoutMs: 3000, label: 'disconnected event' },
    );
    const disconnected = rig.events.find(
      (event) => event.message === 'qq.gateway_disconnected',
    );
    const disconnectedData = disconnected?.data as Record<string, unknown>;
    assert.equal(disconnectedData.type, 'qq.gateway_disconnected');
    assert.equal(disconnectedData.state, 'disconnected');
    assert.equal(typeof disconnectedData.disconnectedMs, 'number');
    assert.deepEqual(Object.keys(disconnectedData).sort(), [
      'disconnectedMs',
      'state',
      'type',
    ]);
    assert.equal(JSON.stringify(disconnected).includes('QQ 消息'), false);
    // The callback is what runtime.ts turns into an `events` row (package 2).
    assert.equal(rig.persisted[0]?.type, 'qq.gateway_disconnected');
    assert.deepEqual(Object.keys(rig.persisted[0] ?? {}).sort(), [
      'disconnectedMs',
      'state',
      'type',
    ]);

    // Resume on the fresh socket → recovered event with the outage duration.
    const second = rig.sockets[1];
    assert.ok(second);
    await connectRig(rig.transport, second, 'RESUMED');
    await waitFor(
      async () => rig.events.some((event) => event.message === 'qq.gateway_recovered'),
      { timeoutMs: 3000, label: 'recovered event' },
    );
    const recovered = rig.events.find((event) => event.message === 'qq.gateway_recovered');
    const recoveredData = recovered?.data as Record<string, unknown>;
    assert.equal(recoveredData.type, 'qq.gateway_recovered');
    assert.equal(recoveredData.state, 'connected');
    assert.equal(typeof recoveredData.disconnectedMs, 'number');
    assert.equal(rig.persisted[1]?.type, 'qq.gateway_recovered');
    assert.deepEqual(Object.keys(rig.persisted[1] ?? {}).sort(), [
      'disconnectedMs',
      'state',
      'type',
    ]);
    assert.equal(rig.transport.status().state, 'connected');
  } finally {
    await rig.transport.stop();
  }
});

test('P3-08: 建连超时不会永久停在 connecting', async () => {
  const rig = createGatewayRig({
    heartbeatIntervalMs: 20,
    heartbeatAckTimeoutMs: 25,
    connectTimeoutMs: 30,
    disconnectAlertMs: 10_000,
    autoReconnect: false,
  });
  try {
    await rig.transport.start();
    await waitFor(async () => rig.transport.status().state === 'error', {
      timeoutMs: 2000,
      label: 'connect timeout → error',
    });
    assert.match(rig.transport.status().lastError ?? '', /建连超时/);
    assert.ok(rig.events.some((event) => event.message === 'QQ WebSocket 建连超时'));
  } finally {
    await rig.transport.stop();
  }
});

/* ================================================= 6) LLM fallback + prefixes */

test('P3-09: 常用指令前缀覆盖「我想看」「帮我追」', () => {
  for (const text of ['我想看繁花', '帮我追一下繁花', '帮我追 繁花', '我要追繁花', '帮我订阅 繁花']) {
    const parsed = parseQqCommand(text);
    assert.equal(parsed.kind, 'watch', text);
    assert.equal(parsed.dramaTitle, '繁花', text);
  }
});

test('P3-10: LLM 500 / 非 JSON → 规则回退，回复不含技术术语、状态码或密钥', async () => {
  const scene = await createScene(FANHUA_FIXTURE);
  try {
    // HTTP 500: rules still parse「帮我追一下繁花」and the fixture has resources.
    installLlm(() => ({ status: 500 }));
    const watch = await dispatchIncoming(nextMessage('帮我追一下繁花'), scene.fake);
    assert.equal(watch.kind, 'watch');
    assert.equal(watch.state, 'done', JSON.stringify(watch));
    const watchText = watch.replies.join('\n');
    assert.match(watchText, /繁花/);
    assert.match(watchText, /找到了/);
    assert.doesNotMatch(watchText, /HTTP|500|error|Bearer|sk-/i);
    assert.equal(watchText.includes('sk-reliability-secret-1234'), false);
    assert.equal(/https?:\/\//i.test(watchText), false);

    // Non-JSON output: retried once, then the deterministic fallback wording.
    installLlm(() => ({ content: 'RAW-MODEL-MARKER not json at all' }));
    const unknown = await dispatchIncoming(nextMessage('随便说点什么'), scene.fake);
    const unknownText = unknown.replies.join('\n');
    assert.match(unknownText, /没听清楚|没听清/);
    assert.doesNotMatch(unknownText, /RAW-MODEL-MARKER|json|HTTP|sk-/i);
    assert.equal(unknownText.includes('sk-reliability-secret-1234'), false);
    assert.equal(/https?:\/\//i.test(unknownText), false);
  } finally {
    await scene.close();
  }
});
