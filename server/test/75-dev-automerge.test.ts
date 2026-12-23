/**
 * Slice 3B1 — Phase B/C auto-merge gate, preflight and finalizer hand-off.
 *
 * Everything external is faked: git, verification and `systemd-run`
 * (`launchFinalizer`). The DB is a real controlled test app, so transitions,
 * the global merge lease and the evidence columns are asserted for real.
 *
 * Preflight resync: when `origin/main` advanced since the job's base, the
 * executor merges main into the job branch, re-applies the diff policy,
 * re-runs verification against the new base and only then fast-forwards main.
 *
 * The executor never restarts the service or pushes `main`; those belong to the
 * finalizer (asserted by "no such call exists" + launch options).
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { get, run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';
import { updateSettings } from '../src/services/settings.ts';
import {
  claimMergeLock,
  createJob,
  findBlockingDevJob,
  getJob,
  listEvents,
  releaseMergeLock,
} from '../src/services/dev/jobs.ts';
import type { LaunchFinalizerOptions } from '../src/services/dev/deploy.ts';
import type { DevDiffFile, GitOperationResult } from '../src/services/dev/git.ts';
import { devTerminalMessage } from '../src/services/dev/notify.ts';
import {
  runDevJob,
  type DevDeployTarget,
  type DevGit,
  type DevRunnerDeps,
} from '../src/services/dev/runner.ts';
import type { VerifyLevel } from '../src/services/dev/verify.ts';
import type { DevJobStatus } from '../src/services/dev/types.ts';
import {
  devTick,
  resetDevWorkerDepsForTests,
  setDevWorkerDepsForTests,
} from '../src/workers/dev-worker.ts';

/* ------------------------------------------------------------------ fakes */

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const ADVANCED_SHA = 'c'.repeat(40);
const ADVANCED2_SHA = 'd'.repeat(40);
const RESYNCED_SHA = 'e'.repeat(40);
const RESYNCED2_SHA = 'f'.repeat(40);

interface FakeGitState {
  baseSha: string;
  headSha: string;
  commits: number;
  cleanWorktree: boolean;
  files: DevDiffFile[];
  diff: string;
  pushOk: boolean;
  liveStatus: string | null;
  liveHead: string | null;
  remoteMain: string | null;
  branchTip: string | null;
  knownMigrations: string[] | null;
  mergeOk: boolean;
  resetOk: boolean;
  /** Preflight resync: merge --no-ff origin/main succeeds or hits conflicts. */
  mergeNoFfOk: boolean;
  conflictFiles: string[];
  /** Successive resync merge tips (each resync consumes one). */
  mergeNoFfQueue?: string[];
  /** When true, a branch push makes FETCH_HEAD follow the new head. */
  pushFollowsHead?: boolean;
  /** Per-call overrides; each preflight loop consumes one entry. */
  liveHeadQueue?: string[];
  remoteMainQueue?: string[];
}

interface FakeGit extends DevGit {
  state: FakeGitState;
  calls: string[];
  mergeRefs: string[];
  mergeNoFfRefs: string[];
  mergeAbortCalls: number;
  diffBases: string[];
  resetShas: string[];
  pushCalls: number;
}

function createFakeGit(overrides: Partial<FakeGitState> = {}): FakeGit {
  const state: FakeGitState = {
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    commits: 1,
    cleanWorktree: true,
    files: [{ path: 'server/src/services/coverage.ts', status: 'modified' }],
    diff: 'diff --git a/server/src/services/coverage.ts b/server/src/services/coverage.ts\n+const x = 1;\n',
    pushOk: true,
    liveStatus: '',
    liveHead: BASE_SHA,
    remoteMain: BASE_SHA,
    branchTip: HEAD_SHA,
    knownMigrations: ['026_qq_dev_jobs.sql'],
    mergeOk: true,
    resetOk: true,
    mergeNoFfOk: true,
    conflictFiles: [],
    ...overrides,
  };
  const ok = (): GitOperationResult => ({ ok: true, error: null });
  const fake: FakeGit = {
    state,
    calls: [],
    mergeRefs: [],
    mergeNoFfRefs: [],
    mergeAbortCalls: 0,
    diffBases: [],
    resetShas: [],
    pushCalls: 0,
    async resolveRepoInfo() {
      return { ok: true, info: { root: '/live-repo', remoteUrl: '/remote.git' } };
    },
    async cloneJobRepo(options) {
      return {
        ok: true,
        jobDir: options.jobDir,
        branch: `auto/${options.jobId}`,
        baseSha: state.baseSha,
        error: null,
      };
    },
    async cloneLocalBranch(options) {
      return { ok: true, dir: options.dir, headSha: state.headSha, error: null };
    },
    async headSha() {
      return state.headSha;
    },
    async isClean() {
      return state.cleanWorktree;
    },
    async diffFiles(_cwd, baseRef) {
      fake.diffBases.push(baseRef);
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
      if (state.pushOk && state.pushFollowsHead) state.branchTip = state.headSha;
      return state.pushOk
        ? { ok: true, branch, error: null }
        : {
            ok: false,
            branch,
            error: {
              code: 'command_failed',
              message: 'push failed',
              stderrTail: 'push failed',
              exitCode: 1,
            },
          };
    },
    async fetchOrigin() {
      return { ok: true, error: null };
    },
    async statusPorcelain() {
      fake.calls.push('status');
      return state.liveStatus;
    },
    async revParse(_cwd, ref) {
      fake.calls.push(`rev-parse:${ref}`);
      if (ref === 'HEAD') {
        const queued = state.liveHeadQueue?.shift();
        return queued ?? state.liveHead;
      }
      if (ref === 'FETCH_HEAD') return state.branchTip;
      return null;
    },
    async remoteHead() {
      fake.calls.push('remote-head');
      const queued = state.remoteMainQueue?.shift();
      return queued ?? state.remoteMain;
    },
    async lsTreeFiles() {
      fake.calls.push('ls-tree');
      return state.knownMigrations;
    },
    async mergeFfOnly(_cwd, ref) {
      fake.calls.push(`merge:${ref}`);
      fake.mergeRefs.push(ref);
      if (!state.mergeOk) {
        return {
          ok: false,
          error: {
            code: 'command_failed',
            message: 'not possible to fast-forward',
            stderrTail: 'not possible to fast-forward',
            exitCode: 128,
          },
        };
      }
      return ok();
    },
    async mergeNoFf(_cwd, ref) {
      fake.calls.push(`merge-no-ff:${ref}`);
      fake.mergeNoFfRefs.push(ref);
      if (!state.mergeNoFfOk) {
        return {
          ok: false,
          error: {
            code: 'command_failed',
            message: 'Automatic merge failed; fix conflicts and then commit the result.',
            stderrTail: 'CONFLICT (content): Merge conflict',
            exitCode: 1,
          },
          conflictFiles: state.conflictFiles,
        };
      }
      state.headSha = state.mergeNoFfQueue?.shift() ?? RESYNCED_SHA;
      return { ok: true, error: null, conflictFiles: [] };
    },
    async mergeAbort() {
      fake.mergeAbortCalls += 1;
      return ok();
    },
    async resetHard(_cwd, sha) {
      fake.calls.push(`reset:${sha}`);
      fake.resetShas.push(sha);
      if (!state.resetOk) {
        return {
          ok: false,
          error: {
            code: 'command_failed',
            message: 'reset failed',
            stderrTail: 'reset failed',
            exitCode: 1,
          },
        };
      }
      return ok();
    },
  };
  return fake;
}

