import { registerTickHandler } from './registry.ts';
import { getRuntime } from '../runtime.ts';
import {
  ensureStartupReconcile,
  promoteWaitingTasks,
  reclaimExpiredLeases,
} from '../services/reconcile.ts';
import { claimAndProcessOne } from '../services/download.ts';
import {
  downloadReadiness,
  hasRunnableDownloadTask,
  parkTasksBlockedByAuth,
  type DownloadReadiness,
} from '../services/download-gate.ts';
import { reportIncident } from '../services/incident.ts';
import { isMaintenanceActive } from '../services/task-queue.ts';

/**
 * Download worker tick (contract §5 worker). Registration happens at import
 * time so `workers/registry.ts` autoloads it without touching index.ts.
 *
 * Order matters:
 *  1. startup reconciliation (once per process/database);
 *  2. reclaim expired leases (crash recovery);
 *  3. promote waiting tasks whose blocker cleared;
 *  4. claim one task and hand it to the background.
 *
 * Step 4 must not be awaited: `processTask` only resolves when the whole
 * download/verify/archive sequence finishes, which is minutes to hours for a
 * multi-GB file. Awaiting it here would freeze the shared tick pump
 * (heartbeat, dev jobs, metadata, media-merge all starve). Leases are kept
 * fresh by `processTask`'s own renewal timer, so a stalled tick is no longer
 * treated as a dead owner.
 */
const LEASE_MS = 60_000;

export interface DownloadWorkerDeps {
  claimAndProcessOne?: typeof claimAndProcessOne;
  ensureStartupReconcile?: typeof ensureStartupReconcile;
  reclaimExpiredLeases?: typeof reclaimExpiredLeases;
  promoteWaitingTasks?: typeof promoteWaitingTasks;
  isMaintenanceActive?: typeof isMaintenanceActive;
  reportIncident?: typeof reportIncident;
  /** Telegram 授权门禁（R3）：未授权时不认领。Injectable for tests. */
  readiness?: () => Promise<DownloadReadiness>;
  /** 未授权时把可运行任务落 waiting_auth；Injectable for tests. */
  parkBlocked?: (now?: Date) => Promise<number>;
  /** 「现在有没有可运行任务」的廉价探测；Injectable for tests. */
  hasRunnable?: (now?: Date) => boolean;
  /** Lease owner for the claim; defaults to the runtime worker id. */
  owner?: () => string;
  /** Clock seam (claim/promote). */
  now?: () => Date;
}

let overrides: DownloadWorkerDeps = {};
let inFlight = false;
let inFlightRun: Promise<unknown> | null = null;

/** Test seam: replace the slow collaborators of a tick. */
export function setDownloadWorkerDepsForTests(deps: DownloadWorkerDeps): void {
  overrides = deps;
}

export function resetDownloadWorkerDepsForTests(): void {
  overrides = {};
  inFlight = false;
  inFlightRun = null;
}

/** True while a claimed task is still being processed in the background. */
export function downloadWorkerInFlight(): boolean {
  return inFlight;
}

/**
 * Await the currently running background claim (if any). The test-only tick
 * route uses this so controlled E2E flows keep the "tick processed one task"
 * semantics; production never waits here.
 */
export async function awaitDownloadWorkerIdle(): Promise<void> {
  while (inFlightRun) {
    const current = inFlightRun;
    await current.catch(() => undefined);
  }
}

export async function downloadTick(): Promise<void> {
  const deps = overrides;
  const isMaintenance = deps.isMaintenanceActive ?? isMaintenanceActive;
  // VS09 backup/restore maintenance: no claiming and no state changes. The
  // marker lives in settings, so the next tick after the backup resumes
  // automatically without a restart.
  if (isMaintenance()) return;
  const owner = (deps.owner ?? (() => getRuntime().workerLeaseOwner))();
  const clock = deps.now ?? (() => new Date());
  await (deps.ensureStartupReconcile ?? ensureStartupReconcile)();
  const now = clock();
  await (deps.reclaimExpiredLeases ?? reclaimExpiredLeases)(now);
  await (deps.promoteWaitingTasks ?? promoteWaitingTasks)({ owner, leaseMs: LEASE_MS, now });

  // One claim at a time: a second tick must not start another download while
  // the previous one is still running in the background.
  if (inFlight) return;

  // 授权门禁（R3）：认领前先看「有没有活」和「Telegram 是否已授权」。
  // 2026-12-05 重启窗口里 worker 比会话恢复早启动，08:11:49–08:12:01 连续认领
  // #168/#170/#171，三条都在 0.3s 内以 not_connected 失败，白烧 attempts /
  // hard_failures；用户看到的就是「重试失败」。未授权时直接落 waiting_auth，
  // 授权恢复后由 promoteWaitingTasks 反向拉起（这里不重复实现）。
  const probeRunnable = deps.hasRunnable ?? hasRunnableDownloadTask;
  let queueReadable = true;
  let runnable = false;
  try {
    runnable = probeRunnable(now);
  } catch {
    // 队列读不到（进程关闭中/单测只替换了认领器）：跳过门禁、沿用原语义，
    // 让认领路径按自己的方式报错，绝不让门禁本身把 tick 卡死或变成新的故障点。
    queueReadable = false;
  }
  // 空闲 tick 不去读 adapter.status：2GB 单车道下载期间每秒一次的 tick 不应该
  // 变成对 Telegram 页面的轮询。
  if (queueReadable && !runnable) return;
  if (queueReadable) {
    const readiness = await (deps.readiness ?? downloadReadiness)();
    if (!readiness.ready) {
      await (deps.parkBlocked ?? parkTasksBlockedByAuth)(now);
      return;
    }
  }

  inFlight = true;
  const claim = deps.claimAndProcessOne ?? claimAndProcessOne;
  const incident = deps.reportIncident ?? reportIncident;
  const tracked = claim({ owner, leaseMs: LEASE_MS, now: clock })
    .catch((error: unknown) => {
      incident({
        kind: 'incident.worker_tick_failed',
        title: '下载任务异常',
        error,
        context: { worker: 'download' },
      });
    })
    .finally(() => {
      inFlight = false;
      inFlightRun = null;
    })
    // Last-resort guard: the incident reporter itself must never surface as an
    // unhandled rejection.
    .catch(() => undefined);
  inFlightRun = tracked;
  void tracked;
}

registerTickHandler('download', downloadTick);
