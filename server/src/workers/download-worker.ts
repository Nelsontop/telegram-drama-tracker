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
import {
  hasRunnableDownloadTask as hasRunnableDownloadForBotQueue,
  processBotFallbackQueue,
} from '../services/qq/bot-fallback-queue.ts';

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
/**
 * 兜底排队（feat-12-05-bot-fallback-queue design §4）的空闲驱动节流：
 * 一次 tick 处理一条排队请求，且最多每 15s 探一次，避免空转的 tick 把
 * 机器人查询打成高频。
 */
const BOT_FALLBACK_QUEUE_POLL_MS = 15_000;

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
  /** Bot-fallback queue pump (idle ticks only); injectable for tests. */
  processBotFallbackQueue?: typeof processBotFallbackQueue;
  /** Lease owner for the claim; defaults to the runtime worker id. */
  owner?: () => string;
  /** Clock seam (claim/promote). */
  now?: () => Date;
}

let overrides: DownloadWorkerDeps = {};
let inFlight = false;
let inFlightRun: Promise<unknown> | null = null;
/** Last time the bot-fallback queue pump ran (epoch ms; 0 = never). */
let lastQueuePollAt = 0;

/** Test seam: replace the slow collaborators of a tick. */
export function setDownloadWorkerDepsForTests(deps: DownloadWorkerDeps): void {
  overrides = deps;
}

export function resetDownloadWorkerDepsForTests(): void {
  overrides = {};
  inFlight = false;
  inFlightRun = null;
  lastQueuePollAt = 0;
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
  if (queueReadable && !runnable) {
    // 没有可运行下载 = 一次天然空闲：here the bot-fallback queue may use the
    // adapter (feat-12-05-bot-fallback-queue design §4). Fire-and-forget with the
    // same 15s throttle; the tick itself must stay cheap.
    startIdleBotFallbackQueuePump(clock, deps);
    return;
  }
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
  const tracked: Promise<void> = claim({ owner, leaseMs: LEASE_MS, now: clock })
    .catch((error: unknown) => {
      try {
        incident({
          kind: 'incident.worker_tick_failed',
          title: '下载任务异常',
          error,
          context: { worker: 'download' },
        });
      } catch {
        /* incident reporting must never break the pump */
      }
    })
    // The claim has settled: from here on there is no in-flight download, so the
    // bot-fallback queue may use the adapter (feat-12-05-bot-fallback-queue
    // design §4). The queue pump is throttled to one attempt per 15s.
    .finally(() => {
      inFlight = false;
    })
    .then(() => pollBotFallbackQueue(clock, deps))
    .catch((error: unknown) => {
      try {
        incident({
          kind: 'incident.worker_tick_failed',
          title: '机器人排队任务异常',
          error,
          context: { worker: 'download', source: 'bot_fallback_queue' },
        });
      } catch {
        /* incident reporting must never break the pump */
      }
    })
    .finally(() => {
      // A later tick may have started while the queue pump was running; only the
      // owner of `inFlightRun` may clear it.
      if (inFlightRun === tracked) inFlightRun = null;
    });
  inFlightRun = tracked;
  void tracked;
}

/**
 * Idle-tick pump for queued bot-fallback requests. Runs only after the claim
 * settled (never concurrently with an in-flight download *at claim time*) and
 * at most once per 15s. Failures are reported as incidents by the caller; they
 * never change the tick's success semantics.
 */
async function pollBotFallbackQueue(
  clock: () => Date,
  deps: DownloadWorkerDeps,
): Promise<void> {
  // CAVEAT-1 的双保险：worker 侧先探一次「有没有下载会占用适配器」，没有才
  // 进 service（service 入口还会再探一次，防止探测与调用之间被别的 tick 插队）。
  // 探测失败（DB 未初始化/关闭中）时退化为「没探测到」，让 pump 自己走真实路径；
  // 门禁本身不得把 tick 卡死。
  let busyDownloads = false;
  try {
    busyDownloads = hasRunnableDownloadForBotQueue();
  } catch {
    busyDownloads = false;
  }
  if (busyDownloads) return;

  const nowMs = clock().getTime();
  const elapsed = nowMs - lastQueuePollAt;
  // `lastQueuePollAt === 0` means "never polled". A negative elapsed is a clock
  // rollback (test simulation); do not let it silence the pump forever.
  if (lastQueuePollAt !== 0 && elapsed >= 0 && elapsed < BOT_FALLBACK_QUEUE_POLL_MS) return;
  lastQueuePollAt = nowMs;
  const pump = deps.processBotFallbackQueue ?? processBotFallbackQueue;
  await pump({ limit: 1, now: () => nowMs });
}

/**
 * Queue pump for the "no runnable download" idle branch: a bot query can take
 * ~10s, so it must not block the tick. `awaitDownloadWorkerIdle` still waits for
 * it (tests and the controlled tick route rely on the "processed one thing"
 * semantics).
 */
function startIdleBotFallbackQueuePump(
  clock: () => Date,
  deps: DownloadWorkerDeps,
): void {
  const incident = deps.reportIncident ?? reportIncident;
  const run: Promise<void> = pollBotFallbackQueue(clock, deps)
    .catch((error: unknown) => {
      try {
        incident({
          kind: 'incident.worker_tick_failed',
          title: '机器人排队任务异常',
          error,
          context: { worker: 'download', source: 'bot_fallback_queue' },
        });
      } catch {
        /* incident reporting must never break the pump */
      }
    })
    .finally(() => {
      if (inFlightRun === run) inFlightRun = null;
    });
  inFlightRun = run;
  void run;
}

registerTickHandler('download', downloadTick);
