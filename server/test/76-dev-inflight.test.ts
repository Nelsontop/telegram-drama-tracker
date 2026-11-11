/**
 * Slice 3B2 — in-flight lease reclaim exemption + verification mapping.
 *
 * `devTick()` is allowed to reclaim an expired lease only when the owning
 * process is gone. A job that this process is still executing must never be
 * requeued just because a long agent/verify step outlived the lease. The
 * in-memory `inFlight` set is the local truth for that; the worker store is
 * responsible for the cross-process case.
 *
 * The second half pins the verification mapping: `services/dev/**` changes keep
 * the Slice 3A/3B tests (70–75) in the M plan, while the out-of-process
 * finalizer script always escalates to L (full suite).
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { run } from '../src/db/index.ts';
import { createTestApp, waitFor, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createJob, getJob, listEvents } from '../src/services/dev/jobs.ts';
import type { DevDiffFile, GitOperationResult } from '../src/services/dev/git.ts';
import { type DevGit, type DevRunnerDeps } from '../src/services/dev/runner.ts';
import { selectVerification } from '../src/services/dev/verify.ts';
import {
  devTick,
  devWorkerInFlight,
  failCrashedJob,
  resetDevWorkerDepsForTests,
  setDevWorkerDepsForTests,
} from '../src/workers/dev-worker.ts';

/* ------------------------------------------------------------------ fakes */

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

function createFakeGit(): DevGit {
  const ok = (): GitOperationResult => ({ ok: true, error: null });
  const files: DevDiffFile[] = [{ path: 'server/src/services/coverage.ts', status: 'modified' }];
  return {
    async resolveRepoInfo() {
      return { ok: true, info: { root: '/repo', remoteUrl: '/remote.git' } };
    },
    async cloneJobRepo(options) {
      return {
        ok: true,
        jobDir: options.jobDir,
        branch: `auto/${options.jobId}`,
        baseSha: BASE_SHA,
        error: null,
      };
    },
    async cloneLocalBranch(options) {
      return { ok: true, dir: options.dir, headSha: HEAD_SHA, error: null };
    },
    async headSha() {
      return HEAD_SHA;
    },
    async isClean() {
      return true;
    },
    async diffFiles() {
      return files;
    },
    async diffText() {
      return 'diff --git a/server/src/services/coverage.ts b/server/src/services/coverage.ts\n+const x = 1;\n';
    },
    async commitCount() {
      return 1;
    },
    async pushBranch(_cwd, branch) {
      return { ok: true, branch, error: null };
    },
    async fetchOrigin() {
      return { ok: true, error: null };
    },
  };
}

