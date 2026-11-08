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
import { schemaVersion } from '../../db/index.ts';
import { getConfig } from '../../runtime.ts';
import { getSettings, type AppSettings } from '../settings.ts';
import {
  launchFinalizer,
  type LaunchFinalizerOptions,
  type LaunchFinalizerResult,
} from './deploy.ts';
import * as git from './git.ts';
import {
  claimMergeLock,
  claimQueuedJob,
  clearJobLease,
  finishJob,
  getJob,
  heartbeatJob,
  recordEvent,
  releaseMergeLock,
  transition,
  updateExecutionFields,
} from './jobs.ts';
import { notifyDevJob, type DevNotifier, type DevTerminalNotice } from './notify.ts';
import { evaluateDiff, type EvaluateDiffResult } from './policy.ts';
import {
  runVerification,
  selectVerification,
  type RunVerificationResult,
  type VerifyCommandRunner,
  type VerificationPlan,
  type VerifyLevel,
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
  /**
   * Optional single repair round: the diff policy rejected the previous
   * commit, so the driver must continue the same session with these reasons.
   */
  repair?: { sessionId?: string | null; reasons: string[] };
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
  /** Real bwrap reason when `sandboxUnavailable` is set. */
  sandboxReason?: string | null;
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
  /** Slice 3B1 merge preflight: null means "cannot tell", never "clean". */
  statusPorcelain?(cwd: string): Promise<string | null>;
  revParse?(cwd: string, ref: string): Promise<string | null>;
  remoteHead?(cwd: string, remote: string, branch: string): Promise<string | null>;
  lsTreeFiles?(cwd: string, ref: string, dir: string): Promise<string[] | null>;
  mergeFfOnly?(cwd: string, ref: string): Promise<git.GitOperationResult>;
  /** Preflight resync: merge origin/main into the job branch (keeps a merge commit). */
  mergeNoFf?(cwd: string, ref: string): Promise<git.MergeNoFfResult>;
  /** Preflight resync: abort a conflicted merge and restore the branch tip. */
  mergeAbort?(cwd: string): Promise<git.GitOperationResult>;
  resetHard?(cwd: string, sha: string): Promise<git.GitOperationResult>;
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
  statusPorcelain: (cwd) => git.statusPorcelain(cwd),
  revParse: (cwd, ref) => git.revParse(cwd, ref),
  remoteHead: (cwd, remote, branch) => git.remoteHead(cwd, remote, branch),
  lsTreeFiles: (cwd, ref, dir) => git.lsTreeFiles(cwd, ref, dir),
  mergeFfOnly: (cwd, ref) => git.mergeFfOnly(cwd, ref),
  mergeNoFf: (cwd, ref) => git.mergeNoFf(cwd, ref),
  mergeAbort: (cwd) => git.mergeAbort(cwd),
  resetHard: (cwd, sha) => git.resetHard(cwd, sha),
};

/* --------------------------------------------------- Slice 3B1 auto-merge */

export interface DevDeployTarget {
  /** Live checkout root (the repository the service runs from). */
  repoRoot: string;
  dbPath: string;
  service: string;
  port: number;
  /** `schema_migrations.version` the restarted service must report. */
  expectedSchema: string;
}

export interface AutoMergeDecision {
  merge: boolean;
  phase: 'A' | 'B' | 'C';
  /** Why the merge was skipped; null when the merge is allowed. */
  code: 'auto_merge_disabled' | 'phase_c_required' | 'branch_only' | null;
  reasons: string[];
}

const MIGRATION_PATH = /^server\/src\/db\/migrations\/([^/]+)\.sql$/;
const FRONTEND_PATH = /^(?:web\/src\/|public\/)/;

function migrationPrefix(filePath: string): string | null {
  const name = path.basename(String(filePath ?? ''));
  const match = /^(\d+)/.exec(name);
  return match?.[1] ?? null;
}

/**
 * Phase B/C gate (plan §5). Phase A never merges. Phase B allows only small or
 * medium changes with no migrations and no frontend output. Phase C also allows
 * M/L, additive migrations and built frontend assets, but never a protected
 * path (the diff policy marks those `branchOnly`).
 *
 * `policy.ts` is not in this slice's write scope, so protected-path detection
 * reads the policy's own branch-only reasons and only treats *migration* paths
 * as mergeable in Phase C. Any unrecognized branch-only reason fails closed.
 */
