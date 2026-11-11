/**
 * Slice 2A — injectable dev executor.
 *
 * Everything external is faked: git operations, the agent runner and the
 * verification command runner. The DB is a real controlled test app, so job
 * transitions, evidence fields and `qq_commands` notices are asserted for real.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import {
  cancelJob,
  createJob,
  getJob,
  listEvents,
  noticeForStatus,
  terminalize,
  updateExecutionFields,
} from '../src/services/dev/jobs.ts';
import { devTerminalMessage, notifyDevJob } from '../src/services/dev/notify.ts';
import {
  disabledAgentRunner,
  runDevJob,
  type DevAgentRequest,
  type DevAgentRunner,
  type DevGit,
  type DevRunnerDeps,
} from '../src/services/dev/runner.ts';
import type { DevJobStatus } from '../src/services/dev/types.ts';
import type { DevDiffFile } from '../src/services/dev/git.ts';
import type { VerifyCommandRunner } from '../src/services/dev/verify.ts';
import {
  devTick,
  devWorkerInFlight,
  resetDevWorkerDepsForTests,
  setDevWorkerDepsForTests,
} from '../src/workers/dev-worker.ts';

/* ------------------------------------------------------------------ helpers */

interface FakeGitState {
  baseSha: string;
  headSha: string;
  commits: number;
  clean: boolean;
  files: DevDiffFile[];
  diff: string;
  pushOk: boolean;
  pushError: string | null;
}

interface FakeGit extends DevGit {
  state: FakeGitState;
  clonCalls: number;
  pushCalls: number;
  verifyCloneCalls: number;
}

function createFakeGit(overrides: Partial<FakeGitState> = {}): FakeGit {
  const state: FakeGitState = {
    baseSha: 'base-sha-1',
    headSha: 'head-sha-1',
    commits: 1,
    clean: true,
    files: [{ path: 'server/src/services/coverage.ts', status: 'modified' }],
    diff: 'diff --git a/server/src/services/coverage.ts b/server/src/services/coverage.ts\n+const x = 1;\n',
    pushOk: true,
    pushError: null,
    ...overrides,
  };
  const fake: FakeGit = {
    state,
    clonCalls: 0,
    pushCalls: 0,
    verifyCloneCalls: 0,
    async resolveRepoInfo() {
      return { ok: true, info: { root: '/repo', remoteUrl: '/remote.git' } };
    },
    async cloneJobRepo(options) {
      fake.clonCalls += 1;
      return {
        ok: true,
        jobDir: options.jobDir,
        branch: `auto/${options.jobId}`,
        baseSha: state.baseSha,
        error: null,
      };
    },
    async cloneLocalBranch(options) {
      fake.verifyCloneCalls += 1;
      return { ok: true, dir: options.dir, headSha: state.headSha, error: null };
    },
    async headSha() {
      return state.headSha;
    },
    async isClean() {
      return state.clean;
    },
    async diffFiles() {
      return state.files;
    },
    async diffText() {
      return state.diff;
    },
    async commitCount() {
      return state.commits;
    },
    async pushBranch(_cwd, branch) {
      fake.pushCalls += 1;
      return state.pushOk
        ? { ok: true, branch, error: null }
        : {
            ok: false,
            branch,
            error: {
              code: 'command_failed',
              message: state.pushError ?? 'push failed',
              stderrTail: state.pushError ?? 'push failed',
              exitCode: 1,
            },
          };
    },
    async fetchOrigin() {
      return { ok: true, error: null };
    },
  };
  return fake;
}

function passingVerifyRunner(seen: string[]): VerifyCommandRunner {
  return async (command) => {
    seen.push(command.name);
    return { ok: true, code: 0, timedOut: false, durationMs: 1, error: null };
  };
}

let messageCounter = 0;