const DEPLOY_TARGET: DevDeployTarget = {
  repoRoot: '/live-repo',
  dbPath: '/live-repo/data/app.db',
  service: 'drama-tracker.service',
  port: 8787,
  expectedSchema: '026_qq_dev_jobs.sql',
};

interface Scene {
  t: TestApp;
  root: string;
  deps(
    git: FakeGit,
    overrides?: Partial<DevRunnerDeps> & { launchOk?: boolean },
  ): DevRunnerDeps & { launches: LaunchFinalizerOptions[]; notices: string[] };
  close(): Promise<void>;
}

let messageCounter = 0;

function queueJob(commandId: number | null = null): number {
  messageCounter += 1;
  return createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `automerge-job-${messageCounter}`,
    commandId,
    title: '自动合并测试',
    requestText: '测试自动合并',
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

function queueWatchdogJob(): number {
  messageCounter += 1;
  return createJob({
    groupOpenId: 'watchdog',
    requesterOpenid: 'watchdog',
    requesterRole: 'system',
    sourceMessageId: `watchdog:test-incident:${messageCounter}`,
    commandId: null,
    title: '值守自动修复测试',
    requestText: '修复值守异常',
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

function modifiedDiff(file: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-const x = 1;',
    '+const x = 2;',
    '',
  ].join('\n');
}

function planFor(level: VerifyLevel) {
  return {
    level,
    testFiles: [],
    commands: [],
    buildWeb: false,
    reason: 'test plan',
  };
}

async function createScene(): Promise<Scene> {
  const t = await createTestApp({ initialized: true });
  updateSettings({
    qqDevEnabled: true,
    qqDevAutoMergeEnabled: false,
    qqDevPhaseCEnabled: false,
    qqDevMaxRuntimeMinutes: 60,
  });
  const root = await mkdtemp(path.join(tmpdir(), 'dev-automerge-'));
  return {
    t,
    root,
    deps(git, overrides = {}) {
      const launches: LaunchFinalizerOptions[] = [];
      const notices: string[] = [];
      const { launchOk = true, ...rest } = overrides;
      const deps: DevRunnerDeps & { launches: LaunchFinalizerOptions[]; notices: string[] } = {
        git,
        agentRunner: async () => ({ ok: true }),
        workspaceRoot: () => root,
        selectPlan: () => planFor('M'),
        deployTarget: () => DEPLOY_TARGET,
        launchFinalizer: async (options) => {
          launches.push(options);
          return {
            ok: launchOk,
            unit: `dev-finalize-${options.job.id}`,
            argv: [],
            error: launchOk ? null : 'systemd-run failed',
          };
        },
        notify: (_job, notice, detail) => {
          notices.push(`${notice}:${detail ?? ''}`);
          return true;
        },
        ...rest,
        launches,
        notices,
      };
      return deps;
    },
    async close() {
      updateSettings({ qqDevAutoMergeEnabled: false, qqDevPhaseCEnabled: false });
      await t.app.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function kindsFor(jobId: number): string[] {
  return listEvents(jobId).map((event) => event.kind);
}

function lockValue(): string | null {
  const row = get<{ value: string }>(
    "SELECT value FROM app_settings WHERE key = 'devMergeLock'",
  );
  return row?.value ?? null;
}

const MIGRATION_FILE = 'server/src/db/migrations/027_dev_automerge.sql';
const MIGRATION_DIFF = [
  `diff --git a/${MIGRATION_FILE} b/${MIGRATION_FILE}`,
  'new file mode 100644',
  '--- /dev/null',
  `+++ b/${MIGRATION_FILE}`,
  '@@ -0,0 +1,2 @@',
  '+CREATE TABLE IF NOT EXISTS dev_automerge (id INTEGER PRIMARY KEY);',
  '+CREATE INDEX IF NOT EXISTS dev_automerge_idx ON dev_automerge(id);',
  '',
].join('\n');

/* -------------------------------------------------------------------- tests */

test('autoMerge=false：只到 branch_ready，不进入合并、不启动 finalizer', async () => {
  const scene = await createScene();
  try {
    const jobId = queueJob();
    const git = createFakeGit();
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'branch_ready');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'branch_ready');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.ok(kindsFor(jobId).includes('auto_merge_disabled'));
    assert.equal(lockValue(), null, '未合并不应创建锁行');
  } finally {
    await scene.close();
  }
});

test('Phase B：M/L 中的 L 只到 branch_ready，记录 phase_c_required', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      files: [{ path: 'server/src/app.ts', status: 'modified' }],
      diff: 'diff --git a/server/src/app.ts b/server/src/app.ts\n+const x = 1;\n',
    });
    const deps = scene.deps(git, { selectPlan: () => planFor('L') });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'branch_ready');
    assert.equal(getJob(jobId)?.status, 'branch_ready');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    const phase = listEvents(jobId).find((event) => event.kind === 'phase_c_required');
    assert.ok(phase);
    assert.deepEqual((phase?.data as { reasons: string[] }).reasons, ['verify_level_l']);
  } finally {
    await scene.close();
  }
});

