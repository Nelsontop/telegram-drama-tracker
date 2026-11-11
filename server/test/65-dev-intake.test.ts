/**
 * Slice 1 — dev intake: prefix parsing, permission matrix, LLM clarification and
 * timeout/round caps. No real QQ/LLM network access: fake transport + injected
 * fetch (`setQqLlmFetchForTests`).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFetch,
} from '../src/services/qq/llm.ts';
import {
  looksLikeDevCommand,
  parseDevCommand,
} from '../src/services/qq/dev-command.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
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
import { findClarifyingJob, listEvents, listQuestions, createJob, appendQuestions, answerQuestion } from '../src/services/dev/jobs.ts';

const DEV_GROUP = 'group-dev';
const OWNER = 'owner-1';
const LLM_KEY = 'sk-test-dev-key';

/* --------------------------------------------------------------- fake QQ */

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
    async reply(_target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(_groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

/* -------------------------------------------------------------- fake LLM */

type LlmScript =
  | { kind: 'content'; content: string }
  | { kind: 'http'; status: number };

interface FakeLlmRequest {
  maxTokens: number | null;
  system: string;
  user: string;
}

interface FakeLlm {
  calls: number;
  requests: FakeLlmRequest[];
  push(script: LlmScript): void;
  fetchImpl: QqLlmFetch;
}

function createFakeLlm(): FakeLlm {
  const scripts: LlmScript[] = [];
  const requests: FakeLlmRequest[] = [];
  let calls = 0;
  const fetchImpl: QqLlmFetch = async (_url, init) => {
    calls += 1;
    try {
      const body = JSON.parse(init.body) as {
        max_tokens?: number;
        messages?: Array<{ role?: string; content?: string }>;
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      requests.push({
        maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : null,
        system: String(messages.find((item) => item.role === 'system')?.content ?? ''),
        user: String(messages.find((item) => item.role === 'user')?.content ?? ''),
      });
    } catch {
      requests.push({ maxTokens: null, system: '', user: '' });
    }
    const script = scripts.shift() ?? { kind: 'http', status: 500 };
    if (script.kind === 'http') {
      return { ok: false, status: script.status, text: async () => '{"error":"upstream"}' };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: script.content } }] }),
    };
  };
  return {
    get calls() {
      return calls;
    },
    requests,
    push: (script) => scripts.push(script),
    fetchImpl,
  };
}

const COMPLETE_BRIEF = {
  goal: '增加导出按钮',
  current: '目前只能查看列表',
  expected: '点击按钮导出 CSV，包含当前筛选结果',
  acceptance: 'npm test 通过，并新增导出接口测试',
  outOfScope: '不做 Excel 格式',
  risk: '低：只改前端和只读接口',
};

function clearJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    clear: true,
    missing: [],
    questions: [],
    brief: COMPLETE_BRIEF,
    risk: COMPLETE_BRIEF.risk,
    ...overrides,
  });
}

function unclearJson(questions: string[]): string {
  return JSON.stringify({
    clear: false,
    missing: ['验收标准'],
    questions,
    brief: { ...COMPLETE_BRIEF, acceptance: '', outOfScope: '' },
    risk: '低',
  });
}

/* ------------------------------------------------------------------ scene */

interface DispatchResult {
  kind: string;
  commandId: number | null;
  ignored?: string;
  state: string | null;
  replies: string[];
}

interface Scene {
  t: TestApp;
  fake: FakeTransport;
  llm: FakeLlm;
  message(text: string, overrides?: Partial<QqIncomingMessage>): QqIncomingMessage;
  dispatch(text: string, overrides?: Partial<QqIncomingMessage>): Promise<DispatchResult>;
  dispatchMessage(message: QqIncomingMessage): Promise<DispatchResult>;
  close(): Promise<void>;
}

let messageCounter = 0;