export function decideAutoMerge(input: {
  settings: Pick<AppSettings, 'qqDevAutoMergeEnabled' | 'qqDevPhaseCEnabled'>;
  level: VerifyLevel;
  branchOnly: boolean;
  files: string[];
  reasons: string[];
}): AutoMergeDecision {
  if (input.settings.qqDevAutoMergeEnabled !== true) {
    return { merge: false, phase: 'A', code: 'auto_merge_disabled', reasons: [] };
  }
  const phaseC = input.settings.qqDevPhaseCEnabled === true;
  if (!phaseC) {
    const reasons: string[] = [];
    if (input.level === 'L') reasons.push('verify_level_l');
    if (input.files.some((file) => MIGRATION_PATH.test(file))) reasons.push('migration');
    if (input.files.some((file) => FRONTEND_PATH.test(file))) reasons.push('frontend');
    if (input.branchOnly) reasons.push('branch_only');
    return reasons.length === 0
      ? { merge: true, phase: 'B', code: null, reasons: [] }
      : { merge: false, phase: 'B', code: 'phase_c_required', reasons };
  }

  const migrationPaths = new Set(input.files.filter((file) => MIGRATION_PATH.test(file)));
  const blockedByBranchOnly =
    input.branchOnly &&
    (input.reasons.filter((reason) => reason.startsWith('触及受保护路径')).length === 0 ||
      input.reasons.some((reason) => {
        if (!reason.startsWith('触及受保护路径')) return false;
        const filePath = /：(.+)$/.exec(reason)?.[1] ?? '';
        return !migrationPaths.has(filePath);
      }));
  return blockedByBranchOnly
    ? { merge: false, phase: 'C', code: 'branch_only', reasons: ['branch_only'] }
    : { merge: true, phase: 'C', code: null, reasons: [] };
}

/** The schema the restarted service must report: newest added migration wins. */
export function expectedSchemaAfter(files: string[]): string | null {
  const added = files
    .filter((file) => MIGRATION_PATH.test(file))
    .map((file) => ({ file, prefix: migrationPrefix(file) }))
    .filter((entry): entry is { file: string; prefix: string } => entry.prefix !== null)
    .sort((left, right) => Number(left.prefix) - Number(right.prefix));
  if (added.length > 0) return path.basename(added[added.length - 1]!.file);
  return schemaVersion();
}

/** Production deploy target read from the running app's runtime config. */
export function defaultDeployTarget(files: string[]): DevDeployTarget | null {
  const expectedSchema = expectedSchemaAfter(files);
  if (!expectedSchema) return null;
  const config = getConfig();
  return {
    repoRoot: path.resolve(import.meta.dirname, '..', '..', '..', '..'),
    dbPath: path.join(config.dataDir, 'app.db'),
    service: process.env.APP_SERVICE_NAME ?? 'drama-tracker.service',
    port: config.port,
    expectedSchema,
  };
}

/* ------------------------------------------------------------------- deps */

export interface DevRunnerDeps {
  git?: DevGit;
  agentRunner?: DevAgentRunner;
  /** Injected command runner for verification (tests never spawn a real suite). */
  verifyRunner?: VerifyCommandRunner;
  notify?: DevNotifier;
  settings?: () => AppSettings;
  clock?: () => Date;
  /** Root for per-job directories. Defaults to `<os.tmpdir()>/drama-tracker-dev`. */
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
  /** Slice 3B1: merge deploy target (tests inject; production derives from runtime). */
  deployTarget?: () => DevDeployTarget | null;
  /** Slice 3B1: finalizer launcher seam (defaults to systemd-run). */
  launchFinalizer?: (options: LaunchFinalizerOptions) => Promise<LaunchFinalizerResult>;
  /** Global merge lease duration. */
  mergeLockMs?: number;
  /**
   * Preflight resync bound: how many times `origin/main` may advance and be
   * re-merged + re-verified before the job is superseded. Defaults to 2.
   */
  maxResyncAttempts?: number;
}