test('Phase B：M 级但含迁移/前端/受保护路径，全部只到 branch_ready', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });

    const migrationJob = queueJob();
    const migrationGit = createFakeGit({
      files: [{ path: MIGRATION_FILE, status: 'added' }],
      diff: MIGRATION_DIFF,
    });
    const migrationResult = await runDevJob(migrationJob, scene.deps(migrationGit));
    assert.equal(migrationResult.status, 'branch_ready');
    assert.ok(kindsFor(migrationJob).includes('phase_c_required'));
    assert.equal(migrationGit.mergeRefs.length, 0);

    const webJob = queueJob();
    const webGit = createFakeGit({
      files: [{ path: 'web/src/pages/Settings.tsx', status: 'modified' }],
      diff: 'diff --git a/web/src/pages/Settings.tsx b/web/src/pages/Settings.tsx\n+export const x = 1;\n',
    });
    const webResult = await runDevJob(webJob, scene.deps(webGit));
    assert.equal(webResult.status, 'branch_ready');
    assert.ok(kindsFor(webJob).includes('phase_c_required'));
    assert.equal(webGit.mergeRefs.length, 0);

    const protectedJob = queueJob();
    const protectedGit = createFakeGit({
      files: [{ path: 'server/src/services/qq/workflow.ts', status: 'modified' }],
      diff: 'diff --git a/server/src/services/qq/workflow.ts b/server/src/services/qq/workflow.ts\n+const x = 1;\n',
    });
    const protectedResult = await runDevJob(protectedJob, scene.deps(protectedGit));
    assert.equal(protectedResult.status, 'branch_ready');
    assert.ok(kindsFor(protectedJob).includes('phase_c_required'));
    assert.equal(protectedGit.mergeRefs.length, 0);
  } finally {
    await scene.close();
  }
});

test('Phase C：M/L 与 additive migration 放行，合并成功后只启动 finalizer（不 push/不重启）', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      files: [{ path: MIGRATION_FILE, status: 'added' }],
      diff: MIGRATION_DIFF,
    });
    const deps = scene.deps(git, {
      selectPlan: () => planFor('L'),
      deployTarget: () => ({ ...DEPLOY_TARGET, expectedSchema: '027_dev_automerge.sql' }),
    });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'restarting');
    assert.equal(result.merged, true);
    assert.equal(result.ok, true);
    assert.deepEqual(git.mergeRefs, ['FETCH_HEAD']);
    assert.equal(deps.launches.length, 1);
    const launch = deps.launches[0]!;
    assert.equal(launch.mergeSha, HEAD_SHA);
    assert.equal(launch.prevSha, BASE_SHA);
    assert.equal(launch.repoRoot, '/live-repo');
    assert.equal(launch.service, 'drama-tracker.service');
    assert.equal(launch.port, 8787);
    assert.equal(launch.expectedSchema, '027_dev_automerge.sql');

    const job = getJob(jobId);
    assert.equal(job?.status, 'restarting');
    assert.equal(job?.mergeSha, HEAD_SHA);
    assert.equal(job?.prevMainSha, BASE_SHA);
    assert.ok(kindsFor(jobId).includes('merging'));
    assert.ok(kindsFor(jobId).includes('restarting'));
    // No restart/push command exists in the runner path at all.
    assert.equal(git.calls.some((call) => call.includes('push')), false);
    // The lease is released once the hand-off returned.
    assert.equal(lockValue(), '');
    assert.ok(claimMergeLock('probe', 1_000));
    releaseMergeLock('probe');
    // Hand-off ownership is the finalizer's: no executor lease may remain, or
    // the worker would requeue the job once it expires.
    assert.equal(job?.leaseOwner, null, 'restarting 不得保留执行租约');
    assert.equal(job?.leaseExpiresAt, null, 'restarting 不得保留执行租约');
  } finally {
    await scene.close();
  }
});

test('Phase C：受保护路径仍然 branch_only，不合并', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      files: [{ path: 'server/src/services/qq/workflow.ts', status: 'modified' }],
      diff: 'diff --git a/server/src/services/qq/workflow.ts b/server/src/services/qq/workflow.ts\n+const x = 1;\n',
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'branch_ready');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.ok(kindsFor(jobId).includes('branch_only'));
  } finally {
    await scene.close();
  }
});