interface Scene {
  t: TestApp;
  root: string;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqDevEnabled: true,
    qqDevAutoMergeEnabled: false,
    qqDevPhaseCEnabled: false,
    qqDevMaxRuntimeMinutes: 60,
  });
  const root = await mkdtemp(path.join(tmpdir(), 'dev-inflight-'));
  return {
    t,
    root,
    async close() {
      resetDevWorkerDepsForTests();
      await t.app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

let messageCounter = 0;

function queueJob(): number {
  messageCounter += 1;
  return createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `inflight-job-${messageCounter}`,
    title: '长任务租约',
    requestText: '长任务租约',
    status: 'queued',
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

function runnerDeps(root: string, agentRunner: DevRunnerDeps['agentRunner']): DevRunnerDeps {
  return {
    git: createFakeGit(),
    agentRunner,
    workspaceRoot: () => root,
    // No commands: the plan is already satisfied without spawning a suite.
    selectPlan: () => ({
      level: 'S',
      testFiles: [],
      commands: [],
      buildWeb: false,
      reason: 'inflight test plan',
    }),
  };
}

/* -------------------------------------------------------------------- tests */

test('inFlight：同一进程仍在执行的长任务，lease 过期也不被回收', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob();
    let releaseAgent: () => void = () => {};
    const agentGate = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    setDevWorkerDepsForTests({
      runner: runnerDeps(scene.root, async () => {
        await agentGate;
        return { ok: true };
      }),
    });

    await devTick();
    await waitFor(async () => getJob(jobId)?.status === 'running', {
      timeoutMs: 5000,
      label: 'agent running',
    });
    assert.deepEqual(devWorkerInFlight(), [jobId], '任务应登记为本进程 inFlight');

    const before = getJob(jobId);
    const attemptBefore = before?.attempt ?? 0;
    // Simulate a long verify/merge step whose lease lapsed before the next tick.
    run(
      'UPDATE dev_jobs SET lease_expires_at = ? WHERE id = ?',
      new Date(Date.now() - 60_000).toISOString(),
      jobId,
    );

    await devTick();

    const during = getJob(jobId);
    assert.equal(during?.status, 'running', 'inFlight 任务不得被改状态');
    assert.equal(during?.attempt, attemptBefore, 'inFlight 任务不得被重新领取');
    assert.equal(during?.leaseOwner, before?.leaseOwner, 'lease owner 不应被回收清空');
    const kinds = listEvents(jobId).map((event) => event.kind);
    assert.equal(kinds.includes('lease_expired'), false);
    assert.equal(kinds.includes('requeued'), false);
    assert.equal(kinds.includes('claim'), true, '首次 claim 仍应存在');
    assert.deepEqual(devWorkerInFlight(), [jobId]);

    // Let the "long" step finish and the worker drain normally.
    releaseAgent();
    await waitFor(async () => getJob(jobId)?.status === 'branch_ready', {
      timeoutMs: 5000,
      label: 'branch_ready',
    });
    await waitFor(async () => devWorkerInFlight().length === 0, { timeoutMs: 2000 });
    assert.equal(getJob(jobId)?.attempt, attemptBefore, '释放后也不应重复 claim');
  } finally {
    await scene.close();
  }
});

test('worker：执行器崩溃走统一终态（failed），保留既有 detail 文案', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob();
    run(
      "UPDATE dev_jobs SET status = 'running', lease_owner = 'dev-crashed', lease_expires_at = ? WHERE id = ?",
      new Date(Date.now() + 60_000).toISOString(),
      jobId,
    );
    const notices: string[] = [];
    failCrashedJob(jobId, new Error('boom'), (job, notice, detail) => {
      notices.push(`${job.id}:${notice}:${detail ?? ''}`);
      return true;
    });

    const job = getJob(jobId);
    assert.equal(job?.status, 'failed');
    assert.equal(job?.error, '执行器内部错误');
    assert.equal(job?.leaseOwner, null);
    assert.equal(job?.leaseExpiresAt, null);
    assert.deepEqual(notices, [`${jobId}:failed:执行器内部错误`]);

    const event = listEvents(jobId).find((item) => item.kind === 'worker_error');
    assert.ok(event, '崩溃本身必须留下 worker_error 事件');
    assert.match(event?.message ?? '', /执行器异常：boom/);
  } finally {
    await scene.close();
  }
});

test('worker：任务已终态时崩溃不再被吞掉（terminalize 抛出且不改写状态）', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob();
    run("UPDATE dev_jobs SET status = 'blocked' WHERE id = ?", jobId);
    const notices: string[] = [];
    const notifier = (job: { id: number }, notice: string, detail?: string | null): boolean => {
      notices.push(`${job.id}:${notice}:${detail ?? ''}`);
      return true;
    };

    assert.throws(
      () => failCrashedJob(jobId, new Error('after blocked'), notifier),
      /开发任务已结束（blocked）/,
    );
    assert.equal(getJob(jobId)?.status, 'blocked', '已终态任务不得被改写为 failed');
    assert.deepEqual(notices, [], '非法终态化不得发出通知');
    assert.ok(
      listEvents(jobId).some((item) => item.kind === 'worker_error'),
      '崩溃本身仍要留下事件',
    );
  } finally {
    await scene.close();
  }
});

test('verify 映射：services/dev/** 仍是 M，且覆盖 70–75', () => {
  const plan = selectVerification(['server/src/services/dev/runner.ts']);
  assert.equal(plan.level, 'M');
  const expected = [
    '70-dev-sandbox.test.ts',
    '71-dev-agent.test.ts',
    '72-dev-opencode.test.ts',
    '73-dev-health.test.ts',
    '74-dev-finalizer.test.ts',
    '75-dev-automerge.test.ts',
  ].map((file) => `server/test/${file}`);
  for (const file of expected) {
    assert.ok(plan.testFiles.includes(file), `缺少 ${file}: ${plan.testFiles.join(', ')}`);
  }
  assert.ok(plan.commands.some((command) => command.name === 'node-test'));
  assert.equal(plan.commands.some((command) => command.name === 'npm-test'), false);
});

test('verify 映射：scripts/dev-finalizer.mjs 变更必须 L（全量 npm test）', () => {
  const plan = selectVerification(['scripts/dev-finalizer.mjs']);
  assert.equal(plan.level, 'L');
  assert.ok(plan.commands.some((command) => command.name === 'npm-test'));
  assert.match(plan.reason, /finalizer/i);
  assert.equal(plan.commands.some((command) => command.name === 'node-test'), false);
});
