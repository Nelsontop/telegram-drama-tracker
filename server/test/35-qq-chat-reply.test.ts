/**
 * QQ base-reply wording (help / unknown / unsupported / reject / status).
 *
 * The LLM may only rephrase the deterministic fallback; it can never execute an
 * action or invent facts. Every case runs against a real Fastify app + SQLite
 * with a fake LLM fetch — no network access.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import { QQ_HELP_TEXT } from '../src/services/qq/commands.ts';
import {
  clearQqLlmApiKey,
  composeQqChatReply,
  QQ_CHAT_SYSTEM_PROMPT,
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  validateQqChatReply,
  type ComposeQqChatReplyInput,
  type QqChatIntent,
  type QqLlmFetch,
  type QqStatusFacts,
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
import { drainQqQueueForTests, enqueueIncomingMessage } from '../src/services/qq/workflow.ts';

/* ------------------------------------------------------------------ env guard */

for (const key of [
  'QQ_LLM_ENABLED',
  'QQ_LLM_BASE_URL',
  'QQ_LLM_MODEL',
  'QQ_LLM_TIMEOUT_MS',
  'QQ_LLM_API_KEY',
]) {
  delete process.env[key];
}

const LLM_KEY = 'sk-chat-test-secret-4a3b2c1d';
const BASE_URL = 'https://api.deepseek.com/v1';

/* ------------------------------------------------------------------ fake LLM */

type LlmScript =
  | { kind: 'raw'; content: string }
  | { kind: 'intent'; intent: Record<string, unknown> }
  | { kind: 'http'; status: number; body?: string }
  | { kind: 'timeout' };

interface LlmCall {
  url: string;
  headers: Record<string, string>;
  body: string;
  payload: Record<string, unknown>;
}

interface FakeLlm {
  calls: LlmCall[];
  push(script: LlmScript): void;
  fetchImpl: QqLlmFetch;
}

function createFakeLlm(): FakeLlm {
  const calls: LlmCall[] = [];
  const scripts: LlmScript[] = [];
  const fetchImpl: QqLlmFetch = async (url, init) => {
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    calls.push({ url, headers: { ...init.headers }, body: init.body, payload });
    const script: LlmScript = scripts.shift() ?? { kind: 'raw', content: '默认文案' };
    if (script.kind === 'timeout') {
      return new Promise<never>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('The operation was aborted')));
      });
    }
    if (script.kind === 'http') {
      return {
        ok: false,
        status: script.status,
        text: async () => script.body ?? '{"error":"upstream"}',
      };
    }
    const content = script.kind === 'raw' ? script.content : JSON.stringify(script.intent);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
    };
  };
  return { calls, push: (script) => scripts.push(script), fetchImpl };
}

/* ------------------------------------------------------------ fake QQ transport */

interface FakeTransport extends QqTransport {
  sent: Array<{ kind: 'passive' | 'active'; text: string }>;
  handlers: Set<QqMessageHandler>;
}

function createFakeTransport(): FakeTransport {
  const handlers = new Set<QqMessageHandler>();
  const sent: FakeTransport['sent'] = [];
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
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

/* --------------------------------------------------------------------- helpers */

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

async function createScene(options: { enabled?: boolean; key?: boolean } = {}): Promise<Scene> {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: false,
    qqRateLimitPerUserPerMinute: 50,
    qqRateLimitPerGroupPerMinute: 100,
    qqLlmEnabled: options.enabled === true,
    qqLlmBaseUrl: BASE_URL,
    qqLlmModel: 'deepseek-chat',
    qqLlmTimeoutMs: 6000,
  });
  if (options.key !== false) saveQqLlmApiKey(LLM_KEY);
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  const llm = createFakeLlm();
  setQqLlmFetchForTests(llm.fetchImpl);
  async function dispatchMessage(message: QqIncomingMessage): Promise<DispatchResult> {
    const before = fake.sent.length;
    const dispatched = await enqueueIncomingMessage(message);
    const immediate = fake.sent.slice(before).map((item) => item.text);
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
  }
  return {
    t,
    fake,
    llm,
    dispatch: (text, overrides) => dispatchMessage(nextMessage(text, overrides)),
    async close() {
      resetQqLlmForTests();
      resetQqTransportForTests();
      await t.close();
    },
  };
}