export interface RunDevJobResult {
  ok: boolean;
  jobId: number;
  status: DevJobStatus | null;
  error: string | null;
  pushed: boolean;
  merged: boolean;
}

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_MERGE_LOCK_MS = 10 * 60 * 1000;
const DEFAULT_MAX_RESYNC = 2;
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
    merged = false,
  ): RunDevJobResult => {
    const ok = status === 'branch_ready' || status === 'restarting';
    return { ok, jobId, status, error: ok ? null : detail, pushed, merged };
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
  let baseSha = clone.baseSha;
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
  /**
   * One agent round against the remaining wall clock. Polling the job row lets
   * an owner cancel kill the process group immediately instead of after it
   * exits, and keeps the lease fresh so a 60-minute run is not reclaimed.
   */
  const runAgentRound = async (repair?: {
    sessionId?: string | null;
    reasons: string[];
  }): Promise<{ timedOut: boolean; outcome: DevAgentOutcome | null }> => {
    const remaining = Math.max(
      1_000,
      (Date.parse(deadlineAt) || clock().getTime()) - clock().getTime(),
    );
    const agentAbort = new AbortController();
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
    try {
      return await raceAgent(
        agent({
          jobId,
          branch,
          repoDir,
          briefPath,
          logDir,
          timeoutMs: remaining,
          job: getJob(jobId) ?? initial,
          baseSha: clone.baseSha,
          signal: agentAbort.signal,
          ...(repair ? { repair } : {}),
        }),
        remaining,
        () => agentAbort.abort(),
      );
    } finally {
      clearInterval(cancelWatch);
    }
  };

  const applyOutcome = (result: DevAgentOutcome): void => {
    if (result.sessionId || result.pid) {
      updateExecutionFields(jobId, {
        opencodeSessionId: result.sessionId ?? null,
        opencodePid: result.pid ?? null,
      });
    }
  };

  let raced = await runAgentRound();
  if (raced.timedOut) {
    return markTimedOut('agent');
  }
  let outcome = raced.outcome as DevAgentOutcome;
  applyOutcome(outcome);
  if (!outcome.ok) {
    // A cancel/timeout may have landed while the runner was between rounds.
    if (outcome.cancelled || getJob(jobId)?.status === 'cancelled') {
      return stopped({ status: 'cancelled', detail: '任务已取消' });
    }
    if (outcome.timedOut) return markTimedOut('agent');
    if (outcome.sandboxUnavailable) {
      return fail(
        `沙箱不可用：${outcome.sandboxReason ?? outcome.error ?? 'sandbox_unavailable'}`,
        'sandbox',
      );
    }
    return fail(outcome.error ?? 'agent 执行失败', 'agent');
  }

  stop = checkpoint('after-agent');
  if (stop) return stopped(stop);

  /* --------------------------------------------------------- commit / clean */
  interface DiffSnapshot {
    head: string;
    files: git.DevDiffFile[];
    diff: string;
    policy: EvaluateDiffResult;
  }
  type SnapshotResult =
    | { ok: true; snapshot: DiffSnapshot }
    | { ok: false; stage: string; detail: string };

  /** Read HEAD/commit/clean/diff and evaluate policy; never terminalizes by itself. */
  const readSnapshot = async (): Promise<SnapshotResult> => {
    const snapshotHead = await g.headSha(repoDir);
    if (!snapshotHead) return { ok: false, stage: 'head', detail: '无法读取分支 HEAD' };
    const commits = await g.commitCount(repoDir, baseSha);
    if (commits <= 0) return { ok: false, stage: 'commit', detail: 'agent 未产生新提交' };
    const clean = await g.isClean(repoDir);
    if (!clean) {
      return { ok: false, stage: 'clean', detail: 'agent 工作区仍有未提交改动' };
    }
    let snapshotFiles: git.DevDiffFile[];
    let snapshotDiff: string;
    try {
      snapshotFiles = await g.diffFiles(repoDir, baseSha);
      snapshotDiff = await g.diffText(repoDir, baseSha);
    } catch (error) {
      // Fail closed: a swallowed git error must never become an empty diff that
      // the policy would allow.
      return { ok: false, stage: 'diff', detail: `读取 diff 失败：${(error as Error).message}` };
    }
    if (snapshotFiles.length === 0) {
      return { ok: false, stage: 'diff', detail: 'diff 文件列表为空，拒绝继续' };
    }
    return {
      ok: true,
      snapshot: {
        head: snapshotHead,
        files: snapshotFiles,
        diff: snapshotDiff,
        policy: evaluateDiff({
          files: snapshotFiles,
          diffText: snapshotDiff,
          baseRef: baseSha,
        }),
      },
    };
  };

  const first = await readSnapshot();
  if (!first.ok) return fail(first.detail, first.stage);
  let current = first.snapshot;

  /* ------------------------------------------- policy (+ single repair round) */
  if (!current.policy.ok) {
    recordEvent(jobId, 'policy_violation', 'diff 策略拒绝', {
      violations: current.policy.violations,
      reasons: current.policy.reasons,
    });
    const sessionId = getJob(jobId)?.opencodeSessionId ?? outcome.sessionId ?? null;
    if (!sessionId) {
      return fail(`策略拒绝：${current.policy.violations.join(', ')}`, 'policy');
    }
    recordEvent(jobId, 'policy_repair', '策略拒绝，带违规原因让 agent 自修一轮', {
      violations: current.policy.violations,
      reasons: current.policy.reasons,
    });
    stop = checkpoint('policy-repair');
    if (stop) return stopped(stop);

    raced = await runAgentRound({
      sessionId,
      reasons:
        current.policy.reasons.length > 0 ? current.policy.reasons : current.policy.violations,
    });
    if (raced.timedOut) return markTimedOut('policy-repair');
    outcome = raced.outcome as DevAgentOutcome;
    applyOutcome(outcome);
    if (outcome.cancelled || getJob(jobId)?.status === 'cancelled') {
      return stopped({ status: 'cancelled', detail: '任务已取消' });
    }
    if (outcome.timedOut) return markTimedOut('policy-repair');

    // Repair must never bypass policy: re-read git state and re-evaluate.
    const second = await readSnapshot();
    if (!second.ok) {
      return fail(
        `策略拒绝：${current.policy.violations.join(', ')}（自修后${second.detail}）`,
        'policy',
      );
    }
    current = second.snapshot;
    if (!current.policy.ok) {
      recordEvent(jobId, 'policy_violation', '自修后仍违反 diff 策略', {
        violations: current.policy.violations,
        reasons: current.policy.reasons,
      });
      return fail(`策略拒绝：${current.policy.violations.join(', ')}`, 'policy');
    }
  }

  let { head, files, diff, policy } = current;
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
  /** Verification-backed clone at `headShaValue`; reused by the resync path. */
  const verifyAt = async (input: {
    headShaValue: string;
    snapshotFiles: git.DevDiffFile[];
    plan: VerificationPlan;
    stage: string;
  }): Promise<
    | { ok: true; result: RunVerificationResult }
    | { ok: false; stage: string; detail: string }
  > => {
    const verifyClone = await g.cloneLocalBranch({
      sourceDir: repoDir,
      dir: verifyDir,
      branch,
      expectedSha: input.headShaValue,
    });
    if (!verifyClone.ok) {
      return {
        ok: false,
        stage: `${input.stage}-clone`,
        detail: `验收 clone 失败：${verifyClone.error?.message ?? '未知错误'}`,
      };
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
    const result = await verifyRun({
      cwd: verifyDir,
      files: input.snapshotFiles.map((file) => file.path),
      logDir,
      runner: deps.verifyRunner,
      plan: input.plan,
      timeoutMs: Math.max(60_000, Date.parse(deadlineAt) - clock().getTime()),
    });
    updateExecutionFields(jobId, { logPath: result.logDir });
    return { ok: true, result };
  };

  let plan = planFor(files.map((file) => file.path));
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

  const firstVerify = await verifyAt({
    headShaValue: head,
    snapshotFiles: files,
    plan,
    stage: 'verify',
  });
  if (!firstVerify.ok) return fail(firstVerify.detail, firstVerify.stage);
  let verification = firstVerify.result;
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

  updateExecutionFields(jobId, { branch, baseSha, headSha: head, error: null });
  recordEvent(jobId, 'push', `已推送分支（head ${head.slice(0, 12)}）`, {
    branch,
    headSha: head,
  });

  /* ------------------------------------------------------- auto-merge gate */
  const branchReady = (): RunDevJobResult => {
    try {
      finishJob(jobId, 'branch_ready');
    } catch (error) {
      return fail(`无法标记分支就绪：${(error as Error).message}`, 'branch_ready');
    }
    const finalJob = getJob(jobId);
    if (finalJob) notify(finalJob, 'branch_ready', null);
    recordEvent(jobId, 'branch_ready', '分支已推送，未自动合并');
    return finish('branch_ready', 'branch_ready', null, true, false);
  };

  const blockMerge = (code: string, detail: string, data?: unknown): RunDevJobResult => {
    recordEvent(jobId, code, detail, data);
    const fresh = getJob(jobId);
    if (fresh && !isDevJobTerminal(fresh.status)) {
      try {
        finishJob(jobId, 'blocked', { error: detail });
      } catch {
        clearJobLease(jobId);
      }
    }
    const finalJob = getJob(jobId);
    // Branch is preserved; the owner must retry or merge by hand.
    if (finalJob) notify(finalJob, 'failed', `自动上线未执行：${detail}`);
    return finish('blocked', null, detail, true, false);
  };

  const supersede = (detail: string): RunDevJobResult => {
    recordEvent(jobId, 'superseded', detail);
    try {
      finishJob(jobId, 'superseded', { error: detail });
    } catch {
      clearJobLease(jobId);
    }
    const finalJob = getJob(jobId);
    if (finalJob) notify(finalJob, 'failed', `开发任务 #${jobId} 已过期：${detail}`);
    return finish('superseded', null, detail, true, false);
  };

  const failDeploy = (detail: string): RunDevJobResult => {
    recordEvent(jobId, 'deploy_failed', detail);
    const fresh = getJob(jobId);
    if (fresh && !isDevJobTerminal(fresh.status)) {
      try {
        finishJob(jobId, 'deploy_failed', { error: detail });
      } catch {
        clearJobLease(jobId);
      }
    }
    const finalJob = getJob(jobId);
    if (finalJob) notify(finalJob, 'failed', detail);
    return finish('deploy_failed', null, detail, true, false);
  };

  const decision = decideAutoMerge({
    settings,
    level: verification.level,
    branchOnly: policy.branchOnly,
    files: files.map((file) => file.path),
    reasons: policy.reasons,
  });
  if (!decision.merge) {
    if (decision.code === 'phase_c_required') {
      recordEvent(jobId, 'phase_c_required', '当前设置不允许这类改动自动上线，已保留分支', {
        phase: decision.phase,
        reasons: decision.reasons,
      });
    } else if (decision.code === 'branch_only') {
      recordEvent(jobId, 'branch_only', '受保护路径不允许自动上线，已保留分支', {
        reasons: decision.reasons,
      });
    } else {
      recordEvent(jobId, 'auto_merge_disabled', '未开启自动上线，仅保留分支');
    }
    return branchReady();
  }

  /* ------------------------------------------------------------ merge flow */
  const liveRoot = repo.info.root;
  const mergeLockOwner = `merge-${process.pid}-${jobId}`;
  const mergeLock = claimMergeLock(
    mergeLockOwner,
    deps.mergeLockMs ?? DEFAULT_MERGE_LOCK_MS,
    clock(),
  );
  if (!mergeLock) {
    return blockMerge('merge_lock_busy', '全局合并锁被占用，保留分支待重试');
  }

  try {
    // Older test fakes predate the merge seam; production `realDevGit` always
    // provides these. Falling back to real git keeps behaviour fail-closed.
    const mg = {
      statusPorcelain: g.statusPorcelain ?? ((cwd: string) => git.statusPorcelain(cwd)),
      revParse: g.revParse ?? ((cwd: string, ref: string) => git.revParse(cwd, ref)),
      remoteHead:
        g.remoteHead ??
        ((cwd: string, remote: string, branch: string) =>
          git.remoteHead(cwd, remote, branch)),
      lsTreeFiles:
        g.lsTreeFiles ??
        ((cwd: string, ref: string, dir: string) => git.lsTreeFiles(cwd, ref, dir)),
      mergeFfOnly: g.mergeFfOnly ?? ((cwd: string, ref: string) => git.mergeFfOnly(cwd, ref)),
      mergeNoFf: g.mergeNoFf ?? ((cwd: string, ref: string) => git.mergeNoFf(cwd, ref)),
      mergeAbort: g.mergeAbort ?? ((cwd: string) => git.mergeAbort(cwd)),
      resetHard: g.resetHard ?? ((cwd: string, sha: string) => git.resetHard(cwd, sha)),
    };
    const target = (
      deps.deployTarget ?? (() => defaultDeployTarget(files.map((file) => file.path)))
    )();
    if (!target) {
      return blockMerge('deploy_target_missing', '无法确定部署目标或期望 schema');
    }

    /* -------------------------------------------------------- preflight */
    const dirty = await mg.statusPorcelain(liveRoot);
    if (dirty === null) {
      return blockMerge('live_status_unknown', '无法读取 live 工作区状态');
    }
    if (dirty.trim() !== '') {
      return blockMerge('live_dirty', 'live 工作区不干净，保留分支待人工处理');
    }

    const maxResync = Math.max(0, deps.maxResyncAttempts ?? DEFAULT_MAX_RESYNC);
    let resyncRounds = 0;

    /**
     * Replay the job branch onto the advanced `origin/main` inside the job
     * clone, then re-apply the diff policy and re-run verification against the
     * new base before the branch may be merged into `main`.
     *
     * Returns a terminal result when the resync must stop, or null when the
     * caller should re-check `origin/main` and continue the preflight.
     */
    const resyncOntoMain = async (newMain: string): Promise<RunDevJobResult | null> => {
      resyncRounds += 1;
      const round = resyncRounds;
      const beforeBase = baseSha;
      const beforeHead = head;
      recordEvent(
        jobId,
        'resync_start',
        `origin/main 已前进（${newMain.slice(0, 12)}），先把主线合入任务分支`,
        { round, maxAttempts: maxResync, beforeBase, beforeHead, remoteMain: newMain },
      );

      const fetched = await g.fetchOrigin(repoDir, 'main');
      if (!fetched.ok) {
        return blockMerge(
          'resync_fetch_failed',
          `resync 拉取 origin/main 失败：${fetched.error?.message ?? '未知错误'}`,
          { round, remoteMain: newMain },
        );
      }

      const resyncMerge = await mg.mergeNoFf(repoDir, 'origin/main');
      if (!resyncMerge.ok) {
        // Restore the branch tip; the conflicted state is never pushed.
        const aborted = await mg.mergeAbort(repoDir);
        const conflicts = resyncMerge.conflictFiles ?? [];
        if (conflicts.length === 0) {
          // Not a content conflict (dirty clone, missing identity, …): nothing
          // was merged, so keep the already verified branch tip untouched.
          return blockMerge(
            'resync_merge_failed',
            `resync_merge_failed：合并 origin/main 失败：${resyncMerge.error?.message ?? '未知错误'}`,
            {
              round,
              remoteMain: newMain,
              stderr: resyncMerge.error?.stderrTail ?? '',
              abortOk: aborted.ok,
            },
          );
        }
        return blockMerge(
          'resync_conflict',
          `resync_conflict：主线合入任务分支冲突（冲突文件：${conflicts.join(', ')}）${
            aborted.ok ? '' : '；merge --abort 失败，需人工处理'
          }`,
          { round, remoteMain: newMain, files: conflicts, abortOk: aborted.ok },
        );
      }

      const mergedHead = await g.headSha(repoDir);
      if (!mergedHead) {
        return fail('resync 后无法读取分支 HEAD', 'resync-head');
      }
      baseSha = newMain;
      updateExecutionFields(jobId, { baseSha: newMain });
      recordEvent(jobId, 'resync_merge', `已将 origin/main（${newMain.slice(0, 12)}）合入任务分支`, {
        round,
        beforeBase,
        afterBase: newMain,
        beforeHead,
        afterHead: mergedHead,
        remoteMain: newMain,
      });

      // The diff is now relative to the new base, so the policy must be
      // re-evaluated from scratch. No repair round here: resync either produces
      // a clean, policy-passing, verified tip or the job fails with the branch
      // preserved.
      const resynced = await readSnapshot();
      if (!resynced.ok) {
        return fail(`resync 后${resynced.detail}`, 'resync');
      }
      head = resynced.snapshot.head;
      files = resynced.snapshot.files;
      diff = resynced.snapshot.diff;
      policy = resynced.snapshot.policy;
      recordEvent(jobId, 'diff', `resync 后改动 ${files.length} 个文件`, {
        round,
        files: files.map((file) => file.path),
        branchOnly: policy.branchOnly,
      });
      if (!policy.ok) {
        recordEvent(jobId, 'policy_violation', 'resync 后仍违反 diff 策略', {
          round,
          violations: policy.violations,
          reasons: policy.reasons,
        });
        return fail(
          `策略拒绝：${policy.violations.join(', ')}（resync 后，分支保留）`,
          'resync-policy',
        );
      }

      plan = planFor(files.map((file) => file.path));
      updateExecutionFields(jobId, { verifyLevel: plan.level, logPath: logDir });
      recordEvent(jobId, 'testing', `resync 后重新验收 ${plan.level}：${plan.reason}`, {
        round,
        level: plan.level,
        tests: plan.testFiles,
        commands: plan.commands.map((command) => `${command.command} ${command.args.join(' ')}`),
      });

      stop = checkpoint('resync-verify');
      if (stop) return stopped(stop);
      const reverified = await verifyAt({
        headShaValue: head,
        snapshotFiles: files,
        plan,
        stage: 'resync-verify',
      });
      if (!reverified.ok) {
        return fail(`resync_verify_failed：${reverified.detail}`, reverified.stage);
      }
      verification = reverified.result;
      if (!verification.ok) {
        recordEvent(jobId, 'resync_verify_failed', '主线合入后复验失败，已保留分支', {
          round,
          headSha: head,
          failures: verification.failures,
          commands: verification.commands.map((command) => command.name),
          logDir: verification.logDir,
        });
        return fail(
          `resync_verify_failed：验收失败：${verification.failures.join(', ')}`,
          'resync-verify',
        );
      }

      stop = checkpoint('resync-push');
      if (stop) return stopped(stop);
      const resyncPush = await g.pushBranch(repoDir, branch);
      if (!resyncPush.ok) {
        return fail(
          `resync 后推送分支失败：${resyncPush.error?.message ?? '未知错误'}`,
          'resync-push',
        );
      }
      updateExecutionFields(jobId, { branch, baseSha, headSha: head, error: null });
      recordEvent(
        jobId,
        'resync_verify',
        `主线已合入并复验通过，分支已更新（head ${head.slice(0, 12)}）`,
        {
          round,
          beforeBase,
          afterBase: baseSha,
          beforeHead,
          afterHead: head,
          level: verification.level,
          logDir: verification.logDir,
        },
      );

      // Verification level / file list may have changed with the new base, so
      // the auto-merge gate is recomputed; a now-disallowed merge keeps the
      // freshly pushed branch and stops here instead of merging.
      const nextDecision = decideAutoMerge({
        settings,
        level: verification.level,
        branchOnly: policy.branchOnly,
        files: files.map((file) => file.path),
        reasons: policy.reasons,
      });
      if (!nextDecision.merge) {
        recordEvent(
          jobId,
          nextDecision.code ?? 'auto_merge_disabled',
          'resync 后当前设置不允许自动上线，已保留分支',
          { round, phase: nextDecision.phase, reasons: nextDecision.reasons },
        );
        return branchReady();
      }
      return null;
    };

    for (;;) {
      const fetchedMain = await g.fetchOrigin(liveRoot, 'main');
      if (!fetchedMain.ok) {
        return blockMerge('fetch_failed', '拉取 origin/main 失败，无法确认合并基线');
      }
      const liveHead = await mg.revParse(liveRoot, 'HEAD');
      const remoteMain = await mg.remoteHead(liveRoot, 'origin', 'main');
      if (!liveHead || !remoteMain) {
        return blockMerge('live_state_unknown', '无法读取 live/origin main sha');
      }
      if (remoteMain !== baseSha) {
        if (resyncRounds >= maxResync) {
          return supersede(
            `origin/main 在 resync ${resyncRounds} 次后仍前进（${remoteMain.slice(0, 12)}），` +
              `任务基线 ${baseSha.slice(0, 12)}`,
          );
        }
        const resynced = await resyncOntoMain(remoteMain);
        if (resynced) return resynced;
        continue;
      }
      if (liveHead !== remoteMain) {
        return blockMerge('live_head_mismatch', 'live HEAD 与 origin/main 不一致');
      }
      break;
    }

    const branchFetch = await g.fetchOrigin(liveRoot, branch);
    if (!branchFetch.ok) {
      return blockMerge('branch_fetch_failed', '拉取开发分支失败');
    }
    const branchTip = await mg.revParse(liveRoot, 'FETCH_HEAD');
    if (branchTip !== head) {
      return blockMerge('branch_tip_mismatch', '开发分支 tip 与验收 sha 不一致');
    }

    const migrations = files.map((file) => file.path).filter((file) => MIGRATION_PATH.test(file));
    if (migrations.length > 0) {
      const known = await mg.lsTreeFiles(liveRoot, 'origin/main', 'server/src/db/migrations');
      if (known === null) {
        return blockMerge('migration_inspect_failed', '无法读取 origin/main 迁移列表');
      }
      const knownPrefixes = new Set(
        known
          .map((file) => migrationPrefix(file))
          .filter((prefix): prefix is string => prefix !== null),
      );
      const conflict = migrations.find((file) => {
        const prefix = migrationPrefix(file);
        return prefix !== null && knownPrefixes.has(prefix);
      });
      if (conflict) {
        return blockMerge('migration_conflict', `迁移编号冲突：${path.basename(conflict)}`);
      }
    }

    updateExecutionFields(jobId, { prevMainSha: baseSha, mergeSha: head });
    try {
      transition(jobId, 'merging');
    } catch (error) {
      return fail(`无法进入合并状态：${(error as Error).message}`, 'merging');
    }
    recordEvent(jobId, 'merging', `开始快进合并 ${branch}`, {
      prevMainSha: baseSha,
      mergeSha: head,
    });

    const merged = await mg.mergeFfOnly(liveRoot, 'FETCH_HEAD');
    if (!merged.ok) {
      return blockMerge(
        'merge_not_fast_forward',
        `快进合并失败：${merged.error?.message ?? '未知错误'}`,
      );
    }

    try {
      transition(jobId, 'restarting');
    } catch (error) {
      return fail(`无法进入重启状态：${(error as Error).message}`, 'restarting');
    }

    // The finalizer owns restart/health/rollback/push-main. This process never
    // restarts the live service nor pushes `main` itself.
    const launcher = deps.launchFinalizer ?? launchFinalizer;
    const launched = await launcher({
      job: { id: jobId },
      repoRoot: target.repoRoot,
      dbPath: target.dbPath,
      prevSha: baseSha,
      mergeSha: head,
      service: target.service,
      port: target.port,
      expectedSchema: target.expectedSchema,
    });
    if (!launched.ok) {
      const reset = await mg.resetHard(liveRoot, baseSha);
      const detail = [
        `finalizer 启动失败：${launched.error ?? 'unknown'}`,
        reset.ok ? '已回滚 live HEAD，服务仍运行旧代码' : '回滚 live HEAD 失败，需人工处理',
      ].join('；');
      recordEvent(jobId, 'finalizer_launch_failed', detail, {
        unit: launched.unit,
        resetOk: reset.ok,
      });
      // No finalizer owns the row: release the executor lease explicitly so a
      // stale lease can never be reclaimed after the terminal transition.
      clearJobLease(jobId);
      return failDeploy(detail);
    }

    recordEvent(jobId, 'restarting', `已启动 finalizer（${launched.unit || 'unknown'}）`, {
      unit: launched.unit,
      mergeSha: head,
      prevMainSha: baseSha,
    });
    // Ownership hands over to the out-of-process finalizer here. Clearing the
    // executor lease is mandatory: otherwise the worker's lease reclaim would
    // requeue the job after the lease expires, even though the finalizer (and
    // its marker) is still running. Deploy recovery is the marker-based scan.
    clearJobLease(jobId);
    return finish('restarting', null, null, true, true);
  } finally {
    releaseMergeLock(mergeLockOwner);
  }
}

/** Exposed for the worker's bounded retry policy. */
export const DEV_MAX_ATTEMPTS = MAX_COMMIT_ATTEMPTS;