function nextMessage(
  text: string,
  overrides: Partial<QqIncomingMessage> = {},
): QqIncomingMessage {
  messageCounter += 1;
  return {
    provider: 'official',
    groupOpenId: DEV_GROUP,
    memberOpenId: OWNER,
    memberRole: 'owner',
    messageId: `dev-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

async function createScene(
  options: {
    llmEnabled?: boolean;
    key?: boolean;
    devEnabled?: boolean;
    groups?: string[];
    owners?: string[];
  } = {},
): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqBotEnabled: true,
    qqBotGroupAllowlist: [],
    qqRateLimitPerUserPerMinute: 1000,
    qqRateLimitPerGroupPerMinute: 1000,
    qqDevEnabled: options.devEnabled !== false,
    qqDevGroupAllowlist: options.groups ?? [DEV_GROUP],
    qqDevOwnerOpenIds: options.owners ?? [OWNER],
    qqDevDailyLimit: 100,
    qqDevHourlyPerGroup: 100,
    qqDevMaxClarifyRounds: 2,
    qqDevClarifyTimeoutMinutes: 30,
    qqLlmEnabled: options.llmEnabled === true,
    qqLlmBaseUrl: 'http://llm.test/v1',
    qqLlmModel: 'deepseek-chat',
    qqLlmTimeoutMs: 5000,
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
    message: nextMessage,
    dispatch: (text, overrides) => dispatchMessage(nextMessage(text, overrides)),
    dispatchMessage,
    async close() {
      resetQqWorkflowStateForTests();
      resetQqLlmForTests();
      resetQqTransportForTests();
      await t.close();
    },
  };
}

function jobCount(): number {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM dev_jobs');
  return Number(row?.n ?? 0);
}

function latestJob(): Record<string, unknown> | undefined {
  return get<Record<string, unknown>>('SELECT * FROM dev_jobs ORDER BY id DESC LIMIT 1');
}

/**
 * Legacy rows created before the defaults policy: new intake never creates
 * `clarifying` jobs, but already-stored ones must keep answering and finalize.
 */
function seedClarifyingJob(expiresAt?: string): number {
  const { job } = createJob({
    groupOpenId: DEV_GROUP,
    requesterOpenid: OWNER,
    requesterRole: 'owner',
    sourceMessageId: `legacy-clarify-${++messageCounter}`,
    title: '历史澄清任务',
    requestText: '加导出',
    status: 'clarifying',
    clarifyRound: 1,
    clarifyExpiresAt: expiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  appendQuestions(job.id, ['验收标准是什么？']);
  return job.id;
}

function seedPausedJob(): number {
  const { job } = createJob({
    groupOpenId: DEV_GROUP,
    requesterOpenid: OWNER,
    requesterRole: 'owner',
    sourceMessageId: `legacy-paused-${++messageCounter}`,
    title: '暂停任务',
    requestText: '加导出',
    status: 'paused',
  });
  const question = appendQuestions(job.id, ['验收标准是什么？'])[0];
  if (question) answerQuestion(job.id, question.sortOrder, '要有集成测试');
  run("UPDATE dev_jobs SET error = 'analysis_unavailable' WHERE id = ?", job.id);
  return job.id;
}

/* ------------------------------------------------------- prefix boundaries */

test('dev 前缀解析：/dev、开发、修复与全角空白容错，不抢普通追剧指令', () => {
  assert.equal(parseDevCommand('/dev 加一个导出按钮')?.action, 'brief');
  assert.equal(parseDevCommand('/DEV 加一个导出按钮')?.text, '加一个导出按钮');
  assert.equal(parseDevCommand('开发 加导出')?.action, 'brief');
  assert.equal(parseDevCommand('修复 崩溃')?.action, 'brief');
  assert.equal(parseDevCommand('修复 崩溃')?.text, '崩溃');

  assert.equal(parseDevCommand('/dev 状态')?.action, 'status');
  assert.equal(parseDevCommand('/dev状态')?.action, 'status');
  assert.equal(parseDevCommand('/dev\u3000状态')?.action, 'status');
  assert.equal(parseDevCommand('开发状态')?.action, 'status');
  assert.equal(parseDevCommand('开发 帮助')?.action, 'help');
  assert.equal(parseDevCommand('/dev 帮助')?.action, 'help');
  assert.equal(parseDevCommand('/dev帮助')?.action, 'help');
  assert.equal(parseDevCommand('/dev 停止')?.action, 'cancel');
  assert.equal(parseDevCommand('取消开发')?.action, 'cancel');
  assert.equal(parseDevCommand('取消 开发')?.action, 'cancel');

  // Answer only when the group has a pending clarification; `/dev …` otherwise
  // is a brief, and 开发/修复 are always briefs.
  assert.equal(
    parseDevCommand('/dev 我的回答', { hasPendingClarification: true })?.action,
    'answer',
  );
  assert.equal(parseDevCommand('/dev 我的回答', { hasPendingClarification: false })?.action, 'brief');
  assert.equal(
    parseDevCommand('开发 我的回答', { hasPendingClarification: true })?.action,
    'brief',
  );

  // Everyday drama commands never opt into the dev surface.
  for (const text of ['想看 繁花', '状态', '选 1', '帮助', '选2', '/devops']) {
    assert.equal(parseDevCommand(text), null, `${text} 不应被识别为 dev`);
    assert.equal(looksLikeDevCommand(text), false, `${text} 不应被识别为 dev`);
  }
  assert.equal(looksLikeDevCommand('/dev 状态'), true);
  assert.equal(looksLikeDevCommand('开发状态'), true);
  assert.equal(looksLikeDevCommand('取消开发'), true);
});

/* --------------------------------------------------------- permission matrix */

test('准入矩阵：群/owner/role/开关/provider 全部拒绝且不建 job', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const cases: Array<{ label: string; text: string; overrides: Partial<QqIncomingMessage> }> = [
      {
        label: '群不在白名单',
        text: '/dev 加导出',
        overrides: { groupOpenId: 'group-other' },
      },
      {
        label: 'owner 不在白名单',
        text: '/dev 加导出',
        overrides: { memberOpenId: 'owner-2' },
      },
      {
        label: 'admin 角色',
        text: '/dev 加导出',
        overrides: { memberRole: 'admin' },
      },
      {
        label: 'member 角色',
        text: '/dev 加导出',
        overrides: { memberRole: 'member' },
      },
      {
        label: 'unknown 角色',
        text: '/dev 加导出',
        overrides: { memberRole: 'unknown' },
      },
      {
        label: 'provider 非 official',
        text: '/dev 加导出',
        overrides: { provider: 'other' as unknown as 'official' },
      },
    ];
    for (const item of cases) {
      const result = await scene.dispatch(item.text, item.overrides);
      assert.equal(result.kind, 'dev', item.label);
      assert.equal(result.replies.length, 1, item.label);
      assert.notEqual(result.replies[0], '', item.label);
    }
    assert.equal(jobCount(), 0, '拒绝路径不得创建 dev_jobs');
    assert.equal(scene.llm.calls, 0, '拒绝路径不得调用 LLM');

    // 双键白名单空 = 全部拒绝（与 qqBotGroupAllowlist 语义相反）。
    updateSettings({ qqDevGroupAllowlist: [], qqDevOwnerOpenIds: [] });
    const empty = await scene.dispatch('/dev 加导出');
    assert.equal(empty.kind, 'dev');
    assert.match(empty.replies.join('\n'), /未开通开发功能/);
    assert.equal(jobCount(), 0);

    updateSettings({ qqDevGroupAllowlist: [DEV_GROUP], qqDevOwnerOpenIds: [] });
    const emptyOwners = await scene.dispatch('/dev 加导出');
    assert.match(emptyOwners.replies.join('\n'), /白名单里的群主/);
    assert.equal(jobCount(), 0);

    // 开关关闭。
    updateSettings({ qqDevGroupAllowlist: [DEV_GROUP], qqDevOwnerOpenIds: [OWNER], qqDevEnabled: false });
    const disabled = await scene.dispatch('/dev 加导出');
    assert.match(disabled.replies.join('\n'), /开发功能未开启/);
    assert.equal(jobCount(), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------- non-dev routing regression */

test('dev 不抢 想看/状态/选 N/帮助：仍走原有 workflow', async () => {
  const scene = await createScene({ llmEnabled: false });
  try {
    for (const [text, expected] of [
      ['状态', 'status'],
      ['帮助', 'help'],
      ['选 1', 'choose'],
    ] as const) {
      const result = await scene.dispatch(text);
      assert.equal(result.kind, expected, `${text} 应走 ${expected}`);
      assert.notEqual(result.kind, 'dev');
    }
    const watch = await scene.dispatch('想看 测试剧');
    assert.notEqual(watch.kind, 'dev');
    assert.equal(jobCount(), 0);
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------ LLM outcomes */

test('LLM clear：创建 queued 任务并保存六段 brief', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({ kind: 'content', content: clearJson() });
    const result = await scene.dispatch('/dev 给任务列表加导出按钮');
    assert.equal(result.kind, 'dev');
    assert.match(result.replies.join('\n'), /已加入开发队列/);
    const job = latestJob();
    assert.ok(job);
    assert.equal(job.status, 'queued');
    assert.equal(job.clarify_round, 0);
    const brief = JSON.parse(String(job.brief_json)) as Record<string, string>;
    for (const key of ['goal', 'current', 'expected', 'acceptance', 'outOfScope', 'risk']) {
      assert.ok(brief[key] && brief[key].length > 0, `brief.${key} 必须非空`);
    }
    assert.equal(job.risk, COMPLETE_BRIEF.risk);
  } finally {
    await scene.close();
  }
});

test('新需求 clear=false + questions：直接 queued，brief 用推荐默认，不落任何问题', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({
      kind: 'content',
      content: unclearJson(['验收标准？', '范围外是什么？', '影响哪些接口？', '第四个问题？']),
    });
    // The one fill-defaults retry still leaves fields empty → server fallback.
    scene.llm.push({ kind: 'content', content: unclearJson(['还需要什么？']) });
    const result = await scene.dispatch('/dev 加导出');
    assert.match(result.replies.join('\n'), /已按推荐默认进入开发队列/);
    assert.match(result.replies.join('\n'), /任务 #\d+/);
    assert.doesNotMatch(result.replies.join('\n'), /需要确认|回复格式/);
    assert.equal(scene.llm.calls, 2, '一次定稿请求 + 一次补默认重试');
    assert.match(scene.llm.requests[0]?.system ?? '', /不要再向用户提问/);
    assert.match(scene.llm.requests[1]?.user ?? '', /推荐默认值/);

    const job = latestJob();
    assert.ok(job);
    assert.equal(job.status, 'queued');
    assert.equal(job.clarify_round, 0);
    assert.equal(job.clarify_expires_at, null);
    const brief = JSON.parse(String(job.brief_json)) as Record<string, string>;
    for (const key of ['goal', 'current', 'expected', 'acceptance', 'outOfScope', 'risk']) {
      assert.ok(brief[key] && brief[key].length > 0, `brief.${key} 必须非空`);
    }
    assert.equal(listQuestions(Number(job.id)).length, 0, '不得写入 dev_job_questions');
  } finally {
    await scene.close();
  }
});

test('历史 clarifying：回答完成后按推荐默认入队，不再追加问题；开发/修复不能回答', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const jobId = seedClarifyingJob();

    // 开发/修复 前缀不回答，任务仍在等待原问题。
    const wrongPrefix = await scene.dispatch('开发 增加测试');
    assert.equal(wrongPrefix.kind, 'dev');
    assert.match(wrongPrefix.replies.join('\n'), /已有开发任务/);
    assert.equal(listQuestions(jobId).filter((q) => q.answer === null).length, 1);

    // Once all answers are in, unusable analysis finalizes with defaults.
    scene.llm.push({ kind: 'content', content: unclearJson(['还需要什么？']) });
    scene.llm.push({ kind: 'content', content: 'not-json' });
    const answered = await scene.dispatch('/dev 要有导出接口集成测试');
    assert.match(answered.replies.join('\n'), /已按推荐默认进入开发队列/);
    assert.doesNotMatch(answered.replies.join('\n'), /需要确认|第 2\/2 轮/);

    const job = latestJob();
    assert.equal(job?.status, 'queued');
    assert.equal(job?.clarify_round, 1, '不再推进轮次');
    const questions = listQuestions(jobId);
    assert.equal(questions.length, 1, '不得追加新一轮问题');
    assert.equal(questions.filter((q) => q.answer === null).length, 0);
    assert.equal(questions[0]?.answer, '要有导出接口集成测试');
  } finally {
    await scene.close();
  }
});

test('历史 clarifying 30 分钟超时：下一次 dev 指令将任务置为 paused', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const jobId = seedClarifyingJob(new Date(Date.now() - 60_000).toISOString());
    const status = await scene.dispatch('/dev 状态');
    assert.match(status.replies.join('\n'), /paused/);
    assert.equal(latestJob()?.status, 'paused');
    assert.equal(latestJob()?.error, 'clarify_timeout');
    assert.equal(findClarifyingJob(DEV_GROUP), null);
    assert.equal(Number(latestJob()?.id), jobId);
  } finally {
    await scene.close();
  }
});

test('LLM 未启用 / 调用失败：不建 job，按原因给出可操作提示', async () => {
  const disabled = await createScene({ llmEnabled: false });
  try {
    const result = await disabled.dispatch('/dev 加导出');
    assert.match(result.replies.join('\n'), /LLM 未启用或未配置 API Key/);
    assert.match(result.replies.join('\n'), /设置 → QQ 机器人 → 自然语言指令（LLM）/);
    assert.equal(jobCount(), 0);
  } finally {
    await disabled.close();
  }

  const failing = await createScene({ llmEnabled: true });
  try {
    failing.llm.push({ kind: 'http', status: 500 });
    const result = await failing.dispatch('/dev 加导出');
    assert.match(result.replies.join('\n'), /LLM 接口返回 500/);
    assert.doesNotMatch(result.replies.join('\n'), /未启用/);
    assert.equal(failing.llm.calls, 1, 'HTTP 失败不触发格式纠正重试');
    assert.equal(jobCount(), 0);
  } finally {
    await failing.close();
  }
});

/* ------------------------------------------------- truncated JSON recovery */

const TRUNCATED_JSON = '{"clear":true,"missing":["验收';

test('LLM 首次输出截断：一次纠正重试后入队，maxTokens=100000', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({ kind: 'content', content: TRUNCATED_JSON });
    scene.llm.push({ kind: 'content', content: clearJson() });
    const result = await scene.dispatch('/dev 给任务列表加导出按钮');
    assert.match(result.replies.join('\n'), /已加入开发队列/);
    assert.equal(latestJob()?.status, 'queued');
    assert.equal(scene.llm.calls, 2, '截断后必须只补一次纠正请求');
    assert.equal(scene.llm.requests.length, 2);
    assert.equal(scene.llm.requests[0]?.maxTokens, 100000);
    assert.equal(scene.llm.requests[1]?.maxTokens, 100000, '纠正重试沿用 100000');
    assert.match(scene.llm.requests[1]?.user ?? '', /原始需求/);
    assert.match(scene.llm.requests[1]?.user ?? '', /上一次输出不是合法 JSON/);
    assert.equal(scene.llm.requests[1]?.system, scene.llm.requests[0]?.system);
  } finally {
    await scene.close();
  }
});

test('多对象/包裹文字：取第一个完整 JSON，不触发纠正重试', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({
      kind: 'content',
      content: `分析如下（JSON 代码块）：\n\`\`\`json\n${clearJson()}\n\`\`\`\n第二个对象：${unclearJson(['忽略此问题'])}`,
    });
    const result = await scene.dispatch('/dev 给任务列表加导出按钮');
    assert.match(result.replies.join('\n'), /已加入开发队列/);
    assert.equal(latestJob()?.status, 'queued');
    assert.equal(scene.llm.calls, 1, '第一个完整对象即可解析，不应重试');
  } finally {
    await scene.close();
  }
});

