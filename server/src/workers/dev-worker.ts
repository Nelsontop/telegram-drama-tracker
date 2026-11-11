/**
 * Dev worker (plan §4 G1). Registered at import time so `workers/registry.ts`
 * autoloads it without touching `index.ts`.
 *
 * A tick must stay short:
 *  1. disabled → return immediately;
 *  2. pause clarifying jobs past their timeout;
 *  3. reclaim expired leases/interrupted jobs (bounded retry);
 *  4. claim nothing when an executor is already active;
 *  5. start `runDevJob()` with `void` and return.
 *
 * The executor itself is long-running; awaiting it here would block every other
 * worker (download/scheduler/metadata share one pump).
 *
 * Slice 2B2 wiring: unless a test injects `agentRunner`, the real
 * `realDevAgentRunner` (bwrap + OpenCode) is used. It only runs when
 * `qqDevEnabled=true`; together with the fixed `autoMerge=false` this still
 * ends at `branch_ready`.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { realDevAgentRunner } from '../services/dev/agent.ts';
import { getSettings } from '../services/settings.ts';
import {
  clearJobLease,
  findExecutingJob,
  findExpiredClarifyingJobs,
  findExpiredLeaseJobs,
  findStaleDeployJobs,
  getJob,
  nextQueuedJob,
  recordEvent,
  terminalize,
  transition,
} from '../services/dev/jobs.ts';
import { resolveRepoInfo } from '../services/dev/git.ts';
import { notifyDevJob, type DevNotifier } from '../services/dev/notify.ts';
import {
  DEV_MAX_ATTEMPTS,
  runDevJob,
  type DevAgentRunner,
  type DevRunnerDeps,
} from '../services/dev/runner.ts';
import type { DevJob } from '../services/dev/types.ts';
import { registerTickHandler } from './registry.ts';

export interface DevWorkerDeps {
  runner?: DevRunnerDeps;
  /** Explicit injection seam for a real/fake agent. Production uses the real runner. */
  agentRunner?: DevAgentRunner;
  notify?: DevNotifier;
  clock?: () => Date;
  /** Test hook: overrides the in-process in-flight set. */
  onStarted?: (jobId: number) => void;
  /** Slice 3B1: live repo root for `artifacts/dev-jobs/<id>/finalizer.json`. */
  repoRoot?: () => string;
  /** Slice 3B1: marker reader seam (defaults to the artifact file). */
  readFinalizerMarker?: (jobId: number) => Promise<Record<string, unknown> | null>;
  /** Slice 3B1: pid liveness seam. */
  isPidAlive?: (pid: number) => boolean;
  /** A deploy row older than this is considered abandoned. */
  deployStaleMs?: number;
}

const DEFAULT_DEPLOY_STALE_MS = 10 * 60 * 1000;

let overrides: DevWorkerDeps = {};
const inFlight = new Set<number>();

/** The real bwrap + OpenCode runner used when no test override is injected. */
export function productionAgentRunner(): DevAgentRunner {
  return realDevAgentRunner;
}

/** Resolve the agent runner a tick would use (exported for wiring tests). */
export function resolveAgentRunner(deps: DevWorkerDeps = overrides): DevAgentRunner {
  return deps.agentRunner ?? deps.runner?.agentRunner ?? productionAgentRunner();
}

/** Test seam: keep the worker from starting a real executor. */
export function setDevWorkerDepsForTests(deps: DevWorkerDeps): void {
  overrides = deps;
}

export function resetDevWorkerDepsForTests(): void {
  overrides = {};
  inFlight.clear();
}

export function devWorkerInFlight(): number[] {
  return [...inFlight];
}

function notifyPaused(job: DevJob, notify: DevNotifier): void {
  const fresh = getJob(job.id) ?? job;
  notify(fresh, 'paused', null);
}

/* ------------------------------------------- Slice 3B1 deploy recovery */

function defaultPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function liveRepoRoot(deps: DevWorkerDeps): Promise<string> {
  if (deps.repoRoot) return deps.repoRoot();
  const info = await resolveRepoInfo();
  return info.ok ? info.info.root : process.cwd();
}

