/**
 * Slice 2A/2B dev executor: claim → clone → agent → policy → verify → push branch.
 *
 * Hard boundaries:
 *  - Validation and acceptance are deterministic (git + policy + tests). The
 *    agent's own report is never trusted as a success signal.
 *  - `autoMerge` is fixed false: the executor can reach `branch_ready` only.
 *  - Verification runs in a second, fresh clone at the branch tip; the agent
 *    workspace is never trusted as the acceptance area.
 *  - All long work happens in `runDevJob()` (a Promise). The worker starts it
 *    with `void` and never awaits it inside a tick.
 */

import { mkdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSettings, type AppSettings } from '../settings.ts';
import * as git from './git.ts';
import {
  claimQueuedJob,
  clearJobLease,
  finishJob,
  getJob,
  heartbeatJob,
  recordEvent,
  transition,
  updateExecutionFields,
} from './jobs.ts';
import { notifyDevJob, type DevNotifier, type DevTerminalNotice } from './notify.ts';
import { evaluateDiff } from './policy.ts';
import {
  runVerification,
  selectVerification,
  type RunVerificationResult,
  type VerifyCommandRunner,
  type VerificationPlan,
} from './verify.ts';
import type { DevJob, DevJobStatus } from './types.ts';
import { isDevJobTerminal } from './types.ts';

/* ------------------------------------------------------------------- agent */

export interface DevAgentRequest {
  jobId: number;
  branch: string;
  repoDir: string;
  briefPath: string;
  logDir: string;
  timeoutMs: number;
  job: DevJob;
  /** Base commit of the job branch; the driver judges `base..HEAD`. */
  baseSha?: string | null;
  /** Aborted when the job times out or is cancelled (Slice 2B kills the group). */
  signal?: AbortSignal;
}

export interface DevAgentOutcome {
  ok: boolean;
  error?: string | null;
  sessionId?: string | null;
  pid?: number | null;
  /** Set by the 2B driver when the abort signal cancelled the sandbox. */
  cancelled?: boolean;
  timedOut?: boolean;
  /** bwrap could not create the sandbox (host without userns, missing binary). */
  sandboxUnavailable?: boolean;
}

export type DevAgentRunner = (request: DevAgentRequest) => Promise<DevAgentOutcome>;

/**
 * Legacy 2A placeholder. The production worker injects
 * `realDevAgentRunner`; keeping this default makes accidental direct calls fail
 * loudly rather than pretend a job ran.
 */
export const disabledAgentRunner: DevAgentRunner = async () => ({
  ok: false,
  error: '真实执行器未启用（Slice 2B2 生产 worker 会注入）',
});

/* --------------------------------------------------------------------- git */

export interface DevGit {
  resolveRepoInfo(options?: {
    startDir?: string;
  }): Promise<{ ok: true; info: git.RepoInfo } | { ok: false; error: git.DevGitError }>;
  cloneJobRepo(options: git.CloneJobRepoOptions): Promise<git.CloneJobRepoResult>;
  cloneLocalBranch(options: git.CloneLocalBranchOptions): Promise<git.CloneLocalBranchResult>;
  headSha(cwd: string): Promise<string | null>;
  isClean(cwd: string): Promise<boolean>;
  diffFiles(cwd: string, baseRef: string): Promise<git.DevDiffFile[]>;
  diffText(cwd: string, baseRef: string): Promise<string>;
  commitCount(cwd: string, baseRef: string): Promise<number>;
  pushBranch(cwd: string, branch: string): Promise<git.GitPushResult>;
  fetchOrigin(
    cwd: string,
    baseBranch?: string,
  ): Promise<{ ok: boolean; error: git.DevGitError | null }>;
}

export const realDevGit: DevGit = {
  resolveRepoInfo: (options) => git.resolveRepoInfo(options),
  cloneJobRepo: (options) => git.cloneJobRepo(options),
  cloneLocalBranch: (options) => git.cloneLocalBranch(options),
  headSha: (cwd) => git.headSha(cwd),
  isClean: (cwd) => git.isClean(cwd),
  diffFiles: (cwd, baseRef) => git.diffFiles(cwd, baseRef),
  diffText: (cwd, baseRef) => git.diffText(cwd, baseRef),
  commitCount: (cwd, baseRef) => git.commitCount(cwd, baseRef),
  pushBranch: (cwd, branch) => git.pushBranch(cwd, branch),
  fetchOrigin: (cwd, baseBranch) => git.fetchOrigin(cwd, baseBranch),
};