test('两次输出都不可解析：服务端安全默认 brief 仍然入队', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const secondRaw = '这不是 JSON，也没有花括号';
    scene.llm.push({ kind: 'content', content: TRUNCATED_JSON });
    scene.llm.push({ kind: 'content', content: secondRaw });
    const result = await scene.dispatch('/dev 加导出');
    assert.equal(scene.llm.calls, 2, '首次分析 1 次 + 补默认重试 1 次');
    assert.match(result.replies.join('\n'), /已按推荐默认进入开发队列/);
    assert.doesNotMatch(result.replies.join('\n'), /\/dev 重试|已暂停/);

    const job = latestJob();
    assert.equal(job?.status, 'queued');
    assert.equal(job?.error, null);
    assert.equal(job?.clarify_round, 0);
    const brief = JSON.parse(String(job?.brief_json)) as Record<string, string>;
    assert.equal(brief.goal, '加导出');
    assert.equal(brief.current, '按仓库现状实现');
    assert.equal(brief.expected, '按需求完成改动，不破坏现有行为');
    assert.equal(brief.acceptance, 'npx tsc -p tsconfig.json --noEmit 与相关测试通过');
    assert.equal(brief.outOfScope, '不改未提及的模块、不新增依赖、不做破坏性数据库变更');
    assert.match(brief.risk, /需求信息不完整，系统按推荐默认执行/);
    assert.match(String(job?.risk), /需求信息不完整/);
    assert.equal(listQuestions(Number(job?.id)).length, 0);

    const fallback = listEvents(Number(job?.id)).find((event) => event.kind === 'analysis_defaults');
    assert.ok(fallback, '必须有 analysis_defaults 事件');
    const data = fallback.data as Record<string, unknown>;
    assert.equal(data.rawPreview, secondRaw);
    assert.equal(data.contentLength, secondRaw.length);
    assert.equal(typeof data.error, 'string');
  } finally {
    await scene.close();
  }
});