test('Phase C：watchdog 来源自动修复任务可自动合并 watchdog 专属路径', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueWatchdogJob();
    const files = [
      'server/src/services/watchdog/rules.ts',
      'server/test/75-dev-automerge.test.ts',
    ];
    const git = createFakeGit({
      files: files.map((filePath): DevDiffFile => ({ path: filePath, status: 'modified' })),
      diff: files.map(modifiedDiff).join('\n'),
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'restarting');
    assert.equal(result.merged, true);
    assert.equal(result.ok, true);
    assert.deepEqual(git.mergeRefs, ['FETCH_HEAD']);
    assert.equal(git.mergeNoFfRefs.length, 0, '无需 resync 时不应调用 merge --no-ff');
    assert.equal(git.pushCalls, 1);
    assert.equal(deps.launches.length, 1);
    assert.ok(kindsFor(jobId).includes('merging'));
    assert.ok(kindsFor(jobId).includes('restarting'));
    assert.equal(kindsFor(jobId).includes('branch_only'), false);
  } finally {
    await scene.close();
  }
});

test('Phase C：非 watchdog 来源任务改 watchdog 专属路径仍 branch_only', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueJob();
    const file = 'server/src/services/watchdog/rules.ts';
    const git = createFakeGit({
      files: [{ path: file, status: 'modified' }],
      diff: modifiedDiff(file),
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'branch_ready');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.ok(kindsFor(jobId).includes('branch_only'));
  } finally {
    await scene.close();
  }
});

test('Phase C：watchdog 来源任务改 auth/registry/dev/qq/settings 等其它受保护路径仍 branch_only', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const protectedFiles = [
      'server/src/routes/auth.ts',
      'server/src/workers/registry.ts',
      'server/src/services/dev/runner.ts',
      'server/src/services/qq/workflow.ts',
      'server/src/services/settings.ts',
    ];
    for (const file of protectedFiles) {
      const jobId = queueWatchdogJob();
      const git = createFakeGit({
        files: [{ path: file, status: 'modified' }],
        diff: modifiedDiff(file),
      });
      const deps = scene.deps(git);
      const result = await runDevJob(jobId, deps);

      assert.equal(result.status, 'branch_ready', file);
      assert.equal(git.mergeRefs.length, 0, file);
      assert.deepEqual(deps.launches, [], file);
      assert.ok(kindsFor(jobId).includes('branch_only'), file);
    }
  } finally {
    await scene.close();
  }
});

test('Phase C：watchdog 来源任务 rename registry.ts → watchdog 路径仍 branch_only', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueWatchdogJob();
    const git = createFakeGit({
      files: [
        {
          path: 'server/src/services/watchdog/rules.ts',
          status: 'renamed',
          from: 'server/src/workers/registry.ts',
        },
      ],
      diff: [
        'diff --git a/server/src/workers/registry.ts b/server/src/services/watchdog/rules.ts',
        'similarity index 100%',
        'rename from server/src/workers/registry.ts',
        'rename to server/src/services/watchdog/rules.ts',
        '',
      ].join('\n'),
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'branch_ready');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.ok(kindsFor(jobId).includes('branch_only'));
  } finally {
    await scene.close();
  }
});

test('watchdog 来源任务：autoMerge 关闭或 Phase B 时行为不变', async () => {
  const scene = await createScene();
  try {
    const file = 'server/src/services/watchdog/rules.ts';

    const disabledJob = queueWatchdogJob();
    const disabledGit = createFakeGit({
      files: [{ path: file, status: 'modified' }],
      diff: modifiedDiff(file),
    });
    const disabledResult = await runDevJob(disabledJob, scene.deps(disabledGit));
    assert.equal(disabledResult.status, 'branch_ready');
    assert.equal(disabledGit.mergeRefs.length, 0);
    assert.ok(kindsFor(disabledJob).includes('auto_merge_disabled'));

    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: false });
    const phaseBJob = queueWatchdogJob();
    const phaseBGit = createFakeGit({
      files: [{ path: file, status: 'modified' }],
      diff: modifiedDiff(file),
    });
    const phaseBResult = await runDevJob(phaseBJob, scene.deps(phaseBGit));
    assert.equal(phaseBResult.status, 'branch_ready');
    assert.equal(phaseBGit.mergeRefs.length, 0);
    assert.ok(kindsFor(phaseBJob).includes('phase_c_required'));
  } finally {
    await scene.close();
  }
});

test('通知类型：blocked 用自己的 notice，superseded/deploy_failed 仍按失败通知', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });

    const blockedJob = queueJob();
    const blockedDeps = scene.deps(createFakeGit({ liveStatus: ' M server/src/app.ts\n' }));
    assert.equal((await runDevJob(blockedJob, blockedDeps)).status, 'blocked');
    const blockedLine = blockedDeps.notices.find((line) => line.startsWith('blocked:'));
    assert.ok(blockedLine, blockedDeps.notices.join('|'));
    const rendered = devTerminalMessage(blockedJob, 'blocked', blockedLine.slice('blocked:'.length));
    assert.match(rendered, /自动上线未执行/);
    assert.doesNotMatch(rendered, /失败/);
    assert.equal(
      blockedDeps.notices.some((line) => line.startsWith('failed:')),
      false,
      'blocked 不得再以 failed 通知',
    );

    const supersededJob = queueJob();
    const supersededDeps = scene.deps(createFakeGit({ remoteMain: ADVANCED_SHA }), {
      maxResyncAttempts: 0,
    });
    assert.equal((await runDevJob(supersededJob, supersededDeps)).status, 'superseded');
    assert.ok(
      supersededDeps.notices.some((line) => line.startsWith('failed:')),
      supersededDeps.notices.join('|'),
    );

    const deployJob = queueJob();
    const deployDeps = scene.deps(createFakeGit(), { launchOk: false });
    assert.equal((await runDevJob(deployJob, deployDeps)).status, 'deploy_failed');
    assert.ok(
      deployDeps.notices.some((line) => line.startsWith('failed:')),
      deployDeps.notices.join('|'),
    );
  } finally {
    await scene.close();
  }
});

