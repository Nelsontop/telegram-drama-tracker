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

import { realDevAgentRunner } from '../services/dev/agent.ts';
import { getSettings } from '../services/settings.ts';
import {
  clearJobLease,
  findExecutingJob,
  findExpiredClarifyingJobs,
  findExpiredLeaseJobs,
  getJob,
  nextQueuedJob,
  recordEvent,
  transition,
} from '../services/dev/jobs.ts';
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
}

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

  for (const job of findExpiredLeaseJobs(stamp)) {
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
      recordEvent(next.id, 'worker_error', `执行器异常：${(error as Error).message}`);
      try {
        const fresh = getJob(next.id);
        if (fresh && !['failed', 'branch_ready', 'cancelled', 'timed_out'].includes(fresh.status)) {
          transition(next.id, 'failed', { error: 'worker_error' });
          clearJobLease(next.id);
          notify(getJob(next.id) ?? fresh, 'failed', '执行器内部错误');
        }
      } catch {
        /* already terminal */
      }
    })
    .finally(() => {
      inFlight.delete(next.id);
    });
}

registerTickHandler('dev', devTick);