test('/dev 重试：暂停任务复用已存问答，按推荐默认重新入队', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const jobId = seedPausedJob();

    scene.llm.push({ kind: 'content', content: TRUNCATED_JSON });
    scene.llm.push({ kind: 'content', content: 'not-json' });
    const retried = await scene.dispatch('/dev 重试');
    assert.equal(scene.llm.calls, 2, '重试同样只做一次补默认重试');
    assert.match(retried.replies.join('\n'), /已按推荐默认进入开发队列/);
    assert.match(scene.llm.requests[0]?.user ?? '', /已有问答/);
    assert.match(scene.llm.requests[0]?.user ?? '', /要有集成测试/);

    const job = latestJob();
    assert.equal(job?.id, jobId);
    assert.equal(job?.status, 'queued');
    assert.equal(job?.error, null);
    const brief = JSON.parse(String(job?.brief_json)) as Record<string, string>;
    assert.equal(brief.goal, '加导出');
    assert.match(brief.risk, /需求信息不完整/);
    assert.equal(listQuestions(jobId).every((question) => question.answer !== null), true);

    const retryEvent = listEvents(jobId).filter((event) => event.kind === 'analysis_retry').at(-1);
    assert.ok(retryEvent, '重试入队必须记录 analysis_retry');
    const data = retryEvent.data as Record<string, unknown>;
    assert.equal(data.usedDefaults, true);
  } finally {
    await scene.close();
  }
});