function seedCommand(): number {
  messageCounter += 1;
  const stamp = nowIso();
  return run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, member_openid, member_role, raw_text,
        command, state, reply_count, created_at, updated_at)
     VALUES ('official', 'group-dev', ?, 'owner-1', 'owner', '/dev 测试',
        'dev', 'received', 0, ?, ?)`,
    `runner-msg-${messageCounter}`,
    stamp,
    stamp,
  ).lastInsertRowid;
}

function queueJob(commandId: number | null, status: DevJobStatus = 'queued'): number {
  messageCounter += 1;
  return createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `runner-job-${messageCounter}`,
    commandId,
    title: '测试任务',
    requestText: '测试需求',
    status,
    brief: {
      goal: '目标',
      current: '现状',
      expected: '期望',
      acceptance: '验收',
      outOfScope: '范围外',
      risk: '低',
    },
    risk: '低',
  }).job.id;
}

interface Scene {
  t: TestApp;
  root: string;
  deps(overrides?: Partial<DevRunnerDeps>): DevRunnerDeps;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqDevEnabled: true,
    qqDevAutoMergeEnabled: false,
    qqDevMaxRuntimeMinutes: 60,
  });
  const root = await mkdtemp(path.join(tmpdir(), 'dev-runner-'));
  return {
    t,
    root,
    deps(overrides = {}) {
      return {
        git: createFakeGit(),
        agentRunner: async () => ({ ok: true }),
        verifyRunner: passingVerifyRunner([]),
        workspaceRoot: () => root,
        ...overrides,
      };
    },
    async close() {
      resetDevWorkerDepsForTests();
      await t.app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function replyRow(commandId: number): { text: string | null; state: string; sent: number } {
  const row = get<{ final_reply_text: string | null; final_reply_state: string; final_reply_sent: number }>(
    'SELECT final_reply_text, final_reply_state, final_reply_sent FROM qq_commands WHERE id = ?',
    commandId,
  );
  return {
    text: row?.final_reply_text ?? null,
    state: row?.final_reply_state ?? 'missing',
    sent: Number(row?.final_reply_sent ?? 0),
  };
}

/* -------------------------------------------------------------------- happy */

test('runner：queued → provisioning → running → testing → branch_ready，push 分支不合并', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = queueJob(commandId);
    const git = createFakeGit();
    const seen: string[] = [];

    const result = await runDevJob(
      jobId,
      scene.deps({ git, verifyRunner: passingVerifyRunner(seen) }),
    );

    assert.equal(result.ok, true, result.error ?? '');
    assert.equal(result.status, 'branch_ready');
    assert.equal(result.pushed, true);
    assert.equal(result.merged, false);

    const job = getJob(jobId);
    assert.equal(job?.status, 'branch_ready');
    assert.equal(job?.branch, `auto/${jobId}`);
    assert.equal(job?.baseSha, 'base-sha-1');
    assert.equal(job?.headSha, 'head-sha-1');
    assert.equal(job?.verifyLevel, 'S');
    assert.ok(job?.worktreePath?.endsWith(path.join(String(jobId), 'repo')));
    assert.ok(job?.logPath?.endsWith(path.join(String(jobId), 'logs')));
    assert.equal(git.pushCalls, 1);
    assert.equal(git.clonCalls, 1);
    assert.equal(git.verifyCloneCalls, 1);
    assert.deepEqual(seen, ['node-test', 'tsc']);

    const kinds = listEvents(jobId).map((event) => event.kind);
    for (const kind of ['claim', 'clone', 'running', 'testing', 'verify', 'push', 'branch_ready']) {
      assert.ok(kinds.includes(kind), `缺少事件 ${kind}: ${kinds.join(',')}`);
    }

    const reply = replyRow(commandId);
    assert.equal(reply.state, 'pending');
    assert.equal(reply.sent, 0);
    assert.match(reply.text ?? '', new RegExp(`#${jobId}`));
    assert.match(reply.text ?? '', /分支/);
  } finally {
    await scene.close();
  }
});