test('预检：live 工作区脏 → blocked，保留分支且不合并', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({ liveStatus: ' M server/src/app.ts\n' });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'blocked');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /live 工作区不干净/);
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.ok(
      deps.notices.some((line) => line.startsWith('blocked:') && /live 工作区不干净/.test(line)),
      deps.notices.join('|'),
    );
  } finally {
    await scene.close();
  }
});

test('预检：origin/main 已前进 → 自动把主线合入任务分支，复验通过后 ff 合并', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      // Preflight reads live/origin main once per loop iteration.
      remoteMainQueue: [ADVANCED_SHA, ADVANCED_SHA],
      liveHeadQueue: [BASE_SHA, ADVANCED_SHA],
      pushFollowsHead: true,
    });
    let planCalls = 0;
    let verifyCalls = 0;
    const deps = scene.deps(git, {
      selectPlan: () => {
        planCalls += 1;
        return planFor('M');
      },
      runVerify: async (input) => {
        verifyCalls += 1;
        return {
          ok: true,
          level: input.plan.level,
          commands: [],
          failures: [],
          logDir: input.logDir,
          plan: input.plan,
        };
      },
    });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'restarting');
    assert.equal(result.merged, true);
    assert.equal(result.ok, true);
    // Branch was replayed onto origin/main with a real merge commit.
    assert.deepEqual(git.mergeNoFfRefs, ['origin/main']);
    assert.equal(git.mergeAbortCalls, 0);
    // Initial push + push of the resynced tip.
    assert.equal(git.pushCalls, 2);
    // Diff was re-read against the new base, plan and verification re-ran.
    assert.deepEqual(git.diffBases, [BASE_SHA, ADVANCED_SHA]);
    assert.equal(planCalls, 2);
    assert.equal(verifyCalls, 2);

    const job = getJob(jobId);
    assert.equal(job?.status, 'restarting');
    assert.equal(job?.baseSha, ADVANCED_SHA);
    assert.equal(job?.headSha, RESYNCED_SHA);
    assert.equal(job?.mergeSha, RESYNCED_SHA);
    assert.equal(job?.prevMainSha, ADVANCED_SHA);

    const kinds = kindsFor(jobId);
    assert.ok(kinds.includes('resync_start'));
    assert.ok(kinds.includes('resync_merge'));
    assert.ok(kinds.includes('resync_verify'));
    assert.ok(kinds.includes('merging'));
    assert.ok(kinds.includes('restarting'));
    assert.equal(kinds.includes('superseded'), false);
    assert.ok(kinds.indexOf('resync_start') < kinds.indexOf('resync_verify'));
    assert.ok(kinds.indexOf('resync_verify') < kinds.indexOf('merging'));

    // Resync happened while the job stayed in `testing`: exactly one entry into
    // `testing`, and no resync-related transition of its own.
    const transitions = listEvents(jobId)
      .filter((event) => event.kind === 'transition')
      .map((event) => event.message);
    assert.equal(transitions.filter((line) => /→ testing$/.test(line)).length, 1);
    assert.ok(transitions.some((line) => /testing → merging$/.test(line)));

    const startEvent = listEvents(jobId).find((event) => event.kind === 'resync_start');
    const startData = startEvent?.data as {
      round: number;
      maxAttempts: number;
      beforeBase: string;
      beforeHead: string;
      remoteMain: string;
    };
    assert.equal(startData.round, 1);
    assert.equal(startData.maxAttempts, 2);
    assert.equal(startData.beforeBase, BASE_SHA);
    assert.equal(startData.beforeHead, HEAD_SHA);
    assert.equal(startData.remoteMain, ADVANCED_SHA);
    const verifyEvent = listEvents(jobId).find((event) => event.kind === 'resync_verify');
    const verifyData = verifyEvent?.data as {
      beforeBase: string;
      afterBase: string;
      beforeHead: string;
      afterHead: string;
    };
    assert.equal(verifyData.beforeBase, BASE_SHA);
    assert.equal(verifyData.afterBase, ADVANCED_SHA);
    assert.equal(verifyData.beforeHead, HEAD_SHA);
    assert.equal(verifyData.afterHead, RESYNCED_SHA);

    // The ff merge and the finalizer run against the new base.
    assert.deepEqual(git.mergeRefs, ['FETCH_HEAD']);
    assert.equal(deps.launches.length, 1);
    assert.equal(deps.launches[0]?.prevSha, ADVANCED_SHA);
    assert.equal(deps.launches[0]?.mergeSha, RESYNCED_SHA);
  } finally {
    await scene.close();
  }
});

test('预检 resync 冲突 → blocked（保留分支、不 push 冲突、不合并）', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      remoteMainQueue: [ADVANCED_SHA],
      liveHeadQueue: [BASE_SHA],
      mergeNoFfOk: false,
      conflictFiles: ['server/src/services/coverage.ts'],
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'blocked');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /resync_conflict/);
    assert.match(getJob(jobId)?.error ?? '', /server\/src\/services\/coverage\.ts/);
    assert.equal(git.mergeAbortCalls, 1, '冲突后必须 merge --abort 恢复分支');
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    // Only the original, already verified tip was ever pushed.
    assert.equal(git.pushCalls, 1);
    const kinds = kindsFor(jobId);
    assert.ok(kinds.includes('resync_conflict'));
    assert.equal(kinds.includes('superseded'), false);
    assert.equal(kinds.includes('merging'), false);
    assert.ok(
      deps.notices.some((line) => line.startsWith('blocked:') && /resync_conflict/.test(line)),
      deps.notices.join('|'),
    );
  } finally {
    await scene.close();
  }
});

