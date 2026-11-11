/**
 * Slice arch2-08 — typed LLM transport + typed failures.
 *
 * `services/qq/llm.ts` had four copies of the chat-completions request path.
 * This file pins the single transport (`requestQqChatCompletion`), the typed
 * failure vocabulary (`QqLlmFailureCode`), and the 1:1 mapping back to the
 * Chinese sentences fixed by docs/implementation/qq-llm-intent.md §2.4 — the
 * same strings that end up in `qq_commands.intent_error` and in user replies.
 *
 * No network access: the fake fetch is injected via `setQqLlmFetchForTests`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import { QQ_HELP_TEXT } from '../src/services/qq/commands.ts';
import {
  analyzeQqText,
  composeQqChatReply,
  composeQqUserReply,
  parseQqLlmFailureMessage,
  qqLlmFailureMessage,
  requestQqChatCompletion,
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFailure,
  type QqLlmFetch,
  type QqReplyFacts,
} from '../src/services/qq/llm.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
} from '../src/services/qq/workflow.ts';

for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

const LLM_KEY = 'sk-typed-failure-secret-7c6b5a';
const LLM_GROUP = 'group-typed';
const DEV_GROUP = 'group-dev-typed';
const OWNER = 'owner-typed';

/* ------------------------------------------------------------- fake QQ transport */

interface FakeTransport extends QqTransport {
  sent: string[];
  handlers: Set<QqMessageHandler>;
}

function createFakeTransport(): FakeTransport {
  const handlers = new Set<QqMessageHandler>();
  const sent: string[] = [];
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
    async reply(_target, text): Promise<QqSendResult> {
      sent.push(text);
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push(text);
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

/* --------------------------------------------------------------------- fake LLM */

type LlmScript =
  | { kind: 'content'; content: string }
  | { kind: 'http'; status: number }
  /** 200 with a raw body that is not a chat-completions envelope. */
  | { kind: 'body'; raw: string }
  /** 200 whose `text()` throws (response body read failure). */
  | { kind: 'read_error' }
  | { kind: 'throw'; message: string }
  | { kind: 'timeout' };

interface LlmCall {
  url: string;
  headers: Record<string, string>;
  payload: { max_tokens?: number; temperature?: number; messages?: unknown[] };
}

interface FakeLlm {
  calls: LlmCall[];
  push(script: LlmScript): void;
  reset(): void;
  fetchImpl: QqLlmFetch;
}

function createFakeLlm(): FakeLlm {
  const calls: LlmCall[] = [];
  const scripts: LlmScript[] = [];
  const fetchImpl: QqLlmFetch = async (url, init) => {
    let payload: LlmCall['payload'] = {};
    try {
      payload = JSON.parse(init.body) as LlmCall['payload'];
    } catch {
      payload = {};
    }
    calls.push({ url, headers: { ...init.headers }, payload });
    const script: LlmScript = scripts.shift() ?? { kind: 'http', status: 500 };
    switch (script.kind) {
      case 'timeout':
        return new Promise<never>((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new Error('The operation was aborted')),
          );
        });
      case 'http':
        return { ok: false, status: script.status, text: async () => '{"error":"upstream"}' };
      case 'body':
        return { ok: true, status: 200, text: async () => script.raw };
      case 'read_error':
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new Error('socket hang up while reading body');
          },
        };
      case 'throw':
        return Promise.reject(new Error(script.message));
      case 'content':
      default:
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: script.content } }] }),
        };
    }
  };
  return {
    calls,
    push: (script: LlmScript) => scripts.push(script),
    reset: () => {
      calls.length = 0;
      scripts.length = 0;
    },
    fetchImpl,
  };
}

/* ------------------------------------------------------------------------ scene */

interface DispatchResult {
  kind: string;
  commandId: number | null;
  ignored?: string;
  state: string | null;
  replies: string[];
}

interface Scene {
  t: Awaited<ReturnType<typeof createTestApp>>;
  fake: FakeTransport;
  llm: FakeLlm;
  dispatch(text: string, overrides?: Partial<QqIncomingMessage>): Promise<DispatchResult>;
  close(): Promise<void>;
}