test('runner：autoMerge 打开但 Phase C 未开启，L 级改动只到 branch_ready 并记录 phase_c_required', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: false });
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({
      files: [{ path: 'server/src/app.ts', status: 'modified' }],
      diff: 'diff --git a/server/src/app.ts b/server/src/app.ts\n+const x = 1;\n',
    });
    const result = await runDevJob(jobId, scene.deps({ git }));
    assert.equal(result.status, 'branch_ready');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'branch_ready');
    const kinds = listEvents(jobId).map((event) => event.kind);
    assert.ok(kinds.includes('phase_c_required'));
    assert.equal(kinds.includes('merging'), false);
  } finally {
    updateSettings({ qqDevAutoMergeEnabled: false, qqDevPhaseCEnabled: false });
    await scene.close();
  }
});

/* ----------------------------------------------------------------- failures */

test('runner：agent 失败 → failed，并写 pending 通知', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = queueJob(commandId);
    const git = createFakeGit();
    const result = await runDevJob(
      jobId,
      scene.deps({ git, agentRunner: async () => ({ ok: false, error: 'agent boom' }) }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.equal(getJob(jobId)?.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /agent boom/);
    assert.equal(git.pushCalls, 0);
    const reply = replyRow(commandId);
    assert.equal(reply.state, 'pending');
    assert.match(reply.text ?? '', new RegExp(`#${jobId}`));
    assert.match(reply.text ?? '', /失败/);
  } finally {
    await scene.close();
  }
});

test('runner：agent 无新提交 → failed', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ commits: 0 });
    const result = await runDevJob(jobId, scene.deps({ git }));
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /未产生新提交/);
    assert.equal(git.pushCalls, 0);
  } finally {
    await scene.close();
  }
});

test('runner：工作区脏（含未跟踪）→ failed', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ clean: false });
    const result = await runDevJob(jobId, scene.deps({ git }));
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /未提交改动/);
    assert.equal(git.pushCalls, 0);
  } finally {
    await scene.close();
  }
});

test('runner：policy 失败 → failed，且不进入验收/推送', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ files: [{ path: '.env', status: 'added' }] });
    const seen: string[] = [];
    const result = await runDevJob(
      jobId,
      scene.deps({ git, verifyRunner: passingVerifyRunner(seen) }),
    );
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /策略拒绝/);
    assert.match(getJob(jobId)?.error ?? '', /forbidden_path/);
    assert.equal(git.pushCalls, 0);
    assert.deepEqual(seen, []);
    assert.ok(listEvents(jobId).some((event) => event.kind === 'policy_violation'));
  } finally {
    await scene.close();
  }
});

test('runner：策略失败且有 session → 恰好自修一轮，通过后继续验收与推送', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ files: [{ path: '.env', status: 'added' }] });
    const calls: DevAgentRequest[] = [];
    const agentRunner: DevAgentRunner = async (request) => {
      calls.push(request);
      if (calls.length === 1) return { ok: true, sessionId: 'ses-repair-1' };
      // 自修轮：把违规文件换成正常源码改动
      git.state.files = [{ path: 'server/src/services/coverage.ts', status: 'modified' }];
      git.state.diff = [
        'diff --git a/server/src/services/coverage.ts b/server/src/services/coverage.ts',
        '+const x = 2;',
        '',
      ].join('\n');
      return { ok: true, sessionId: 'ses-repair-1' };
    };
    const seen: string[] = [];
    const result = await runDevJob(
      jobId,
      scene.deps({ git, agentRunner, verifyRunner: passingVerifyRunner(seen) }),
    );

    assert.equal(result.status, 'branch_ready', result.error ?? '');
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2, '只允许一次自修');
    assert.equal(calls[1]?.repair?.sessionId, 'ses-repair-1');
    assert.ok((calls[1]?.repair?.reasons.length ?? 0) > 0, '自修必须携带违规原因');
    assert.ok(calls[1]?.signal, '自修轮必须带 AbortSignal');
    assert.deepEqual(seen, ['node-test', 'tsc']);
    assert.equal(git.pushCalls, 1);
    const kinds = listEvents(jobId).map((event) => event.kind);
    assert.ok(kinds.includes('policy_repair'), kinds.join(','));
  } finally {
    await scene.close();
  }
});