test('预检 resync 合并非冲突失败 → blocked（不误报冲突、不合并）', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      remoteMainQueue: [ADVANCED_SHA],
      liveHeadQueue: [BASE_SHA],
      mergeNoFfOk: false,
      conflictFiles: [],
    });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /resync_merge_failed/);
    assert.doesNotMatch(getJob(jobId)?.error ?? '', /resync_conflict/);
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    assert.equal(git.pushCalls, 1);
    assert.ok(kindsFor(jobId).includes('resync_merge_failed'));
  } finally {
    await scene.close();
  }
});

test('预检 resync 后复验失败 → failed，不合并', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      remoteMainQueue: [ADVANCED_SHA, ADVANCED_SHA],
      liveHeadQueue: [BASE_SHA, ADVANCED_SHA],
      pushFollowsHead: true,
    });
    let verifyCalls = 0;
    const deps = scene.deps(git, {
      runVerify: async (input) => {
        verifyCalls += 1;
        const ok = verifyCalls === 1;
        return {
          ok,
          level: input.plan.level,
          commands: [],
          failures: ok ? [] : ['npm test:exit_1'],
          logDir: input.logDir,
          plan: input.plan,
        };
      },
    });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'failed');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'failed');
    assert.match(getJob(jobId)?.error ?? '', /resync_verify_failed/);
    assert.match(getJob(jobId)?.error ?? '', /npm test:exit_1/);
    assert.equal(verifyCalls, 2);
    assert.equal(git.mergeNoFfRefs.length, 1);
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    // A failing reverified tip is never pushed.
    assert.equal(git.pushCalls, 1);
    assert.ok(kindsFor(jobId).includes('resync_verify_failed'));
    assert.equal(kindsFor(jobId).includes('merging'), false);
  } finally {
    await scene.close();
  }
});

test('预检 resync 后 origin/main 再次前进：未达上限继续 resync，达上限 superseded', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });

    const loopingJob = queueJob();
    const loopingGit = createFakeGit({
      remoteMainQueue: [ADVANCED_SHA, ADVANCED2_SHA, ADVANCED2_SHA],
      liveHeadQueue: [BASE_SHA, ADVANCED_SHA, ADVANCED2_SHA],
      mergeNoFfQueue: [RESYNCED_SHA, RESYNCED2_SHA],
      pushFollowsHead: true,
    });
    const looping = await runDevJob(loopingJob, scene.deps(loopingGit));
    assert.equal(looping.status, 'restarting');
    assert.equal(looping.merged, true);
    assert.equal(loopingGit.mergeNoFfRefs.length, 2);
    assert.equal(loopingGit.pushCalls, 3);
    assert.equal(
      kindsFor(loopingJob).filter((kind) => kind === 'resync_start').length,
      2,
    );
    const loopingFinal = getJob(loopingJob);
    assert.equal(loopingFinal?.baseSha, ADVANCED2_SHA);
    assert.equal(loopingFinal?.headSha, RESYNCED2_SHA);

    const cappedJob = queueJob();
    const cappedGit = createFakeGit({
      remoteMainQueue: [ADVANCED_SHA, ADVANCED2_SHA, ADVANCED_SHA],
      liveHeadQueue: [BASE_SHA, ADVANCED_SHA, ADVANCED2_SHA],
      mergeNoFfQueue: [RESYNCED_SHA, RESYNCED2_SHA],
      pushFollowsHead: true,
    });
    const cappedDeps = scene.deps(cappedGit);
    const capped = await runDevJob(cappedJob, cappedDeps);
    assert.equal(capped.status, 'superseded');
    assert.equal(getJob(cappedJob)?.status, 'superseded');
    assert.match(getJob(cappedJob)?.error ?? '', /仍前进/);
    assert.equal(cappedGit.mergeNoFfRefs.length, 2);
    assert.equal(cappedGit.mergeRefs.length, 0);
    assert.deepEqual(cappedDeps.launches, []);
    assert.ok(kindsFor(cappedJob).includes('superseded'));
  } finally {
    await scene.close();
  }
});

test('预检 resync 上限可注入：maxResyncAttempts=0 时 origin/main 前进直接 superseded', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({ remoteMain: ADVANCED_SHA });
    const deps = scene.deps(git, { maxResyncAttempts: 0 });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'superseded');
    assert.equal(git.mergeNoFfRefs.length, 0);
    assert.equal(git.pushCalls, 1);
    assert.equal(kindsFor(jobId).includes('resync_start'), false);
    assert.ok(kindsFor(jobId).includes('superseded'));
  } finally {
    await scene.close();
  }
});

test('自动上线关闭或 branchOnly 时：origin/main 前进仍只到 branch_ready，不进入 resync', async () => {
  const scene = await createScene();
  try {
    // autoMerge=false.
    const disabledJob = queueJob();
    const disabledGit = createFakeGit({ remoteMain: ADVANCED_SHA });
    const disabledResult = await runDevJob(disabledJob, scene.deps(disabledGit));
    assert.equal(disabledResult.status, 'branch_ready');
    assert.equal(disabledGit.mergeNoFfRefs.length, 0);
    assert.equal(kindsFor(disabledJob).includes('resync_start'), false);
    assert.ok(kindsFor(disabledJob).includes('auto_merge_disabled'));

    // autoMerge=true but a protected path makes the job branch-only.
    updateSettings({ qqDevAutoMergeEnabled: true });
    const branchOnlyJob = queueJob();
    const branchOnlyGit = createFakeGit({
      remoteMain: ADVANCED_SHA,
      files: [{ path: 'server/src/services/qq/workflow.ts', status: 'modified' }],
      diff: 'diff --git a/server/src/services/qq/workflow.ts b/server/src/services/qq/workflow.ts\n+const x = 1;\n',
    });
    const branchOnlyResult = await runDevJob(branchOnlyJob, scene.deps(branchOnlyGit));
    assert.equal(branchOnlyResult.status, 'branch_ready');
    assert.equal(branchOnlyGit.mergeNoFfRefs.length, 0);
    assert.equal(kindsFor(branchOnlyJob).includes('resync_start'), false);
    assert.ok(kindsFor(branchOnlyJob).includes('branch_only'));
  } finally {
    await scene.close();
  }
});

