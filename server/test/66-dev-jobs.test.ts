/**
 * Slice 1 — dev job store: state machine, single-active, cancel, owner-only
 * clarification answers, persistence across app restarts, read-only API and the
 * guarantee that dev intake never enters the per-group command queue.
 */

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { get } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  createTestApp,
  TestClient,
  type TestApp,
} from '../src/testing/harness.ts';
import { getSettings, resetSettingsCache, updateSettings } from '../src/services/settings.ts';
import {
  resetQqLlmForTests,
  saveQqLlmApiKey,
  setQqLlmFetchForTests,
  type QqLlmFetch,
} from '../src/services/qq/llm.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  pendingCommandsForGroup,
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
import {
  canTransitionDevJob,
  type DevJobStatus,
} from '../src/services/dev/types.ts';
import {
  appendQuestions,
  createJob,
  findActiveJob,
  findBlockingDevJob,
  getJob,
  listEvents,
  listJobs,
  listQuestions,
  transition,
} from '../src/services/dev/jobs.ts';

const DEV_GROUP = 'group-dev';
const OWNER = 'owner-1';
const LLM_KEY = 'sk-test-dev-jobs';

/* ------------------------------------------------------------------ fakes */

interface FakeTransport extends QqTransport {
  sent: Array<{ kind: 'passive' | 'active'; text: string }>;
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

function createFakeLlm(content: string): QqLlmFetch {
  return async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  });
}

const COMPLETE_BRIEF = {
  goal: '增加导出按钮',
  current: '目前只能查看列表',
  expected: '点击按钮导出 CSV',
  acceptance: 'npm test 通过并新增导出测试',
  outOfScope: '不做 Excel',
  risk: '低',
};

function clearJson(goal = COMPLETE_BRIEF.goal): string {
  return JSON.stringify({
    clear: true,
    missing: [],
    questions: [],
    brief: { ...COMPLETE_BRIEF, goal },
    risk: COMPLETE_BRIEF.risk,
  });
}