/* ------------------------------------------------------------------- deps */

export interface DevRunnerDeps {
  git?: DevGit;
  agentRunner?: DevAgentRunner;
  /** Injected command runner for verification (tests never spawn a real suite). */
  verifyRunner?: VerifyCommandRunner;
  notify?: DevNotifier;
  settings?: () => AppSettings;
  clock?: () => Date;
  /** Root for per-job directories. Defaults to `<dataDir>/dev`. */
  workspaceRoot?: () => string;
  leaseMs?: number;
  /** Test hook for the verification plan (defaults to selectVerification). */
  selectPlan?: (files: string[]) => VerificationPlan;
  /** Test hook for the verification executor. */
  runVerify?: (input: {
    cwd: string;
    files: string[];
    logDir: string;
    runner?: VerifyCommandRunner;
    plan: VerificationPlan;
    timeoutMs: number;
  }) => Promise<RunVerificationResult>;
}

export interface RunDevJobResult {
  ok: boolean;
  jobId: number;
  status: DevJobStatus | null;
  error: string | null;
  pushed: boolean;
  merged: false;
}

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_COMMIT_ATTEMPTS = 2;

/** Shared dependency tree used by the verification clone (host-side tests). */
function sharedNodeModules(): string {
  return path.resolve(import.meta.dirname, '..', '..', '..', '..', 'node_modules');
}

function leaseMsFor(deps: DevRunnerDeps): number {
  return Math.max(10_000, deps.leaseMs ?? DEFAULT_LEASE_MS);
}

function runtimeMinutes(settings: AppSettings): number {
  const raw = Number(settings.qqDevMaxRuntimeMinutes);
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 60;
}

/**
 * Job workspaces are ephemeral and must live **outside** the live checkout:
 * `assertSafeBindSource` rejects anything under the live repo, including its
 * `data/` directory. A restart simply re-queues the interrupted job and clones
 * again (bounded by `DEV_MAX_ATTEMPTS`).
 */
function workspaceRootFor(deps: DevRunnerDeps): string {
  if (deps.workspaceRoot) return deps.workspaceRoot();
  return path.join(os.tmpdir(), 'drama-tracker-dev');
}

function renderBrief(job: DevJob): string {
  const brief = job.brief;
  const lines = [
    `# 开发任务 #${job.id}`,
    '',
    `标题：${job.title}`,
    `原始需求：${job.requestText}`,
  ];
  if (brief) {
    lines.push(
      '',
      `目标：${brief.goal}`,
      `现状：${brief.current}`,
      `期望行为：${brief.expected}`,
      `验收标准：${brief.acceptance}`,
      `范围外：${brief.outOfScope}`,
      `风险：${brief.risk}`,
    );
  }
  lines.push(
    '',
    '约束：只修改当前 clone；不要 push、不要重启服务、不要读取 data/logs/凭据；',
    '完成后必须提交 commit 并保持工作区干净。',
    '',
  );
  return lines.join('\n');
}

function delay(ms: number): Promise<'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), Math.max(1, ms));
    timer.unref?.();
  });
}

/**
 * Race the agent against the remaining wall clock. On timeout/cancel the abort
 * signal fires so a real sandboxed agent kills its whole process group (Slice
 * 2B); a fake runner that ignores the signal still resolves the race.
 */
async function raceAgent(
  agent: Promise<DevAgentOutcome>,
  remainingMs: number,
  onTimeout?: () => void,
): Promise<{ timedOut: boolean; outcome: DevAgentOutcome | null }> {
  const timeout = delay(remainingMs).then((value) => {
    try {
      onTimeout?.();
    } catch {
      /* abort must not throw into the race */
    }
    return value;
  });
  const result = await Promise.race([agent, timeout]);
  if (result === 'timeout') return { timedOut: true, outcome: null };
  return { timedOut: false, outcome: result };
}

/* ------------------------------------------------------------------- runner */

interface StopPoint {
  status: DevJobStatus;
  detail: string;
}