test('runner：自修后仍违规 → failed，错误以策略拒绝开头，不进入验收/推送', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ files: [{ path: '.env', status: 'added' }] });
    const calls: DevAgentRequest[] = [];
    const agentRunner: DevAgentRunner = async (request) => {
      calls.push(request);
      return { ok: true, sessionId: 'ses-repair-2' };
    };
    const seen: string[] = [];
    const result = await runDevJob(
      jobId,
      scene.deps({ git, agentRunner, verifyRunner: passingVerifyRunner(seen) }),
    );

    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /^策略拒绝/);
    assert.equal(calls.length, 2);
    assert.equal(git.pushCalls, 0);
    assert.deepEqual(seen, []);
    const kinds = listEvents(jobId).map((event) => event.kind);
    assert.equal(kinds.includes('testing'), false, '不允进入验收');
  } finally {
    await scene.close();
  }
});

test('runner：策略失败且无 session → 不重试，直接 failed', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ files: [{ path: '.env', status: 'added' }] });
    const calls: DevAgentRequest[] = [];
    const agentRunner: DevAgentRunner = async (request) => {
      calls.push(request);
      return { ok: true };
    };
    const result = await runDevJob(jobId, scene.deps({ git, agentRunner }));
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /^策略拒绝/);
    assert.equal(calls.length, 1);
    assert.equal(git.pushCalls, 0);
    const kinds = listEvents(jobId).map((event) => event.kind);
    assert.equal(kinds.includes('policy_repair'), false);
  } finally {
    await scene.close();
  }
});

test('runner：自修期间取消 → cancelled，不继续验收/推送', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit({ files: [{ path: '.env', status: 'added' }] });
    let calls = 0;
    let secondStartedResolve: (() => void) | null = null;
    const secondStarted = new Promise<void>((resolve) => {
      secondStartedResolve = resolve;
    });
    const agentRunner: DevAgentRunner = async (request) => {
      calls += 1;
      if (calls === 1) return { ok: true, sessionId: 'ses-cancel-1' };
      secondStartedResolve?.();
      await new Promise<void>((resolve) => {
        if (!request.signal) {
          resolve();
          return;
        }
        request.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { ok: false, cancelled: true, error: 'agent_cancelled' };
    };
    const seen: string[] = [];
    const promise = runDevJob(
      jobId,
      scene.deps({ git, agentRunner, verifyRunner: passingVerifyRunner(seen) }),
    );
    await secondStarted;
    cancelJob(jobId, 'cancelled_by_owner');
    const result = await promise;

    assert.equal(result.status, 'cancelled');
    assert.equal(getJob(jobId)?.status, 'cancelled');
    assert.equal(calls, 2);
    assert.equal(git.pushCalls, 0);
    assert.deepEqual(seen, []);
  } finally {
    await scene.close();
  }
});

test('runner：验收失败 → failed，分支不推送', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const git = createFakeGit();
    const failing: VerifyCommandRunner = async (command) =>
      command.name === 'tsc'
        ? { ok: false, code: 2, timedOut: false, durationMs: 1, error: null }
        : { ok: true, code: 0, timedOut: false, durationMs: 1, error: null };
    const result = await runDevJob(jobId, scene.deps({ git, verifyRunner: failing }));
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /验收失败/);
    assert.match(getJob(jobId)?.error ?? '', /tsc/);
    assert.equal(getJob(jobId)?.verifyLevel, 'S');
    assert.equal(git.pushCalls, 0);
  } finally {
    await scene.close();
  }
});

/* ----------------------------------------------------------- cancel/timeout */