function unclearJson(): string {
  return JSON.stringify({
    clear: false,
    missing: ['验收标准'],
    questions: ['验收标准是什么？'],
    brief: { ...COMPLETE_BRIEF, acceptance: '' },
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
  dispatch(text: string, overrides?: Partial<QqIncomingMessage>): Promise<DispatchResult>;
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
    messageId: `dev-job-msg-${messageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
    ...overrides,
  };
}

async function createScene(options: { owners?: string[]; content?: string } = {}): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqBotEnabled: true,
    qqRateLimitPerUserPerMinute: 1000,
    qqRateLimitPerGroupPerMinute: 1000,
    qqDevEnabled: true,
    qqDevGroupAllowlist: [DEV_GROUP],
    qqDevOwnerOpenIds: options.owners ?? [OWNER],
    qqDevDailyLimit: 100,
    qqDevHourlyPerGroup: 100,
    qqDevMaxClarifyRounds: 2,
    qqLlmEnabled: true,
    qqLlmBaseUrl: 'http://llm.test/v1',
    qqLlmModel: 'deepseek-chat',
    qqLlmTimeoutMs: 5000,
  });
  saveQqLlmApiKey(LLM_KEY);
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  setQqLlmFetchForTests(createFakeLlm(options.content ?? clearJson()));
  return {
    t,
    fake,
    dispatch: async (text, overrides) => {
      const message = nextMessage(text, overrides);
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
    },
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

function makeJob(sourceMessageId: string, status: DevJobStatus = 'received'): number {
  return createJob({
    groupOpenId: DEV_GROUP,
    requesterOpenid: OWNER,
    requesterRole: 'owner',
    sourceMessageId,
    title: '测试任务',
    requestText: '测试需求',
    status,
    brief: null,
    risk: null,
  }).job.id;
}

/* ------------------------------------------------------------ state machine */

test('状态机：只允许 plan §2 的迁移，非法迁移拒绝', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(canTransitionDevJob('received', 'clarifying'), true);
    assert.equal(canTransitionDevJob('clarifying', 'queued'), true);
    assert.equal(canTransitionDevJob('queued', 'provisioning'), true);
    assert.equal(canTransitionDevJob('testing', 'merging'), true);
    assert.equal(canTransitionDevJob('merging', 'restarting'), true);
    assert.equal(canTransitionDevJob('verifying', 'rolling_back'), true);
    assert.equal(canTransitionDevJob('interrupted', 'queued'), true);
    // Deliberate recovery path for `/dev 重试`.
    assert.equal(canTransitionDevJob('paused', 'queued'), true);
    assert.equal(canTransitionDevJob('paused', 'clarifying'), true);
    assert.equal(canTransitionDevJob('received', 'provisioning'), false);
    assert.equal(canTransitionDevJob('queued', 'succeeded'), false);
    assert.equal(canTransitionDevJob('succeeded', 'running'), false);
    assert.equal(canTransitionDevJob('rolling_back', 'succeeded'), false);

    const id = makeJob('sm-1');
    assert.equal(getJob(id)?.status, 'received');
    assert.throws(() => transition(id, 'succeeded'), /不能从 received 变为 succeeded/);
    assert.equal(getJob(id)?.status, 'received');

    transition(id, 'clarifying');
    const queued = transition(id, 'queued');
    assert.equal(queued.status, 'queued');
    assert.throws(() => transition(id, 'testing'), /不能从 queued 变为 testing/);

    // Terminal rows are immutable.
    const doneId = makeJob('sm-2', 'pushing');
    transition(doneId, 'succeeded');
    assert.throws(() => transition(doneId, 'running'), /不能从 succeeded 变为 running/);

    const events = listEvents(id).map((event) => event.kind);
    assert.ok(events.includes('created'));
    assert.ok(events.includes('transition'));
  } finally {
    await t.close();
  }
});

test('单群单活跃任务：第二个 brief 被拒绝且不新增 job', async () => {
  const scene = await createScene();
  try {
    const first = await scene.dispatch('/dev 加导出');
    assert.match(first.replies.join('\n'), /已加入开发队列/);
    assert.equal(jobCount(), 1);
    assert.ok(findActiveJob(DEV_GROUP));

    const second = await scene.dispatch('/dev 再加一个筛选');
    assert.match(second.replies.join('\n'), /已有开发任务/);
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});

test('/dev 停止取消当前任务；无任务时给出明确回复', async () => {
  const scene = await createScene();
  try {
    await scene.dispatch('/dev 加导出');
    const cancelled = await scene.dispatch('/dev 停止');
    assert.match(cancelled.replies.join('\n'), /已取消开发任务/);
    assert.equal(latestJob()?.status, 'cancelled');
    assert.equal(findActiveJob(DEV_GROUP), null);

    const again = await scene.dispatch('/dev 停止');
    assert.match(again.replies.join('\n'), /没有可取消/);
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});

test('历史 clarifying 只允许原群主回答；其他 owner 被忽略，原群主答完后入队', async () => {
  const scene = await createScene({ owners: [OWNER, 'owner-2'], content: unclearJson() });
  try {
    // New intake no longer creates clarifying jobs; seed a legacy row directly.
    const { job: seeded } = createJob({
      groupOpenId: DEV_GROUP,
      requesterOpenid: OWNER,
      requesterRole: 'owner',
      sourceMessageId: 'legacy-owner-only',
      title: '历史澄清任务',
      requestText: '加导出',
      status: 'clarifying',
      clarifyRound: 1,
      clarifyExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    const jobId = seeded.id;
    appendQuestions(jobId, ['验收标准是什么？']);
    assert.equal(listQuestions(jobId).filter((q) => q.answer === null).length, 1);

    const other = await scene.dispatch('/dev 我的回答', { memberOpenId: 'owner-2' });
    assert.match(other.replies.join('\n'), /请等待群主回答/);
    assert.equal(listQuestions(jobId).filter((q) => q.answer === null).length, 1);
    assert.equal(latestJob()?.status, 'clarifying');

    // Original owner answers; unusable analysis still finalizes with defaults.
    const answered = await scene.dispatch('/dev 需要集成测试');
    assert.match(answered.replies.join('\n'), /已按推荐默认进入开发队列/);
    assert.equal(latestJob()?.status, 'queued');
    assert.equal(latestJob()?.error, null);
    const questions = listQuestions(jobId);
    assert.equal(questions.filter((q) => q.answer === null).length, 0);
    assert.equal(questions[0]?.answer, '需要集成测试');
  } finally {
    await scene.close();
  }
});

/* ---------------------------------------------------------- persistence + API */

test('GET /api/dev/jobs：未登录 401；登录后返回任务；重启后 job/settings 仍在', async () => {
  const t = await createTestApp({ initialized: true });
  let rebuilt: TestApp['app'] | null = null;
  try {
    updateSettings({
      qqDevEnabled: true,
      qqDevGroupAllowlist: [DEV_GROUP],
      qqDevOwnerOpenIds: [OWNER],
      qqDevMaxRuntimeMinutes: 42,
    });
    const id = makeJob('persist-1', 'queued');
    assert.equal(getJob(id)?.status, 'queued');

    const anonymous = await new TestClient(t.app).get('/api/dev/jobs');
    assert.equal(anonymous.status, 401);

    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const listed = await t.client.get('/api/dev/jobs');
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const body = listed.body as { jobs: Array<{ id: number; status: string }>; total: number };
    assert.equal(body.total, 1);
    assert.equal(body.jobs[0]?.id, id);
    assert.equal(body.jobs[0]?.status, 'queued');

    const detail = await t.client.get(`/api/dev/jobs/${id}`);
    assert.equal(detail.status, 200);
    assert.equal((detail.body as { job: { id: number } }).job.id, id);
    assert.ok(Array.isArray((detail.body as { events: unknown[] }).events));

    const cancelled = await t.client.post(`/api/dev/jobs/${id}/cancel`);
    assert.equal(cancelled.status, 202, JSON.stringify(cancelled.body));
    assert.equal((cancelled.body as { job: { status: string } }).job.status, 'cancelled');

    // Simulate a process restart on the same dataDir.
    await t.app.close();
    resetSettingsCache();
    const app = (await buildApp({ config: t.config })).app;
    rebuilt = app;
    assert.equal(getJob(id)?.status, 'cancelled');
    const client = new TestClient(app);
    const relogin = await client.login('admin', 'test-password-123');
    assert.equal(relogin.status, 200);
    const settings = await client.get('/api/settings');
    assert.equal(settings.status, 200);
    const settingsBody = settings.body as {
      qqDevEnabled: boolean;
      qqDevMaxRuntimeMinutes: number;
      qqDevGroupAllowlist: string[];
      qqDevOwnerOpenIds: string[];
    };
    assert.equal(settingsBody.qqDevEnabled, true);
    assert.equal(settingsBody.qqDevMaxRuntimeMinutes, 42);
    assert.deepEqual(settingsBody.qqDevGroupAllowlist, [DEV_GROUP]);
    assert.deepEqual(settingsBody.qqDevOwnerOpenIds, [OWNER]);
    const jobsAfterRestart = await client.get('/api/dev/jobs');
    assert.equal(jobsAfterRestart.status, 200);
    assert.equal((jobsAfterRestart.body as { total: number }).total, 1);
  } finally {
    if (rebuilt) await rebuilt.close().catch(() => undefined);
    else await t.app.close().catch(() => undefined);
    resetSettingsCache();
    await rm(t.dataDir, { recursive: true, force: true });
  }
});

test('dev 请求不进入 enqueueForGroup，也不写 final reply', async () => {
  const scene = await createScene();
  try {
    resetQqWorkflowStateForTests();
    const message = nextMessage('/dev 加导出');
    const result = await enqueueIncomingMessage(message);
    assert.equal(result.kind, 'dev');
    assert.equal(result.queued, false);
    assert.equal(result.acked, true);
    assert.equal(pendingCommandsForGroup(DEV_GROUP), 0, 'dev 不得占用每群串行队列');

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(scene.fake.sent.filter((item) => item.kind === 'active').length, 0);
    const row = get<{ final_reply_sent: number; final_reply_state: string }>(
      'SELECT final_reply_sent, final_reply_state FROM qq_commands WHERE message_id = ?',
      message.messageId,
    );
    assert.equal(Number(row?.final_reply_sent), 0);
    assert.equal(row?.final_reply_state, 'none');
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------------------- list helper */

test('listJobs 支持状态过滤与分页', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    makeJob('list-1', 'queued');
    makeJob('list-2', 'cancelled');
    makeJob('list-3', 'queued');
    const queued = listJobs({ status: 'queued' });
    assert.equal(queued.total, 2);
    assert.ok(queued.jobs.every((job) => job.status === 'queued'));
    const page = listJobs({ limit: 1, offset: 1 });
    assert.equal(page.total, 3);
    assert.equal(page.jobs.length, 1);

    // limit=0 is clamped to a single row, not "unlimited".
    const zero = listJobs({ limit: 0 });
    assert.equal(zero.total, 3);
    assert.equal(zero.jobs.length, 1);
  } finally {
    await t.close();
  }
});

/* ------------------------------------------------------- Slice 2A additions */

test('状态机：testing → branch_ready 是终态，不能再迁移', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal(canTransitionDevJob('testing', 'branch_ready'), true);
    assert.equal(canTransitionDevJob('testing', 'merging'), true);
    assert.equal(canTransitionDevJob('branch_ready', 'merging'), false);

    const id = makeJob('branch-sm', 'testing');
    const ready = transition(id, 'branch_ready');
    assert.equal(ready.status, 'branch_ready');
    assert.ok(ready.finishedAt);
    assert.throws(() => transition(id, 'pushing'), /不能从 branch_ready 变为 pushing/);
  } finally {
    await t.close();
  }
});

test('settings：updateSettings 后缓存由独立表重建，PUT/GET 不回显重复项', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    updateSettings({
      qqDevGroupAllowlist: ['group-a', 'group-a', ' group-b ', ''],
      qqDevOwnerOpenIds: ['owner-a', 'owner-a', ''],
    });
    const direct = getSettings();
    assert.deepEqual(direct.qqDevGroupAllowlist, ['group-a', 'group-b']);
    assert.deepEqual(direct.qqDevOwnerOpenIds, ['owner-a']);

    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const put = await t.client.put('/api/settings', {
      qqDevGroupAllowlist: ['group-a', 'group-a'],
      qqDevOwnerOpenIds: ['owner-a', 'owner-a'],
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const body = put.body as { qqDevGroupAllowlist: string[]; qqDevOwnerOpenIds: string[] };
    assert.deepEqual(body.qqDevGroupAllowlist, ['group-a']);
    assert.deepEqual(body.qqDevOwnerOpenIds, ['owner-a']);

    const get2 = await t.client.get('/api/settings');
    assert.equal(get2.status, 200);
    const got = get2.body as { qqDevGroupAllowlist: string[]; qqDevOwnerOpenIds: string[] };
    assert.deepEqual(got.qqDevGroupAllowlist, ['group-a']);
    assert.deepEqual(got.qqDevOwnerOpenIds, ['owner-a']);

    const counts = get<{ groups: number; owners: number }>(
      `SELECT
         (SELECT COUNT(*) FROM qq_dev_group_allowlist) AS groups,
         (SELECT COUNT(*) FROM qq_dev_owner_allowlist) AS owners`,
    );
    assert.equal(Number(counts?.groups), 1);
    assert.equal(Number(counts?.owners), 1);

    // Round-trip through the DB cache reset must keep the deduplicated shape.
    resetSettingsCache();
    assert.deepEqual(getSettings().qqDevGroupAllowlist, ['group-a']);
  } finally {
    await t.close();
  }
});

test('限额：每群每小时上限与每日上限分别生效', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevHourlyPerGroup: 1, qqDevDailyLimit: 100 });
    const first = await scene.dispatch('/dev 第一个需求');
    assert.match(first.replies.join('\n'), /已加入开发队列/);
    await scene.dispatch('/dev 停止');
    const second = await scene.dispatch('/dev 第二个需求');
    assert.match(second.replies.join('\n'), /过于频繁/);
    assert.equal(jobCount(), 1);

    updateSettings({ qqDevHourlyPerGroup: 100, qqDevDailyLimit: 1 });
    // The cancelled first job already counts against today's limit.
    const third = await scene.dispatch('/dev 第三个需求');
    assert.match(third.replies.join('\n'), /今日开发任务已达上限/);
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});

test('限额：qqDevHourlyPerGroup=0 按 1 处理，不会变成无限制', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevHourlyPerGroup: 0, qqDevDailyLimit: 100 });
    await scene.dispatch('/dev 第一条');
    await scene.dispatch('/dev 停止');
    const blocked = await scene.dispatch('/dev 第二条');
    assert.match(blocked.replies.join('\n'), /过于频繁/);
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});

test('全局单活跃：别的群有活跃任务时新群也被拒绝', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevGroupAllowlist: [DEV_GROUP, 'group-dev-2'] });
    const first = await scene.dispatch('/dev 第一个需求');
    assert.match(first.replies.join('\n'), /已加入开发队列/);

    const other = await scene.dispatch('/dev 另一个群的需求', {
      groupOpenId: 'group-dev-2',
      messageId: 'other-group-msg-1',
    });
    assert.match(other.replies.join('\n'), /已有开发任务在进行/);
    assert.equal(jobCount(), 1);
  } finally {
    await scene.close();
  }
});

test('G1 阻断：push_failed/rollback_failed/deploy_interrupted 时新 brief 被拒绝', async () => {
  const scene = await createScene();
  try {
    const statuses = ['push_failed', 'rollback_failed', 'deploy_interrupted'] as const;
    for (const status of statuses) {
      const before = jobCount();
      const id = createJob({
        groupOpenId: DEV_GROUP,
        requesterOpenid: OWNER,
        requesterRole: 'owner',
        sourceMessageId: `blocking-${status}`,
        title: '上次部署未收尾',
        requestText: '上次部署未收尾',
        status,
      }).job.id;
      assert.equal(findBlockingDevJob()?.id, id);

      const result = await scene.dispatch(`/dev 新需求 ${status}`);
      assert.match(
        result.replies.join('\n'),
        new RegExp(`上一次自动上线未收尾，请先处理任务 #${id}`),
      );
      assert.equal(result.replies.length > 0, true);
      assert.equal(jobCount(), before + 1, '被阻断的 brief 不得新建任务');
    }
  } finally {
    await scene.close();
  }
});

test('终态任务取消返回 409，而不是改写状态', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const id = makeJob('terminal-cancel', 'pushing');
    transition(id, 'succeeded');
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const response = await t.client.post(`/api/dev/jobs/${id}/cancel`);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(getJob(id)?.status, 'succeeded');
    assert.throws(() => transition(id, 'cancelled'), /不能从 succeeded 变为 cancelled/);
  } finally {
    await t.close();
  }
});

test('终态 branch_ready 也不能再取消', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const id = makeJob('branch-cancel', 'testing');
    transition(id, 'branch_ready');
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const response = await t.client.post(`/api/dev/jobs/${id}/cancel`);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(getJob(id)?.status, 'branch_ready');
  } finally {
    await t.close();
  }
});
