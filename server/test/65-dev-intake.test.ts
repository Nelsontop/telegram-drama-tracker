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
  handleIncomingMessage,
  resetQqWorkflowStateForTests,
  type QqWorkflowResult,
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
import { findClarifyingJob, listQuestions } from '../src/services/dev/jobs.ts';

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

interface FakeLlm {
  calls: number;
  push(script: LlmScript): void;
  fetchImpl: QqLlmFetch;
}

function createFakeLlm(): FakeLlm {
  const scripts: LlmScript[] = [];
  let calls = 0;
  const fetchImpl: QqLlmFetch = async () => {
    calls += 1;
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

interface Scene {
  t: TestApp;
  fake: FakeTransport;
  llm: FakeLlm;
  message(text: string, overrides?: Partial<QqIncomingMessage>): QqIncomingMessage;
  dispatch(text: string, overrides?: Partial<QqIncomingMessage>): Promise<QqWorkflowResult>;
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
  return {
    t,
    fake,
    llm,
    message: nextMessage,
    dispatch: (text, overrides) => handleIncomingMessage(nextMessage(text, overrides)),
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

test('LLM 不清晰：clarifying + 最多 3 个问题', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({
      kind: 'content',
      content: unclearJson(['验收标准？', '范围外是什么？', '影响哪些接口？', '第四个问题？', '第五个？']),
    });
    const result = await scene.dispatch('/dev 加导出');
    assert.match(result.replies.join('\n'), /需要确认/);
    const job = latestJob();
    assert.ok(job);
    assert.equal(job.status, 'clarifying');
    assert.equal(job.clarify_round, 1);
    assert.ok(job.clarify_expires_at);
    const jobId = Number(job.id);
    assert.equal(listQuestions(jobId).length, 3, '单轮问题上限 3');
  } finally {
    await scene.close();
  }
});

test('澄清 2 轮仍不清晰 → paused；开发/修复前缀不能回答问题', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({ kind: 'content', content: unclearJson(['验收标准是什么？']) });
    const first = await scene.dispatch('/dev 加导出');
    assert.match(first.replies.join('\n'), /第 1\/2 轮/);

    // 开发/修复 前缀不回答，任务仍在等待原问题。
    const wrongPrefix = await scene.dispatch('开发 增加测试');
    assert.equal(wrongPrefix.kind, 'dev');
    assert.match(wrongPrefix.replies.join('\n'), /已有开发任务/);
    const job = latestJob();
    const jobId = Number(job?.id);
    assert.equal(listQuestions(jobId).filter((q) => q.answer === null).length, 1);

    // 第一轮回答 → 第二轮问题。
    scene.llm.push({ kind: 'content', content: unclearJson(['范围外是什么？']) });
    const second = await scene.dispatch('/dev 要有导出接口集成测试');
    assert.match(second.replies.join('\n'), /第 2\/2 轮/);
    assert.equal(Number(latestJob()?.clarify_round), 2);

    // 第二轮回答后仍不清晰 → paused。
    scene.llm.push({ kind: 'content', content: unclearJson(['还需要什么？']) });
    const third = await scene.dispatch('/dev 只做后端，不改前端');
    assert.match(third.replies.join('\n'), /已暂停/);
    assert.equal(latestJob()?.status, 'paused');
  } finally {
    await scene.close();
  }
});

test('澄清 30 分钟超时：下一次 dev 指令将任务置为 paused', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    scene.llm.push({ kind: 'content', content: unclearJson(['验收标准？']) });
    await scene.dispatch('/dev 加导出');
    const job = latestJob();
    const jobId = Number(job?.id);
    run(
      'UPDATE dev_jobs SET clarify_expires_at = ? WHERE id = ?',
      new Date(Date.now() - 60_000).toISOString(),
      jobId,
    );
    const status = await scene.dispatch('/dev 状态');
    assert.match(status.replies.join('\n'), /paused/);
    assert.equal(latestJob()?.status, 'paused');
    assert.equal(findClarifyingJob(DEV_GROUP), null);
  } finally {
    await scene.close();
  }
});

test('LLM 未启用 / 调用失败：不建 job，固定提示启用 LLM', async () => {
  const disabled = await createScene({ llmEnabled: false });
  try {
    const result = await disabled.dispatch('/dev 加导出');
    assert.equal(result.replies.join('\n'), '开发需求分析未启用或不可用，请先在设置中启用 LLM 后重试');
    assert.equal(jobCount(), 0);
  } finally {
    await disabled.close();
  }

  const failing = await createScene({ llmEnabled: true });
  try {
    failing.llm.push({ kind: 'http', status: 500 });
    const result = await failing.dispatch('/dev 加导出');
    assert.equal(result.replies.join('\n'), '开发需求分析未启用或不可用，请先在设置中启用 LLM 后重试');
    assert.equal(jobCount(), 0);
  } finally {
    await failing.close();
  }
});

test('重复 message_id 只建 1 个 dev job', async () => {
  const scene = await createScene({ llmEnabled: true });
  try {
    const message = scene.message('/dev 加导出');
    scene.llm.push({ kind: 'content', content: clearJson() });
    const first = await handleIncomingMessage(message);
    assert.equal(first.kind, 'dev');
    const duplicate = await handleIncomingMessage(message);
    assert.equal(duplicate.ignored, 'duplicate');
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});