test('runner：运行中取消 → cancelled，不推送、不发终态通知', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = queueJob(commandId);
    const git = createFakeGit();
    const release: { fn: (() => void) | null } = { fn: null };
    let startedResolve: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const agentRunner: DevAgentRunner = async () => {
      startedResolve?.();
      await new Promise<void>((resolve) => {
        release.fn = resolve;
      });
      return { ok: true };
    };
    const promise = runDevJob(jobId, scene.deps({ git, agentRunner }));
    await started;
    assert.equal(getJob(jobId)?.status, 'running');
    cancelJob(jobId, 'cancelled_by_owner');
    release.fn?.();
    const result = await promise;
    assert.equal(result.status, 'cancelled');
    assert.equal(getJob(jobId)?.status, 'cancelled');
    assert.equal(git.pushCalls, 0);
    // The owner already received the /dev 停止 reply; no second notice.
    assert.equal(replyRow(commandId).text, null);
  } finally {
    await scene.close();
  }
});

test('runner：超过 wall clock → timed_out，并写通知', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = queueJob(commandId);
    let now = new Date('2026-01-01T00:00:00.000Z');
    const git = createFakeGit();
    const agentRunner: DevAgentRunner = async () => {
      now = new Date(now.getTime() + 61 * 60_000);
      return { ok: true };
    };
    const result = await runDevJob(
      jobId,
      scene.deps({ git, agentRunner, clock: () => now }),
    );
    assert.equal(result.status, 'timed_out');
    assert.equal(getJob(jobId)?.status, 'timed_out');
    assert.equal(git.pushCalls, 0);
    const reply = replyRow(commandId);
    assert.equal(reply.state, 'pending');
    assert.match(reply.text ?? '', /超时/);
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------------- default/state */

test('runner：默认 agentRunner 明确失败，不伪造成功', async () => {
  const scene = await createScene();
  try {
    assert.equal(
      (
        await disabledAgentRunner({
          jobId: 0,
          branch: 'auto/0',
          repoDir: '',
          briefPath: '',
          logDir: '',
          timeoutMs: 1,
          job: {
            id: 0,
            groupOpenId: '',
            requesterOpenId: '',
            requesterRole: 'owner',
            sourceMessageId: '',
            commandId: null,
            title: '',
            requestText: '',
            brief: null,
            risk: null,
            status: 'queued',
            clarifyRound: 0,
            clarifyExpiresAt: null,
            branch: null,
            worktreePath: null,
            baseSha: null,
            headSha: null,
            prevMainSha: null,
            mergeSha: null,
            opencodeSessionId: null,
            opencodePid: null,
            attempt: 0,
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
            deadlineAt: null,
            verifyLevel: null,
            logPath: null,
            error: null,
            createdAt: '',
            updatedAt: '',
            finishedAt: null,
          },
        })
      ).ok,
      false,
    );
    const jobId = queueJob(seedCommand());
    const result = await runDevJob(jobId, {
      git: createFakeGit(),
      verifyRunner: passingVerifyRunner([]),
      workspaceRoot: () => scene.root,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /真实执行器未启用/);
    assert.equal(getJob(jobId)?.status, 'failed');
  } finally {
    await scene.close();
  }
});

test('runner：非 queued 状态直接拒绝，不改状态', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand(), 'received');
    const result = await runDevJob(jobId, scene.deps());
    assert.equal(result.ok, false);
    assert.equal(result.status, 'received');
    assert.equal(getJob(jobId)?.status, 'received');
  } finally {
    await scene.close();
  }
});