export async function runDevJob(
  jobId: number,
  deps: DevRunnerDeps = {},
): Promise<RunDevJobResult> {
  const settings = deps.settings?.() ?? getSettings();
  const clock = deps.clock ?? (() => new Date());
  const g = deps.git ?? realDevGit;
  const agent = deps.agentRunner ?? disabledAgentRunner;
  const notify = deps.notify ?? notifyDevJob;
  const leaseMs = leaseMsFor(deps);
  const owner = `dev-${process.pid}-${jobId}`;
  const planFor = deps.selectPlan ?? selectVerification;
  const verifyRun = deps.runVerify ?? runVerification;

  const initial = getJob(jobId);
  if (!initial) {
    return { ok: false, jobId, status: null, error: '开发任务不存在', pushed: false, merged: false };
  }
  if (initial.status !== 'queued') {
    return {
      ok: false,
      jobId,
      status: initial.status,
      error: `任务不在排队状态（${initial.status}）`,
      pushed: false,
      merged: false,
    };
  }

  const startedAt = clock();
  const deadlineAt =
    initial.deadlineAt ??
    new Date(startedAt.getTime() + runtimeMinutes(settings) * 60_000).toISOString();
  const claimed = claimQueuedJob(jobId, { owner, leaseMs, deadlineAt, now: startedAt });
  if (!claimed) {
    return {
      ok: false,
      jobId,
      status: getJob(jobId)?.status ?? null,
      error: '任务已被其他 worker 领取',
      pushed: false,
      merged: false,
    };
  }

  const jobRoot = path.join(workspaceRootFor(deps), String(jobId));
  const repoDir = path.join(jobRoot, 'repo');
  const verifyDir = path.join(jobRoot, 'verify');
  const briefPath = path.join(jobRoot, 'brief.md');
  const logDir = path.join(jobRoot, 'logs');
  updateExecutionFields(jobId, { worktreePath: repoDir, logPath: logDir, error: null });

  const finish = (
    status: DevJobStatus,
    notice: DevTerminalNotice | null,
    detail: string | null,
    pushed = false,
  ): RunDevJobResult => {
    const ok = status === 'branch_ready';
    return { ok, jobId, status, error: ok ? null : detail, pushed, merged: false };
  };

  const fail = (detail: string, stage: string): RunDevJobResult => {
    recordEvent(jobId, 'failed', `执行失败（${stage}）：${detail}`);
    const fresh = getJob(jobId);
    if (fresh && !isDevJobTerminal(fresh.status)) {
      try {
        updateExecutionFields(jobId, { error: detail });
        finishJob(jobId, 'failed', { error: detail });
      } catch (error) {
        recordEvent(jobId, 'failed', `无法标记失败：${(error as Error).message}`);
        clearJobLease(jobId);
      }
    } else {
      clearJobLease(jobId);
    }
    const finalJob = getJob(jobId);
    if (finalJob) notify(finalJob, 'failed', detail);
    return finish('failed', 'failed', detail);
  };

  const markTimedOut = (stage: string): RunDevJobResult => {
    recordEvent(jobId, 'timed_out', `执行超时（${stage}）`);
    const fresh = getJob(jobId);
    if (fresh && !isDevJobTerminal(fresh.status)) {
      try {
        updateExecutionFields(jobId, { error: 'runtime_timeout' });
        finishJob(jobId, 'timed_out', { error: 'runtime_timeout' });
      } catch {
        clearJobLease(jobId);
      }
    } else {
      clearJobLease(jobId);
    }
    const finalJob = getJob(jobId);
    if (finalJob) notify(finalJob, 'timed_out', null);
    return finish('timed_out', 'timed_out', 'runtime_timeout');
  };

  const checkpoint = (stage: string): StopPoint | null => {
    const fresh = getJob(jobId);
    if (!fresh) return { status: 'failed', detail: '任务不存在' };
    if (fresh.status === 'cancelled') return { status: 'cancelled', detail: '任务已取消' };
    if (isDevJobTerminal(fresh.status)) {
      return { status: fresh.status, detail: `任务已结束（${fresh.status}）` };
    }
    const deadline = Date.parse(fresh.deadlineAt ?? deadlineAt);
    if (Number.isFinite(deadline) && deadline <= clock().getTime()) {
      markTimedOut(stage);
      return { status: 'timed_out', detail: 'runtime_timeout' };
    }
    heartbeatJob(jobId, owner, leaseMs, clock());
    return null;
  };

  const stopped = (stop: StopPoint): RunDevJobResult => {
    clearJobLease(jobId);
    return finish(stop.status, null, stop.detail);
  };

  recordEvent(jobId, 'provisioning', '开始准备独立 clone');
  let stop = checkpoint('provisioning');
  if (stop) return stopped(stop);

  /* ------------------------------------------------------------- clone/base */
  const repo = await g.resolveRepoInfo();
  if (!repo.ok) return fail(`无法定位仓库：${repo.error.message}`, 'repo');

  const clone = await g.cloneJobRepo({
    remoteUrl: repo.info.remoteUrl,
    jobDir: repoDir,
    jobId,
  });
  if (!clone.ok || !clone.baseSha) {
    return fail(`克隆失败：${clone.error?.message ?? '未知错误'}`, 'clone');
  }
  const branch = clone.branch;
  updateExecutionFields(jobId, { branch, baseSha: clone.baseSha });
  recordEvent(jobId, 'clone', `独立 clone 完成（base ${clone.baseSha.slice(0, 12)}）`, {
    branch,
    baseSha: clone.baseSha,
    remote: git.redactCredentials(repo.info.remoteUrl),
  });

  try {
    await mkdir(jobRoot, { recursive: true });
    await writeFile(briefPath, renderBrief(getJob(jobId) ?? initial), 'utf8');
  } catch (error) {
    return fail(`写入 brief 失败：${(error as Error).message}`, 'brief');
  }

  stop = checkpoint('before-agent');
  if (stop) return stopped(stop);

  try {
    transition(jobId, 'running');
  } catch (error) {
    return fail(`无法进入运行状态：${(error as Error).message}`, 'running');
  }
  recordEvent(jobId, 'running', '启动注入式 agent runner', { agent: agent.name || 'anonymous' });

  /* ----------------------------------------------------------------- agent */
  const remaining =
    (Date.parse(deadlineAt) || clock().getTime()) - clock().getTime();
  const agentAbort = new AbortController();
  // A real sandboxed agent can run for minutes; polling the job row lets an
  // owner cancel kill the process group immediately instead of after it exits,
  // and keeps the lease fresh so a 60-minute run is not reclaimed as lost.
  const cancelWatch = setInterval(() => {
    try {
      const fresh = getJob(jobId);
      if (!fresh) {
        agentAbort.abort();
        return;
      }
      if (fresh.status === 'cancelled' || isDevJobTerminal(fresh.status)) {
        agentAbort.abort();
        return;
      }
      heartbeatJob(jobId, owner, leaseMs, clock());
    } catch {
      /* keep polling; the next checkpoint will surface errors */
    }
  }, 1_000);
  cancelWatch.unref?.();
  let raced: { timedOut: boolean; outcome: DevAgentOutcome | null };
  try {
    raced = await raceAgent(
      agent({
        jobId,
        branch,
        repoDir,
        briefPath,
        logDir,
        timeoutMs: Math.max(1_000, remaining),
        job: getJob(jobId) ?? initial,
        baseSha: clone.baseSha,
        signal: agentAbort.signal,
      }),
      Math.max(1_000, remaining),
      () => agentAbort.abort(),
    );
  } finally {
    clearInterval(cancelWatch);
  }
  if (raced.timedOut) {
    agentAbort.abort();
    return markTimedOut('agent');
  }
  const outcome = raced.outcome as DevAgentOutcome;
  if (outcome.sessionId || outcome.pid) {
    updateExecutionFields(jobId, {
      opencodeSessionId: outcome.sessionId ?? null,
      opencodePid: outcome.pid ?? null,
    });
  }
  if (!outcome.ok) {
    // A cancel/timeout may have landed while the runner was between rounds.
    if (outcome.cancelled || getJob(jobId)?.status === 'cancelled') {
      return stopped({ status: 'cancelled', detail: '任务已取消' });
    }
    if (outcome.timedOut) return markTimedOut('agent');
    if (outcome.sandboxUnavailable) {
      return fail(`沙箱不可用：${outcome.error ?? 'sandbox_unavailable'}`, 'sandbox');
    }
    return fail(outcome.error ?? 'agent 执行失败', 'agent');
  }

  stop = checkpoint('after-agent');
  if (stop) return stopped(stop);

  /* --------------------------------------------------------- commit / clean */
  const head = await g.headSha(repoDir);
  if (!head) return fail('无法读取分支 HEAD', 'head');
  const commits = await g.commitCount(repoDir, clone.baseSha);
  if (commits <= 0) return fail('agent 未产生新提交', 'commit');
  const clean = await g.isClean(repoDir);
  if (!clean) return fail('agent 工作区仍有未提交改动', 'clean');

  let files: git.DevDiffFile[];
  let diff: string;
  try {
    files = await g.diffFiles(repoDir, clone.baseSha);
    diff = await g.diffText(repoDir, clone.baseSha);
  } catch (error) {
    // Fail closed: a swallowed git error must never become an empty diff that
    // the policy would allow.
    return fail(`读取 diff 失败：${(error as Error).message}`, 'diff');
  }
  if (files.length === 0) {
    return fail('diff 文件列表为空，拒绝继续', 'diff');
  }

  /* ----------------------------------------------------------------- policy */
  const policy = evaluateDiff({ files, diffText: diff, baseRef: clone.baseSha });
  if (!policy.ok) {
    recordEvent(jobId, 'policy_violation', 'diff 策略拒绝', {
      violations: policy.violations,
      reasons: policy.reasons,
    });
    return fail(`策略拒绝：${policy.violations.join(', ')}`, 'policy');
  }
  if (policy.branchOnly) {
    recordEvent(jobId, 'branch_only', '受保护路径，仅保留分支', {
      reasons: policy.reasons,
    });
  }
  recordEvent(jobId, 'diff', `改动 ${files.length} 个文件`, {
    files: files.map((file) => file.path),
    branchOnly: policy.branchOnly,
  });

  /* ----------------------------------------------------------------- verify */
  const plan = planFor(files.map((file) => file.path));
  stop = checkpoint('before-verify');
  if (stop) return stopped(stop);

  try {
    transition(jobId, 'testing');
  } catch (error) {
    return fail(`无法进入验收状态：${(error as Error).message}`, 'testing');
  }
  updateExecutionFields(jobId, { verifyLevel: plan.level, logPath: logDir });
  recordEvent(jobId, 'testing', `验收计划 ${plan.level}：${plan.reason}`, {
    level: plan.level,
    tests: plan.testFiles,
    commands: plan.commands.map((command) => `${command.command} ${command.args.join(' ')}`),
  });

  const verifyClone = await g.cloneLocalBranch({
    sourceDir: repoDir,
    dir: verifyDir,
    branch,
    expectedSha: head,
  });
  if (!verifyClone.ok) {
    return fail(`验收 clone 失败：${verifyClone.error?.message ?? '未知错误'}`, 'verify-clone');
  }
  // The clone does not contain node_modules. Link the shared tree so S/M/L
  // verification commands can run; a missing link surfaces as a normal test
  // failure instead of a silent pass.
  try {
    await symlink(sharedNodeModules(), path.join(verifyDir, 'node_modules'), 'dir');
    recordEvent(jobId, 'verify_node_modules', '验收 clone 已链接共享 node_modules');
  } catch (error) {
    recordEvent(jobId, 'verify_node_modules_missing', '无法链接共享 node_modules', {
      error: (error as Error).message,
    });
  }

  const verification = await verifyRun({
    cwd: verifyDir,
    files: files.map((file) => file.path),
    logDir,
    runner: deps.verifyRunner,
    plan,
    timeoutMs: Math.max(60_000, Date.parse(deadlineAt) - clock().getTime()),
  });
  updateExecutionFields(jobId, { logPath: verification.logDir });
  if (!verification.ok) {
    return fail(`验收失败：${verification.failures.join(', ')}`, 'verify');
  }
  recordEvent(jobId, 'verify', `验收通过（${verification.level}）`, {
    level: verification.level,
    commands: verification.commands.map((command) => command.name),
    logDir: verification.logDir,
  });

  stop = checkpoint('before-push');
  if (stop) return stopped(stop);

  /* ------------------------------------------------------------------- push */
  const pushed = await g.pushBranch(repoDir, branch);
  if (!pushed.ok) {
    return fail(`推送分支失败：${pushed.error?.message ?? '未知错误'}`, 'push');
  }

  updateExecutionFields(jobId, { branch, baseSha: clone.baseSha, headSha: head, error: null });
  recordEvent(jobId, 'push', `已推送分支（head ${head.slice(0, 12)}）`, {
    branch,
    headSha: head,
  });

  // Phase A: autoMerge is fixed false even if the setting was flipped on.
  if (settings.qqDevAutoMergeEnabled) {
    recordEvent(jobId, 'auto_merge_disabled', 'Slice 2A 固定不自动合并，仅保留分支');
  }

  try {
    finishJob(jobId, 'branch_ready');
  } catch (error) {
    return fail(`无法标记分支就绪：${(error as Error).message}`, 'branch_ready');
  }
  const finalJob = getJob(jobId);
  if (finalJob) notify(finalJob, 'branch_ready', null);
  recordEvent(jobId, 'branch_ready', '分支已推送，等待人工/后续切片合并');

  return finish('branch_ready', 'branch_ready', null, true);
}

/** Exposed for the worker's bounded retry policy. */
export const DEV_MAX_ATTEMPTS = MAX_COMMIT_ATTEMPTS;