test('/dev 重试：历史 clarifying 任务忽略未答问题，按推荐默认重新入队', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const jobId = seedClarifyingJob();
    assert.equal(listQuestions(jobId).filter((question) => question.answer === null).length, 1);

    scene.llm.push({ kind: 'content', content: TRUNCATED_JSON });
    scene.llm.push({ kind: 'content', content: 'not-json' });
    const retried = await scene.dispatch('/dev 重试');
    assert.equal(scene.llm.calls, 2, '重试同样只做一次补默认重试');
    assert.match(retried.replies.join('\n'), /已按推荐默认进入开发队列/);
    // Only answered QA is context; the unanswered legacy question is ignored.
    assert.doesNotMatch(scene.llm.requests[0]?.user ?? '', /已有问答/);

    const job = latestJob();
    assert.equal(job?.id, jobId, '必须复用同一条任务，不新建');
    assert.equal(job?.status, 'queued');
    assert.equal(job?.error, null);
    assert.equal(job?.clarify_expires_at, null);
    const brief = JSON.parse(String(job?.brief_json)) as Record<string, string>;
    assert.equal(brief.goal, '加导出');
    assert.match(brief.risk, /需求信息不完整/);

    const questions = listQuestions(jobId);
    assert.equal(questions.length, 1, '不得追加新问题');
    assert.equal(questions[0]?.answer, null, '未答问题保持原样，不被消费');

    const retryEvent = listEvents(jobId).filter((event) => event.kind === 'analysis_retry').at(-1);
    assert.ok(retryEvent, '重试入队必须记录 analysis_retry');
    assert.equal((retryEvent.data as Record<string, unknown>).usedDefaults, true);
  } finally {
    await scene.close();
  }
});