async function readMarkerFile(
  repoRoot: string,
  jobId: number,
): Promise<Record<string, unknown> | null> {
  const file = path.join(repoRoot, 'artifacts', 'dev-jobs', String(jobId), 'finalizer.json');
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Slice 3B1 recovery: a job parked in `restarting`/`verifying`/`pushing` for
 * longer than the cutoff means the finalizer process is gone.
 *
 * These statuses are **not** in the lease-reclaim set (`jobs.ts` only reclaims
 * `provisioning`/`running`/`testing`): the row's owner is the out-of-process
 * finalizer, so this marker scan is the only recovery path. That is why it must
 * run before lease reclaim and must never requeue the job itself.
 *
 * The marker decides the outcome; the finalizer is *never* re-run here because
 * that could duplicate `push main`/restart side effects:
 *  - marker missing, or `running` with a dead pid → `deploy_interrupted` and
 *    every new dev brief is blocked until a human resolves it;
 *  - marker `done` while the row is not terminal → record an event only (the
 *    finalizer may have finished the deploy but failed to persist the status).
 */
async function recoverStaleDeploys(
  now: Date,
  notify: DevNotifier,
  deps: DevWorkerDeps,
): Promise<void> {
  const staleMs = Math.max(60_000, deps.deployStaleMs ?? DEFAULT_DEPLOY_STALE_MS);
  const jobs = findStaleDeployJobs(new Date(now.getTime() - staleMs).toISOString());
  if (jobs.length === 0) return;
  const repoRoot = await liveRepoRoot(deps);
  for (const job of jobs) {
    const marker = deps.readFinalizerMarker
      ? await deps.readFinalizerMarker(job.id)
      : await readMarkerFile(repoRoot, job.id);
    const markerState = String(marker?.state ?? '');
    if (marker && markerState === 'done') {
      recordEvent(job.id, 'deploy_finalizer_done', 'finalizer 已结束但任务状态未更新，交由人工核对', {
        finalizerStatus: marker.status ?? null,
      });
      continue;
    }
    const pid = Number(marker?.pid ?? Number.NaN);
    const alive =
      Number.isFinite(pid) && pid > 0 ? (deps.isPidAlive ?? defaultPidAlive)(pid) : false;
    if (marker && markerState === 'running' && alive) continue;

    const reason = !marker
      ? 'finalizer_marker_missing'
      : markerState === 'running'
        ? 'finalizer_pid_missing'
        : 'finalizer_marker_state_unknown';
    try {
      transition(job.id, 'deploy_interrupted', { error: reason });
    } catch {
      // A concurrent finalizer may have just written a terminal state.
      continue;
    }
    recordEvent(job.id, 'deploy_interrupted', 'finalizer 进程已消失，live 状态未知，需人工处理', {
      reason,
      markerState: marker ? markerState || null : null,
      previousStatus: job.status,
    });
    notify(getJob(job.id) ?? job, 'failed', '上一次自动上线未收尾，请先处理该任务');
  }
}

function reclaimExpired(job: DevJob, notify: DevNotifier): void {
  try {
    transition(job.id, 'interrupted', { error: 'lease_expired' });
    recordEvent(job.id, 'lease_expired', '执行租约过期，任务已中断', {
      previousStatus: job.status,
      leaseExpiresAt: job.leaseExpiresAt,
    });
  } catch {
    return;
  }
  clearJobLease(job.id);
  if (job.attempt < DEV_MAX_ATTEMPTS) {
    try {
      transition(job.id, 'queued');
      recordEvent(job.id, 'requeued', '中断任务重新排队', { attempt: job.attempt });
      return;
    } catch {
      /* fall through to failure */
    }
  }
  try {
    transition(job.id, 'failed', { error: 'interrupted_retry_exhausted' });
  } catch {
    return;
  }
  clearJobLease(job.id);
  const fresh = getJob(job.id) ?? job;
  notify(fresh, 'failed', '执行中断且重试已用尽');
}

/**
 * Last-resort guard for a runner crash (a programming error, not a job verdict).
 *
 * It goes through the same terminal hand-off as every other site, so there is
 * no private status list here. When the row is already terminal (the runner got
 * as far as `blocked`/`branch_ready` and then threw) `terminalize` raises: that
 * is surfaced to the caller — the process-level `unhandledRejection` guard
 * records and alerts — instead of being swallowed as if nothing happened.
 *
 * Exported so the raise can be asserted without racing a background promise.
 */
export function failCrashedJob(
  jobId: number,
  error: unknown,
  notify: DevNotifier = notifyDevJob,
): void {
  recordEvent(jobId, 'worker_error', `执行器异常：${(error as Error).message}`);
  terminalize(jobId, { status: 'failed', detail: '执行器内部错误' }, notify);
}

export async function devTick(): Promise<void> {
  const settings = getSettings();
  if (settings.qqDevEnabled !== true) return;

  const clock = overrides.clock ?? (() => new Date());
  const notify = overrides.notify ?? notifyDevJob;
  const now = clock();
  const stamp = now.toISOString();

  for (const job of findExpiredClarifyingJobs(stamp)) {
    try {
      transition(job.id, 'paused', { error: 'clarify_timeout' });
      recordEvent(job.id, 'clarify_timeout', '澄清超时，任务已暂停');
      notifyPaused(job, notify);
    } catch {
      // Another path already paused/cancelled the job.
    }
  }

  // Must run before lease reclaim: otherwise an abandoned deploy job would be
  // requeued as `interrupted` and the agent would run again on stale code.
  await recoverStaleDeploys(now, notify, overrides);

  for (const job of findExpiredLeaseJobs(stamp)) {
    // A job executing inside this same process keeps its row fresh via the
    // runner's heartbeat, but a long verification/merge step can outlive the
    // lease on a stalled tick. Reclaiming it here would requeue work that is
    // still running and let a second executor start on the same branch. The
    // in-memory set is authoritative for this process; expiry only means the
    // owner is gone for jobs we are *not* running.
    if (inFlight.has(job.id)) continue;
    reclaimExpired(job, notify);
  }

  if (findExecutingJob()) return;
  const next = nextQueuedJob();
  if (!next || inFlight.has(next.id)) return;

  inFlight.add(next.id);
  overrides.onStarted?.(next.id);
  const runnerDeps: DevRunnerDeps = { ...(overrides.runner ?? {}) };
  runnerDeps.agentRunner = resolveAgentRunner(overrides);
  void runDevJob(next.id, runnerDeps)
    .catch((error: unknown) => {
      // runDevJob handles its own state machine; this is the last-resort guard
      // so a programming error cannot leave a job stuck in provisioning.
      failCrashedJob(next.id, error, notify);
    })
    .finally(() => {
      inFlight.delete(next.id);
    });
}

registerTickHandler('dev', devTick);