interface SceneOptions {
  llmEnabled?: boolean;
  key?: boolean;
  timeoutMs?: number;
  devEnabled?: boolean;
}

function nextMessage(text: string, overrides: Partial<QqIncomingMessage> = {}): QqIncomingMessage {
  return {
    provider: 'official',
    groupOpenId: LLM_GROUP,
    memberOpenId: 'member-typed',
    memberRole: 'member',
    messageId: `typed-${Math.random().toString(36).slice(2, 10)}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

let devMessageCounter = 0;

async function createScene(options: SceneOptions = {}): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqRateLimitPerUserPerMinute: 100,
    qqRateLimitPerGroupPerMinute: 100,
    qqDevEnabled: options.devEnabled === true,
    qqDevGroupAllowlist: [DEV_GROUP],
    qqDevOwnerOpenIds: [OWNER],
    qqDevDailyLimit: 100,
    qqDevHourlyPerGroup: 100,
    qqLlmEnabled: options.llmEnabled === true,
    qqLlmBaseUrl: 'https://api.deepseek.com/v1',
    qqLlmModel: 'deepseek-chat',
    qqLlmTimeoutMs: options.timeoutMs ?? 5000,
  });
  if (options.key !== false) saveQqLlmApiKey(LLM_KEY);
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  const llm = createFakeLlm();
  setQqLlmFetchForTests(llm.fetchImpl);
  return {
    t,
    fake,
    llm,
    dispatch: async (text, overrides = {}) => {
      const message = nextMessage(text, { groupOpenId: LLM_GROUP, ...overrides });
      const before = fake.sent.length;
      const dispatched = await enqueueIncomingMessage(message);
      const immediate = fake.sent.slice(before);
      await drainQqQueueForTests();
      const row =
        dispatched.commandId === null
          ? null
          : get<{ state: string | null; intent_kind: string | null; final_reply_text: string | null }>(
              'SELECT state, intent_kind, final_reply_text FROM qq_commands WHERE id = ?',
              dispatched.commandId,
            );
      const finalText = row?.final_reply_text ?? null;
      return {
        kind: row?.intent_kind ?? dispatched.kind,
        commandId: dispatched.commandId,
        ignored: dispatched.ignored,
        state: row?.state ?? null,
        replies: finalText === null || finalText === '' ? immediate : [...immediate, finalText],
      };
    },
    async close() {
      resetQqWorkflowStateForTests();
      resetQqLlmForTests();
      resetQqTransportForTests();
      await t.close();
    },
  };
}

function latestIntentError(): string | null {
  const row = get<{ intent_error: string | null }>(
    'SELECT intent_error FROM qq_commands ORDER BY id DESC LIMIT 1',
  );
  assert.ok(row, 'a qq_commands row must exist');
  return row.intent_error;
}

/* =============================== 1. 码 → 旧文案：1:1 且可逆 =============================== */

test('QqLlmFailureCode → 旧中文串（含 intent_error 持久化形式），且可反解', () => {
  const table: Array<{ failure: QqLlmFailure; message: string; decoded?: QqLlmFailure }> = [
    { failure: { code: 'disabled' }, message: 'LLM 未启用' },
    { failure: { code: 'no_key' }, message: '未配置 API Key' },
    { failure: { code: 'http', status: 401 }, message: 'HTTP 401' },
    { failure: { code: 'http', status: 429 }, message: 'HTTP 429' },
    { failure: { code: 'http', status: 503 }, message: 'HTTP 503' },
    { failure: { code: 'http' }, message: '请求失败' },
    { failure: { code: 'timeout' }, message: '请求超时' },
    { failure: { code: 'network' }, message: '网络请求失败' },
    { failure: { code: 'network', detail: 'read' }, message: '响应读取失败' },
    // The old implementation did not distinguish "not JSON" from "no content":
    // both codes render the same sentence, so only that sentence inverts 1:1.
    { failure: { code: 'bad_body' }, message: '响应缺少内容', decoded: { code: 'bad_body' } },
    { failure: { code: 'no_content' }, message: '响应缺少内容', decoded: { code: 'bad_body' } },
  ];
  for (const item of table) {
    assert.equal(qqLlmFailureMessage(item.failure), item.message, item.failure.code);
    // The persisted `intent_error` string must decode back to the same code.
    const decoded = parseQqLlmFailureMessage(item.message);
    const expected = item.decoded ?? item.failure;
    assert.ok(decoded, `「${item.message}」必须能反解`);
    assert.equal(decoded.code, expected.code, item.message);
    assert.equal(decoded.status, expected.status, item.message);
    assert.equal(decoded.detail, expected.detail, item.message);
  }
  assert.equal(
    qqLlmFailureMessage({ code: 'bad_body' }),
    qqLlmFailureMessage({ code: 'no_content' }),
    '两个 body 码共享旧文案（旧实现不区分）',
  );
  // Non-transport strings (parse/validation failures) stay outside the vocabulary.
  assert.equal(parseQqLlmFailureMessage('输出不是合法意图'), null);
  assert.equal(parseQqLlmFailureMessage('回复不合规'), null);
  assert.equal(parseQqLlmFailureMessage(''), null);
  assert.equal(parseQqLlmFailureMessage(null), null);
});

/* =============================== 2. 单一 transport 的类型化失败 =============================== */

test('transport：非 2xx / 超时 / 空 body / 非法 JSON / 缺 content / 读 body 失败 / 抛错 / 未启用 / 无 key', async () => {
  const scene = await createScene({ llmEnabled: true, timeoutMs: 1000 });
  try {
    // 非 2xx → http + status（旧文案 `HTTP <status>`）。
    scene.llm.push({ kind: 'http', status: 503 });
    const http = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(http.ok, false);
    assert.equal(http.ok === false && http.code, 'http');
    assert.equal(http.ok === false && http.status, 503);
    assert.equal(http.ok === false ? qqLlmFailureMessage(http) : '', 'HTTP 503');

    // 空 body（200 但响应体为空）→ bad_body。
    scene.llm.push({ kind: 'body', raw: '' });
    const empty = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(empty.ok === false && empty.code, 'bad_body');
    assert.equal(empty.ok === false ? qqLlmFailureMessage(empty) : '', '响应缺少内容');

    // 非法 JSON → bad_body。
    scene.llm.push({ kind: 'body', raw: '抱歉，这不是 JSON' });
    const invalid = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(invalid.ok === false && invalid.code, 'bad_body');

    // 合法 JSON 但没有 choices[0].message.content → no_content。
    scene.llm.push({ kind: 'body', raw: '{"choices":[]}' });
    const missing = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(missing.ok === false && missing.code, 'no_content');
    assert.equal(missing.ok === false ? qqLlmFailureMessage(missing) : '', '响应缺少内容');

    // 响应体读取失败 → network(detail=read)，旧文案 `响应读取失败`。
    scene.llm.push({ kind: 'read_error' });
    const readFailed = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(readFailed.ok === false && readFailed.code, 'network');
    assert.equal(readFailed.ok === false && readFailed.detail, 'read');
    assert.equal(readFailed.ok === false ? qqLlmFailureMessage(readFailed) : '', '响应读取失败');

    // fetch 直接抛错 → network。
    scene.llm.push({ kind: 'throw', message: 'boom' });
    const thrown = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(thrown.ok === false && thrown.code, 'network');
    assert.equal(thrown.ok === false ? qqLlmFailureMessage(thrown) : '', '网络请求失败');

    // 超时 → timeout，旧文案 `请求超时`。
    const startedAt = Date.now();
    scene.llm.push({ kind: 'timeout' });
    const timedOut = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(timedOut.ok === false && timedOut.code, 'timeout');
    assert.equal(timedOut.ok === false ? qqLlmFailureMessage(timedOut) : '', '请求超时');
    assert.ok(Date.now() - startedAt >= 900, '必须真的等满配置的超时时间');

    // 成功：content 原样返回，model 来自配置。
    scene.llm.push({ kind: 'content', content: '你好' });
    const ok = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(ok.ok, true);
    assert.equal(ok.ok === true && ok.content, '你好');
    assert.equal(ok.ok === true && ok.model, 'deepseek-chat');
  } finally {
    await scene.close();
  }

  // 未启用 / 无 key：不发起任何请求。
  const disabled = await createScene({ llmEnabled: false, key: true });
  try {
    const result = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(result.ok === false && result.code, 'disabled');
    assert.equal(result.ok === false ? qqLlmFailureMessage(result) : '', 'LLM 未启用');
    assert.equal(disabled.llm.calls.length, 0);
  } finally {
    await disabled.close();
  }

  const noKey = await createScene({ llmEnabled: true, key: false });
  try {
    const result = await requestQqChatCompletion({ system: 's', user: 'u' });
    assert.equal(result.ok === false && result.code, 'no_key');
    assert.equal(result.ok === false ? qqLlmFailureMessage(result) : '', '未配置 API Key');
  } finally {
    await noKey.close();
  }
});

/* =============================== 3. 重试决策不变 =============================== */

test('analyzeQqText：输出不可用仍重试 1 次；HTTP/超时不重试（与旧实现一致）', async () => {
  const scene = await createScene({ llmEnabled: true, timeoutMs: 1000 });
  try {
    // 两次响应体都不是信封 → bad_body 可重试 → 共 2 次调用，error 仍是旧文案。
    scene.llm.reset();
    scene.llm.push({ kind: 'body', raw: '不是 JSON' });
    scene.llm.push({ kind: 'body', raw: '还是不是 JSON' });
    const retried = await analyzeQqText({ text: '随便说点什么', groupOpenId: LLM_GROUP });
    assert.equal(retried.source, 'fallback');
    assert.equal(retried.error, '响应缺少内容');
    assert.equal(scene.llm.calls.length, 2, '输出不可用必须且只能重试一次');

    // HTTP 500 → 单条失败路径，不重试。
    scene.llm.reset();
    scene.llm.push({ kind: 'http', status: 500 });
    const http = await analyzeQqText({ text: '随便说点什么', groupOpenId: LLM_GROUP });
    assert.equal(http.source, 'fallback');
    assert.equal(http.error, 'HTTP 500');
    assert.equal(scene.llm.calls.length, 1, 'HTTP 失败不得重试');

    // 超时 → 不重试。
    scene.llm.reset();
    scene.llm.push({ kind: 'timeout' });
    const timedOut = await analyzeQqText({ text: '随便说点什么', groupOpenId: LLM_GROUP });
    assert.equal(timedOut.error, '请求超时');
    assert.equal(scene.llm.calls.length, 1, '超时不得重试');
  } finally {
    await scene.close();
  }
});

/* =============================== 4. composer 走同一条 transport =============================== */

const REPLY_FACTS: QqReplyFacts = {
  title: '测试剧',
  mediaType: 'tv',
  archivedCount: 2,
  totalKnown: true,
  missingTotal: 0,
  quality: '2160p',
  latestTask: null,
  actionTaken: 'already_done',
};

test('两个 composer 都只有一条共享 transport 路径（每次调用恰好 1 次 fetch）', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    // 1) 用户事实回复：成功路径。
    scene.llm.reset();
    scene.llm.push({ kind: 'content', content: '《测试剧》已经全部入库了，不用再下啦。' });
    const userReply = await composeQqUserReply({
      text: '想看 测试剧',
      groupOpenId: LLM_GROUP,
      facts: REPLY_FACTS,
    });
    assert.equal(userReply.source, 'llm', JSON.stringify(userReply));
    assert.equal(scene.llm.calls.length, 1);
    const userCall = scene.llm.calls[0];
    assert.ok(userCall, 'composer 必须走注入的 fetch');
    assert.match(userCall.url, /\/chat\/completions$/);
    assert.equal(userCall.headers.Authorization, `Bearer ${LLM_KEY}`);
    assert.equal(userCall.headers['User-Agent'], 'drama-tracker-qq-bot/1.0');
    assert.equal(userCall.payload.messages?.length, 2, 'system + user 一条 transport 组装');

    // 2) 基础回复：空 body（200 + 空响应体）→ 模板 + 旧文案 `响应缺少内容`。
    scene.llm.reset();
    scene.llm.push({ kind: 'body', raw: '' });
    const chatReply = await composeQqChatReply({
      text: '帮助',
      groupOpenId: LLM_GROUP,
      intent: 'help',
      fallbackText: QQ_HELP_TEXT,
    });
    assert.equal(chatReply.source, 'template');
    assert.equal(chatReply.text, QQ_HELP_TEXT);
    assert.equal(chatReply.error, '响应缺少内容');
    assert.equal(scene.llm.calls.length, 1, '空 body 只请求一次，不重试');

    // 3) 同一条路径拿不到 HTTP 状态时仍是旧文案 `请求失败`。
    scene.llm.reset();
    scene.llm.push({ kind: 'http', status: 0 });
    const failed = await composeQqUserReply({
      text: '想看 测试剧',
      groupOpenId: LLM_GROUP,
      facts: REPLY_FACTS,
    });
    assert.equal(failed.source, 'template');
    assert.equal(failed.error, '请求失败');
    assert.equal(scene.llm.calls.length, 1);
  } finally {
    await scene.close();
  }
});

/* =============================== 5. 消费方按 code 分支，文案逐字不变 =============================== */

test('workflow 兜底原因与 dev intake 失败回复：按 code 分支，用户文案与旧版逐字一致', async () => {
  const scene = await createScene({ llmEnabled: true, timeoutMs: 1000, devEnabled: true });
  try {
    const expectations: Array<{ script: LlmScript; second?: LlmScript; reply: RegExp; error: string }> = [
      {
        script: { kind: 'http', status: 401 },
        reply: /^AI 助手的登录凭据失效了，请在网页设置里重新填写 API Key。/,
        error: 'HTTP 401',
      },
      {
        script: { kind: 'http', status: 429 },
        reply: /^AI 助手太忙了，请稍后再试。/,
        error: 'HTTP 429',
      },
      {
        script: { kind: 'http', status: 503 },
        reply: /^AI 助手暂时连不上，请稍后再试。/,
        error: 'HTTP 503',
      },
      {
        script: { kind: 'http', status: 400 },
        reply: /^我刚才没听清楚，请换一种说法或再发一次试试。/,
        error: 'HTTP 400',
      },
      {
        script: { kind: 'body', raw: '' },
        // bad_body 可重试：第二次也必须不可用，最终 error 是旧文案。
        reply: /^AI 助手暂时连不上，请稍后再试。/,
        error: '响应缺少内容',
        second: { kind: 'body', raw: '' },
      },
      {
        script: { kind: 'timeout' },
        reply: /^刚才联网分析超时了，请再发一次试试。/,
        error: '请求超时',
      },
    ];
    for (const item of expectations) {
      scene.llm.push(item.script);
      if (item.second) scene.llm.push(item.second);
      const result = await scene.dispatch('随便说点什么');
      const text = result.replies.join('\n');
      assert.match(text, item.reply, item.error);
      assert.match(text, /可以发：想看 <剧名> \/ 状态 \[剧名\] \/ 选 N \/ 帮助。/, item.error);
      assert.equal(latestIntentError(), item.error, '持久化的 intent_error 必须逐字不变');
    }

    // dev intake：HTTP 失败文案依赖状态码，仍是「LLM 接口返回 500」。
    scene.llm.push({ kind: 'http', status: 500 });
    const dev = await scene.dispatch('/dev 加导出按钮', {
      groupOpenId: DEV_GROUP,
      memberOpenId: OWNER,
      memberRole: 'owner',
      messageId: `typed-dev-${(devMessageCounter += 1)}`,
    });
    assert.match(dev.replies.join('\n'), /LLM 接口返回 500/);

    // dev intake：超时文案。
    scene.llm.push({ kind: 'timeout' });
    const devTimeout = await scene.dispatch('/dev 再加个筛选', {
      groupOpenId: DEV_GROUP,
      memberOpenId: OWNER,
      memberRole: 'owner',
      messageId: `typed-dev-${(devMessageCounter += 1)}`,
    });
    assert.match(devTimeout.replies.join('\n'), /LLM 请求超时，请重试或调大超时时间后重试。/);
  } finally {
    await scene.close();
  }
});