test('/dev 重试：其他群的活跃任务仍然阻断恢复', async () => {
  const scene = await createScene({
    llmEnabled: true,
    groups: [DEV_GROUP, 'group-other'],
    owners: [OWNER, 'owner-other'],
  });
  try {
    seedClarifyingJob();
    const blocker = createJob({
      groupOpenId: 'group-other',
      requesterOpenid: 'owner-other',
      requesterRole: 'owner',
      sourceMessageId: `other-active-${++messageCounter}`,
      title: '其他群任务',
      requestText: '其他需求',
      status: 'queued',
    }).job;

    const result = await scene.dispatch('/dev 重试');
    assert.match(result.replies.join('\n'), new RegExp(`已有开发任务 #${blocker.id}`));
    assert.equal(scene.llm.calls, 0, '被其他活跃任务阻断时不得调用 LLM');
    assert.equal(latestJob()?.id, blocker.id);
    assert.equal(latestJob()?.status, 'queued');
  } finally {
    await scene.close();
  }
});

test('/dev 重试 变体解析；无任务时给出固定提示', async () => {
  for (const text of ['/dev 重试', '/dev 继续', '/dev重试', '/dev retry', '/dev resume']) {
    const parsed = parseDevCommand(text);
    assert.equal(parsed?.action, 'retry', `${text} 应解析为 retry`);
  }

  const scene = await createScene({ llmEnabled: true });
  try {
    const result = await scene.dispatch('/dev 重试');
    assert.equal(result.kind, 'dev');
    assert.match(result.replies.join('\n'), /没有可重试的开发任务/);
    assert.equal(scene.llm.calls, 0, '无暂停任务不得调用 LLM');
  } finally {
    await scene.close();
  }
});

test('重复 message_id 只建 1 个 dev job', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const message = scene.message('/dev 加导出');
    scene.llm.push({ kind: 'content', content: clearJson() });
    const first = await scene.dispatchMessage(message);
    assert.equal(first.kind, 'dev');
    const duplicate = await scene.dispatchMessage(message);
    assert.equal(duplicate.ignored, 'duplicate');
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});