test('notify：无 commandId 时不写库；已有终态回复不改写', async () => {
  const scene = await createScene();
  try {
    assert.equal(notifyDevJob({ id: 99, commandId: null }, 'failed', 'x'), false);
    const commandId = seedCommand();
    run('UPDATE qq_commands SET final_reply_sent = 1 WHERE id = ?', commandId);
    assert.equal(notifyDevJob({ id: 100, commandId }, 'branch_ready'), false);
    assert.equal(replyRow(commandId).text, null);
    assert.match(devTerminalMessage(7, 'branch_ready'), /#7/);
    assert.match(devTerminalMessage(7, 'failed', 'boom'), /boom/);
  } finally {
    await scene.close();
  }
});

/* --------------------------------------------------------- terminal hand-off */

test('noticeForStatus：blocked 有自己的通知类型，其余终态折叠为 failed', () => {
  assert.equal(noticeForStatus('blocked'), 'blocked');
  assert.equal(noticeForStatus('branch_ready'), 'branch_ready');
  assert.equal(noticeForStatus('paused'), 'paused');
  assert.equal(noticeForStatus('timed_out'), 'timed_out');
  for (const status of ['failed', 'superseded', 'deploy_failed', 'succeeded', 'cancelled'] as const) {
    assert.equal(noticeForStatus(status), 'failed', status);
  }

  const text = devTerminalMessage(7, 'blocked', 'live 工作区不干净');
  assert.match(text, /#7/);
  assert.match(text, /自动上线未执行/);
  assert.doesNotMatch(text, /失败/);
});

test('terminalize：六种终态各一次调用，写库 / 清租约 / 通知 / 返回值一致', async () => {
  const scene = await createScene();
  try {
    const cases: Array<{ status: DevJobStatus; from: DevJobStatus }> = [
      { status: 'branch_ready', from: 'testing' },
      { status: 'failed', from: 'running' },
      { status: 'timed_out', from: 'running' },
      { status: 'blocked', from: 'running' },
      { status: 'superseded', from: 'running' },
      { status: 'deploy_failed', from: 'restarting' },
    ];
    for (const entry of cases) {
      const jobId = queueJob(null, entry.from);
      run(
        'UPDATE dev_jobs SET lease_owner = ?, lease_expires_at = ? WHERE id = ?',
        'dev-old-owner',
        new Date(Date.now() + 60_000).toISOString(),
        jobId,
      );
      const notices: string[] = [];
      const notifier = (
        job: { id: number },
        notice: string,
        detail?: string | null,
      ): boolean => {
        notices.push(`${job.id}:${notice}:${detail ?? ''}`);
        return true;
      };
      const detail = entry.status === 'branch_ready' ? null : `detail-${entry.status}`;
      const result = terminalize(
        jobId,
        entry.status === 'branch_ready'
          ? { status: entry.status, pushed: true }
          : { status: entry.status, detail, pushed: true, merged: false },
        notifier,
      );

      const job = getJob(jobId);
      assert.equal(job?.status, entry.status, entry.status);
      assert.ok(job?.finishedAt, `${entry.status} 必须写 finished_at`);
      assert.equal(job?.leaseOwner, null, `${entry.status} 必须清租约`);
      assert.equal(job?.leaseExpiresAt, null, `${entry.status} 必须清租约`);
      assert.equal(job?.error, entry.status === 'branch_ready' ? null : detail);

      assert.equal(result.jobId, jobId);
      assert.equal(result.status, entry.status);
      assert.equal(result.ok, entry.status === 'branch_ready');
      assert.equal(result.error, entry.status === 'branch_ready' ? null : detail);
      assert.equal(result.pushed, true);
      assert.equal(result.merged, false);
      assert.deepEqual(notices, [`${jobId}:${noticeForStatus(entry.status)}:${detail ?? ''}`]);
    }
  } finally {
    await scene.close();
  }
});

test('terminalize：已终态或不存在时抛出，不静默改写', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(null, 'running');
    terminalize(jobId, { status: 'failed', detail: 'first' }, () => true);
    assert.throws(
      () => terminalize(jobId, { status: 'timed_out', detail: 'second' }, () => true),
      /开发任务已结束（failed）/,
    );
    assert.equal(getJob(jobId)?.status, 'failed');
    assert.equal(getJob(jobId)?.error, 'first');

    assert.throws(
      () => terminalize(999_999, { status: 'failed', detail: 'x' }, () => true),
      /开发任务不存在/,
    );
  } finally {
    await scene.close();
  }
});

/* -------------------------------------------------------------------- worker */

test('worker：开关关闭时 tick 立即返回，不领取任务', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevEnabled: false });
    const jobId = queueJob(seedCommand());
    setDevWorkerDepsForTests({ runner: scene.deps() });
    await devTick();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(getJob(jobId)?.status, 'queued');
    assert.deepEqual(devWorkerInFlight(), []);
  } finally {
    await scene.close();
  }
});