test('预检：分支 tip 与验收 sha 不一致 → blocked', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({ branchTip: 'd'.repeat(40) });
    const result = await runDevJob(jobId, scene.deps(git));

    assert.equal(result.status, 'blocked');
    assert.equal(git.mergeRefs.length, 0);
    assert.match(getJob(jobId)?.error ?? '', /tip 与验收 sha/);
  } finally {
    await scene.close();
  }
});

test('预检：迁移编号与 origin/main 冲突 → blocked', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true, qqDevPhaseCEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({
      files: [{ path: MIGRATION_FILE, status: 'added' }],
      diff: MIGRATION_DIFF,
      knownMigrations: ['027_other.sql'],
    });
    const result = await runDevJob(jobId, scene.deps(git));

    assert.equal(result.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /迁移编号冲突/);
    assert.equal(git.mergeRefs.length, 0);
  } finally {
    await scene.close();
  }
});

test('合并：--ff-only 失败 → blocked，不启动 finalizer', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit({ mergeOk: false });
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'blocked');
    assert.equal(getJob(jobId)?.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /快进合并失败/);
    assert.deepEqual(deps.launches, []);
    assert.equal(lockValue(), '', '失败路径也必须释放锁');
  } finally {
    await scene.close();
  }
});

test('finalizer 启动失败 → reset --hard prev_main_sha → deploy_failed + 通知', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const jobId = queueJob();
    const git = createFakeGit();
    const deps = scene.deps(git, { launchOk: false });
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'deploy_failed');
    assert.equal(result.merged, false);
    assert.equal(getJob(jobId)?.status, 'deploy_failed');
    assert.deepEqual(git.resetShas, [BASE_SHA]);
    assert.equal(deps.launches.length, 1);
    assert.ok(deps.notices.some((line) => /finalizer 启动失败/.test(line)));
    assert.ok(kindsFor(jobId).includes('finalizer_launch_failed'));
    assert.equal(lockValue(), '');
    assert.equal(getJob(jobId)?.leaseOwner, null, '失败 reset 路径也必须清租约');
    assert.equal(getJob(jobId)?.leaseExpiresAt, null);
  } finally {
    await scene.close();
  }
});

test('全局合并锁：已有未过期租约时 → blocked，不合并', async () => {
  const scene = await createScene();
  try {
    updateSettings({ qqDevAutoMergeEnabled: true });
    const held = claimMergeLock('other-merge-owner', 60_000);
    assert.ok(held);
    const jobId = queueJob();
    const git = createFakeGit();
    const deps = scene.deps(git);
    const result = await runDevJob(jobId, deps);

    assert.equal(result.status, 'blocked');
    assert.match(getJob(jobId)?.error ?? '', /合并锁/);
    assert.equal(git.mergeRefs.length, 0);
    assert.deepEqual(deps.launches, []);
    releaseMergeLock('other-merge-owner');
  } finally {
    await scene.close();
  }
});

test('状态机：blocked/superseded/deploy_failed 是终态，不会被再次合并', async () => {
  const scene = await createScene();
  try {
    const statuses: DevJobStatus[] = ['blocked', 'superseded', 'deploy_failed'];
    for (const status of statuses) {
      const id = createJob({
        groupOpenId: 'group-dev',
        requesterOpenid: 'owner-1',
        requesterRole: 'owner',
        sourceMessageId: `terminal-${status}-${nowIso()}-${idSuffix()}`,
        title: '终态',
        requestText: '终态',
        status,
      }).job.id;
      const result = await runDevJob(id, scene.deps(createFakeGit()));
      assert.equal(result.ok, false);
      assert.equal(getJob(id)?.status, status);
    }
  } finally {
    await scene.close();
  }
});

let suffix = 0;
function idSuffix(): number {
  suffix += 1;
  return suffix;
}

/* --------------------------------------------- Slice 3B1 deploy recovery */

function seedDeployJob(status: DevJobStatus, updatedAgoMs = 20 * 60_000): number {
  const id = createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `recover-${status}-${idSuffix()}`,
    title: '部署恢复',
    requestText: '部署恢复',
    status,
  }).job.id;
  run(
    'UPDATE dev_jobs SET updated_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?',
    new Date(Date.now() - updatedAgoMs).toISOString(),
    id,
  );
  return id;
}

/** Seed a job with an already-expired lease (a worker that died holding it). */
function seedExpiredLeaseJob(
  status: DevJobStatus,
  options: { attempt?: number; updatedAgoMs?: number } = {},
): number {
  const id = createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `lease-${status}-${idSuffix()}`,
    title: '租约回收',
    requestText: '租约回收',
    status,
  }).job.id;
  const now = Date.now();
  run(
    `UPDATE dev_jobs
        SET updated_at = ?, attempt = ?, lease_owner = ?, lease_expires_at = ?
      WHERE id = ?`,
    new Date(now - (options.updatedAgoMs ?? 20 * 60_000)).toISOString(),
    options.attempt ?? 0,
    'dead-worker',
    new Date(now - 60_000).toISOString(),
    id,
  );
  return id;
}