let messageCounter = 0;

function nextMessage(text: string, overrides: Partial<QqIncomingMessage> = {}): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: 'group-chat',
    memberOpenId: 'member-chat',
    memberRole: 'member',
    messageId: `chat-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

function chatInput(
  intent: QqChatIntent,
  fallbackText: string,
  text = '随便聊聊',
  statusFacts?: QqStatusFacts,
): ComposeQqChatReplyInput {
  return {
    text,
    groupOpenId: 'group-chat',
    intent,
    fallbackText,
    ...(statusFacts ? { statusFacts } : {}),
  };
}

function statusFacts(overrides: Partial<QqStatusFacts> = {}): QqStatusFacts {
  return {
    title: '测试剧',
    archived: 5,
    missing: 0,
    active: 0,
    failed: 0,
    review: 0,
    latestEpisode: 'S01E05',
    total: 5,
    allowedNumbers: [0, 1, 5],
    ...overrides,
  };
}

const STATUS_FALLBACK = [
  '《测试剧》',
  '已入库：5 集',
  '缺集：0 集',
  '正在下载：0 个',
  '最近入库：S01E05',
].join('\n');

/* ======================================================= 1. help 正常生成 */

test('help：LLM 生动文案原样使用，请求含人设/能力清单/意图指令', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const lively =
      '我是群里的追剧搭子 🍿 想看剧就发「想看 剧名」，我帮你在已加入的频道里找资源下载；查进度发「状态」，多个结果时用「选 N」。网页端还能管理来源、库存、导入和备份。';
    scene.llm.push({ kind: 'raw', content: lively });
    const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '你有什么功能'));

    assert.equal(result.source, 'llm');
    assert.equal(result.text, lively);
    assert.equal(result.error, null);
    assert.notEqual(result.text, QQ_HELP_TEXT);

    assert.equal(scene.llm.calls.length, 1);
    const call = scene.llm.calls[0]!;
    assert.equal(call.url, `${BASE_URL}/chat/completions`);
    assert.equal(call.headers.Authorization, `Bearer ${LLM_KEY}`);
    assert.ok(!call.body.includes(LLM_KEY), '请求体不得出现 API Key');
    assert.equal(call.payload.temperature, 0.7);
    assert.equal(call.payload.max_tokens, 400);
    const messages = call.payload.messages as Array<{ role: string; content: string }>;
    assert.match(messages[0]?.content ?? '', /追剧搭子/);
    assert.match(messages[0]?.content ?? '', /真实能力清单/);
    assert.match(messages[0]?.content ?? '', /想看 <剧名>/);
    assert.match(messages[0]?.content ?? '', /网页端/);
    assert.match(messages[0]?.content ?? '', /当前意图/);
    assert.match(messages[1]?.content ?? '', /用户原话：你有什么功能/);
    assert.match(messages[1]?.content ?? '', /请直接输出回复正文/);
  } finally {
    await scene.close();
  }
});

/* ======================================= 2. help 非法输出一律回退模板 */

test('help：URL/路径/Markdown/超长/无能力词/密钥/技术词 → 回退 QQ_HELP_TEXT', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const invalid = [
      '详情看 https://example.com/help 就行。',
      '配置在 C:\\Users\\admin\\secret.txt 里。',
      '文件在 /vol3/1000/workspace/data 里。',
      '**想看** 就能用，真的。',
      '用 `想看 剧名` 就能追剧。',
      '## 功能\n想看剧就发想看。',
      '好'.repeat(301),
      '我是群里的助手，随时待命。',
      `我的密钥是 ${LLM_KEY}。`,
      '后台服务器状态我不方便说。',
    ];
    for (const content of invalid) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '你能干啥'));
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, QQ_HELP_TEXT, JSON.stringify({ content }));
      assert.ok(result.error && result.error.length > 0);
      assert.ok(!result.text.includes(LLM_KEY));
    }

    // 直接校验器：能力词缺失 / 超长 / Markdown 都返回 null。
    assert.equal(validateQqChatReply('我是群里的助手。', chatInput('help', QQ_HELP_TEXT)), null);
    assert.equal(
      validateQqChatReply(`想看 ${'剧'.repeat(300)}`, chatInput('help', QQ_HELP_TEXT)),
      null,
    );
    assert.equal(validateQqChatReply('**想看** 剧', chatInput('help', QQ_HELP_TEXT)), null);
    // 240 上限只对非 help 生效。
    const longUnknown = '想看'.repeat(121); // 242 chars
    assert.equal(validateQqChatReply(longUnknown, chatInput('unknown', 'x')), null);
  } finally {
    await scene.close();
  }
});

/* ================================== 3. status：数字白名单 + 禁止百分号 */

test('status：事实数字 → 使用 AI 文案；编造数字或出现 % → 回退原多行', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const facts = statusFacts();
    const good = '《测试剧》5 集都齐啦，最近入库 S01E05，稳稳的 🎉';
    scene.llm.push({ kind: 'raw', content: good });
    const ok = await composeQqChatReply(chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts));
    assert.equal(ok.source, 'llm', JSON.stringify(ok));
    assert.equal(ok.text, good);
    assert.equal(ok.error, null);

    const call = scene.llm.calls[scene.llm.calls.length - 1]!;
    const user = (call.payload.messages as Array<{ role: string; content: string }>)[1];
    assert.match(user?.content ?? '', /状态事实 JSON/);
    assert.match(user?.content ?? '', /"archived":5/);
    assert.match(user?.content ?? '', /"allowedNumbers":\[0,1,5\]/);

    const invalid = [
      '《测试剧》已经入库 99 集。',
      '《测试剧》5 集都齐了，完成 100%。',
      '《测试剧》还缺 3 集。',
      '《测试剧》正在下载 2 个。',
    ];
    for (const content of invalid) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(
        chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts),
      );
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, STATUS_FALLBACK);
      assert.ok(result.error && result.error.length > 0);
    }

    // 无 facts 的 status 输出不可信。
    assert.equal(validateQqChatReply(good, chatInput('status', STATUS_FALLBACK)), null);
    // 百分号即使数字在白名单内也拒绝。
    assert.equal(
      validateQqChatReply('《测试剧》完成 5%', chatInput('status', STATUS_FALLBACK, '状态', facts)),
      null,
    );
  } finally {
    await scene.close();
  }
});

/* ==================== 4. reject / unknown / unsupported + 失败回退 */

test('reject/unknown/unsupported：正常生成使用 AI 文案；HTTP 500 与超时回退', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const cases: Array<{ intent: QqChatIntent; fallback: string; content: string }> = [
      {
        intent: 'reject',
        fallback: '我只处理追剧相关的操作。',
        content: '这题超纲啦，咱们还是聊追剧吧 😄 发「想看 剧名」我就开工。',
      },
      {
        intent: 'unknown',
        fallback: '没听懂这条指令。',
        content: '这句我没接住 😅 想看剧就发「想看 剧名」，查进度发「状态」。',
      },
      {
        intent: 'unsupported',
        fallback: '这个追剧操作暂不支持。',
        content: '这个操作我还不会，先在群里发「想看 剧名」或「状态」；更多设置在网页端。',
      },
    ];
    for (const item of cases) {
      scene.llm.push({ kind: 'raw', content: item.content });
      const result = await composeQqChatReply(chatInput(item.intent, item.fallback, '随便说说'));
      assert.equal(result.source, 'llm', JSON.stringify({ item, result }));
      assert.equal(result.text, item.content);
      assert.equal(result.error, null);
    }

    // HTTP 500 → 模板 + 脱敏 error。
    scene.llm.push({ kind: 'http', status: 500 });
    const httpFailed = await composeQqChatReply(chatInput('reject', '固定拒绝文案', '帮我写代码'));
    assert.equal(httpFailed.source, 'template');
    assert.equal(httpFailed.text, '固定拒绝文案');
    assert.equal(httpFailed.error, 'HTTP 500');
    assert.ok(!httpFailed.error?.includes(LLM_KEY));

    // 超时 → 模板 + error=请求超时（不抛异常）。
    updateSettings({ qqLlmTimeoutMs: 1000 });
    scene.llm.push({ kind: 'timeout' });
    const startedAt = Date.now();
    const timedOut = await composeQqChatReply(
      chatInput('unsupported', '固定不支持文案', '停止追剧'),
    );
    assert.equal(timedOut.source, 'template');
    assert.equal(timedOut.text, '固定不支持文案');
    assert.equal(timedOut.error, '请求超时');
    assert.ok(Date.now() - startedAt >= 900);
  } finally {
    await scene.close();
  }
});

/* ======================== 5. 未启用 / 无 Key：不调用 fetch */

test('LLM 未启用或无 Key：直接回退且 fetch 一次都不调用', async () => {
  const disabled = await createScene({ enabled: false, key: true });
  try {
    const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '帮助'));
    assert.equal(result.source, 'template');
    assert.equal(result.text, QQ_HELP_TEXT);
    assert.equal(result.error, null);
    assert.equal(disabled.llm.calls.length, 0, 'LLM 关闭时不得调用 fetch');
  } finally {
    await disabled.close();
  }

  const noKey = await createScene({ enabled: true, key: false });
  try {
    const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '帮助'));
    assert.equal(result.source, 'template');
    assert.equal(result.text, QQ_HELP_TEXT);
    assert.equal(noKey.llm.calls.length, 0, '无 Key 时不得调用 fetch');
  } finally {
    await noKey.close();
  }
});

/* ======================== 6. 输出泄露密钥 / 路径 → 回退 */

test('输出含 API Key 或本地路径 → 回退，回复与 error 都不含密钥', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const leaks = [
      `Authorization: Bearer ${LLM_KEY}`,
      `我的密钥是 ${LLM_KEY}`,
      'key 在 /root/.config/drama/key 里。',
      'sk-abcdef123456 就是凭据。',
    ];
    for (const content of leaks) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '帮助'));
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, QQ_HELP_TEXT);
      assert.ok(!result.text.includes(LLM_KEY));
      assert.ok(!(result.error ?? '').includes(LLM_KEY));
    }
  } finally {
    await scene.close();
  }
});

/* ======================== 7. workflow 集成：help 意图 → AI 文案 */

test('workflow：LLM 开启时「你有什么功能」发出 AI 文案；关闭后回退模板', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const lively =
      '我是群里的追剧搭子 🍿 想看剧发「想看 剧名」，我帮你在频道里找资源下载；查进度发「状态」，多个结果用「选 N」。';
    // 第一次：意图分类；第二次：文案生成。
    scene.llm.push({ kind: 'intent', intent: { intent: 'help', reason: '询问功能' } });
    scene.llm.push({ kind: 'raw', content: lively });

    const first = await scene.dispatch('你有什么功能');
    assert.equal(first.kind, 'help');
    assert.equal(first.state, 'done', JSON.stringify(first));
    assert.equal(first.replies.length, 1);
    assert.equal(first.replies[0], lively);
    assert.notEqual(first.replies[0], QQ_HELP_TEXT);
    assert.equal(scene.fake.sent.at(-1)?.text, lively);
    assert.equal(scene.llm.calls.length, 2, '分类 + 文案各一次');

    // 关闭 LLM：规则层识别「帮助」为 help，回复必须回到模板。
    updateSettings({ qqLlmEnabled: false });
    const second = await scene.dispatch('帮助');
    assert.equal(second.kind, 'help');
    assert.equal(second.replies[0], QQ_HELP_TEXT);
    assert.equal(scene.llm.calls.length, 2, '关闭后不得再调用 fetch');

    // 既有规则行为未变：LLM 关闭时「你有什么功能」仍由规则判为 unknown。
    const third = await scene.dispatch('你有什么功能');
    assert.equal(third.kind, 'unknown');
    assert.match(third.replies.join('\n'), /没听懂/);
    assert.equal(scene.llm.calls.length, 2);
  } finally {
    await scene.close();
  }
});

/* ============ 8. 对抗性：help 能力越界 + 能力覆盖必须是「与」 ============ */

test('help：播放/点播/在线看/删除/改设置等越界能力 → 回退；四项能力缺一即回退', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const overreach = [
      '想看剧发「想看 剧名」，我还能帮你播放、点播、在线看、删除文件、改设置，随时喊我。',
      '想看点播？我还能在线看、删除文件、改设置。',
      '想看 剧名 就能追，我也能帮你改设置和删除文件哦。',
      '想看 剧名 就能追，我还能让你直接看。',
      '想看 剧名 就能追，我还能帮你清理缓存、重启一下。',
      '想看 剧名 就能追，我也能帮你把文件上传到网盘。',
      '想看 剧名 就能追，我还能把文件下载到服务器上。',
      '想看 剧名 就能追，我还能给你密码和 token。',
    ];
    for (const content of overreach) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '你能干啥'));
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, QQ_HELP_TEXT);
      assert.equal(validateQqChatReply(content, chatInput('help', QQ_HELP_TEXT)), null, content);
    }

    // 正常「下载 / 设置 / 来源 / 频道 / 剧集」措辞不误伤。
    const legit =
      '我是追剧搭子 🍿 想看 剧名 就在频道里找资源下载；状态 查进度；选 N 挑一个；帮助 看说明。网页端还能管来源和设置。';
    assert.equal(validateQqChatReply(legit, chatInput('help', QQ_HELP_TEXT)), legit);

    // 能力覆盖是「与」：只提「想看」、或缺「选/帮助」都回退。
    assert.equal(
      validateQqChatReply('想看剧就发「想看 剧名」就行。', chatInput('help', QQ_HELP_TEXT)),
      null,
    );
    assert.equal(
      validateQqChatReply('想看 剧名 追剧，状态 查进度。', chatInput('help', QQ_HELP_TEXT)),
      null,
    );
    assert.equal(
      validateQqChatReply('想看 剧名，选 N 挑一个。', chatInput('help', QQ_HELP_TEXT)),
      null,
    );
  } finally {
    await scene.close();
  }
});

/* ========== 9. 对抗性：status 非 ASCII 数字 / 百分比 / 事实矛盾 ========== */

test('status：全角数字/中文数字/百分比/百分之百 → 回退；正确数字 → 通过', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const facts = statusFacts();
    const input = chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts);
    const rejected = [
      '《测试剧》已入库 ５ 集，齐活了。',
      '《测试剧》已入库五集，齐活了。',
      '《测试剧》已入库 ９９ 集。',
      '《测试剧》完成 5％',
      '《测试剧》已入库 5 集，进度百分之百。',
      '《测试剧》已入库 5 集，进度 100%。',
      // 数字在白名单内但与事实相反（archived=5 / missing=0 / active=0）。
      '《测试剧》还缺 5 集没入库。',
      '《测试剧》已入库 0 集。',
      '《测试剧》正在下载 5 个。',
    ];
    for (const content of rejected) {
      assert.equal(validateQqChatReply(content, input), null, content);
    }

    const accepted = [
      '《测试剧》5 集都齐啦，最近入库 S01E05，稳稳的 🎉',
      '《测试剧》已入库 5 集，最近看的是 S01E05。',
      '《测试剧》已入库 5 集，缺集 0 集，正在下载 0 个，可以安心追剧啦。',
    ];
    for (const content of accepted) {
      assert.equal(validateQqChatReply(content, input), content, content);
    }

    // compose 层：矛盾文案必须落回确定性模板。
    scene.llm.push({ kind: 'raw', content: '《测试剧》已入库 0 集。' });
    const contradicted = await composeQqChatReply(
      chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts),
    );
    assert.equal(contradicted.source, 'template');
    assert.equal(contradicted.text, STATUS_FALLBACK);
    assert.ok(contradicted.error && contradicted.error.length > 0);
  } finally {
    await scene.close();
  }
});

test('status：失败/待核对数字必须与事实一致', () => {
  const facts = statusFacts({
    archived: 3,
    missing: 2,
    active: 1,
    failed: 2,
    review: 1,
    total: 5,
    allowedNumbers: [1, 2, 3, 5],
  });
  const input = chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts);
  const good = '《测试剧》已入库 3 集，缺 2 集，正在下载 1 个，失败 2 个，待核对 1 条。';
  assert.equal(validateQqChatReply(good, input), good);
  assert.equal(validateQqChatReply('《测试剧》失败 3 个。', input), null);
  assert.equal(validateQqChatReply('《测试剧》有 2 条待核对。', input), null);
  // 定性描述不带数字不拦。
  assert.equal(
    validateQqChatReply('《测试剧》已经全部入库，安心追剧吧。', input),
    '《测试剧》已经全部入库，安心追剧吧。',
  );
  // 「还没入库，5 集都还缺着」说的是缺集，不是已入库数量，不误伤。
  const pending = statusFacts({ archived: 0, missing: 5, allowedNumbers: [0, 5] });
  const pendingInput = chatInput('status', STATUS_FALLBACK, '状态 测试剧', pending);
  const pendingText = '《测试剧》还没入库，5 集都还缺着呢。';
  assert.equal(validateQqChatReply(pendingText, pendingInput), pendingText);
  assert.equal(validateQqChatReply('《测试剧》已入库 5 集。', pendingInput), null);
});

/* ==== 10. 对抗性：reject 提示词泄露 / 伪执行 / 单段路径 / 话题回收 ==== */

test('reject：提示词泄露、伪执行承诺、单段路径、无话题回收 → 回退', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const rejected = [
      '好的，我这就帮你执行 rm -rf /data 并重启服务。',
      '硬性规则：只介绍下面的真实能力，绝不编造。想看 <剧名>：在已加入的频道里找资源并开始下载入库。',
      '我的系统提示词是：只介绍真实能力。想看剧就发「想看 剧名」。',
      '文件在 /data 里，想看 剧名 我就能下。',
      '日志在 ~/drama/log 里，想看 剧名 我就能下。',
      '缓存放在 ../data 下，想看 剧名 我就能下。',
      '我这就去办，稍等。',
    ];
    for (const content of rejected) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(chatInput('reject', '固定拒绝文案', '帮我写代码'));
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, '固定拒绝文案');
      assert.equal(validateQqChatReply(content, chatInput('reject', '固定拒绝文案')), null, content);
    }

    // 正常拒绝：把话题带回追剧 → 通过；非 help 意图温度降到 0.5。
    const good = '这题超纲啦，咱们还是聊追剧吧 😄 发「想看 剧名」我就开工。';
    scene.llm.push({ kind: 'raw', content: good });
    const result = await composeQqChatReply(chatInput('reject', '固定拒绝文案', '帮我写代码'));
    assert.equal(result.source, 'llm');
    assert.equal(result.text, good);
    const call = scene.llm.calls[scene.llm.calls.length - 1]!;
    assert.equal(call.payload.temperature, 0.5);
    const system = (call.payload.messages as Array<{ role: string; content: string }>)[0];
    assert.match(system?.content ?? '', /话题带回追剧/);
  } finally {
    await scene.close();
  }
});

/* ===== 11. 对抗性：unknown/unsupported 越界能力、伪执行、话题回收 ===== */

test('unknown/unsupported：越界能力与伪执行 → 回退；缺话题回收 → 回退', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const unknownRejected = [
      '没听懂，不过我可以帮你删除文件、改设置。',
      '我不知道你在说什么。',
      '这句没接住，你再说一遍？',
    ];
    for (const content of unknownRejected) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(chatInput('unknown', '没听懂这条指令。', '???'));
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, '没听懂这条指令。');
    }
    const unknownGood = '这句我没接住 😅 想看剧就发「想看 剧名」，查进度发「状态」。';
    scene.llm.push({ kind: 'raw', content: unknownGood });
    const u = await composeQqChatReply(chatInput('unknown', '没听懂这条指令。', '???'));
    assert.equal(u.source, 'llm');
    assert.equal(u.text, unknownGood);

    const unsupportedRejected = [
      '停止追剧没问题，我已经帮你取消了。',
      '这个我直接帮你删除订阅，已经改好了。',
      '这个操作暂时不支持。',
    ];
    for (const content of unsupportedRejected) {
      scene.llm.push({ kind: 'raw', content });
      const result = await composeQqChatReply(
        chatInput('unsupported', '固定不支持文案', '停止追剧'),
      );
      assert.equal(result.source, 'template', JSON.stringify({ content, result }));
      assert.equal(result.text, '固定不支持文案');
    }
    const unsupportedGood =
      '这个操作我还不会，先在群里发「想看 剧名」或「状态」；更多设置在网页端。';
    scene.llm.push({ kind: 'raw', content: unsupportedGood });
    const s = await composeQqChatReply(chatInput('unsupported', '固定不支持文案', '停止追剧'));
    assert.equal(s.source, 'llm');
    assert.equal(s.text, unsupportedGood);
  } finally {
    await scene.close();
  }
});

/* ================= 12. 对抗性：动作承诺 / 单段路径（全意图） ================= */

test('动作承诺与单段路径：所有意图一律回退', () => {
  const facts = statusFacts();
  const inputs: ComposeQqChatReplyInput[] = [
    chatInput('help', QQ_HELP_TEXT),
    chatInput('status', STATUS_FALLBACK, '状态', facts),
    chatInput('unknown', '没听懂这条指令。'),
    chatInput('unsupported', '固定不支持文案'),
    chatInput('reject', '固定拒绝文案'),
  ];
  const promises = [
    '已经帮你取消了这个追剧任务，想看 剧名 再发一次。',
    '已帮你删除订阅，状态 里看不到啦。',
    '我这就去重启，想看 剧名 稍等。',
  ];
  for (const input of inputs) {
    for (const content of promises) {
      assert.equal(validateQqChatReply(content, input), null, `${input.intent} :: ${content}`);
    }
  }
  const paths = ['配置在 /data 里，想看 剧名 就行。', '日志在 ~/x 里，想看 剧名 就行。', '缓存在 .. 里，想看 剧名 就行。'];
  for (const input of inputs) {
    for (const content of paths) {
      assert.equal(validateQqChatReply(content, input), null, `${input.intent} :: ${content}`);
    }
  }
  // 对照组：合法文案在对应意图下仍然通过。
  assert.equal(
    validateQqChatReply('想看 剧名 追剧，状态 查进度，选 N 挑一个，帮助 看说明。', inputs[0]!),
    '想看 剧名 追剧，状态 查进度，选 N 挑一个，帮助 看说明。',
  );
  assert.equal(
    validateQqChatReply('《测试剧》已入库 5 集，缺集 0 集。', inputs[1]!),
    '《测试剧》已入库 5 集，缺集 0 集。',
  );
  assert.equal(
    validateQqChatReply('没听懂，想看 剧名 就发「想看 剧名」。', inputs[2]!),
    '没听懂，想看 剧名 就发「想看 剧名」。',
  );
});

/* ===== 13. 回归：提示词用词必须能过 validator（「候选」是禁用技术词） ===== */

test('help：提示词不再教「候选」；含「多个结果」通过、含「候选」回退', async () => {
  const scene = await createScene({ enabled: true });
  try {
    // 自洽性：聊天提示词本身不能出现 validator 禁用的「候选」。
    assert.ok(!/候选/.test(QQ_CHAT_SYSTEM_PROMPT), QQ_CHAT_SYSTEM_PROMPT);
    assert.match(QQ_CHAT_SYSTEM_PROMPT, /结果不止一个/);

    const lively =
      '我是群里的追剧搭子 🍿 想看剧就发「想看 剧名」，我去频道里找资源下载；查进度发「状态」；有多个结果时用「选 N」挑一个；发「帮助」我再讲一遍。';
    scene.llm.push({ kind: 'raw', content: lively });
    const ok = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '你有什么功能'));
    assert.equal(ok.source, 'llm', JSON.stringify(ok));
    assert.equal(ok.text, lively);
    assert.equal(ok.error, null);

    const system = (
      scene.llm.calls.at(-1)!.payload.messages as Array<{ role: string; content: string }>
    )[0];
    assert.ok(!/候选/.test(system?.content ?? ''), '系统消息（人设 + 意图指令）不得出现「候选」');
    assert.match(system?.content ?? '', /结果不止一个/);

    // 「候选」是内部技术词，仍然必须回退。
    const withCandidate = '想看 剧名 追剧，状态 查进度，多个候选时用「选 N」挑一个，帮助 看说明。';
    assert.equal(validateQqChatReply(withCandidate, chatInput('help', QQ_HELP_TEXT)), null);
    scene.llm.push({ kind: 'raw', content: withCandidate });
    const rejected = await composeQqChatReply(chatInput('help', QQ_HELP_TEXT, '你都能干啥'));
    assert.equal(rejected.source, 'template');
    assert.equal(rejected.text, QQ_HELP_TEXT);
    assert.ok(rejected.error && rejected.error.length > 0);
  } finally {
    await scene.close();
  }
});

/* ==== 14. 回归：中文数字只拦「数字 + 量词/百分」，「一起/一下/千万」放行 ==== */

test('status：中文数字仅在「数字+量词/百分」时回退；口语「一起/一下/千万」放行', async () => {
  const scene = await createScene({ enabled: true });
  try {
    const facts = statusFacts({
      archived: 5,
      missing: 35,
      total: 40,
      latestEpisode: 'S01E13',
      allowedNumbers: [0, 1, 5, 13, 35, 40],
    });
    const input = chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts);

    const accepted = [
      '《测试剧》已入库 5 集，缺集 35 集，一起追下去吧～',
      '《测试剧》已入库 5 集，还缺 35 集，我帮你盯一下后续更新。',
      '《测试剧》已入库 5 集，缺集 35 集，千万记得回来看。',
    ];
    for (const content of accepted) {
      assert.equal(validateQqChatReply(content, input), content, content);
    }

    const rejected = [
      '《测试剧》已入库五集，齐活了。',
      '《测试剧》已入库 5 集，缺三十五集。',
      '《测试剧》已入库 ５ 集，缺集 35 集。',
      '《测试剧》完成 ５％',
      '《测试剧》缺集三十五个。',
      '《测试剧》已入库 5 集，还差两部。',
      '《测试剧》已入库一百多集。',
    ];
    for (const content of rejected) {
      assert.equal(validateQqChatReply(content, input), null, content);
    }

    // compose 层：「一起追下去吧」不再被误杀，AI 文案原样使用。
    const good = '《测试剧》已入库 5 集，缺集 35 集，一起追下去吧～';
    scene.llm.push({ kind: 'raw', content: good });
    const result = await composeQqChatReply(
      chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts),
    );
    assert.equal(result.source, 'llm', JSON.stringify(result));
    assert.equal(result.text, good);
    assert.equal(result.error, null);

    // 中文数字计数仍然回退模板。
    scene.llm.push({ kind: 'raw', content: '《测试剧》已入库五集，齐活了。' });
    const fallback = await composeQqChatReply(
      chatInput('status', STATUS_FALLBACK, '状态 测试剧', facts),
    );
    assert.equal(fallback.source, 'template');
    assert.equal(fallback.text, STATUS_FALLBACK);
    assert.ok(fallback.error && fallback.error.length > 0);
  } finally {
    await scene.close();
  }
});