test('worker：tick 不等待长任务，后台完成到 branch_ready', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand());
    const started: number[] = [];
    setDevWorkerDepsForTests({ runner: scene.deps(), onStarted: (id) => started.push(id) });
    await devTick();
    assert.deepEqual(started, [jobId]);
    await waitFor(async () => getJob(jobId)?.status === 'branch_ready', {
      timeoutMs: 5000,
      label: 'branch_ready',
    });
    await waitFor(async () => devWorkerInFlight().length === 0, { timeoutMs: 2000 });
  } finally {
    await scene.close();
  }
});

test('worker：过期 lease 且重试耗尽 → failed 并通知', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = queueJob(commandId, 'running');
    updateExecutionFields(jobId, { branch: 'auto/x' });
    run(
      `UPDATE dev_jobs SET attempt = 2, lease_owner = 'dead', lease_expires_at = ? WHERE id = ?`,
      new Date(Date.now() - 60_000).toISOString(),
      jobId,
    );
    const notices: string[] = [];
    setDevWorkerDepsForTests({
      runner: scene.deps(),
      notify: (job, notice) => {
        notices.push(`${job.id}:${notice}`);
        return true;
      },
    });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /interrupted_retry_exhausted/);
    assert.deepEqual(notices, [`${jobId}:failed`]);
  } finally {
    await scene.close();
  }
});

test('worker：过期 lease 未耗尽重试 → 重新排队后被领取', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob(seedCommand(), 'provisioning');
    run(
      `UPDATE dev_jobs SET attempt = 0, lease_owner = 'dead', lease_expires_at = ? WHERE id = ?`,
      new Date(Date.now() - 60_000).toISOString(),
      jobId,
    );
    setDevWorkerDepsForTests({ runner: scene.deps() });
    await devTick();
    await waitFor(async () => getJob(jobId)?.status === 'branch_ready', {
      timeoutMs: 5000,
      label: 'requeued and finished',
    });
    assert.equal(getJob(jobId)?.attempt, 1);
  } finally {
    await scene.close();
  }
});

test('worker：澄清超时 → paused 并发送暂停通知', async () => {
  const scene = await createScene();
  try {
    const commandId = seedCommand();
    const jobId = createJob({
      groupOpenId: 'group-dev',
      requesterOpenid: 'owner-1',
      requesterRole: 'owner',
      sourceMessageId: `clarify-${Date.now()}`,
      commandId,
      title: '澄清任务',
      requestText: '需求',
      status: 'clarifying',
      clarifyExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    }).job.id;
    const notices: string[] = [];
    setDevWorkerDepsForTests({
      notify: (job, notice) => {
        notices.push(`${job.id}:${notice}`);
        return true;
      },
    });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'paused');
    assert.deepEqual(notices, [`${jobId}:paused`]);
  } finally {
    await scene.close();
  }
});

test('settings：updateSettings 后缓存从独立表重建（去重/去空）', async () => {
  const scene = await createScene();
  try {
    updateSettings({
      qqDevGroupAllowlist: ['group-a', 'group-a', ' group-b ', ''],
      qqDevOwnerOpenIds: ['owner-a', 'owner-a', ''],
    });
    const settings = getSettings();
    assert.deepEqual(settings.qqDevGroupAllowlist, ['group-a', 'group-b']);
    assert.deepEqual(settings.qqDevOwnerOpenIds, ['owner-a']);
    const counts = get<{ groups: number; owners: number }>(
      `SELECT
         (SELECT COUNT(*) FROM qq_dev_group_allowlist) AS groups,
         (SELECT COUNT(*) FROM qq_dev_owner_allowlist) AS owners`,
    );
    assert.equal(Number(counts?.groups), 2);
    assert.equal(Number(counts?.owners), 1);
  } finally {
    await scene.close();
  }
});