/** Keep the single execution slot busy so `devTick` never starts a real runner. */
function seedExecutionSlotBlocker(): number {
  return createJob({
    groupOpenId: 'group-dev',
    requesterOpenid: 'owner-1',
    requesterRole: 'owner',
    sourceMessageId: `slot-blocker-${idSuffix()}`,
    title: '占用执行槽',
    requestText: '占用执行槽',
    status: 'merging',
  }).job.id;
}

test('恢复：restarting 且 marker 缺失 → deploy_interrupted + 通知 + 阻断新任务', async () => {
  const scene = await createScene();
  try {
    const jobId = seedDeployJob('restarting');
    const notices: string[] = [];
    setDevWorkerDepsForTests({
      readFinalizerMarker: async () => null,
      notify: (job, notice, detail) => {
        notices.push(`${job.id}:${notice}:${detail ?? ''}`);
        return true;
      },
    });
    await devTick();

    assert.equal(getJob(jobId)?.status, 'deploy_interrupted');
    assert.match(getJob(jobId)?.error ?? '', /finalizer_marker_missing/);
    assert.ok(notices.some((line) => line.startsWith(`${jobId}:failed`)));
    assert.ok(listEvents(jobId).some((event) => event.kind === 'deploy_interrupted'));
    assert.equal(findBlockingDevJob()?.id, jobId);
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

test('恢复：marker running 且 pid 已消失 → deploy_interrupted', async () => {
  const scene = await createScene();
  try {
    const jobId = seedDeployJob('verifying');
    setDevWorkerDepsForTests({
      readFinalizerMarker: async () => ({ state: 'running', pid: 999_999 }),
      isPidAlive: () => false,
    });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'deploy_interrupted');
    assert.match(getJob(jobId)?.error ?? '', /finalizer_pid_missing/);
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

test('恢复：marker running 且 pid 存活 → 保持不动（finalizer 仍在执行）', async () => {
  const scene = await createScene();
  try {
    const jobId = seedDeployJob('pushing');
    setDevWorkerDepsForTests({
      readFinalizerMarker: async () => ({ state: 'running', pid: 4242 }),
      isPidAlive: () => true,
    });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'pushing');
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

test('恢复：marker 已完成但 DB 未终态 → 只记录事件，交人工，不自动重跑', async () => {
  const scene = await createScene();
  try {
    const jobId = seedDeployJob('restarting');
    setDevWorkerDepsForTests({
      readFinalizerMarker: async () => ({ state: 'done', status: 'succeeded' }),
    });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'restarting');
    assert.ok(listEvents(jobId).some((event) => event.kind === 'deploy_finalizer_done'));
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

test('恢复：未超过 10 分钟的部署状态不会被误判', async () => {
  const scene = await createScene();
  try {
    const jobId = seedDeployJob('restarting', 60_000);
    setDevWorkerDepsForTests({ readFinalizerMarker: async () => null });
    await devTick();
    assert.equal(getJob(jobId)?.status, 'restarting');
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

/* -------------------------------------- Slice 3B1-fix: lease reclaim scope */

test('租约回收：restarting + lease 过期 + marker running + pid 存活 → 不回收、不 requeue、不 claim', async () => {
  const scene = await createScene();
  try {
    const jobId = seedExpiredLeaseJob('restarting');
    const before = getJob(jobId);
    assert.equal(before?.leaseOwner, 'dead-worker');

    setDevWorkerDepsForTests({
      // Older than 10 minutes, so the deploy recovery scan also engages.
      readFinalizerMarker: async () => ({ state: 'running', pid: 4242, jobId }),
      isPidAlive: () => true,
    });
    await devTick();

    const job = getJob(jobId);
    assert.equal(job?.status, 'restarting', 'finalizer 仍存活时不得改状态');
    assert.equal(job?.attempt, before?.attempt, '不得重新 claim');
    assert.equal(job?.leaseOwner, 'dead-worker', 'lease 回收不得触碰 restarting');
    assert.equal(job?.leaseExpiresAt, before?.leaseExpiresAt);
    const kinds = kindsFor(jobId);
    assert.equal(kinds.includes('lease_expired'), false);
    assert.equal(kinds.includes('requeued'), false);
    assert.equal(kinds.includes('claim'), false);
    assert.equal(kinds.includes('deploy_interrupted'), false);
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});

test('租约回收：provisioning/running/testing/merging 过期仍按原逻辑回收为 interrupted → queued', async () => {
  const scene = await createScene();
  try {
    const blocker = seedExecutionSlotBlocker();
    const ids = [
      seedExpiredLeaseJob('provisioning'),
      seedExpiredLeaseJob('running'),
      seedExpiredLeaseJob('testing'),
      seedExpiredLeaseJob('merging'),
    ];
    setDevWorkerDepsForTests({ readFinalizerMarker: async () => null });
    await devTick();

    for (const id of ids) {
      const job = getJob(id);
      assert.equal(job?.status, 'queued', `#${id} 应被回收并重新排队`);
      assert.equal(job?.leaseOwner, null);
      assert.equal(job?.leaseExpiresAt, null);
      assert.ok(kindsFor(id).includes('lease_expired'));
      assert.ok(kindsFor(id).includes('requeued'));
      assert.equal(kindsFor(id).includes('claim'), false, '执行槽被占用时不得 claim');
    }
    assert.equal(getJob(blocker)?.status, 'merging');
  } finally {
    resetDevWorkerDepsForTests();
    await scene.close();
  }
});
